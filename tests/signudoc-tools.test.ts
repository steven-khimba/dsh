import { readFileSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspacePdf, signudocTools } from '../packages/hosted-office/src/signudoc-tools.js';

const pdf = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n';
const envelope = {
  object: 'envelope', id: 'env-123', title: 'Mutual NDA', status: 'sent',
  signers: [{ id: 'signer-1', ref: 'client', name: 'Steven Kearney', status: 'notified' }],
};

let workspace: string;
const originalRoot = process.env.OFFICE_WORKSPACE_ROOT;
const signal = new AbortController().signal;

function execution(callId = 'call-1') {
  return {
    signal, callId, rootCallId: callId,
    agent: { id: 'agent-1', session: { id: 'session-1' } },
  } as never;
}

function questions(answer: 'send' | 'cancel' | 'timeout' | 'custom' | 'void' | 'send-for-void') {
  const ask = vi.fn(async () => {
    if (answer === 'timeout') throw new Error('The question timed out.');
    if (answer === 'void') return { answers: [{ id: 'signudoc-void-confirm', selected: ['Void'] }] };
    if (answer === 'send-for-void') return { answers: [{ id: 'signudoc-void-confirm', selected: ['Send'] }] };
    if (answer === 'cancel') return { answers: [{ id: 'signudoc-send-confirm', selected: [] }] };
    if (answer === 'custom') return { answers: [{ id: 'signudoc-send-confirm', selected: [], custom: 'yes' }] };
    return { answers: [{ id: 'signudoc-send-confirm', selected: ['Send'] }] };
  });
  return { ask } as never;
}

function tool(name: string, answer: 'send' | 'cancel' | 'timeout' | 'custom' | 'void' | 'send-for-void' = 'send') {
  const found = signudocTools(questions(answer)).find(candidate => candidate.name === name);
  if (!found) throw new Error(`missing ${name}`);
  return found as never as { execute: (args: unknown, exec: unknown) => Promise<any> };
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {}));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const sendArgs = {
  path: 'NDA.pdf',
  title: 'Mutual NDA',
  signers: [{ ref: 'client', name: 'Steven Kearney', email: 'steven@example.test' }],
  expiresInDays: 14,
};

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'dsh-signudoc-'));
  process.env.OFFICE_WORKSPACE_ROOT = workspace;
  await writeFile(join(workspace, 'NDA.pdf'), pdf);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (originalRoot === undefined) delete process.env.OFFICE_WORKSPACE_ROOT;
  else process.env.OFFICE_WORKSPACE_ROOT = originalRoot;
  await rm(workspace, { recursive: true, force: true });
});

