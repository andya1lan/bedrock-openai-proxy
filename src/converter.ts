import { OpenAIRequest, BedrockConverseRequest, OpenAIMessage } from './types';
import { Config } from './config';

export class Converter {
  config: Config;

  constructor(config: Config) {
    this.config = config;
  }

  async openaiToBedrockRequest(req: OpenAIRequest): Promise<BedrockConverseRequest> {
    if (this.config.debugLog) console.log('[Converter] Incoming OpenAI Request:', JSON.stringify(req, null, 2));
    const modelId = this.config.mapModel(req.model);
    const system: any[] = [];
    const messages: any[] = [];
    
    // Process messages
    let currentRole: string | null = null;
    let currentContent: any[] = [];

    for (const msg of req.messages) {
      if (msg.role === 'system') {
        system.push({ text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
        continue;
      }

      // Handle Role Merging (Bedrock requires alternating User/Assistant or User/Assistant/User...)
      // But actually, Bedrock just requires that it starts with User (usually) and alternates? 
      // Actually Converse API allows system -> user -> assistant -> user...
      // It DOES NOT allow User -> User.
      // So we merge consecutive messages of same role.
      
      const role = msg.role === 'assistant' ? 'assistant' : 'user'; // Treat tool/function as user logic later or handle specifically?
      // OpenAI handles Tool results as 'tool' role. Bedrock treats tool results as a content block in 'user' message usually?
      // Wait, Bedrock Converse has specific structure for ToolResult.
      
      if (role !== currentRole && currentRole !== null) {
        messages.push({ role: currentRole, content: currentContent });
        currentContent = [];
      }
      currentRole = role;

      const contentBlocks = await this.parseContent(msg);
      currentContent.push(...contentBlocks);
    }

    if (currentRole && currentContent.length > 0) {
      messages.push({ role: currentRole, content: currentContent });
    }

    // Inference Config
    const inferenceConfig: any = {};
    if (req.max_tokens) inferenceConfig.maxTokens = req.max_tokens;
    if (req.temperature) inferenceConfig.temperature = req.temperature;
    if (req.top_p) inferenceConfig.topP = req.top_p;
    if (req.stop) inferenceConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
    
    // Tool Config
    let toolConfig: any = undefined;
    if (req.tools) {
        toolConfig = {
            tools: req.tools.map((t: any) => this.convertTool(t))
        };
        // TODO: Handle tool_choice
    }

    return {
      modelId,
      messages,
      system: system.length > 0 ? system : undefined,
      inferenceConfig,
      toolConfig
    };
  }

  async parseContent(msg: OpenAIMessage): Promise<any[]> {
    const blocks: any[] = [];
    
    if (msg.role === 'tool') {
        // Tool Result
        blocks.push({
            toolResult: {
                toolUseId: msg.tool_call_id,
                content: [{ text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) }],
                status: 'success' // Assume success
            }
        });
        return blocks;
    }

    if (typeof msg.content === 'string') {
      if (msg.content) blocks.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          blocks.push({ text: part.text });
        } else if (part.type === 'image_url') {
          const imageBlock = await this.convertImage(part.image_url);
          blocks.push({ image: imageBlock });
        }
      }
    }
    
