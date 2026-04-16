import { describe, it, expect } from 'vitest';
import { StreamOptimizer } from '../optimizer';
import { Config } from '../config';

// ==================== Helpers ====================

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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

function createSSEResponse(sseText: string): Response {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  writer.write(encoder.encode(sseText)).then(() => writer.close());
  return new Response(readable, { headers: { 'Content-Type': 'text/event-stream' } });
}

// ==================== Test optimizer with small threshold ====================

const mockConfig = { debugLog: false } as unknown as Config;

/** Override threshold and delays for fast, deterministic tests */
class TestOptimizer extends StreamOptimizer {
  get typewriterThreshold() { return 5; }
  get minDelay() { return 0; }
  get maxDelay() { return 0; }
  get fastOutputDelay() { return 0; }
  get finalLowDelay() { return 0; }
}

// ==================== Anthropic handler tests ====================

describe('StreamOptimizer - Anthropic typewriter budget', () => {
  const optimizer = new TestOptimizer(mockConfig);

  it('should typewrite short content within budget', async () => {
    const sseInput =
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } })}\n\n`;

    const result = optimizer.transformAnthropic(createSSEResponse(sseInput));
    const output = await readAll(result.body!);
    const events = parseSSE(output);

    const deltas = events.filter(e => e.event === 'content_block_delta');
    // 2 chars, both within budget of 5 → 2 individual events
    expect(deltas.length).toBe(2);
    expect(deltas[0].data.delta.text).toBe('H');
    expect(deltas[1].data.delta.text).toBe('i');
  });

  it('should split a large text_delta at budget boundary', async () => {
    const sseInput =
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ABCDEFGH' } })}\n\n`;

    const result = optimizer.transformAnthropic(createSSEResponse(sseInput));
    const output = await readAll(result.body!);
    const events = parseSSE(output);

    const deltas = events.filter(e => e.event === 'content_block_delta');
    // 8 chars, budget 5 → 5 typewriter + 1 bulk = 6 events
    expect(deltas.length).toBe(6);
    expect(deltas[0].data.delta.text).toBe('A');
    expect(deltas[4].data.delta.text).toBe('E');
    expect(deltas[5].data.delta.text).toBe('FGH');
  });

  it('should exhaust budget across multiple blocks', async () => {
    const sseInput =
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ABC' } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'DEFGH' } })}\n\n`;

    const result = optimizer.transformAnthropic(createSSEResponse(sseInput));
    const output = await readAll(result.body!);
    const events = parseSSE(output);

    const deltas = events.filter(e => e.event === 'content_block_delta');
    // Block 1: "ABC" (3 chars), budget 5 → 3 typewriter events, remaining budget 2
    // Block 2: "DEFGH" (5 chars), budget 2 → 2 typewriter + 1 bulk("FGH") = 3 events
    // Total: 6
    expect(deltas.length).toBe(6);
    expect(deltas[0].data.delta.text).toBe('A');
    expect(deltas[2].data.delta.text).toBe('C');
    expect(deltas[3].data.delta.text).toBe('D');
    expect(deltas[4].data.delta.text).toBe('E');
    expect(deltas[5].data.delta.text).toBe('FGH');
  });

  it('should fully passthrough when budget is already exhausted', async () => {
    // First block exhausts the budget, second block should passthrough entirely
    const sseInput =
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ABCDE' } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'FGHIJ' } })}\n\n`;

    const result = optimizer.transformAnthropic(createSSEResponse(sseInput));
    const output = await readAll(result.body!);
    const events = parseSSE(output);

    const deltas = events.filter(e => e.event === 'content_block_delta');
    // Block 1: "ABCDE" (5 chars) = budget exactly → 5 typewriter events
    // Block 2: "FGHIJ" budget 0 → 1 passthrough event
    // Total: 6
    expect(deltas.length).toBe(6);
    expect(deltas[5].data.delta.text).toBe('FGHIJ');
  });

  it('should passthrough non-text deltas regardless of budget', async () => {
    const sseInput =
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"key":"value"}' } })}\n\n`;

    const result = optimizer.transformAnthropic(createSSEResponse(sseInput));
    const output = await readAll(result.body!);
    const events = parseSSE(output);

    const deltas = events.filter(e => e.event === 'content_block_delta');
    // input_json_delta is never typewritten → 1 passthrough event
    expect(deltas.length).toBe(1);
    expect(deltas[0].data.delta.partial_json).toBe('{"key":"value"}');
  });
});

