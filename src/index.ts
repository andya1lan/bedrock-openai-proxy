import { Env, OpenAIRequest, AnthropicRequest } from './types';
import { Config } from './config';
import { Auth } from './auth';
import { Converter } from './converter';
import { BedrockService } from './bedrock';
import { StreamOptimizer } from './optimizer';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Handle Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
      });
    }

    if (url.pathname === '/v1/chat/completions' && request.method === 'POST') {
      // Security Check
      if (env.API_KEY) {
        const authHeader = request.headers.get('Authorization');
        const expectedAuth = `Bearer ${env.API_KEY}`;
        if (!authHeader || authHeader !== expectedAuth) {
            return new Response(JSON.stringify({ error: { message: 'Invalid API Key', type: 'authentication_error' } }), {
                status: 401,
                headers: { 
                  'Content-Type': 'application/json',
                  'Access-Control-Allow-Origin': '*'
                }
            });
        }
      }

      try {
        const config = new Config(env);
        const auth = new Auth(config); // Pass config, Auth will handle Logic internally
        const converter = new Converter(config);
        const bedrock = new BedrockService(config, auth, converter);
        const optimizer = new StreamOptimizer(config);

        const body: OpenAIRequest = await request.json();
        console.log(`[worker] /v1/chat/completions model=${body.model} stream=${body.stream}`);

        // Determine Streaming Mode
        const clientStream = body.stream === true;
        const upstreamStream = clientStream && config.enableStreaming;
        
        // Convert Request
        const bedrockReq = await converter.openaiToBedrockRequest(body);
        
        // Call Bedrock
        let response = await bedrock.call(bedrockReq, upstreamStream);
        
        // Handle Response
        if (clientStream) {
            // If Client wants stream
            if (upstreamStream) {
                // Upstream is streaming (SSE from BedrockService because we parsed EventStream)
                // Optimize it
                response = optimizer.transform(response);
            } else {
                // Upstream is NOT streaming (JSON) but Client wants Stream
                // We need to fake it
                const json = await response.json();
                response = simulateStream(json);
            }
            
            // Allow CORS
            response.headers.set('Access-Control-Allow-Origin', '*');
            response.headers.set('Content-Type', 'text/event-stream');
            return response;
        } else {
            // Non-stream
            response.headers.set('Access-Control-Allow-Origin', '*');
            return response;
        }

      } catch (e) {
        console.error('Worker Error:', e);
        return new Response(JSON.stringify({ error: { message: (e as Error).message, type: 'server_error' } }), {
          status: 500,
          headers: { 
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*'
          }
        });
      }
    }

    if (url.pathname === '/v1/models' && request.method === 'GET') {
        const config = new Config(env);
        // Security Check
        if (env.API_KEY) {
            const authHeader = request.headers.get('Authorization');
            const expectedAuth = `Bearer ${env.API_KEY}`;
            if (!authHeader || authHeader !== expectedAuth) {
                return new Response(JSON.stringify({ error: { message: 'Invalid API Key', type: 'authentication_error' } }), {
                    status: 401,
                    headers: { 'Content-Type': 'application/json' }
                });
            }
        }

        try {
            const auth = new Auth(config);
            const converter = new Converter(config);
            const bedrock = new BedrockService(config, auth, converter);

            const bedrockData = await bedrock.listModels();
            const openaiData = converter.bedrockToOpenaiModelList(bedrockData);

            return new Response(JSON.stringify(openaiData), {
                headers: { 
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        } catch (e) {
            console.error('ListModels Error:', e);
             return new Response(JSON.stringify({ error: { message: (e as Error).message, type: 'server_error' } }), {
                status: 500,
                headers: { 
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*'
                }
            });
        }
    }

    // Anthropic Messages API endpoint
    if (url.pathname === '/v1/messages' && request.method === 'POST') {
      // Security Check
      if (env.API_KEY) {
        const xApiKey = request.headers.get('x-api-key');
        const authHeader = request.headers.get('Authorization');
        const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
        if (xApiKey !== env.API_KEY && bearerToken !== env.API_KEY) {
          return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid API Key' } }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
          });
        }
      }

      try {
        const config = new Config(env);
        const auth = new Auth(config);
        const converter = new Converter(config);
        const bedrock = new BedrockService(config, auth, converter);
        const optimizer = new StreamOptimizer(config);

        const body: AnthropicRequest = await request.json();
        console.log(`[worker] /v1/messages model=${body.model} stream=${body.stream}`);
        const clientStream = body.stream === true;
        const upstreamStream = clientStream && config.enableStreaming;

        // Convert Anthropic request → Bedrock Converse
        const bedrockReq = converter.anthropicToBedrockRequest(body);

        // Call Bedrock with Anthropic-format output
        let response = await bedrock.callForAnthropic(bedrockReq, upstreamStream, body.model);

        if (clientStream) {
          if (!upstreamStream) {
            // Client wants stream but upstream isn't streaming — simulate
            // callForAnthropic already returns Anthropic-format JSON, pass directly
            const anthropicResp = await response.json();
            response = bedrock.simulateAnthropicStream(anthropicResp);
          }
          // Apply stream optimizer (typewriter effect)
          response = optimizer.transformAnthropic(response);
          response.headers.set('Access-Control-Allow-Origin', '*');
          response.headers.set('Content-Type', 'text/event-stream');
          return response;
        }

        response.headers.set('Access-Control-Allow-Origin', '*');
        return response;

      } catch (e: any) {
        console.error('Worker Error (Anthropic):', e);
        const msg = e.message || String(e);
        const explicitStatus = e.status || e.statusCode || 0;
        const isValidation = explicitStatus === 400
          || msg.includes('is required') || msg.includes('must be')
          || e instanceof SyntaxError
          || msg.includes('Unsupported image source')
          || msg.includes('Unsupported block types');
        const status = isValidation ? 400 : (explicitStatus || 500);
        return new Response(JSON.stringify({
          type: 'error',
          error: { type: isValidation ? 'invalid_request_error' : 'api_error', message: msg }
        }), {
          status,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
    }

    return new Response('Not Found', { status: 404 });
  },
};

function simulateStream(json: any): Response {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    
    (async () => {
        // First chunk with role?
        const id = json.id || `chatcmpl-${Date.now()}`;
        const model = json.model;
        
        // Chunk 1: Role (Optional, OpenAI usually sends role in first delta)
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
