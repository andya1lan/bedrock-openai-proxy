import { describe, it, expect, vi } from 'vitest';
import { BedrockService } from '../bedrock';
import { Config } from '../config';
import { Auth } from '../auth';
import { Converter } from '../converter';

// ==================== Helpers ====================

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Encode a single EventStream header (string type = 7) */
function encodeHeader(name: string, val: string): Uint8Array {
  const bName = encoder.encode(name);
  const bVal = encoder.encode(val);
  const buf = new Uint8Array(1 + bName.length + 1 + 2 + bVal.length);
  let off = 0;
  buf[off++] = bName.length;
  buf.set(bName, off); off += bName.length;
  buf[off++] = 7; // String type
  new DataView(buf.buffer).setUint16(off, bVal.length, false);
  off += 2;
  buf.set(bVal, off);
  return buf;
}

/** Build a complete EventStream binary message */
function buildEventStreamMessage(eventType: string, payload: any): Uint8Array {
  const h1 = encodeHeader(':message-type', 'event');
  const h2 = encodeHeader(':content-type', 'application/json');
  const h3 = encodeHeader(':event-type', eventType);

  const headers = new Uint8Array(h1.length + h2.length + h3.length);
  headers.set(h1);
  headers.set(h2, h1.length);
  headers.set(h3, h1.length + h2.length);

  const payloadBytes = encoder.encode(JSON.stringify(payload));
  const headerLen = headers.length;
  const totalLen = 12 + headerLen + payloadBytes.length + 4; // prelude(12) + headers + payload + crc(4)

  const msg = new Uint8Array(totalLen);
  const view = new DataView(msg.buffer);
  view.setUint32(0, totalLen, false);
  view.setUint32(4, headerLen, false);
  view.setUint32(8, 0, false); // PreludeCRC (not verified)
  msg.set(headers, 12);
  msg.set(payloadBytes, 12 + headerLen);
  view.setUint32(totalLen - 4, 0, false); // MessageCRC (not verified)

  return msg;
}

/** Concatenate multiple Uint8Arrays */
function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    result.set(a, off);
    off += a.length;
  }
  return result;
}

/** Read all output from a ReadableStream and return as string */
async function readAll(readable: ReadableStream): Promise<string> {
  const reader = readable.getReader();
  let output = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    output += decoder.decode(value);
  }
  return output;
}

/** Parse SSE text into array of {event, data} objects */
function parseSSE(text: string): { event: string; data: any }[] {
  const events: { event: string; data: any }[] = [];
  const blocks = text.split('\n\n').filter(b => b.trim());
  for (const block of blocks) {
    let event = '';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7).trim();
      else if (line.startsWith('data: ')) data = line.slice(6);
    }
    if (event && data) {
      try {
        events.push({ event, data: JSON.parse(data) });
      } catch {
        events.push({ event, data });
      }
    }
  }
  return events;
}

// ==================== Mock dependencies ====================

const mockConfig = {
  debugLog: false,
} as unknown as Config;

const mockAuth = {} as unknown as Auth;

const mockConverter = new Converter(mockConfig);

// ==================== Tests: OpenAI EventStream (existing) ====================

describe('BedrockService - EventStream Processing (OpenAI)', () => {
  const service = new BedrockService(mockConfig, mockAuth, mockConverter);

  it('should parse valid EventStream chunks', async () => {
    const msg = buildEventStreamMessage('contentBlockDelta', {
      contentBlockIndex: 0,
      delta: { text: 'Hello' },
    });

    // Remove :event-type from this message to match original test's simpler format
    // Actually let's use the full helper — the original test didn't have :event-type
    // but let's test with it since the real Bedrock sends it
    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(msg);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();

    service.processEventStream(input, outWrite, 'model-id');

    const output = await readAll(outRead);
    expect(output).toContain('data: {');
    expect(output).toContain('[DONE]');
  });
});

// ==================== Tests: Anthropic EventStream ====================

