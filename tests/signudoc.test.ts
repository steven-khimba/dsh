import { describe, expect, it, vi } from 'vitest';
import { handleSignudocRequest, signudocSettings } from '../apps/gateway/src/signudoc.js';
import { environment } from './helpers.js';

const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const actor = { userId: 'alice', organisationId: 'org-a' };

async function configuredEnvironment(baseUrl = 'https://sign.example.test') {
  const context = await environment();
  Object.assign(context.env, { SIGNUDOC_BASE_URL: baseUrl, SIGNUDOC_API_KEY: 'sdk_test_key_value' });
  return context;
}

function envelopeData(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Mutual NDA',
    filename: 'NDA.pdf',
    signers: [{ ref: 'client', name: 'Steven Kearney', email: 'steven@example.test', order: 1 }],
    confirmed: true,
    send: { expiresInDays: 14 },
    ...overrides,
  };
}

function envelopeRequest(body: Record<string, unknown> | null = envelopeData(), options: {
  bytes?: Uint8Array; idempotencyKey?: string;
} = {}) {
  if (body === null) {
    return new Request('https://office.internal/signudoc/envelopes', { method: 'POST', body: '{"title":"x"}', headers: { 'content-type': 'application/json' } });
  }
  const form = new FormData();
  form.append('file', new File([new Uint8Array(options.bytes ?? pdf)], 'NDA.pdf', { type: 'application/pdf' }), 'NDA.pdf');
  form.append('data', JSON.stringify(body));
  return new Request('https://office.internal/signudoc/envelopes', {
    method: 'POST', body: form,
    ...(options.idempotencyKey === undefined ? {} : { headers: { 'idempotency-key': options.idempotencyKey } }),
  });
}

const upstreamEnvelope = {
  id: 'env-123', title: 'Mutual NDA', status: 'sent', expiresAt: '2026-12-22T09:00:00.000Z',
  pageCount: 1, files: { signed: null, certificate: null },
  signers: [{ id: 'signer-1', ref: 'client', name: 'Steven Kearney', status: 'notified', order: 1 }],
};

function stubUpstream(envelope: unknown = upstreamEnvelope) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(envelope));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('signudoc settings', () => {
  it('requires an https install and a key unless the environment is local', () => {
    expect(signudocSettings({ ENVIRONMENT: 'production' })).toBeUndefined();
    expect(signudocSettings({ ENVIRONMENT: 'production', SIGNUDOC_BASE_URL: 'http://sign.example.test', SIGNUDOC_API_KEY: 'sdk_x' })).toBeUndefined();
    expect(signudocSettings({ ENVIRONMENT: 'production', SIGNUDOC_BASE_URL: 'https://sign.example.test/', SIGNUDOC_API_KEY: 'sdk_x' }))
      .toMatchObject({ origin: 'https://sign.example.test', roles: ['owner', 'admin'] });
    expect(signudocSettings({ ENVIRONMENT: 'local', SIGNUDOC_BASE_URL: 'http://localhost:3000', SIGNUDOC_API_KEY: 'sdk_x', SIGNUDOC_ALLOWED_ROLES: 'owner,member' }))
      .toMatchObject({ origin: 'http://localhost:3000', roles: ['owner', 'member'] });
    expect(() => signudocSettings({ ENVIRONMENT: 'production', SIGNUDOC_BASE_URL: 'https://sign.example.test', SIGNUDOC_API_KEY: 'sdk_x', SIGNUDOC_MAX_FILE_BYTES: '999999999' }))
      .toThrow('Invalid deployment limit');
    expect(signudocSettings({ ENVIRONMENT: 'production', SIGNUDOC_BASE_URL: 'https://sign.example.test', SIGNUDOC_API_KEY: 'sdk_x', SIGNUDOC_MAX_FILE_BYTES: '1048576' }))
      .toMatchObject({ maxFileBytes: 1024 * 1024 });
  });
});

