import { Config } from './config';

export class StreamOptimizer {
  config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  // Helper to get numeric config with defaults
  get minDelay() { return 5; } // Configurable via enc later if needed
  get maxDelay() { return 40; }
  get adaptiveDelayFactor() { return 0.5; }
  get chunkBufferSize() { return 5; }
  get minContentLengthForFastOutput() { return 1000; }
  get fastOutputDelay() { return 2; }
  get finalLowDelay() { return 2; }

  transform(response: Response): Response {
    if (!response.body) return response;

    const { readable, writable } = new TransformStream();
    this.streamProcessor(response.body, writable);

    return new Response(readable, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  async streamProcessor(inputStream: ReadableStream, outputStream: WritableStream) {
    const reader = inputStream.getReader();
    const writer = outputStream.getWriter();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    let buffer = '';
    let lastChunkTime = Date.now();
    let recentChunkSizes: number[] = [];
    let currentDelay = this.minDelay;
    
    let isStreamEnding = false;
    let maxSingleChunkSize = 0;
    let fastOutputMode = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          isStreamEnding = true;
          if (buffer.length > 0) {
            await this.processSSELine(buffer, writer, encoder, this.minDelay, true);
          }
          await writer.write(encoder.encode("data: [DONE]\n\n"));
          break;
        }

        const currentTime = Date.now();
        const timeSinceLastChunk = currentTime - lastChunkTime;
        lastChunkTime = currentTime;

        if (value && value.length) {
           recentChunkSizes.push(value.length);
           if (recentChunkSizes.length > this.chunkBufferSize) recentChunkSizes.shift();
           maxSingleChunkSize = Math.max(maxSingleChunkSize, value.length);

           if (!fastOutputMode && maxSingleChunkSize > this.minContentLengthForFastOutput) {
               fastOutputMode = true;
           }

           const avgChunkSize = recentChunkSizes.reduce((a, b) => a + b, 0) / recentChunkSizes.length;
           
           if (fastOutputMode) {
               currentDelay = Math.max(this.minDelay, this.fastOutputDelay);
           } else {
               currentDelay = this.adaptDelay(avgChunkSize, timeSinceLastChunk, isStreamEnding);
           }

           buffer += decoder.decode(value, { stream: true });
           const lines = buffer.split('\n');
           buffer = lines.pop() || '';

            // Check for potential end stream signals in lines if needed (omitted for brevity, relying on standard handling)

           for (const line of lines) {
               await this.processSSELine(line, writer, encoder, currentDelay, isStreamEnding);
           }
        }
      }
    } catch (e) {
      console.error('Stream processing error', e);
      try {
          const errorMsg = JSON.stringify({ error: { message: 'Stream error', type: 'stream_error', code: 500 } });
          await writer.write(encoder.encode(`data: ${errorMsg}\n\n`));
      } catch (err) {}
    } finally {
      try { await writer.close(); } catch(e) {}
      try { reader.releaseLock(); } catch(e) {}
    }
  }

  adaptDelay(chunkSize: number, timeSinceLastChunk: number, isStreamEnding: boolean): number {
      if (chunkSize <= 0) return this.minDelay;
      if (isStreamEnding) return Math.max(this.minDelay, this.finalLowDelay);

      const sizeInverseFactor = 1 + Math.log(1 + Math.min(chunkSize, 200)) / Math.log(20);
      const normalizedSizeFactor = 1 / Math.max(0.5, Math.min(2.0, sizeInverseFactor));
      
      const normalizedTime = Math.min(2000, Math.max(50, timeSinceLastChunk));
      const timeFactor = Math.sqrt(normalizedTime / 300);

      const adaptiveDelay = this.minDelay + (this.maxDelay - this.minDelay) * normalizedSizeFactor * timeFactor * this.adaptiveDelayFactor;
      const baseDelay = Math.min(this.maxDelay, Math.max(this.minDelay, adaptiveDelay));
      const randomFactor = 0.9 + (Math.random() * 0.2);
      
      return baseDelay * randomFactor;
  }

  async processSSELine(line: string, writer: WritableStreamDefaultWriter, encoder: TextEncoder, delay: number, isStreamEnding: boolean) {
      if (!line.trim()) {
          await writer.write(encoder.encode('\n'));
          return;
      }
      if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data === '[DONE]') {
              // Don't write DONE here, let the main loop handle it at the very end
              return;
          }
          try {
              const jsonData = JSON.parse(data);
              if (jsonData.choices && jsonData.choices.length > 0) {
                  const choice = jsonData.choices[0];
                  let content = '';
                  if (choice.delta && choice.delta.content) {
                      content = choice.delta.content;
                  }
                  
                  if (content) {
                      await this.sendContentCharByChar(content, jsonData, writer, encoder, delay, isStreamEnding);
                  } else {
                      await writer.write(encoder.encode(`data: ${data}\n\n`));
                  }
              } else {
                  await writer.write(encoder.encode(`data: ${data}\n\n`));
              }
          } catch (e) {
               await writer.write(encoder.encode(`data: ${data}\n\n`));
          }
      } else {
          await writer.write(encoder.encode(`${line}\n`));
      }
  }

  async sendContentCharByChar(content: string, originalJson: any, writer: WritableStreamDefaultWriter, encoder: TextEncoder, delay: number, isStreamEnding: boolean) {
      for (let i = 0; i < content.length; i++) {
          const char = content[i];
          const charResponse = {
              ...originalJson,
              choices: [{
                  ...originalJson.choices[0],
                  delta: { content: char }
              }]
          };
          await writer.write(encoder.encode(`data: ${JSON.stringify(charResponse)}\n\n`));
          
          if (i < content.length - 1 && delay > 0) {
              const actualDelay = isStreamEnding ? Math.max(this.minDelay, this.finalLowDelay) : delay;
              await new Promise(resolve => setTimeout(resolve, actualDelay));
          }
      }
  }
}