    // Handle Tool Calls (Assistant only)
    if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
            blocks.push({
                toolUse: {
                    toolUseId: tc.id,
                    name: tc.function.name,
                    input: JSON.parse(tc.function.arguments)
                }
            });
        }
    }

    return blocks;
  }

  async convertImage(imageUrlObj: any): Promise<any> {
    const url = imageUrlObj.url;
    let format = 'jpeg'; // Default
    let sourceBytes: Uint8Array;

    if (url.startsWith('data:')) {
      // Data URL: data:image/png;base64,....
      const match = url.match(/^data:image\/(\w+);base64,(.+)$/);
      if (match) {
        format = match[1];
        const base64Data = match[2];
        sourceBytes = Uint8Array.from(atob(base64Data), c => c.charCodeAt(0));
      } else {
          throw new Error('Invalid data URL format');
      }
    } else {
      // Remote URL
       try {
           const resp = await fetch(url);
           if (!resp.ok) throw new Error(`Failed to fetch image: ${resp.statusText}`);
           const blob = await resp.blob();
           const buf = await blob.arrayBuffer();
           sourceBytes = new Uint8Array(buf);
           
           // Try to infer format from content-type or extension
           const contentType = resp.headers.get('content-type');
           if (contentType) {
               const subtype = contentType.split('/')[1];
               if (subtype) format = subtype;
           }
       } catch (e) {
           console.error('Image fetch failed', e);
           throw e;
       }
    }
    
    // Map png/jpeg/gif/webp to Bedrock supported types
    const supported = ['png', 'jpeg', 'gif', 'webp'];
    if (!supported.includes(format)) {
        if (format === 'jpg') format = 'jpeg';
    }

    // Convert Uint8Array to Base64 String
    let binary = '';
    const len = sourceBytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(sourceBytes[i]);
    }
    const base64String = btoa(binary);

    return {
      format,
      source: {
        bytes: base64String 
      }
    };
  }
  
  convertTool(openaiTool: any): any {
      return {
          toolSpec: {
              name: openaiTool.function.name,
              description: openaiTool.function.description,
              inputSchema: {
                  json: openaiTool.function.parameters
              }
          }
      };
  }

  bedrockToOpenaiChunk(event: any, model: string, id: string): any {
      // Event Types: messageStart, contentBlockStart, contentBlockDelta, contentBlockStop, messageStop, metadata
      
      const chunk: any = {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: []
      };

      if (event.messageStart) {
          chunk.choices.push({
              index: 0,
              delta: { role: event.messageStart.role },
              logprobs: null,
              finish_reason: null
          });
          return chunk;
      }

      if (event.contentBlockStart) {
          // Tool Use Start
          if (event.contentBlockStart.start?.toolUse) {
              const toolUse = event.contentBlockStart.start.toolUse;
              chunk.choices.push({
                  index: 0,
                  delta: {
                      tool_calls: [{
                          index: event.contentBlockStart.contentBlockIndex,
                          id: toolUse.toolUseId,
                          type: 'function',
                          function: {
                              name: toolUse.name,
                              arguments: ''
                          }
                      }]
                  },
                  logprobs: null,
                  finish_reason: null
              });
              return chunk;
          }
      }

      if (event.contentBlockDelta) {
          const delta = event.contentBlockDelta.delta;
          if (delta?.text) {
              chunk.choices.push({
                  index: 0,
                  delta: { content: delta.text },
                  logprobs: null,
                  finish_reason: null
              });
              return chunk;
          }
          if (delta?.toolUse) {
              chunk.choices.push({
                  index: 0,
                  delta: {
                      tool_calls: [{
                          index: event.contentBlockDelta.contentBlockIndex,
                          function: {
                              arguments: delta.toolUse.input
                          }
                      }]
                  },
                  logprobs: null,
                  finish_reason: null
              });
              return chunk;
          }
      }

      if (event.messageStop) {
          chunk.choices.push({
              index: 0,
              delta: {},
              logprobs: null,
              finish_reason: event.messageStop.stopReason || 'stop'
          });
          return chunk;
      }


      return null;
  }

  bedrockToOpenaiResponse(data: any, model: string): any {
    if (this.config.debugLog) console.log('[Converter] Bedrock Raw Response:', JSON.stringify(data, null, 2));
    const id = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    
    let content: string | null = null;
    let toolCalls: any[] | undefined = undefined;

    if (data.output?.message?.content) {
        // Bedrock content is array of blocks
        const blocks = data.output.message.content;
        
        // Extract Text
        const textBlocks = blocks.filter((b: any) => b.text).map((b: any) => b.text);
        if (textBlocks.length > 0) content = textBlocks.join('\n');
        
        // Extract Tool Use
        const toolUseBlocks = blocks.filter((b: any) => b.toolUse);
        if (toolUseBlocks.length > 0) {
            toolCalls = toolUseBlocks.map((b: any) => ({
                id: b.toolUse.toolUseId,
                type: 'function',
                function: {
                    name: b.toolUse.name,
                    arguments: JSON.stringify(b.toolUse.input)
                }
            }));
        }
    }

    const usage = data.usage ? {
        prompt_tokens: data.usage.inputTokens || 0,
        completion_tokens: data.usage.outputTokens || 0,
        total_tokens: (data.usage.inputTokens || 0) + (data.usage.outputTokens || 0)
    } : undefined;

    const stopReasonMap: Record<string, string> = {
        'end_turn': 'stop',
        'tool_use': 'tool_calls',
        'max_tokens': 'length',
        'stop_sequence': 'stop',
        'content_filtered': 'content_filter'
    };

    return {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{
            index: 0,
            message: {
                role: 'assistant',
                content,
                tool_calls: toolCalls
            },
            finish_reason: stopReasonMap[data.stopReason] || data.stopReason || 'stop'
        }],
        usage
    };
  }
  bedrockToOpenaiModelList(bedrockData: any): any {
    const models = [];
    if (bedrockData.modelSummaries) {
        for (const m of bedrockData.modelSummaries) {
            models.push({
                id: m.modelId,
                object: "model",
                created: Math.floor(Date.now() / 1000),
                owned_by: m.providerName || "aws-bedrock",
                permission: [],
                root: m.modelId,
                parent: null
            });
        }
    }
    return {
        object: "list",
        data: models
    };
  }
}