describe('BedrockService - Anthropic EventStream Processing', () => {
  const service = new BedrockService(mockConfig, mockAuth, mockConverter);

  it('should convert a full Bedrock stream to Anthropic SSE', async () => {
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockStart', { contentBlockIndex: 0, start: {} }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: ' there' } }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'end_turn' }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    expect(events.find(e => e.event === 'message_start')).toBeDefined();
    expect(events.find(e => e.event === 'content_block_start')).toBeDefined();

    const textDeltas = events.filter(e => e.event === 'content_block_delta');
    expect(textDeltas.length).toBe(2);
    expect(textDeltas[0].data.delta.text).toBe('Hi');
    expect(textDeltas[1].data.delta.text).toBe(' there');

    expect(events.find(e => e.event === 'content_block_stop')).toBeDefined();
    expect(events.find(e => e.event === 'message_delta')).toBeDefined();
    expect(events.find(e => e.event === 'message_stop')).toBeDefined();
  });

  it('should synthesize content_block_start when Bedrock omits contentBlockStart', async () => {
    // Bedrock skips contentBlockStart, goes directly to contentBlockDelta
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hello' } }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'end_turn' }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    // Should have a synthesized content_block_start before the delta
    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents.length).toBe(1);
    expect(startEvents[0].data.content_block).toEqual({ type: 'text', text: '' });
    expect(startEvents[0].data.index).toBe(0);

    // The delta should still be present
    const deltaEvents = events.filter(e => e.event === 'content_block_delta');
    expect(deltaEvents.length).toBe(1);
    expect(deltaEvents[0].data.delta.text).toBe('Hello');
  });

  it('should synthesize thinking content_block_start for reasoningContent deltas', async () => {
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Let me reason' } } }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'sig_123' } } }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'end_turn' }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents).toHaveLength(1);
    expect(startEvents[0].data.content_block).toEqual({ type: 'thinking', thinking: '' });

    const deltaEvents = events.filter(e => e.event === 'content_block_delta');
    expect(deltaEvents[0].data.delta).toEqual({ type: 'thinking_delta', thinking: 'Let me reason' });
    expect(deltaEvents[1].data.delta).toEqual({ type: 'signature_delta', signature: 'sig_123' });
  });

  it('should NOT synthesize content_block_start for tool_use deltas', async () => {
    // Bedrock skips contentBlockStart but sends a tool_use delta
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { toolUse: { input: '{"city":' } },
      }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'tool_use' }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    // Should NOT have a synthesized content_block_start
    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents.length).toBe(0);
  });

  it('should only synthesize once per content block index', async () => {
    // Multiple deltas for the same index without a contentBlockStart
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'A' } }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'B' } }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'C' } }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'end_turn' }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    // Only one synthesized content_block_start
    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents.length).toBe(1);

    // All three deltas present
    const deltaEvents = events.filter(e => e.event === 'content_block_delta');
    expect(deltaEvents.length).toBe(3);
  });

  it('should emit metadata usage as message_delta', async () => {
    const messages = concat(
      buildEventStreamMessage('messageStart', { role: 'assistant' }),
      buildEventStreamMessage('contentBlockStart', { contentBlockIndex: 0, start: {} }),
      buildEventStreamMessage('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } }),
      buildEventStreamMessage('contentBlockStop', { contentBlockIndex: 0 }),
      buildEventStreamMessage('messageStop', { stopReason: 'end_turn' }),
      buildEventStreamMessage('metadata', { usage: { inputTokens: 10, outputTokens: 22 }, metrics: { latencyMs: 500 } }),
    );

    const { readable: input, writable: inputW } = new TransformStream();
    const inputWriter = inputW.getWriter();
    inputWriter.write(messages);
    inputWriter.close();

    const { readable: outRead, writable: outWrite } = new TransformStream();
    service.processEventStreamAnthropic(input, outWrite, 'claude-sonnet-4');

    const output = await readAll(outRead);
    const events = parseSSE(output);

    // messageStop's message_delta is merged with metadata usage;
    // metadata's empty-delta message_delta is filtered out (would violate protocol order after message_stop)
    const deltaEvents = events.filter(e => e.event === 'message_delta');
    expect(deltaEvents.length).toBe(1);

    expect(deltaEvents[0].data.delta.stop_reason).toBe('end_turn');
    expect(deltaEvents[0].data.usage.input_tokens).toBe(10);
    expect(deltaEvents[0].data.usage.output_tokens).toBe(22);
  });
});

