import type { Context } from '@deepseek-ai/cordis';
import type { SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent';
import { expect, it, vi } from 'vitest';
import { isValuationComparableSession } from '../packages/estate-agents/src/contracts.js';
import { valuationComparableResearch } from '../packages/estate-agents/src/valuation-comparable-research.js';

const criteria = { locality: 'Naas', county: 'Kildare', property_type: 'detached', valuation_date: '2026-11-20' };
const candidate = {
  address: 'Synthetic example sale', sale_date: '2026-10-02', price_eur: 475000,
  sale_source_url: 'https://example.com/sold/property', sale_source_kind: 'secondary',
  market_price_flag: 'unknown', comparison_notes: 'The declared sale price still requires verification.',
};

function createResearch() {
  const dispose = vi.fn(async () => {});
  let complete!: (value: SubagentResult) => void;
  const result = new Promise<SubagentResult>(resolve => { complete = resolve; });
  const startActivation = vi.fn(async (_request: SubagentActivationSpec) => ({ result, dispose }));
  const ctx = { subagents: { getProvider: () => ({ name: 'spawn' }), startActivation } } as unknown as Context;
  const execution = { agent: { session: { id: 'valuation-root', header: {} } }, signal: new AbortController().signal } as any;
  const research = valuationComparableResearch(ctx, id => id === 'valuation-root');
  return { ...research, execution, startActivation, complete, dispose };
}

it('starts one fresh research child, returns before it completes and collects evidence only for its parent', async () => {
  const research = createResearch();
  const other = { ...research.execution, agent: { session: { id: 'another-session', header: {} } } };
  const child = { ...research.execution, agent: { session: { id: 'valuation-root', header: { origin: 'subagent' } } } };
  await expect(research.start.execute(criteria, other)).rejects.toThrow('requires an active property valuation');
  await expect(research.start.execute(criteria, child)).rejects.toThrow('requires an active property valuation');
  await expect(research.start.execute({ ...criteria, locality: 'Oriel, W91 Y04D' }, research.execution)).rejects.toThrow();

  await expect(research.start.execute(criteria, research.execution)).resolves.toEqual({ outcome: 'started' });
  await expect(research.start.execute(criteria, research.execution)).resolves.toEqual({ outcome: 'already_started' });
  expect(research.startActivation).toHaveBeenCalledOnce();
  const request = research.startActivation.mock.calls[0]![0];
  expect(request).toMatchObject({ provider: 'spawn', delivery: 'caller', maxDepth: 1 });
  expect(request.prompt).toHaveLength(1);
  const prompt = request.prompt[0];
  const input = prompt?.type === 'text' ? prompt.text.split('\n').at(-1) : undefined;
  expect(JSON.parse(input ?? '{}')).toEqual(criteria);
  expect(isValuationComparableSession({ id: request.childId, origin: 'subagent', delegationDepth: 1 })).toBe(true);
  expect(isValuationComparableSession({ id: request.childId, delegationDepth: 1 })).toBe(false);
  await expect(research.collect.execute({}, other)).resolves.toEqual({ outcome: 'not_started' });

  const collection = research.collect.execute({}, research.execution);
  research.complete({ stopReason: 'completed', output: [], structured: { candidates: [candidate], limitations: [] } });
  await expect(collection).resolves.toMatchObject({ outcome: 'completed', evidence: { candidates: [candidate] } });
});

it.each([
  ['future sale', { sale_date: '2026-11-21' }],
  ['unreferenced official sale', { sale_source_kind: 'official_register' }],
  ['unsourced floor area', { area_sqm: 200 }],
])('keeps a %s out of the evidence returned to the parent', async (_description, changes) => {
  const research = createResearch();
  await research.start.execute(criteria, research.execution);
  const result = research.collect.execute({}, research.execution);
  research.complete({ stopReason: 'completed', output: [], structured: { candidates: [{ ...candidate, ...changes }], limitations: [] } });
  await expect(result).resolves.toEqual({ outcome: 'unavailable', reason: 'invalid_evidence' });
});

it('cancels the native activation when its parent turn ends', async () => {
  const research = createResearch();
  await research.start.execute(criteria, research.execution);
  const waiting = research.collect.execute({}, research.execution);
  research.cancel('valuation-root');
  await expect(waiting).resolves.toMatchObject({ outcome: 'unavailable' });
  expect(research.dispose).toHaveBeenCalledOnce();
  await expect(research.collect.execute({}, research.execution)).resolves.toEqual({ outcome: 'not_started' });
});
