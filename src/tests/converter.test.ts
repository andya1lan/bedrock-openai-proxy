import { describe, it, expect } from 'vitest';
import { Converter } from '../converter';
import { Config } from '../config';
import { OpenAIRequest, AnthropicRequest } from '../types';

describe('Converter', () => {
  // Mock Config
  const mockConfig = {
    mapModel: (m: string) => m,
    enableStreaming: true,
    awsRegion: 'us-east-1',
  } as unknown as Config;

  const converter = new Converter(mockConfig);

  // ==================== OpenAI → Bedrock ====================

  it('should convert System Prompt correctly', async () => {
    const req: OpenAIRequest = {
      model: 'claude-3-sonnet',
      messages: [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Hello' }
      ]
    };

    const bedrockReq = await converter.openaiToBedrockRequest(req);
    expect(bedrockReq.system).toBeDefined();
    expect(bedrockReq.system?.[0].text).toBe('Be helpful');
    expect(bedrockReq.messages.length).toBe(1); // Only user message remains
    expect(bedrockReq.messages[0].role).toBe('user');
  });

  it('should handle tools', async () => {
      const req: OpenAIRequest = {
          model: 'claude-3-sonnet',
          messages: [{ role: 'user', content: 'What is the weather?' }],
          tools: [{
              type: 'function',
              function: {
                  name: 'get_weather',
                  description: 'Get weather',
                  parameters: { type: 'object', properties: {} }
              }
          }]
      };

      const bedrockReq = await converter.openaiToBedrockRequest(req);
      expect(bedrockReq.toolConfig).toBeDefined();
      expect(bedrockReq.toolConfig?.tools[0].toolSpec?.name).toBe('get_weather');
  });

  // ==================== Anthropic → Bedrock ====================

  describe('anthropicToBedrockRequest', () => {
    it('should convert basic text message', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Hello' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.modelId).toBe('claude-sonnet-4');
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].role).toBe('user');
      expect(result.messages[0].content).toEqual([{ text: 'Hello' }]);
      expect(result.inferenceConfig?.maxTokens).toBe(1024);
    });

    it('should throw when max_tokens is missing', () => {
      const req = {
        model: 'claude-sonnet-4',
        max_tokens: 0,
        messages: [{ role: 'user', content: 'Hello' }],
      } as AnthropicRequest;
      expect(() => converter.anthropicToBedrockRequest(req)).toThrow('max_tokens is required');
    });

    it('should convert string system prompt', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        system: 'Be helpful',
        messages: [{ role: 'user', content: 'Hello' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.system).toEqual([{ text: 'Be helpful' }]);
    });

    it('should convert structured system blocks', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        system: [
          { type: 'text', text: 'System part 1' },
          { type: 'text', text: 'System part 2' },
        ],
        messages: [{ role: 'user', content: 'Hello' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.system).toEqual([{ text: 'System part 1' }, { text: 'System part 2' }]);
    });

    it('should convert multipart content with text and image', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc123' } },
          ],
        }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.messages[0].content).toHaveLength(2);
      expect(result.messages[0].content[0]).toEqual({ text: 'Describe this image' });
      expect(result.messages[0].content[1]).toEqual({
        image: { format: 'png', source: { bytes: 'abc123' } },
      });
    });

    it('should convert thinking blocks to Bedrock reasoningContent', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me reason', signature: 'sig_123' },
            { type: 'redacted_thinking', data: 'opaque_blob' },
            { type: 'text', text: 'Done' },
          ],
        }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.messages[0].content).toEqual([
        { reasoningContent: { reasoningText: { text: 'Let me reason', signature: 'sig_123' } } },
        { reasoningContent: { redactedContent: 'opaque_blob' } },
        { text: 'Done' },
      ]);
    });

    it('should convert tool_use and tool_result blocks', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'What is the weather?' },
          {
            role: 'assistant',
            content: [{
              type: 'tool_use', id: 'tool_1', name: 'get_weather', input: { city: 'Tokyo' },
            }],
          },
          {
            role: 'user',
            content: [{
              type: 'tool_result', tool_use_id: 'tool_1', content: 'Sunny, 25°C',
            }],
          },
        ],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.messages).toHaveLength(3);

      // Assistant tool_use → Bedrock toolUse
      const assistantBlock = result.messages[1].content[0];
      expect(assistantBlock.toolUse).toEqual({
        toolUseId: 'tool_1', name: 'get_weather', input: { city: 'Tokyo' },
      });

      // User tool_result → Bedrock toolResult
      const toolResultBlock = result.messages[2].content[0];
      expect(toolResultBlock.toolResult).toEqual({
        toolUseId: 'tool_1',
        content: [{ text: 'Sunny, 25°C' }],
        status: 'success',
      });
    });

    it('should convert tool_result with is_error flag', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'Do something' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool_2', name: 'run', input: {} }],
          },
          {
            role: 'user',
            content: [{
              type: 'tool_result', tool_use_id: 'tool_2', content: 'Failed', is_error: true,
            }],
          },
        ],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.messages[2].content[0].toolResult.status).toBe('error');
    });

    it('should convert tools and tool_choice', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [{
          name: 'get_weather',
          description: 'Get weather info',
          input_schema: { type: 'object', properties: { city: { type: 'string' } } },
        }],
        tool_choice: { type: 'auto' },
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.toolConfig).toBeDefined();
      expect(result.toolConfig!.tools[0].toolSpec).toEqual({
        name: 'get_weather',
        description: 'Get weather info',
        inputSchema: { json: { type: 'object', properties: { city: { type: 'string' } } } },
      });
      expect(result.toolConfig!.toolChoice).toEqual({ auto: {} });
    });

    it('should convert tool_choice type "any"', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [{ name: 'test', input_schema: {} }],
        tool_choice: { type: 'any' },
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.toolConfig!.toolChoice).toEqual({ any: {} });
    });

    it('should convert tool_choice type "tool" with name', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [{ name: 'get_weather', input_schema: {} }],
        tool_choice: { type: 'tool', name: 'get_weather' },
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.toolConfig!.toolChoice).toEqual({ tool: { name: 'get_weather' } });
    });

    it('should map top_k to additionalModelRequestFields', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        top_k: 40,
        messages: [{ role: 'user', content: 'Hello' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.additionalModelRequestFields).toEqual({ top_k: 40 });
    });

    it('should map thinking config to additionalModelRequestFields', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 4096,
        thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: [{ role: 'user', content: 'Think carefully' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.additionalModelRequestFields).toEqual({
        thinking: { type: 'enabled', budget_tokens: 1024 },
      });
    });

    it('should map temperature, top_p, stop_sequences', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 512,
        temperature: 0.7,
        top_p: 0.9,
        stop_sequences: ['END', 'STOP'],
        messages: [{ role: 'user', content: 'Hello' }],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.inferenceConfig?.maxTokens).toBe(512);
      expect(result.inferenceConfig?.temperature).toBe(0.7);
      expect(result.inferenceConfig?.topP).toBe(0.9);
      expect(result.inferenceConfig?.stopSequences).toEqual(['END', 'STOP']);
    });

    it('should merge consecutive same-role messages', () => {
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'user', content: 'World' },
        ],
      };
      const result = converter.anthropicToBedrockRequest(req);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].content).toEqual([{ text: 'Hello' }, { text: 'World' }]);
    });
  });

  // ==================== Bedrock → Anthropic ====================

  describe('bedrockToAnthropicResponse', () => {
    it('should convert text response', () => {
      const bedrockData = {
        output: { message: { role: 'assistant', content: [{ text: 'Hello!' }] } },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
      const result = converter.bedrockToAnthropicResponse(bedrockData, 'claude-sonnet-4');
      expect(result.type).toBe('message');
      expect(result.role).toBe('assistant');
      expect(result.content).toEqual([{ type: 'text', text: 'Hello!' }]);
      expect(result.stop_reason).toBe('end_turn');
      expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
    });

    it('should convert tool_use response', () => {
      const bedrockData = {
        output: {
          message: {
            role: 'assistant',
            content: [{
              toolUse: { toolUseId: 'tool_1', name: 'get_weather', input: { city: 'Tokyo' } },
            }],
          },
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 20 },
      };
      const result = converter.bedrockToAnthropicResponse(bedrockData, 'claude-sonnet-4');
      expect(result.content).toEqual([{
        type: 'tool_use', id: 'tool_1', name: 'get_weather', input: { city: 'Tokyo' },
      }]);
      expect(result.stop_reason).toBe('tool_use');
    });

    it('should convert reasoningContent response to thinking blocks', () => {
      const bedrockData = {
        output: {
          message: {
            role: 'assistant',
            content: [
              { reasoningContent: { reasoningText: { text: 'Let me reason', signature: 'sig_123' } } },
              { reasoningContent: { redactedContent: 'opaque_blob' } },
              { text: 'Final answer' },
            ],
          },
        },
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 20 },
      };
      const result = converter.bedrockToAnthropicResponse(bedrockData, 'claude-sonnet-4');
      expect(result.content).toEqual([
        { type: 'thinking', thinking: 'Let me reason', signature: 'sig_123' },
        { type: 'redacted_thinking', data: 'opaque_blob' },
        { type: 'text', text: 'Final answer' },
      ]);
    });
  });

  // ==================== Bedrock → Anthropic Stream Events ====================

  describe('bedrockToAnthropicStreamEvents', () => {
    const msgId = 'msg_test';
    const model = 'claude-sonnet-4';

    it('should convert messageStart', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { messageStart: { role: 'assistant' } }, model, msgId
      );
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('message_start');
      expect(events[0].data.message.role).toBe('assistant');
      expect(events[0].data.message.id).toBe(msgId);
    });

    it('should convert contentBlockStart for text', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { contentBlockStart: { contentBlockIndex: 0, start: {} } }, model, msgId
      );
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('content_block_start');
      expect(events[0].data.content_block).toEqual({ type: 'text', text: '' });
    });

    it('should convert contentBlockStart for tool_use', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 'tool_1', name: 'get_weather' } } } },
        model, msgId
      );
      expect(events[0].data.content_block).toEqual({
        type: 'tool_use', id: 'tool_1', name: 'get_weather', input: {},
      });
    });

    it('should convert contentBlockDelta with text', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'Hi' } } }, model, msgId
      );
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('content_block_delta');
      expect(events[0].data.delta).toEqual({ type: 'text_delta', text: 'Hi' });
    });

    it('should convert contentBlockDelta with toolUse', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"city":' } } } },
        model, msgId
      );
      expect(events[0].data.delta).toEqual({ type: 'input_json_delta', partial_json: '{"city":' });
    });

    it('should convert contentBlockDelta with reasoningContent', () => {
      const thinkingEvents = converter.bedrockToAnthropicStreamEvents(
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Let me reason' } } } },
        model, msgId
      );
      expect(thinkingEvents[0].data.delta).toEqual({ type: 'thinking_delta', thinking: 'Let me reason' });

      const signatureEvents = converter.bedrockToAnthropicStreamEvents(
        { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'sig_123' } } } },
        model, msgId
      );
      expect(signatureEvents[0].data.delta).toEqual({ type: 'signature_delta', signature: 'sig_123' });
    });

    it('should convert contentBlockStop', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { contentBlockStop: { contentBlockIndex: 0 } }, model, msgId
      );
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('content_block_stop');
      expect(events[0].data.index).toBe(0);
    });

    it('should convert messageStop to message_delta + message_stop', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { messageStop: { stopReason: 'end_turn' } }, model, msgId
      );
      expect(events).toHaveLength(2);
      expect(events[0].event).toBe('message_delta');
      expect(events[0].data.delta.stop_reason).toBe('end_turn');
      expect(events[1].event).toBe('message_stop');
    });

    it('should emit usage from metadata', () => {
      const events = converter.bedrockToAnthropicStreamEvents(
        { metadata: { usage: { inputTokens: 10, outputTokens: 22 }, metrics: { latencyMs: 500 } } },
        model, msgId
      );
      expect(events).toHaveLength(1);
      expect(events[0].event).toBe('message_delta');
      expect(events[0].data.usage).toEqual({ input_tokens: 10, output_tokens: 22 });
    });
  });

  // ==================== Tool name length normalization (Bedrock 64-char limit) ====================

  describe('tool name length normalization', () => {
    // 68-char real MCP name from the bug report
    const longName = 'mcp__plugin_chrome-devtools-mcp_chrome-devtools__get_console_message';
    const shortName = 'get_weather';

    it('passes short names through unchanged', async () => {
      const c = new Converter(mockConfig);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: shortName, parameters: {} } }],
      };
      const result = await c.openaiToBedrockRequest(req);
      expect(result.toolConfig?.tools[0].toolSpec.name).toBe(shortName);
    });

    it('passes 64-char names through unchanged', async () => {
      const c = new Converter(mockConfig);
      const exact64 = 'a'.repeat(64);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: exact64, parameters: {} } }],
      };
      const result = await c.openaiToBedrockRequest(req);
      expect(result.toolConfig?.tools[0].toolSpec.name).toBe(exact64);
    });

    it('encodes long names to exactly 64 chars in safe alphabet', async () => {
      const c = new Converter(mockConfig);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: longName, parameters: {} } }],
      };
      const result = await c.openaiToBedrockRequest(req);
      const encoded = result.toolConfig!.tools[0].toolSpec.name;
      expect(encoded.length).toBe(64);
      expect(encoded).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect(encoded).not.toBe(longName);
    });

    it('encoder is idempotent on the same Converter', async () => {
      const c = new Converter(mockConfig);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: longName, parameters: {} } }],
      };
      const r1 = await c.openaiToBedrockRequest(req);
      const r2 = await c.openaiToBedrockRequest(req);
      expect(r1.toolConfig!.tools[0].toolSpec.name).toBe(r2.toolConfig!.tools[0].toolSpec.name);
    });

    it('OpenAI round-trip: response decodes back to original long name', async () => {
      const c = new Converter(mockConfig);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: longName, parameters: {} } }],
      };
      const bedrockReq = await c.openaiToBedrockRequest(req);
      const encoded = bedrockReq.toolConfig!.tools[0].toolSpec.name;

      const bedrockResp = {
        output: {
          message: {
            role: 'assistant',
            content: [{ toolUse: { toolUseId: 't1', name: encoded, input: { x: 1 } } }],
          },
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 5, outputTokens: 5 },
      };
      const openaiResp = c.bedrockToOpenaiResponse(bedrockResp, 'claude-3-sonnet');
      expect(openaiResp.choices[0].message.tool_calls[0].function.name).toBe(longName);
    });

    it('Anthropic round-trip: response decodes back to original long name', () => {
      const c = new Converter(mockConfig);
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: longName, input_schema: {} }],
      };
      const bedrockReq = c.anthropicToBedrockRequest(req);
      const encoded = bedrockReq.toolConfig!.tools[0].toolSpec.name;

      const bedrockResp = {
        output: {
          message: {
            role: 'assistant',
            content: [{ toolUse: { toolUseId: 't1', name: encoded, input: { x: 1 } } }],
          },
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 5, outputTokens: 5 },
      };
      const anthropicResp = c.bedrockToAnthropicResponse(bedrockResp, 'claude-sonnet-4');
      expect(anthropicResp.content[0].name).toBe(longName);
    });

    it('multi-turn replay: toolspec, history tool_use, tool_choice all encode identically', () => {
      const c = new Converter(mockConfig);
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'use the tool' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: longName, input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
        ],
        tools: [{ name: longName, input_schema: {} }],
        tool_choice: { type: 'tool', name: longName },
      };
      const result = c.anthropicToBedrockRequest(req);
      const toolspecName = result.toolConfig!.tools[0].toolSpec.name;
      const historyName = result.messages[1].content[0].toolUse.name;
      const choiceName = result.toolConfig!.toolChoice.tool.name;
      expect(toolspecName.length).toBeLessThanOrEqual(64);
      expect(toolspecName).toBe(historyName);
      expect(toolspecName).toBe(choiceName);
      expect(toolspecName).not.toBe(longName);
    });

    it('OpenAI streaming: contentBlockStart tool_use decodes back to original', async () => {
      const c = new Converter(mockConfig);
      const req: OpenAIRequest = {
        model: 'claude-3-sonnet',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: longName, parameters: {} } }],
      };
      const bedrockReq = await c.openaiToBedrockRequest(req);
      const encoded = bedrockReq.toolConfig!.tools[0].toolSpec.name;

      const chunk = c.bedrockToOpenaiChunk(
        { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't1', name: encoded } } } },
        'claude-3-sonnet', 'chat-id'
      );
      expect(chunk.choices[0].delta.tool_calls[0].function.name).toBe(longName);
    });

    it('Anthropic streaming: contentBlockStart tool_use decodes back to original', () => {
      const c = new Converter(mockConfig);
      const req: AnthropicRequest = {
        model: 'claude-sonnet-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: longName, input_schema: {} }],
      };
      const bedrockReq = c.anthropicToBedrockRequest(req);
      const encoded = bedrockReq.toolConfig!.tools[0].toolSpec.name;

      const events = c.bedrockToAnthropicStreamEvents(
        { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: 't1', name: encoded } } } },
        'claude-sonnet-4', 'msg-id'
      );
      expect(events[0].data.content_block.name).toBe(longName);
    });

    it('decode falls back verbatim for names never encoded by this Converter', () => {
      const c = new Converter(mockConfig);
      const bedrockResp = {
        output: {
          message: {
            role: 'assistant',
            content: [{ toolUse: { toolUseId: 't1', name: 'unmapped_name', input: {} } }],
          },
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
      const result = c.bedrockToAnthropicResponse(bedrockResp, 'claude-sonnet-4');
      expect(result.content[0].name).toBe('unmapped_name');
    });
  });
});