// ==================== Tests: simulateAnthropicStream ====================

describe('BedrockService - simulateAnthropicStream', () => {
  const service = new BedrockService(mockConfig, mockAuth, mockConverter);

  it('should simulate a complete Anthropic SSE stream from a JSON response', async () => {
    const anthropicResp = {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello world' }],
      model: 'claude-sonnet-4',
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 3 },
    };

    const response = service.simulateAnthropicStream(anthropicResp);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');

    const output = await readAll(response.body!);
    const events = parseSSE(output);

    // message_start
    const start = events.find(e => e.event === 'message_start');
    expect(start).toBeDefined();
    expect(start!.data.message.role).toBe('assistant');
    expect(start!.data.message.content).toEqual([]);

    // content_block_start + delta + stop
    expect(events.filter(e => e.event === 'content_block_start').length).toBe(1);
    const delta = events.find(e => e.event === 'content_block_delta');
    expect(delta).toBeDefined();
    expect(delta!.data.delta.text).toBe('Hello world');
    expect(events.filter(e => e.event === 'content_block_stop').length).toBe(1);

    // message_delta + message_stop
    const msgDelta = events.find(e => e.event === 'message_delta');
    expect(msgDelta!.data.delta.stop_reason).toBe('end_turn');
    expect(events.find(e => e.event === 'message_stop')).toBeDefined();
  });

  it('should simulate tool_use content blocks', async () => {
    const anthropicResp = {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Let me check' },
        { type: 'tool_use', id: 'tool_1', name: 'get_weather', input: { city: 'Tokyo' } },
      ],
      model: 'claude-sonnet-4',
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 20 },
    };

    const response = service.simulateAnthropicStream(anthropicResp);
    const output = await readAll(response.body!);
    const events = parseSSE(output);

    // Two content_block_start events (text + tool_use)
    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents.length).toBe(2);
    expect(startEvents[0].data.content_block.type).toBe('text');
    expect(startEvents[1].data.content_block.type).toBe('tool_use');
    expect(startEvents[1].data.content_block.id).toBe('tool_1');

    // Tool use delta has input_json_delta
    const deltas = events.filter(e => e.event === 'content_block_delta');
    const toolDelta = deltas.find(d => d.data.delta.type === 'input_json_delta');
    expect(toolDelta).toBeDefined();
    expect(toolDelta!.data.delta.partial_json).toBe('{"city":"Tokyo"}');
  });

  it('should simulate thinking content blocks', async () => {
    const anthropicResp = {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Let me reason', signature: 'sig_123' },
        { type: 'redacted_thinking', data: 'opaque_blob' },
        { type: 'text', text: 'Final answer' },
      ],
      model: 'claude-sonnet-4',
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 20 },
    };

    const response = service.simulateAnthropicStream(anthropicResp);
    const output = await readAll(response.body!);
    const events = parseSSE(output);

    const startEvents = events.filter(e => e.event === 'content_block_start');
    expect(startEvents[0].data.content_block).toEqual({ type: 'thinking', thinking: '' });
    expect(startEvents[1].data.content_block).toEqual({ type: 'redacted_thinking', data: 'opaque_blob' });
    expect(startEvents[2].data.content_block).toEqual({ type: 'text', text: '' });

    const deltaEvents = events.filter(e => e.event === 'content_block_delta');
    expect(deltaEvents[0].data.delta).toEqual({ type: 'thinking_delta', thinking: 'Let me reason' });
    expect(deltaEvents[1].data.delta).toEqual({ type: 'signature_delta', signature: 'sig_123' });
    expect(deltaEvents[2].data.delta).toEqual({ type: 'text_delta', text: 'Final answer' });
  });
});
