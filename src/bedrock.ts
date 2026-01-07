import { Config } from './config';
import { Auth } from './auth';
import { shadowFetch } from './fetch';
import { BedrockConverseRequest } from './types';
import { Converter } from './converter';

export class BedrockService {
  config: Config;
  auth: Auth;
  converter: Converter;

  constructor(config: Config, auth: Auth, converter: Converter) {
    this.config = config;
    this.auth = auth;
    this.converter = converter;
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
    if (this.config.debugLog) {
        console.log(`[BedrockService] Calling URL: ${url}`);
        console.log(`[BedrockService] Request Body: ${body}`);
    }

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
        throw new Error(`Bedrock API Error ${response.status}: ${errText}`);
    }

    // Handle Streaming Repsonse (EventStream)
    if (stream) {
        // Check if response is actually JSON (fallback from proxy)
        const contentType = response.headers.get('content-type') || '';
        if (this.config.debugLog) console.log(`[BedrockService] Response Content-Type: ${contentType}`);

        if (contentType.includes('application/json')) {
            if (this.config.debugLog) console.log('[BedrockService] Proxy returned JSON for stream request. Simulating stream.');
            const data = await response.json();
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
        const data = await response.json();
        if (this.config.debugLog) console.log('[BedrockService] Response JSON:', JSON.stringify(data, null, 2));

        // Convert Bedrock Response to OpenAI Response
        const openaiResp = this.converter.bedrockToOpenaiResponse(data, req.modelId);
        return new Response(JSON.stringify(openaiResp), {
            headers: { 'Content-Type': 'application/json' }
        });
    }
  }
  
  async processEventStream(inputStream: ReadableStream | null, outputStream: WritableStream, modelId: string) {
      if (!inputStream) {
          if (this.config.debugLog) console.log('[BedrockService] processEventStream: inputStream is null');
          return;
      }
      if (this.config.debugLog) console.log('[BedrockService] Starting to process EventStream');

      const reader = inputStream.getReader();
      const writer = outputStream.getWriter();
      const encoder = new TextEncoder();
      
      let buffer: any = new Uint8Array(0);
      const id = `chatcmpl-${Date.now()}`;

      try {
          while (true) {
              const { done, value } = await reader.read();
              if (done) {
                  if (this.config.debugLog) console.log('[BedrockService] Stream read done');
                  break;
              }
              if (value) {
                  const chunk = value as any;
                  if (this.config.debugLog) {
                     console.log(`[BedrockService] Received chunk size: ${chunk.length}`);
                     // Optional: print hex of first few bytes to check if it looks like EventStream
                     // Prelude: 4 bytes TotalLen, 4 bytes HeaderLen.
                     if (chunk.length >= 8) {
                        const view = new DataView(chunk.buffer, chunk.byteOffset, 8);
                        const totalLen = view.getUint32(0, false);
                        const headerLen = view.getUint32(4, false);
                        console.log(`[BedrockService] Chunk Preview - TotalLen: ${totalLen}, HeaderLen: ${headerLen}`);
                     }
                  }
                  buffer = this.concat(buffer, chunk);
                  
                  // Try to parse EventStream messages from buffer
                  while (buffer.length >= 12) { // Min prelude size
                      const totalLen = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, false);
                      if (buffer.length < totalLen) break; // Wait for more data
                      
                      const messageData = buffer.slice(0, totalLen);
                      buffer = buffer.slice(totalLen);
                      
                      const headerLen = new DataView(messageData.buffer, messageData.byteOffset + 4, 4).getUint32(0, false);
                      // const preludeCrc = ...
                      
                      const headersBlock = messageData.slice(12, 12 + headerLen);
                      const payloadBlock = messageData.slice(12 + headerLen, totalLen - 4); // Exclude Message CRC
                      
                      // Parse Headers to find 'content-type'
                      const headers = this.parseEventStreamHeaders(headersBlock);
                      if (this.config.debugLog) console.log(`[BedrockService] Parsed Headers:`, JSON.stringify(headers));
                      
                      if (headers[':message-type'] === 'event') {
                           if (headers[':content-type'] === 'application/json') {
                               const jsonText = new TextDecoder().decode(payloadBlock);
                               if (this.config.debugLog) console.log(`[BedrockService] Event JSON: ${jsonText}`);
                               
                               const eventJson = JSON.parse(jsonText);
                               
                               // Fix: Converter expects { messageStart: ... } but we only have payload.
                               // Wrap it using the event-type header.
                               const eventType = headers[':event-type'];
                               const wrappedEvent: any = {};
                               if (eventType) {
                                   wrappedEvent[eventType] = eventJson;
                               }
                               
                               // Convert to OpenAI Chunk
                               const chunk = this.converter.bedrockToOpenaiChunk(wrappedEvent, modelId, id);
                               if (chunk) {
                                   if (this.config.debugLog) console.log(`[BedrockService] Converted Chunk:`, JSON.stringify(chunk));
                                   await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
                               } else {
                                   if (this.config.debugLog) console.log(`[BedrockService] Converter returned null for event: ${eventType}`);
                               }
                           } else {
                               if (this.config.debugLog) console.log(`[BedrockService] Skipping non-json content-type: ${headers[':content-type']}`);
                           }
                      } else {
                          if (this.config.debugLog) console.log(`[BedrockService] Skipping non-event message-type: ${headers[':message-type']}`);
                          if (headers[':message-type'] === 'exception') {
                               const jsonText = new TextDecoder().decode(payloadBlock);
                               console.error('Bedrock Stream Exception:', jsonText);
                               throw new Error(`Bedrock Stream Exception: ${jsonText}`);
                          }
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
          await writer.close();
      }
  }
  
  concat(a: Uint8Array, b: Uint8Array): Uint8Array {
      const res = new Uint8Array(a.length + b.length);
      res.set(a as any);
      res.set(b as any, a.length);
      return res;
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

      if (this.config.debugLog) {
          console.log(`[BedrockService] Listing Models from URL: ${url}`);
      }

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

      const data = await response.json();
      if (this.config.debugLog) {
          console.log(`[BedrockService] listModels response:`, JSON.stringify(data, null, 2));
      }
      return data;
  }

}
