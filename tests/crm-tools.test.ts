import { describe, expect, it, vi } from 'vitest';
import {
  assertCrmToolContract, crmToolsFromOpenApi, dshHumanConfirmationOperations, valueSpec,
} from '../packages/crm-tools/src/index.js';
import { crmToolManifest } from '../packages/crm-tools/src/manifest.js';
import { liveVoiceReadTools } from '../packages/hosted-office/src/live-voice-tools.js';

type Operation = {
  'x-crm-human'?: boolean;
  'x-crm-idempotent'?: boolean;
  requestBody?: { content: { 'application/json': { schema: unknown } } };
};


/** Only dual-listed entries carry a classification; read it structurally. */
const classificationOf = (entry: (typeof crmToolManifest)[number]): string | undefined =>
  (entry as { classification?: string }).classification;

/** Deterministic contract fixture generated from the manifest itself. */
function fixture(overrides: (operation: string, base: Operation) => Operation = (_op, base) => base) {
  const paths: Record<string, { post: Operation }> = {};
  for (const entry of crmToolManifest) {
    const base: Operation = {
      ...(classificationOf(entry) === 'human-only' ? { 'x-crm-human': true } : {}),
      ...(entry.mutates ? { 'x-crm-idempotent': true } : {}),
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'object', additionalProperties: false,
              properties: {
                input: {
                  type: 'object', additionalProperties: false,
                  properties: { id: { type: 'string', pattern: '^[a-z0-9-]+$', minLength: 1, maxLength: 40 } },
                  required: ['id'],
                },
              },
              required: ['input'],
            },
          },
        },
      },
    };
    paths[`/crm/v1/operations/${entry.operation}`] = { post: overrides(entry.operation, base) };
  }
  return { openapi: '3.1.0', paths } as Parameters<typeof assertCrmToolContract>[0];
}

describe('CRM tool registration contract', () => {
  it('classifies every dual-listed manifest operation explicitly', () => {
    const dualListed = crmToolManifest.filter(entry => dshHumanConfirmationOperations.has(entry.operation));
    expect(dualListed.length).toBe(20);
    for (const entry of dualListed) expect(classificationOf(entry), entry.operation).toBeDefined();
    expect(crmToolManifest.filter(entry => classificationOf(entry) === 'human-only').map(entry => entry.operation))
      .toContain('ledger.journal.post');
  });

  it('accepts a faithful server contract', () => {
    expect(() => assertCrmToolContract(fixture())).not.toThrow();
  });

  it('fails registration when a manifest operation is missing', () => {
    const doc = fixture((_op, base) => base);
    delete (doc.paths as Record<string, unknown>)['/crm/v1/operations/record.get'];
    expect(() => assertCrmToolContract(doc)).toThrow('missing Office operations: record.get');
  });

  it('skips (never registers) a mutating op whose server contract lacks x-crm-idempotent', () => {
    const doc = fixture((op, base) => op === 'record.create' ? { ...base, 'x-crm-idempotent': undefined } : base);
    expect(() => assertCrmToolContract(doc)).not.toThrow();
    const names = crmToolsFromOpenApi(doc, vi.fn(async () => null)).map(tool => tool.name);
    expect(names).not.toContain('crm_record_create');
    expect(names).toContain('crm_record_get');
  });

  it('still never registers a human-only op the server forgot to flag', () => {
    const doc = fixture((op, base) => op === 'ledger.journal.post' ? { ...base, 'x-crm-human': undefined } : base);
    expect(() => assertCrmToolContract(doc)).not.toThrow();
    const names = crmToolsFromOpenApi(doc, vi.fn(async () => null)).map(tool => tool.name);
    expect(names).not.toContain('crm_ledger_journal_post');
  });

  it('registers agent-safe and propose-only ops but never human-only ops', () => {
    const tools = crmToolsFromOpenApi(fixture(), vi.fn(async () => null));
    const names = tools.map(tool => tool.name);
    expect(names).toContain('crm_record_create');
    expect(names).toContain('crm_email_draft_propose');
    expect(names).toContain('crm_document_search');
    expect(names).not.toContain('crm_ledger_journal_post');
    expect(names).not.toContain('crm_ledger_period_lock');
    const humanOnly = crmToolManifest.filter(entry => classificationOf(entry) === 'human-only');
    expect(humanOnly.length).toBeGreaterThan(0);
    expect(names).toHaveLength(crmToolManifest.length - humanOnly.length);
  });

  it('skips ops the server marks human even when classified agent-safe', () => {
    const doc = fixture((op, base) => op === 'document.search' ? { ...base, 'x-crm-human': true } : base);
    const names = crmToolsFromOpenApi(doc, vi.fn(async () => null)).map(tool => tool.name);
    expect(names).not.toContain('crm_document_search');
  });

  it('is concurrency-safe only for manifest-side reads and requires idempotency for writes', async () => {
    const request = vi.fn(async (_operation: string, _options: unknown) => ({ ok: true }));
    const tools = crmToolsFromOpenApi(fixture(), request as never);
    const read = tools.find(tool => tool.name === 'crm_record_get')!;
    const write = tools.find(tool => tool.name === 'crm_record_create')!;
    const readParams = read.parameters as unknown as { properties: Record<string, unknown>; required?: string[] };
    const writeParams = write.parameters as unknown as { properties: Record<string, unknown>; required?: string[] };
    expect(readParams.properties).not.toHaveProperty('idempotency_key');
    expect(writeParams.properties).toHaveProperty('idempotency_key');
    expect(writeParams.required).toContain('idempotency_key');
    const concurrency = (tool: typeof read) => (tool as unknown as { isConcurrencySafe?: (args: unknown) => boolean }).isConcurrencySafe?.({ input: { id: 'x-1' }, idempotency_key: 'key-123456' });
    expect(concurrency(read)).toBe(true);
    expect(concurrency(write)).toBe(false);

    const exec = { agent: { id: 'session-1' }, signal: new AbortController().signal } as never;
    await write.execute({ input: { id: 'x-1' }, idempotency_key: 'key-123456' }, exec);
    expect(request).toHaveBeenCalledWith('record.create', expect.objectContaining({
      idempotencyKey: 'key-123456', sessionId: 'session-1',
    }));
  });
});

