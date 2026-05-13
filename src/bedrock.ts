import { Config } from './config';
import { Auth } from './auth';
import { shadowFetch } from './fetch';
import { BedrockConverseRequest } from './types';
import { Converter } from './converter';

class StreamBuffer {
  private buf: Uint8Array;
  private pos = 0;

  constructor(initialCapacity = 16384) {
    this.buf = new Uint8Array(initialCapacity);
  }

  get length() { return this.pos; }

  append(data: Uint8Array) {
    const needed = this.pos + data.length;
    if (needed > this.buf.length) {
      const newBuf = new Uint8Array(Math.max(needed, this.buf.length * 2));
      newBuf.set(this.buf.subarray(0, this.pos));
      this.buf = newBuf;
    }
    this.buf.set(data, this.pos);
    this.pos += data.length;
  }

  getUint32(offset: number): number {
    return new DataView(this.buf.buffer, this.buf.byteOffset + offset, 4).getUint32(0, false);
  }

  slice(start: number, end: number): Uint8Array {
    return this.buf.slice(start, end);
  }

  consume(n: number) {
    const remaining = this.pos - n;
    if (remaining > 0) {
      this.buf.copyWithin(0, n, this.pos);
    }
    this.pos = remaining;
  }
}

export class BedrockService {
  config: Config;
  auth: Auth;
  converter: Converter;

  constructor(config: Config, auth: Auth, converter: Converter) {
    this.config = config;
    this.auth = auth;
    this.converter = converter;
  }

