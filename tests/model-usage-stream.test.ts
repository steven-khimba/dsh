import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normaliseOpenRouterSse, type ModelStreamDiagnostic } from '../apps/gateway/src/model.js';

const observedUsage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0): ModelStreamDiagnostic => ({
  type: 'usage_observed' as const,
  usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0, reasoningTokens: 0 },
});

describe('OpenRouter stream usage diagnostics', () => {
  it('normalises mixed SSE line endings even when CRLF is split between chunks', async () => {
    const encoder = new TextEncoder();
    const diagnostics: ModelStreamDiagnostic[] = [];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of [
          'event: message_start\r\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":null}}}\n\r',
          '\nevent: message_delta\rdata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\r\n',
          '\revent: message_stop\r',
          '\ndata: {"type":"message_stop"}\r\n\r',
          '\n',
        ]) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });

    const output = await new Response(normaliseOpenRouterSse(source, event => diagnostics.push(event))).text();
    expect(output).not.toContain('cache_read_input_tokens');
    expect(diagnostics).toEqual([observedUsage(3, 2), { type: 'stream_completed' }]);
  });

  it('reports safe hosted-tool outcomes without changing the visible model stream', async () => {
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    const diagnostics: ModelStreamDiagnostic[] = [];
    const normalised = normaliseOpenRouterSse(new Response(captured).body!, diagnostic => diagnostics.push(diagnostic));
    const output = await new Response(normalised).text();
    expect(diagnostics).toEqual([
      { type: 'hosted_tool_started', tool: 'web_search', ordinal: 1 },
      { type: 'hosted_tool_started', tool: 'web_fetch', ordinal: 1 },
      { type: 'hosted_tool_summary', webSearchRequests: 1, webFetchRequests: 1, requested: 2, executed: 2 },
      observedUsage(120, 30, 4),
      { type: 'citations_collected', count: 2 },
      { type: 'stream_completed' },
    ]);
    expect(output).toContain('_Web search requested…_');
    expect(output).not.toContain('hosted_tool_summary');
    expect(output).not.toContain('public documentation');
  });

  it('reports a provider stream that ends before message_stop without leaking buffered content', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const partial = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"openrouter:web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"private prompt\\"}"}}\n\n',
    ].join('');
    const output = await new Response(normaliseOpenRouterSse(
      new Response(partial).body!, diagnostic => diagnostics.push(diagnostic),
    )).text();
    expect(diagnostics).toEqual([
      { type: 'hosted_tool_started', tool: 'web_search', ordinal: 1 },
      observedUsage(1, 0),
      { type: 'stream_incomplete', hostedToolsStarted: 1 },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('private prompt');
    expect(output).not.toContain('private prompt');
  });

  it('reports malformed client-tool JSON without exposing its content or claiming completion', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const malformed = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-private","name":"write","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"private unterminated"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const output = await new Response(normaliseOpenRouterSse(
      new Response(malformed).body!, diagnostic => diagnostics.push(diagnostic),
    )).text();
    expect(diagnostics).toEqual([
      observedUsage(1, 2),
      { type: 'stream_malformed_tool_input', toolCalls: 1 },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('private unterminated');
    expect(output).toBe(malformed);
  });

  it('does not misclassify a max-token tool fragment as malformed provider output', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const truncated = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"write","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"truncated"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    await new Response(normaliseOpenRouterSse(
      new Response(truncated).body!, diagnostic => diagnostics.push(diagnostic),
    )).text();
    expect(diagnostics).toEqual([
      observedUsage(1, 2),
      { type: 'stream_completed' },
    ]);
  });
});