describe('valueSpec conversion', () => {
  const root = {
    components: {
      schemas: {
        Money: {
          type: 'object', additionalProperties: false,
          properties: { amount: { type: 'string', pattern: '^-?[0-9]+(\\.[0-9]{2})?$', format: 'decimal-string' } },
          required: ['amount'],
        },
        Node: {
          type: 'object', additionalProperties: false,
          properties: { children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } },
        },
      },
    },
  } as Parameters<typeof valueSpec>[1];

  it('resolves $ref against the document and folds constraints into descriptions', () => {
    const spec = valueSpec({ $ref: '#/components/schemas/Money' }, root) as unknown as {
      type: string; properties: Record<string, { type: string; description?: string }>;
    };
    expect((spec as { type?: string }).type).toBe('object');
    expect(spec.properties.amount!.type).toBe('string');
    expect(spec.properties.amount!.description).toContain('pattern ^-?[0-9]+(\\.[0-9]{2})?$');
    expect(spec.properties.amount!.description).toContain('format decimal-string');
  });

  it('fails on an unresolvable $ref', () => {
    expect(() => valueSpec({ $ref: '#/components/schemas/Missing' }, root)).toThrow('cannot be resolved');
  });

  it('terminates on recursive schemas', () => {
    const spec = valueSpec({ $ref: '#/components/schemas/Node' }, root);
    expect((spec as { type?: string }).type).toBe('object');
  });

  it('preserves numeric bounds and string lengths as description constraints', () => {
    const spec = valueSpec({ type: 'integer', minimum: 1, maximum: 10, description: 'Count' }, root) as unknown as { description?: string };
    expect(spec.description).toContain('Count');
    expect(spec.description).toContain('minimum 1');
    expect(spec.description).toContain('maximum 10');
    const text = valueSpec({ type: 'string', minLength: 2, maxLength: 5 }, root) as unknown as { description?: string };
    expect(text.description).toContain('minLength 2');
    expect(text.description).toContain('maxLength 5');
  });
});

describe('live-voice read surface parity', () => {
  it('flags exactly the non-mutating reads the gateway volatile route allows', () => {
    const flagged = crmToolManifest.filter(entry => (entry as { liveVoice?: boolean }).liveVoice === true);
    expect(flagged.length).toBeGreaterThan(0);
    for (const entry of flagged) {
      expect(entry.mutates, entry.operation).toBe(false);
      expect(classificationOf(entry), entry.operation).not.toBe('human-only');
    }
  });

  it('matches the runtime live-voice tool restriction for CRM tools', () => {
    const flaggedTools = crmToolManifest
      .filter(entry => (entry as { liveVoice?: boolean }).liveVoice === true)
      .map(entry => entry.tool)
      .sort();
    const runtimeCrmTools = liveVoiceReadTools.filter(name => name.startsWith('crm_')).sort();
    expect(runtimeCrmTools).toEqual(flaggedTools);
  });
});