  async callForAnthropic(req: BedrockConverseRequest, stream: boolean, originalModel?: string): Promise<Response> {
    const responseModel = originalModel || req.modelId;
    const method = stream ? 'converse-stream' : 'converse';

    let url: string;
    const encodedModelId = encodeURIComponent(req.modelId);
    if (this.config.proxyEndpoint) {
      const baseUrl = this.config.proxyEndpoint.replace(/\/$/, "");
      url = `${baseUrl}/model/${encodedModelId}/${method}`;
    } else {
      url = `https://bedrock-runtime.${this.config.awsRegion}.amazonaws.com/model/${encodedModelId}/${method}`;
    }

    const body = JSON.stringify(req);
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    });

    console.log(`[bedrock] request model=${req.modelId} method=${method} size=${body.length}`);
    if (this.config.debugLog) console.log(`[bedrock] url=${url}`);

    const signedOptions = await this.auth.signRequest(url, {
      method: 'POST',
      headers,
      body,
    });

    const response = await shadowFetch(url, signedOptions);

    if (!response.ok) {
      const errText = await response.text();
      const err: any = new Error(`Bedrock API Error ${response.status}: ${errText}`);
      err.status = response.status;
      throw err;
    }

    if (stream) {
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        // Proxy returned JSON for stream request — simulate Anthropic SSE
        const data = await response.json();
        const anthropicResp = this.converter.bedrockToAnthropicResponse(data, responseModel);
        return this.simulateAnthropicStream(anthropicResp);
      }

      if (!response.body) {
        return new Response(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: 'Upstream returned empty stream body' }
        }), { status: 502, headers: { 'Content-Type': 'application/json' } });
      }

      const { readable, writable } = new TransformStream();
      this.processEventStreamAnthropic(response.body, writable, responseModel);
      return new Response(readable, {
        headers: { 'Content-Type': 'text/event-stream' }
      });
    } else {
      const data: any = await response.json();
      if (this.config.debugLog) console.log(`[bedrock] response type=json keys=${Object.keys(data).join(',')}`);
      const anthropicResp = this.converter.bedrockToAnthropicResponse(data, responseModel);
      return new Response(JSON.stringify(anthropicResp), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  async processEventStreamAnthropic(inputStream: ReadableStream | null, outputStream: WritableStream, modelId: string) {
    if (!inputStream) {
      await outputStream.close();
      return;
    }
    const streamStart = Date.now();
    let eventCount = 0;

    const reader = inputStream.getReader();
    const writer = outputStream.getWriter();
    const encoder = new TextEncoder();

    const buffer = new StreamBuffer();
    const msgId = `msg_${Date.now()}`;
    const startedBlocks = new Set<number>(); // Track which content block indices have been started
    let stashedFinalEvents: { event: string; data: any }[] = []; // Buffer message_delta/message_stop until metadata arrives

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          buffer.append(value as Uint8Array);

          while (buffer.length >= 12) {
            const totalLen = buffer.getUint32(0);
            if (buffer.length < totalLen) break;

            const messageData = buffer.slice(0, totalLen);
            buffer.consume(totalLen);

            const headerLen = new DataView(messageData.buffer, messageData.byteOffset + 4, 4).getUint32(0, false);
            const headersBlock = messageData.slice(12, 12 + headerLen);
            const payloadBlock = messageData.slice(12 + headerLen, totalLen - 4);

            const headers = this.parseEventStreamHeaders(headersBlock);

            if (headers[':message-type'] === 'event') {
              if (headers[':content-type'] === 'application/json') {
                const jsonText = new TextDecoder().decode(payloadBlock);
                const eventJson = JSON.parse(jsonText);
                const eventType = headers[':event-type'];
                eventCount++;
                if (this.config.debugLog) console.log(`[bedrock] event type=${eventType} size=${jsonText.length}`);
                const wrappedEvent: any = {};
                if (eventType) wrappedEvent[eventType] = eventJson;

                // Track started content blocks
                if (eventType === 'contentBlockStart') {
                  startedBlocks.add(eventJson.contentBlockIndex ?? 0);
                }

                // Auto-synthesize content_block_start only for text deltas if Bedrock skipped it.
                // Do not synthesize tool_use blocks here, because inventing an id/name breaks
                // correlation with the original Bedrock toolUseId.
                if (eventType === 'contentBlockDelta') {
                  const idx = eventJson.contentBlockIndex ?? 0;
                  const isToolUse = !!eventJson.delta?.toolUse;
                  if (!startedBlocks.has(idx) && !isToolUse) {
                    startedBlocks.add(idx);
                    let syntheticBlock: any = { type: 'text', text: '' };
                    if (eventJson.delta?.reasoningContent?.redactedContent !== undefined) {
                      syntheticBlock = { type: 'redacted_thinking', data: eventJson.delta.reasoningContent.redactedContent };
                    } else if (eventJson.delta?.reasoningContent) {
                      syntheticBlock = { type: 'thinking', thinking: '' };
                    }
                    await writer.write(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({
                      type: 'content_block_start', index: idx, content_block: syntheticBlock
                    })}\n\n`));
                  }
                }

                const sseEvents = this.converter.bedrockToAnthropicStreamEvents(wrappedEvent, modelId, msgId);
                for (const sse of sseEvents) {
                  if (sse.event === 'message_delta' || sse.event === 'message_stop') {
                    // Stash terminal events so trailing metadata can be merged
                    stashedFinalEvents.push(sse);
                  } else {
                    await writer.write(encoder.encode(`event: ${sse.event}\ndata: ${JSON.stringify(sse.data)}\n\n`));
                  }
                }

                // If we received a metadata event and have stashed final events, merge usage and flush
                if (eventType === 'metadata' && stashedFinalEvents.length > 0) {
                  const hasStop = stashedFinalEvents.some(e => e.event === 'message_stop');
                  // Merge metadata usage into the original message_delta (not any metadata-generated one)
                  for (const stashed of stashedFinalEvents) {
                    if (stashed.event === 'message_delta' && eventJson.usage) {
                      stashed.data.usage = {
                        input_tokens: eventJson.usage.inputTokens || stashed.data.usage?.input_tokens || 0,
                        output_tokens: eventJson.usage.outputTokens || stashed.data.usage?.output_tokens || 0,
                      };
                    }
                  }
                  // If message_stop is already stashed, drop any metadata-generated message_delta
                  // that was just added (it would appear after message_stop, violating protocol order)
                  if (hasStop) {
                    stashedFinalEvents = stashedFinalEvents.filter(e =>
                      !(e.event === 'message_delta' && e.data.delta && Object.keys(e.data.delta).length === 0)
                    );
                  }
                  for (const stashed of stashedFinalEvents) {
                    await writer.write(encoder.encode(`event: ${stashed.event}\ndata: ${JSON.stringify(stashed.data)}\n\n`));
                  }
                  stashedFinalEvents = [];
                }
              }
            } else if (headers[':message-type'] === 'exception') {
              const jsonText = new TextDecoder().decode(payloadBlock);
              console.error('Bedrock Stream Exception:', jsonText);
              throw new Error(`Bedrock Stream Exception: ${jsonText}`);
            }
          }
        }
      }
      // Flush any stashed final events that weren't followed by a metadata event
      for (const stashed of stashedFinalEvents) {
        await writer.write(encoder.encode(`event: ${stashed.event}\ndata: ${JSON.stringify(stashed.data)}\n\n`));
      }
      stashedFinalEvents = [];
    } catch (e) {
      console.error("Anthropic EventStream processing error", e);
      await writer.write(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: (e as Error).message } })}\n\n`));
    } finally {
      console.log(`[bedrock] anthropic_stream events=${eventCount} duration=${Date.now() - streamStart}ms`);
      await writer.close();
    }
  }

  simulateAnthropicStream(anthropicResp: any): Response {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    (async () => {
      try {
        // message_start
        const startMsg = { ...anthropicResp, content: [], stop_reason: null, usage: { input_tokens: anthropicResp.usage?.input_tokens || 0, output_tokens: 0 } };
        await writer.write(encoder.encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: startMsg })}\n\n`));

        // content blocks
        for (let i = 0; i < anthropicResp.content.length; i++) {
          const block = anthropicResp.content[i];
          if (block.type === 'text') {
            await writer.write(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: block.text } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: i })}\n\n`));
          } else if (block.type === 'thinking') {
            await writer.write(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '' } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: block.thinking } })}\n\n`));
            if (block.signature) {
              await writer.write(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: block.signature } })}\n\n`));
            }
            await writer.write(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: i })}\n\n`));
          } else if (block.type === 'redacted_thinking') {
            await writer.write(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'redacted_thinking', data: block.data } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: i })}\n\n`));
          } else if (block.type === 'tool_use') {
            await writer.write(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })}\n\n`));
            await writer.write(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: i })}\n\n`));
          }
        }

        // message_delta + message_stop
        await writer.write(encoder.encode(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: anthropicResp.stop_reason, stop_sequence: null }, usage: { output_tokens: anthropicResp.usage?.output_tokens || 0 } })}\n\n`));
        await writer.write(encoder.encode(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`));
      } catch (e) {
        console.error('simulateAnthropicStream error:', e);
        try {
          await writer.write(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: (e as Error).message } })}\n\n`));
        } catch { /* writer may already be broken */ }
      } finally {
        await writer.close().catch(() => {});
      }
    })();

    return new Response(readable, {
      headers: { 'Content-Type': 'text/event-stream' }
    });
  }

  async call(req: BedrockConverseRequest, stream: boolean): Promise<Response> {
    // Mod: For Proxy, user requested to use 'converse' even if streaming to see if it triggers stream or fallback
    // Original: const method = stream ? 'converse-stream' : 'converse';
    // New Logic: 
    const method = stream ? 'converse-stream' : 'converse';
    
    // ... (URL construction logic remains same for 'method') ...
    
    let url: string;
    const encodedModelId = encodeURIComponent(req.modelId);
    if (this.config.proxyEndpoint) {
        // Remove trailing slash if exists
        const baseUrl = this.config.proxyEndpoint.replace(/\/$/, "");
        url = `${baseUrl}/model/${encodedModelId}/${method}`;
    } else {
        url = `https://bedrock-runtime.${this.config.awsRegion}.amazonaws.com/model/${encodedModelId}/${method}`;
    }

    const body = JSON.stringify(req);
    const headers = new Headers({
        'Content-Type': 'application/json',
        'Accept': 'application/json', // or application/vnd.amazon.eventstream for stream?
    });

    // ... (Auth remains same) ...
     // Auth Sign
    console.log(`[bedrock] request model=${req.modelId} method=${method} size=${body.length}`);
    if (this.config.debugLog) console.log(`[bedrock] url=${url}`);

    const signedOptions = await this.auth.signRequest(url, {
        method: 'POST',
        headers: headers,
        body: body
    });

    // Use ShadowFetch
    const response = await shadowFetch(url, signedOptions);

    if (!response.ok) {
        // Try to read error body
        const errText = await response.text();
        const err: any = new Error(`Bedrock API Error ${response.status}: ${errText}`);
        err.status = response.status;
        throw err;
    }

    // Handle Streaming Repsonse (EventStream)
    if (stream) {
        // Check if response is actually JSON (fallback from proxy)
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            if (this.config.debugLog) console.log('[bedrock] proxy fallback: simulating stream from JSON');
            const data: any = await response.json();
            const openaiResp = this.converter.bedrockToOpenaiResponse(data, req.modelId);
            return this.simulateStreamResponse(openaiResp);
        }

        // Return a ReadableStream that yields parsed OpenAI Chunks
        
        const { readable, writable } = new TransformStream();
        this.processEventStream(response.body, writable, req.modelId);
        
        return new Response(readable, {
            headers: { 'Content-Type': 'text/event-stream' }
        });
    } else {
        // Handle JSON Response
        const data: any = await response.json();
        if (this.config.debugLog) console.log(`[bedrock] response type=json keys=${Object.keys(data).join(',')}`);

        // Convert Bedrock Response to OpenAI Response
        const openaiResp = this.converter.bedrockToOpenaiResponse(data, req.modelId);
        return new Response(JSON.stringify(openaiResp), {
            headers: { 'Content-Type': 'application/json' }
        });
    }
  }
  
  async processEventStream(inputStream: ReadableStream | null, outputStream: WritableStream, modelId: string) {
      if (!inputStream) {
          console.warn('[bedrock] processEventStream: null input stream');
          return;
      }
      const streamStart = Date.now();
      let eventCount = 0;

      const reader = inputStream.getReader();
      const writer = outputStream.getWriter();
      const encoder = new TextEncoder();

      const buffer = new StreamBuffer();
      const id = `chatcmpl-${Date.now()}`;

      try {
          while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                  const chunk = value as any;
                  buffer.append(chunk as Uint8Array);

                  // Try to parse EventStream messages from buffer
                  while (buffer.length >= 12) { // Min prelude size
                      const totalLen = buffer.getUint32(0);
                      if (buffer.length < totalLen) break; // Wait for more data

                      const messageData = buffer.slice(0, totalLen);
                      buffer.consume(totalLen);
                      
                      const headerLen = new DataView(messageData.buffer, messageData.byteOffset + 4, 4).getUint32(0, false);
                      // const preludeCrc = ...
                      
                      const headersBlock = messageData.slice(12, 12 + headerLen);
                      const payloadBlock = messageData.slice(12 + headerLen, totalLen - 4); // Exclude Message CRC
                      
                      const headers = this.parseEventStreamHeaders(headersBlock);

                      if (headers[':message-type'] === 'event') {
                           if (headers[':content-type'] === 'application/json') {
                               const jsonText = new TextDecoder().decode(payloadBlock);
                               const eventJson = JSON.parse(jsonText);
                               const eventType = headers[':event-type'];
                               eventCount++;
                               if (this.config.debugLog) console.log(`[bedrock] event type=${eventType} size=${jsonText.length}`);
                               const wrappedEvent: any = {};
                               if (eventType) {
                                   wrappedEvent[eventType] = eventJson;
                               }
                               const chunk = this.converter.bedrockToOpenaiChunk(wrappedEvent, modelId, id);
                               if (chunk) {
                                   await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                               }
                           }
                      } else if (headers[':message-type'] === 'exception') {
                          const jsonText = new TextDecoder().decode(payloadBlock);
                          console.error('[bedrock] stream_exception:', jsonText);
                          throw new Error(`Bedrock Stream Exception: ${jsonText}`);
                      }
                  }
              }
          }
          await writer.write(encoder.encode("data: [DONE]\n\n"));
      } catch (e) {
          console.error("EventStream processing error", e);
          const errChunk = {
              id,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: modelId,
              choices: [{ index: 0, delta: { content: ` Error: ${(e as Error).message}` }, finish_reason: 'error' }]
          };
          await writer.write(encoder.encode(`data: ${JSON.stringify(errChunk)}\n\n`));
      } finally {
          console.log(`[bedrock] openai_stream events=${eventCount} duration=${Date.now() - streamStart}ms`);
          await writer.close();
      }
  }
  
  parseEventStreamHeaders(buffer: Uint8Array): Record<string, string> {
      let offset = 0;
      const headers: Record<string, string> = {};
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      
      while (offset < buffer.length) {
          const nameLen = view.getUint8(offset);
          offset++;
          const name = new TextDecoder().decode(buffer.slice(offset, offset + nameLen));
          offset += nameLen;
          
          const type = view.getUint8(offset);
          offset++;
          
          if (type === 7) { // String
               const valLen = view.getUint16(offset, false);
               offset += 2;
               const val = new TextDecoder().decode(buffer.slice(offset, offset + valLen));
               offset += valLen;
               headers[name] = val;
          } else {
               // Skip other types (binary, etc for now)
               // Implementation for comprehensive parser is larger, but Bedrock usually sends strings for content-type
               // Just break loop if unknown to avoid infinite loop
               break; 
          }
      }
      return headers;
  }

  simulateStreamResponse(json: any): Response {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    
    (async () => {
        // First chunk with role?
        const id = json.id || `chatcmpl-${Date.now()}`;
        const model = json.model;
        
        // Chunk 1: Role
        const roleChunk = {
            id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
        };
        await writer.write(encoder.encode(`data: ${JSON.stringify(roleChunk)}\n\n`));
        
        // Chunk 2: Content
        const content = json.choices?.[0]?.message?.content || '';
        if (content) {
            const contentChunk = {
                id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model,
                choices: [{ index: 0, delta: { content }, finish_reason: null }]
            };
            await writer.write(encoder.encode(`data: ${JSON.stringify(contentChunk)}\n\n`));
        }
        
        // Chunk 3: Finish
        const finishChunk = {
             id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model,
             choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        };
        await writer.write(encoder.encode(`data: ${JSON.stringify(finishChunk)}\n\n`));
        await writer.write(encoder.encode('data: [DONE]\n\n'));
        await writer.close();
    })();

    return new Response(readable, {
        headers: { 'Content-Type': 'text/event-stream' }
    });
  }

  async listModels(): Promise<any> {
      let url: string;
      if (this.config.proxyEndpoint) {
          const baseUrl = this.config.proxyEndpoint.replace(/\/$/, "");
          // Try to use Bedrock's ListFoundationModels endpoint structure
          url = `${baseUrl}/foundation-models`;
      } else {
          url = `https://bedrock.${this.config.awsRegion}.amazonaws.com/foundation-models`;
      }

      if (this.config.debugLog) console.log(`[bedrock] listModels url=${url}`);

      const headers = new Headers({
          'Content-Type': 'application/json',
      });

      const signedOptions = await this.auth.signRequest(url, {
          method: 'GET',
          headers: headers,
      }, 'bedrock'); // Service name 'bedrock' for control plane (vs bedrock-runtime)

      const response = await shadowFetch(url, signedOptions);

      if (!response.ok) {
          const errText = await response.text();
          throw new Error(`Bedrock ListModels Error ${response.status}: ${errText}`);
      }

      const data: any = await response.json();
      if (this.config.debugLog) console.log(`[bedrock] listModels count=${data.modelSummaries?.length ?? '?'}`);
      return data;
  }

}