describe('SignuDoc tools', () => {
  it('tells the model that the card is the confirmation and that only an envelope id proves a send', () => {
    const persona = readFileSync('runtime/persona.mjs', 'utf8');
    expect(persona).toContain('Document signing is a real external effect');
    expect(persona).toContain('The card is the confirmation');
    expect(persona).toContain('only real when the tool result contains an envelope id');
    expect(persona).toContain('Keep signer addresses and document contents out of tool feedback and logs');
  });

  it('exposes the reviewed tool roster and asks before sending', async () => {
    expect(signudocTools(questions('send')).map(candidate => candidate.name)).toEqual([
      'signudoc_status', 'signudoc_send', 'signudoc_envelope', 'signudoc_list', 'signudoc_remind', 'signudoc_void',
    ]);
    const fetch = stubFetch(() => Response.json(envelope));
    const result = await tool('signudoc_send').execute(sendArgs, execution());
    expect(result).toMatchObject({ outcome: 'sent', envelope: { id: 'env-123', status: 'sent' } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('http://office.internal/signudoc/envelopes');
    const form = init?.body as FormData;
    const data = JSON.parse(String(form.get('data'))) as Record<string, unknown>;
    expect(data).toMatchObject({
      title: 'Mutual NDA', filename: 'NDA.pdf', confirmed: true,
      signers: [{ ref: 'client', name: 'Steven Kearney', email: 'steven@example.test', order: 1 }],
      send: { expiresInDays: 14 },
    });
    expect((form.get('file') as File).size).toBeGreaterThan(0);
  });

  it('never calls the broker when the person cancels, times out or types another answer', async () => {
    for (const answer of ['cancel', 'timeout', 'custom'] as const) {
      const fetch = stubFetch(() => Response.json(envelope));
      const result = await tool('signudoc_send', answer).execute(sendArgs, execution());
      expect(result).toEqual({ outcome: 'cancelled', reason: expect.stringContaining('did not confirm') });
      expect(fetch).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it('reuses the call id as the idempotency key so a retry cannot create a second envelope', async () => {
    const fetch = stubFetch(() => Response.json(envelope));
    await tool('signudoc_send').execute(sendArgs, execution('call-9'));
    await tool('signudoc_send').execute(sendArgs, execution('call-9'));
    const keys = fetch.mock.calls.map(call => new Headers(call[1]?.headers).get('idempotency-key'));
    expect(keys).toEqual(['signudoc:session-1:call-9', 'signudoc:session-1:call-9']);
  });

  it('rejects a non-PDF and a path outside the workspace before calling the broker', async () => {
    await writeFile(join(workspace, 'notes.txt'), 'plain text');
    const fetch = stubFetch(() => Response.json(envelope));
    await expect(tool('signudoc_send').execute({ ...sendArgs, path: 'notes.txt' }, execution()))
      .rejects.toThrow('Only PDF documents');
    await expect(tool('signudoc_send').execute({ ...sendArgs, path: '../escape.pdf' }, execution()))
      .rejects.toThrow('saved workspace PDF path');
    await expect(readWorkspacePdf('missing.pdf', signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves a relative workspace root before enforcing file containment', async () => {
    process.env.OFFICE_WORKSPACE_ROOT = relative(process.cwd(), workspace);

    const document = await readWorkspacePdf('NDA.pdf', signal);

    expect(document.name).toBe('NDA.pdf');
    expect(document.bytes.toString()).toBe(pdf);
  });

  it('rejects a linked workspace PDF', async () => {
    await symlink('NDA.pdf', join(workspace, 'linked.pdf'));

    await expect(readWorkspacePdf('linked.pdf', signal)).rejects.toThrow('Linked workspace files');
  });

  it('surfaces a broker refusal as a plain failure instead of a claimed send', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'signing_key_rejected', message: 'SignuDoc rejected the configured API key.' } }, { status: 503 })));
    await expect(tool('signudoc_send').execute(sendArgs, execution())).rejects.toThrow('SignuDoc rejected the configured API key.');
  });

  it('requires confirmation before voiding an envelope', async () => {
    const fetch = stubFetch(() => Response.json({ ...envelope, status: 'voided' }));
    const cancelled = await tool('signudoc_void', 'cancel').execute({ envelopeId: 'env-123', reason: 'Wrong version' }, execution());
    expect(cancelled).toMatchObject({ outcome: 'cancelled' });
    expect(fetch).not.toHaveBeenCalled();
    const voided = await tool('signudoc_void', 'void').execute({ envelopeId: 'env-123', reason: 'Wrong version' }, execution());
    expect(voided).toMatchObject({ status: 'voided' });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ reason: 'Wrong version' });
  });

  it('uses a dedicated Void confirmation, never the Send label', async () => {
    const fetch = stubFetch(() => Response.json({ ...envelope, status: 'voided' }));
    const declined = await tool('signudoc_void', 'send-for-void').execute({ envelopeId: 'env-123', reason: 'Wrong version' }, execution());
    expect(declined).toMatchObject({ outcome: 'cancelled' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows the confirmed document path, size and digest in the confirmation question', async () => {
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256').update(pdf).digest('hex');
    let question: any;
    const ask = vi.fn(async (input: any) => {
      question = input.questions[0];
      return { answers: [{ id: 'signudoc-send-confirm', selected: ['Send'] }] };
    });
    stubFetch(() => Response.json(envelope));
    const found = signudocTools({ ask } as never).find(candidate => candidate.name === 'signudoc_send') as never as { execute: (args: unknown, exec: unknown) => Promise<any> };
    await found.execute(sendArgs, execution());
    expect(question.id).toBe('signudoc-send-confirm');
    expect(question.detail).toContain(`NDA.pdf (${Buffer.byteLength(pdf)} bytes, sha256 ${digest})`);
  });

  it('re-reads the document after confirmation and refuses a changed version', async () => {
    const ask = vi.fn(async () => {
      await writeFile(join(workspace, 'NDA.pdf'), '%PDF-1.4\nchanged after confirmation\n');
      return { answers: [{ id: 'signudoc-send-confirm', selected: ['Send'] }] };
    });
    const fetch = stubFetch(() => Response.json(envelope));
    const found = signudocTools({ ask } as never).find(candidate => candidate.name === 'signudoc_send') as never as { execute: (args: unknown, exec: unknown) => Promise<any> };
    await expect(found.execute(sendArgs, execution())).rejects.toThrow('changed after confirmation');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed on an invalid OFFICE_SIGNUDOC_MAX_FILE_BYTES deployment limit', async () => {
    const prior = process.env.OFFICE_SIGNUDOC_MAX_FILE_BYTES;
    process.env.OFFICE_SIGNUDOC_MAX_FILE_BYTES = 'not-a-number';
    try {
      const fetch = stubFetch(() => Response.json(envelope));
      await expect(tool('signudoc_send').execute(sendArgs, execution()))
        .rejects.toThrow('Invalid OFFICE_SIGNUDOC_MAX_FILE_BYTES deployment limit');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.OFFICE_SIGNUDOC_MAX_FILE_BYTES;
      else process.env.OFFICE_SIGNUDOC_MAX_FILE_BYTES = prior;
    }
  });
});