// ==================== OpenAI handler tests ====================

describe('StreamOptimizer - OpenAI typewriter budget', () => {
  const optimizer = new TestOptimizer(mockConfig);

  /** Helper: extract content strings from OpenAI SSE output */
  function parseOpenAIContents(output: string): string[] {
    const lines = output.split('\n\n').filter(b => b.trim());
    const dataLines = lines.filter(l => l.startsWith('data: ') && !l.includes('[DONE]'));
    const chunks = dataLines.map(l => JSON.parse(l.slice(6)));
    return chunks.map(c => c.choices?.[0]?.delta?.content).filter(Boolean);
  }

  function makeChunk(content: string) {
    return { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { content }, finish_reason: null }] };
  }

  it('should typewrite short content within budget', async () => {
    const sseInput = `data: ${JSON.stringify(makeChunk('Hi'))}\n\n`;
    const result = optimizer.transform(createSSEResponse(sseInput));
    const contents = parseOpenAIContents(await readAll(result.body!));

    // 2 chars, within budget of 5 → 2 individual events
    expect(contents.length).toBe(2);
    expect(contents[0]).toBe('H');
    expect(contents[1]).toBe('i');
  });

  it('should split a large content chunk at budget boundary', async () => {
    const sseInput = `data: ${JSON.stringify(makeChunk('ABCDEFGH'))}\n\n`;
    const result = optimizer.transform(createSSEResponse(sseInput));
    const contents = parseOpenAIContents(await readAll(result.body!));

    // 8 chars, budget 5 → 5 typewriter chars + 1 bulk("FGH")
    expect(contents.length).toBe(6);
    expect(contents[0]).toBe('A');
    expect(contents[4]).toBe('E');
    expect(contents[5]).toBe('FGH');
  });

  it('should exhaust budget across multiple chunks', async () => {
    const sseInput =
      `data: ${JSON.stringify(makeChunk('ABC'))}\n\n` +
      `data: ${JSON.stringify(makeChunk('DEFGH'))}\n\n`;

    const result = optimizer.transform(createSSEResponse(sseInput));
    const contents = parseOpenAIContents(await readAll(result.body!));

    // Chunk 1: "ABC" (3), budget 5 → 3 typewriter, remaining budget 2
    // Chunk 2: "DEFGH" (5), budget 2 → 2 typewriter + 1 bulk("FGH") = 3
    // Total: 6
    expect(contents.length).toBe(6);
    expect(contents[0]).toBe('A');
    expect(contents[2]).toBe('C');
    expect(contents[3]).toBe('D');
    expect(contents[4]).toBe('E');
    expect(contents[5]).toBe('FGH');
  });

  it('should fully passthrough when budget is exhausted', async () => {
    const sseInput =
      `data: ${JSON.stringify(makeChunk('ABCDE'))}\n\n` +
      `data: ${JSON.stringify(makeChunk('XYZ'))}\n\n`;

    const result = optimizer.transform(createSSEResponse(sseInput));
    const contents = parseOpenAIContents(await readAll(result.body!));

    // Chunk 1: "ABCDE" (5) = budget → 5 typewriter
    // Chunk 2: "XYZ" budget 0 → 1 passthrough
    // Total: 6
    expect(contents.length).toBe(6);
    expect(contents[5]).toBe('XYZ');
  });

  it('should passthrough non-content chunks regardless of budget', async () => {
    const roleChunk = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
    const finishChunk = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
    const sseInput =
      `data: ${JSON.stringify(roleChunk)}\n\n` +
      `data: ${JSON.stringify(finishChunk)}\n\n`;

    const result = optimizer.transform(createSSEResponse(sseInput));
    const output = await readAll(result.body!);

    const lines = output.split('\n\n').filter(b => b.trim());
    const dataLines = lines.filter(l => l.startsWith('data: ') && !l.includes('[DONE]'));
    // 2 non-content chunks + [DONE] from onStreamEnd
    expect(dataLines.length).toBe(2);

    // role chunk preserved
    const parsed = dataLines.map(l => JSON.parse(l.slice(6)));
    expect(parsed[0].choices[0].delta.role).toBe('assistant');
    expect(parsed[1].choices[0].finish_reason).toBe('stop');
  });
});
