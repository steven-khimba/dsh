import { afterEach, describe, expect, it, vi } from 'vitest';
import { estateValuationTools } from '../packages/estate-agents/src/index.js';

const exec = { signal: new AbortController().signal } as any;
afterEach(() => vi.unstubAllGlobals());

describe('valuation learning runtime tools', () => {
  it('reads shared learning and sends mutations as JSON without accepting an agency argument', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({ revision: 2, memory: {} }));
    const tools = estateValuationTools(request);
    expect(tools.map(tool => tool.name)).toEqual(['estate_valuation_learning', 'estate_valuation_feedback', 'estate_valuation_outcome', 'estate_valuation_control']);
    await tools[0]!.execute({}, exec);
    const input = { operationId: 'feedback-0001', expectedRevision: 2, reportId: 'report-0001', propertyType: 'commercial', section: 'presentation', category: 'presentation', summary: 'Prefer smaller photo captions.', explicitReview: true };
    await tools[1]!.execute({ input }, exec);
    expect(request.mock.calls).toEqual([
      ['/estate-agents/valuations/learning', { signal: exec.signal }],
      ['/estate-agents/valuations/learning/feedback', { signal: exec.signal, method: 'POST', body: input }],
    ]);
  });

  it('uses the production transport for writes and reports stale revisions as failures', async () => {
    const fetcher = vi.fn(async () => Response.json({ error: 'Learning changed. Read the latest revision.' }, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    const control = estateValuationTools()[3]!;
    const input = { operationId: 'exclude-00001', expectedRevision: 1, action: 'exclude_report', reportId: 'report-0001' };
    await expect(control.execute({ input: { ...input, action: 'pause' } }, exec)).rejects.toThrow('invalid arguments');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(control.execute({ input }, exec)).rejects.toThrow('Read the latest revision');
    const [url, options] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe('/estate-agents/valuations/learning/control');
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('manual');
    expect(JSON.parse(options.body as string)).toEqual(input);
  });
});
