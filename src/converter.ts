import { OpenAIRequest, BedrockConverseRequest, OpenAIMessage, AnthropicRequest, AnthropicMessage, AnthropicContentBlock } from './types';
import { Config } from './config';

// Bedrock Converse API enforces toolSpec.name ≤ 64 chars at the gateway.
// MCP tool names from clients can exceed this. Encode deterministically so
// the same original name maps to the same encoded name across toolConfig,
// history tool_use blocks, and multi-turn requests (each request constructs
// a fresh Converter, so the reverse map is request-scoped — by design).
class ToolNameMapper {
  private orig2enc = new Map<string, string>();
  private enc2orig = new Map<string, string>();

  encode(name: string): string {
    if (name.length <= 64) {
      this.enc2orig.set(name, name);
      return name;
    }
    const cached = this.orig2enc.get(name);
    if (cached) return cached;
    const prefix = name.slice(0, 55).replace(/[^a-zA-Z0-9_-]/g, '_');
    const hash = fnv1a32hex(name);
    const encoded = `${prefix}_${hash}`;
    this.orig2enc.set(name, encoded);
    this.enc2orig.set(encoded, name);
    return encoded;
  }

  decode(name: string): string {
    return this.enc2orig.get(name) ?? name;
  }
}

function fnv1a32hex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export class Converter {
  config: Config;
  private toolNameMapper = new ToolNameMapper();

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
                    name: this.toolNameMapper.encode(tc.function.name),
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
              name: this.toolNameMapper.encode(openaiTool.function.name),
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
                              name: this.toolNameMapper.decode(toolUse.name),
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
                    name: this.toolNameMapper.decode(b.toolUse.name),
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
  // ==================== Anthropic Messages API ↔ Bedrock Converse ====================

  anthropicToBedrockRequest(req: AnthropicRequest): BedrockConverseRequest {
    if (this.config.debugLog) console.log('[Converter] Incoming Anthropic Request:', JSON.stringify(req, null, 2));

    // Validate required fields
    if (!req.model || (typeof req.model === 'string' && req.model.trim() === '')) {
      throw new Error('model is required');
    }
    if (!Array.isArray(req.messages) || req.messages.length === 0) {
      throw new Error('messages is required and must be a non-empty array');
    }
    if (!req.max_tokens || req.max_tokens <= 0) {
      throw new Error('max_tokens is required and must be greater than 0');
    }

    const modelId = this.config.mapModel(req.model);

    // System
    let system: any[] | undefined;
    if (req.system) {
      if (typeof req.system === 'string') {
        system = [{ text: req.system }];
      } else {
        system = req.system.map(s => ({ text: s.text }));
      }
    }

    // Messages
    const messages: any[] = [];
    for (const msg of req.messages) {
      const role = msg.role;
      const contentBlocks = this.anthropicContentToBedrockBlocks(msg.content);
      // Bedrock requires alternating roles; merge consecutive same-role messages
      if (messages.length > 0 && messages[messages.length - 1].role === role) {
        messages[messages.length - 1].content.push(...contentBlocks);
      } else {
        messages.push({ role, content: contentBlocks });
      }
    }

    // Inference Config
    const inferenceConfig: any = {};
    if (req.max_tokens) inferenceConfig.maxTokens = req.max_tokens;
    if (req.temperature !== undefined) inferenceConfig.temperature = req.temperature;
    if (req.top_p !== undefined) inferenceConfig.topP = req.top_p;
    if (req.stop_sequences) inferenceConfig.stopSequences = req.stop_sequences;

    // Tool Config
    let toolConfig: any = undefined;
    if (req.tools && req.tools.length > 0) {
      toolConfig = {
        tools: req.tools.map(t => ({
          toolSpec: {
            name: this.toolNameMapper.encode(t.name),
            description: t.description,
            inputSchema: { json: t.input_schema }
          }
        }))
      };
      if (req.tool_choice) {
        if (req.tool_choice.type === 'none') {
          // "none": remove toolConfig entirely so tools are not available
          toolConfig = undefined;
        } else if (req.tool_choice.type === 'auto') {
          toolConfig.toolChoice = { auto: {} };
        } else if (req.tool_choice.type === 'any') {
          toolConfig.toolChoice = { any: {} };
        } else if (req.tool_choice.type === 'tool') {
          toolConfig.toolChoice = { tool: { name: this.toolNameMapper.encode(req.tool_choice.name) } };
        }
      }
    }

    // Additional fields (top_k)
    let additionalModelRequestFields: any = undefined;
    if (req.top_k !== undefined) {
      additionalModelRequestFields = { ...additionalModelRequestFields, top_k: req.top_k };
    }
    if (req.thinking !== undefined) {
      additionalModelRequestFields = { ...additionalModelRequestFields, thinking: req.thinking };
    }

    return {
      modelId,
      messages,
      system,
      inferenceConfig: Object.keys(inferenceConfig).length > 0 ? inferenceConfig : undefined,
      toolConfig,
      additionalModelRequestFields,
    };
  }

  anthropicContentToBedrockBlocks(content: string | AnthropicContentBlock[]): any[] {
    if (typeof content === 'string') {
      return content ? [{ text: content }] : [];
    }
    const blocks: any[] = [];
    for (const part of content) {
      switch (part.type) {
        case 'text':
          blocks.push({ text: part.text });
          break;
        case 'thinking': {
          const reasoningText: any = { text: part.thinking };
          if (part.signature) reasoningText.signature = part.signature;
          blocks.push({ reasoningContent: { reasoningText } });
          break;
        }
        case 'redacted_thinking':
          blocks.push({ reasoningContent: { redactedContent: part.data } });
          break;
        case 'image':
          if (part.source.type !== 'base64') {
            throw new Error(`Unsupported image source type "${part.source.type}": only "base64" is supported`);
          }
          blocks.push({
            image: {
              format: part.source.media_type.split('/')[1] || 'jpeg',
              source: { bytes: part.source.data }
            }
          });
          break;
        case 'tool_use':
          blocks.push({
            toolUse: {
              toolUseId: part.id,
              name: this.toolNameMapper.encode(part.name),
              input: part.input
            }
          });
          break;
        case 'tool_result':
          blocks.push({
            toolResult: {
              toolUseId: part.tool_use_id,
              content: this.anthropicToolResultContent(part.content),
              status: part.is_error ? 'error' : 'success'
            }
          });
          break;
        default:
          throw new Error(`Unsupported content block type "${(part as any).type}" in message content`);
      }
    }
    return blocks;
  }

  anthropicToolResultContent(content?: string | AnthropicContentBlock[]): any[] {
    if (!content) return [{ text: '' }];
    if (typeof content === 'string') return [{ text: content }];
    const unsupportedTypes = content.filter(b => b.type !== 'text').map(b => b.type);
    if (unsupportedTypes.length > 0) {
      throw new Error(`Unsupported block types in tool_result content: ${unsupportedTypes.join(', ')}. Only "text" blocks are supported.`);
    }
    return content.map(b => ({ text: (b as any).text }));
  }

  bedrockToAnthropicResponse(data: any, model: string): any {
    if (this.config.debugLog) console.log('[Converter] Bedrock→Anthropic Response:', JSON.stringify(data, null, 2));
    const id = `msg_${Date.now()}`;

    const content: any[] = [];
    if (data.output?.message?.content) {
      for (const block of data.output.message.content) {
        if (block.text) {
          content.push({ type: 'text', text: block.text });
        } else if (block.reasoningContent) {
          const reasoning = block.reasoningContent;
          if (reasoning.reasoningText) {
            content.push({
              type: 'thinking',
              thinking: reasoning.reasoningText.text || '',
              ...(reasoning.reasoningText.signature ? { signature: reasoning.reasoningText.signature } : {})
            });
          } else if (reasoning.redactedContent !== undefined) {
            content.push({ type: 'redacted_thinking', data: reasoning.redactedContent });
          }
        } else if (block.toolUse) {
          content.push({
            type: 'tool_use',
            id: block.toolUse.toolUseId,
            name: this.toolNameMapper.decode(block.toolUse.name),
            input: block.toolUse.input
          });
        }
      }
    }

    const stopReasonMap: Record<string, string> = {
      'end_turn': 'end_turn',
      'tool_use': 'tool_use',
      'max_tokens': 'max_tokens',
      'stop_sequence': 'stop_sequence',
      'content_filtered': 'end_turn',
    };

    return {
      id,
      type: 'message',
      role: 'assistant',
      content,
      model,
      stop_reason: stopReasonMap[data.stopReason] || data.stopReason || 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: data.usage?.inputTokens || 0,
        output_tokens: data.usage?.outputTokens || 0,
      }
    };
  }

  /**
   * Convert a Bedrock EventStream event to Anthropic SSE events.
   * Returns an array of {event, data} objects to write as SSE lines.
   */
  bedrockToAnthropicStreamEvents(event: any, model: string, msgId: string): { event: string; data: any }[] {
    const events: { event: string; data: any }[] = [];

    if (event.messageStart) {
      events.push({
        event: 'message_start',
        data: {
          type: 'message_start',
          message: {
            id: msgId,
            type: 'message',
            role: event.messageStart.role || 'assistant',
            content: [],
            model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        }
      });
      return events;
    }

    if (event.contentBlockStart) {
      const idx = event.contentBlockStart.contentBlockIndex ?? 0;
      const start = event.contentBlockStart.start;
      let contentBlock: any;
      if (start?.toolUse) {
        contentBlock = { type: 'tool_use', id: start.toolUse.toolUseId, name: this.toolNameMapper.decode(start.toolUse.name), input: {} };
      } else if (start?.reasoningContent?.redactedContent !== undefined) {
        contentBlock = { type: 'redacted_thinking', data: start.reasoningContent.redactedContent };
      } else if (start?.reasoningContent) {
        contentBlock = { type: 'thinking', thinking: '' };
      } else {
        contentBlock = { type: 'text', text: '' };
      }
      events.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index: idx, content_block: contentBlock }
      });
      return events;
    }

    if (event.contentBlockDelta) {
      const idx = event.contentBlockDelta.contentBlockIndex ?? 0;
      const delta = event.contentBlockDelta.delta;
      let anthropicDelta: any;
      if (delta?.text) {
        anthropicDelta = { type: 'text_delta', text: delta.text };
      } else if (delta?.toolUse) {
        anthropicDelta = { type: 'input_json_delta', partial_json: delta.toolUse.input };
      } else if (delta?.reasoningContent?.text !== undefined) {
        anthropicDelta = { type: 'thinking_delta', thinking: delta.reasoningContent.text };
      } else if (delta?.reasoningContent?.signature !== undefined) {
        anthropicDelta = { type: 'signature_delta', signature: delta.reasoningContent.signature };
      } else {
        return events;
      }
      events.push({
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index: idx, delta: anthropicDelta }
      });
      return events;
    }

    if (event.contentBlockStop) {
      const idx = event.contentBlockStop.contentBlockIndex ?? 0;
      events.push({
        event: 'content_block_stop',
        data: { type: 'content_block_stop', index: idx }
      });
      return events;
    }

    if (event.messageStop) {
      const stopReasonMap: Record<string, string> = {
        'end_turn': 'end_turn',
        'tool_use': 'tool_use',
        'max_tokens': 'max_tokens',
        'stop_sequence': 'stop_sequence',
        'content_filtered': 'end_turn',
      };
      events.push({
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: {
            stop_reason: stopReasonMap[event.messageStop.stopReason] || event.messageStop.stopReason || 'end_turn',
            stop_sequence: null
          },
          usage: { output_tokens: 0 }
        }
      });
      events.push({
        event: 'message_stop',
        data: { type: 'message_stop' }
      });
      return events;
    }

    if (event.metadata) {
      // Emit usage info as a message_delta update if available
      if (event.metadata.usage) {
        events.push({
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: {},
            usage: {
              input_tokens: event.metadata.usage.inputTokens || 0,
              output_tokens: event.metadata.usage.outputTokens || 0,
            }
          }
        });
      }
      return events;
    }

    return events;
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