describe('signudoc broker', () => {
  it('reports configuration and permission without exposing the key', async () => {
    const unconfigured = await environment();
    const status = await handleSignudocRequest(unconfigured.env, actor, new Request('https://office.internal/signudoc/status'));
    expect(await status.json()).toMatchObject({ configured: false, permitted: false });

    const { env } = await configuredEnvironment();
    const configured = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/status'));
    const body = await configured.json() as Record<string, unknown>;
    expect(body).toMatchObject({ configured: true, permitted: true, origin: 'https://sign.example.test' });
    expect(JSON.stringify(body)).not.toContain('sdk_test_key_value');
  });

  it('refuses signing for a member when only owners and administrators are allowed', async () => {
    const { env, db } = await configuredEnvironment();
    db.raw.prepare("UPDATE memberships SET role='member' WHERE user_id='alice'").run();
    const fetch = stubUpstream();
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest());
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'not_permitted' } });
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('creates and sends an envelope, forwarding the key, idempotency and permitted-use confirmation', async () => {
    const { env, db } = await configuredEnvironment();
    const fetch = stubUpstream();
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData(), { idempotencyKey: 'call-1' }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: 'env-123', status: 'sent' });
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe('https://sign.example.test/api/v1/envelopes');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer sdk_test_key_value');
      expect(headers.get('idempotency-key')).toBe('call-1');
      const form = init?.body as FormData;
      const data = JSON.parse(String(form.get('data'))) as Record<string, unknown>;
      expect(data).toMatchObject({
        title: 'Mutual NDA',
        signers: [{ ref: 'client', name: 'Steven Kearney', email: 'steven@example.test', order: 1 }],
        send: { expiresInDays: 14, permittedUseConfirmed: true },
      });
      expect(db.raw.prepare("SELECT action,target_id FROM audit_events WHERE action='signudoc.envelope.sent'").get())
        .toEqual({ action: 'signudoc.envelope.sent', target_id: 'env-123' });
      expect(JSON.stringify(fetch.mock.calls.map(call => String(call[0])))).not.toContain('sdk_test_key_value');
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects a request that is not an explicit human confirmation', async () => {
    const { env } = await configuredEnvironment();
    const fetch = stubUpstream();
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData({ confirmed: false })));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects duplicate signer addresses and a signer used as a copy recipient', async () => {
    const { env } = await configuredEnvironment();
    const duplicate = envelopeData({
      signers: [
        { ref: 'a', name: 'A', email: 'same@example.test', order: 1 },
        { ref: 'b', name: 'B', email: 'same@example.test', order: 2 },
      ],
    });
    const copy = envelopeData({ copyRecipients: [{ name: 'A again', email: 'steven@example.test' }] });
    for (const body of [duplicate, copy]) {
      const response = await handleSignudocRequest(env, actor, envelopeRequest(body));
      expect(response.status).toBe(400);
    }
  });

  it('rejects a document that is not a PDF, is password protected, or exceeds the size limit', async () => {
    const { env } = await configuredEnvironment();
    const notPdf = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData(), { bytes: new TextEncoder().encode('hello world') }));
    expect(notPdf.status).toBe(415);
    expect(await notPdf.json()).toMatchObject({ error: { code: 'not_a_pdf' } });

    const encrypted = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n');
    const protectedPdf = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData(), { bytes: encrypted }));
    expect(protectedPdf.status).toBe(415);

    Object.assign(env, { SIGNUDOC_MAX_FILE_BYTES: '16' });
    const tooLarge = await handleSignudocRequest(env, actor, envelopeRequest());
    expect(tooLarge.status).toBe(413);
  });

  it('requires multipart form data', async () => {
    const { env } = await configuredEnvironment();
    const response = await handleSignudocRequest(env, actor, envelopeRequest(null));
    expect(response.status).toBe(415);
  });

  it('preserves payload-too-large responses for multipart and JSON operations', async () => {
    const { env } = await configuredEnvironment();
    Object.assign(env, { SIGNUDOC_MAX_FILE_BYTES: '16' });
    const oversizedMultipart = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData(), {
      bytes: new Uint8Array(300 * 1024).fill(0x41),
    }));
    expect(oversizedMultipart.status).toBe(413);
    expect(await oversizedMultipart.json()).toMatchObject({ error: { code: 'file_too_large' } });

    const oversizedJson = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123/void', {
      method: 'POST', body: JSON.stringify({ reason: 'x'.repeat(65 * 1024) }),
    }));
    expect(oversizedJson.status).toBe(413);
    expect(await oversizedJson.json()).toMatchObject({ error: { code: 'request_too_large' } });
  });

  it('maps a rejected key to an operator message without leaking upstream detail', async () => {
    const { env } = await configuredEnvironment();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'unauthorized', message: 'sdk_test_key_value is revoked' } }, { status: 401 })));
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest());
      expect(response.status).toBe(503);
      const body = await response.json() as Record<string, unknown>;
      expect(body).toMatchObject({ error: { code: 'signing_key_rejected' } });
      expect(JSON.stringify(body)).not.toContain('sdk_test_key_value');
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects mismatched envelope identities in successful upstream responses', async () => {
    const { env, db } = await configuredEnvironment();
    db.raw.prepare("INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at) VALUES('audit-env-123','org-a','alice','signudoc.envelope.sent','env-123','success',1)").run();
    const fetch = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/envelopes') return Response.json({ ...upstreamEnvelope, id: '../invalid' });
      if (path.endsWith('/void')) return Response.json({ ...upstreamEnvelope, id: 'env-other', status: 'voided' });
      return Response.json({ ...upstreamEnvelope, id: 'env-other', metadata: { dshOrganisationId: 'org-a' } });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const created = await handleSignudocRequest(env, actor, envelopeRequest());
      expect(created.status).toBe(502);
      expect(await created.json()).toMatchObject({ error: { code: 'signing_failed' } });

      const read = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123'));
      expect(read.status).toBe(404);

      const voided = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123/void', {
        method: 'POST', body: JSON.stringify({ reason: 'Wrong version' }),
      }));
      expect(voided.status).toBe(404);
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain('/api/v1/envelopes/env-123/void');
      expect(db.raw.prepare("SELECT count(*) AS count FROM audit_events WHERE action='signudoc.envelope.voided'").get()).toEqual({ count: 0 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('reads an envelope, lists envelopes and voids with a reason', async () => {
    const { env, db } = await configuredEnvironment();
    db.raw.prepare("INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at) VALUES('audit-env-123','org-a','alice','signudoc.envelope.sent','env-123','success',1)").run();
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/void')) {
        expect(JSON.parse(String(init?.body))).toEqual({ reason: 'Wrong version' });
        return Response.json({ ...upstreamEnvelope, status: 'voided' });
      }
      if (path === '/api/v1/envelopes') return Response.json({ data: [upstreamEnvelope], nextCursor: null });
      return Response.json(upstreamEnvelope);
    });
    vi.stubGlobal('fetch', fetch);
    try {
      const one = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123'));
      expect(await one.json()).toMatchObject({ id: 'env-123', signers: [{ ref: 'client', status: 'notified' }] });

      const list = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes?status=sent&limit=5'));
      expect(await list.json()).toMatchObject({ envelopes: [{ id: 'env-123' }], nextCursor: null });

      const voided = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123/void', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Wrong version' }),
      }));
      expect(await voided.json()).toMatchObject({ status: 'voided' });
      expect(db.raw.prepare("SELECT count(*) AS count FROM audit_events WHERE action='signudoc.envelope.voided'").get()).toEqual({ count: 1 });

      const noReason = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-123/void', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      }));
      expect(noReason.status).toBe(400);
    } finally { vi.unstubAllGlobals(); }
  });

  it('stamps the creating organisation server-side, overriding caller metadata', async () => {
    const { env } = await configuredEnvironment();
    const fetch = stubUpstream();
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest(envelopeData({ metadata: { dshOrganisationId: 'org-b', campaign: 'spring' } })));
      expect(response.status).toBe(200);
      const init = fetch.mock.calls[0]![1] as RequestInit;
      const sent = (init.body as FormData).get('data') as string;
      expect(JSON.parse(sent)).toMatchObject({ metadata: { dshOrganisationId: 'org-a', campaign: 'spring' } });
    } finally { vi.unstubAllGlobals(); }
  });

  it('hides envelopes stamped for another organisation and filters lists on a shared install', async () => {
    const { env, db } = await configuredEnvironment();
    db.raw.prepare("INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at) VALUES('audit-env-123','org-a','alice','signudoc.envelope.sent','env-123','success',1)").run();
    db.raw.prepare("INSERT INTO audit_events(id,organisation_id,user_id,action,target_id,outcome,created_at) VALUES('audit-env-conflict','org-b','bob','signudoc.envelope.sent','env-conflict','success',1)").run();
    const foreign = { ...upstreamEnvelope, id: 'env-foreign', metadata: { dshOrganisationId: 'org-b' } };
    const own = { ...upstreamEnvelope, id: 'env-own', metadata: { dshOrganisationId: 'org-a' } };
    const conflict = { ...upstreamEnvelope, id: 'env-conflict', metadata: { dshOrganisationId: 'org-a' } };
    const unknown = { ...upstreamEnvelope, id: 'env-unknown' };
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('/envelopes/env-foreign')) return Response.json(foreign);
      if (target.includes('/envelopes/env-conflict')) return Response.json(conflict);
      if (target.includes('/envelopes/env-unknown')) return Response.json(unknown);
      if (target.includes('/envelopes/env-own')) return Response.json(own);
      return Response.json({ data: [foreign, own, conflict, unknown, upstreamEnvelope], nextCursor: null });
    }));
    try {
      for (const id of ['env-foreign', 'env-conflict', 'env-unknown']) {
        const hidden = await handleSignudocRequest(env, actor, new Request(`https://office.internal/signudoc/envelopes/${id}`));
        expect(hidden.status, id).toBe(404);
        expect(await hidden.json()).toMatchObject({ error: { code: 'envelope_unavailable' } });
      }
      const ownRead = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes/env-own'));
      expect(ownRead.status).toBe(200);

      const list = await handleSignudocRequest(env, actor, new Request('https://office.internal/signudoc/envelopes'));
      const body = await list.json() as { envelopes: { id: string }[] };
      expect(body.envelopes.map(envelope => envelope.id)).toEqual(['env-own', 'env-123']);
    } finally { vi.unstubAllGlobals(); }
  });

  it('reports an unreachable install without inventing a success', async () => {
    const { env } = await configuredEnvironment();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    try {
      const response = await handleSignudocRequest(env, actor, envelopeRequest());
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { code: 'signing_unreachable' } });
    } finally { vi.unstubAllGlobals(); }
  });
});
