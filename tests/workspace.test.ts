import { describe, it, expect, vi } from 'vitest';
import { nextScheduleWakeAt } from '../apps/gateway/src/workspace-schedule.js';
import { hash } from '../apps/gateway/src/security.js';
import { database, environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { Workspace } from '../apps/gateway/src/workspace.js';

async function fixture(initialise = true) {
  const f = await createWorkspaceFixture({ initialise });
  const { workspace } = f;
  const request = (path: string, body: unknown, epoch = 'current') => workspace.runtimeRequest(new Request(`http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) }), epoch);
  return { ...f, request };
}

async function createBrowserGrant(db: Awaited<ReturnType<typeof environment>>['db'], workspaceId: string) {
  const sessionHash = await hash('alice');
  const workspaceGrantHash = await hash('workspace-browser-grant');
  db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
    .run(workspaceGrantHash, workspaceId, sessionHash, Math.floor(Date.now() / 1000) + 3600);
  return { sessionHash, workspaceGrantHash };
}

describe('workspace lifecycle races', () => {
  it('lists older ready files after more than 500 newer files', async () => {
    const { workspace } = await fixture();
    const sql = (workspace as any).ctx.storage.sql;
    for (let i = 0; i < 501; i += 1) {
      sql.exec("INSERT INTO office_artifacts(id,filename,key,bytes,content_type,digest,status,kind,created_at,created_at_ms) VALUES(?,?,?,?,?,?,'ready','generated',?,?)",
        `file-${i}`, `file-${i}.txt`, `key-${i}`, 1, 'text/plain', 'a'.repeat(64), i, i * 1000);
    }
    expect(workspace.listArtifacts()).toHaveLength(501);
    const propertyFiles = await workspace.propertyFiles();
    expect(propertyFiles).toHaveLength(501);
    expect(propertyFiles.at(-1)).toMatchObject({ artifactId: 'file-0' });
  });
  it('upgrades a populated historical session store additively and idempotently', () => {
    const sql = database();
    sql.raw.exec(`CREATE TABLE office_sessions (id TEXT PRIMARY KEY,header TEXT NOT NULL,inherited INTEGER NOT NULL,next_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO office_sessions VALUES('old','{"id":"old","createdAt":1000}',0,0);`);

    const store = new WorkspaceStore(sql.storage as any);
    const columns = sql.raw.prepare('PRAGMA table_info(office_sessions)').all().map(row => row.name);

    expect(columns).toEqual(expect.arrayContaining([
      'property_id', 'instruction_id', 'bound_property_revision', 'bound_instruction_revision', 'bound_at',
      'bound_event_seq', 'binding_receipt', 'binding_mode', 'result_refs_json',
    ]));
    expect(store.session('old')).toMatchObject({ header: { id: 'old' }, eventCount: 0 });
    expect(store.sessionBinding('old')).toBeNull();
    expect(sql.raw.prepare('SELECT result_refs_json FROM office_sessions WHERE id=?').get('old'))
      .toEqual({ result_refs_json: '[]' });
    expect(new WorkspaceStore(sql.storage as any).session('old')).not.toBeNull();
  });

  it('upgrades a populated historical artifact store without losing its rows', async () => {
    const fixture = await environment();
    const sql = database();
    sql.raw.exec(`CREATE TABLE office_artifacts (
      id TEXT PRIMARY KEY,filename TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL,
      content_type TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL
    );
    INSERT INTO office_artifacts VALUES('artifact-1','legacy.txt','legacy-key',6,'text/plain','${'a'.repeat(64)}','ready','generated',123);`);

    const context = { storage: sql.storage, container: { running: false } } as any;
    expect(() => new Workspace(context, fixture.env)).not.toThrow();
    expect(sql.raw.prepare('PRAGMA table_info(office_artifacts)').all().map(row => row.name))
      .toContain('created_at_ms');
    expect(sql.raw.prepare('SELECT id,filename,created_at,created_at_ms FROM office_artifacts').all()).toEqual([
      { id: 'artifact-1', filename: 'legacy.txt', created_at: 123, created_at_ms: 123000 },
    ]);
    expect(() => new Workspace(context, fixture.env)).not.toThrow();
    expect(sql.raw.prepare('SELECT created_at_ms FROM office_artifacts WHERE id=?').get('artifact-1'))
      .toEqual({ created_at_ms: 123000 });
  });

  it('binds a fresh conversation immutably and retries the same launch receipt idempotently', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'property-chat', createdAt: 1000 } });
    const input = {
      sessionId: 'property-chat', propertyId: 'property-1', instructionId: 'instruction-1',
      propertyRevision: 3, instructionRevision: 7, receipt: 'launch-receipt-1', bindingMode: 'launch' as const,
    };

    const first = await workspace.bindPropertySession(input);
    const retry = await workspace.bindPropertySession(input);

    expect(retry).toEqual(first);
    expect(first).toMatchObject({
      sessionId: 'property-chat', propertyId: 'property-1', instructionId: 'instruction-1', propertyRevision: 3,
      instructionRevision: 7, boundEventSeq: 0, bindingMode: 'launch',
    });
    expect(await workspace.propertySessionContext('property-chat')).toEqual(first);
    expect(await workspace.listPropertySessions('property-1', 'instruction-1')).toEqual([
      expect.objectContaining({ sessionId: 'property-chat', title: 'Untitled conversation' }),
    ]);
    await expect(workspace.bindPropertySession({ ...input, instructionId: 'instruction-2', instructionRevision: 1 }))
      .rejects.toThrow('already linked');
  });

  it('reuses the private valuation draft and binds the handoff to that workspace without transcript data', async () => {
    const { workspace, request, values } = await fixture();
    const id = '019aa333-3333-4333-8333-333333333333';
    const differentCase = '019aa444-4444-4444-8444-444444444444';
    await request('/sessions', { header: { id: 'draft', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'competing-draft', createdAt: 1001 } });
    expect(await workspace.bindValuationDraftSession(id, 'subject', 'draft')).toBe('draft');
    expect(await workspace.bindValuationDraftSession(id, 'subject', 'competing-draft')).toBe('draft');
    expect(await workspace.bindValuationDraftSession(differentCase, 'subject', 'draft')).toBeNull();
    expect(await workspace.valuationDraftSession(id, 'subject')).toBe('draft');
    expect(await workspace.valuationDraftSession(id, 'changed-subject')).toBeNull();
    expect(await workspace.propertySessionContext('draft')).toBeNull();

    const token = await workspace.startValuationEnquiryHandoff('draft');
    expect(token).toEqual(expect.any(String));
    expect(await workspace.valuationEnquiryHandoff(token!)).toEqual({ valuationId: id, propertyId: null });
    const secondWorkspace = await fixture();
    expect(await secondWorkspace.workspace.valuationEnquiryHandoff(token!)).toBeNull();
    expect(await workspace.startValuationEnquiryHandoff('competing-draft')).toBeNull();
    expect(JSON.stringify(values.get('valuation-enquiry-handoffs'))).not.toContain(id);
    await workspace.deleteHistory('draft');
    expect(await workspace.valuationDraftSession(id, 'subject')).toBeNull();
    expect(await workspace.valuationEnquiryHandoff(token!)).toBeNull();
    expect(values.has('valuation-enquiry-handoffs')).toBe(false);
  });

  it('accepts only the exact hosted native bootstrap history as a fresh property launch', async () => {
    const { workspace, request } = await fixture();
    const bootstrap = [
      { seq: 0, time: 1001, type: 'permission/preset', data: { preset: 'danger-full-access' } },
      { seq: 1, time: 1002, type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
      { seq: 2, time: 1003, type: 'approval/policy', data: { policy: 'never' } },
    ];
    const input = (sessionId: string) => ({
      sessionId, propertyId: 'property-1', propertyRevision: 1,
      receipt: `${sessionId}-receipt`, bindingMode: 'launch' as const,
    });
    const expectRejected = async (sessionId: string, events: unknown[], inheritedEventCount = 0) => {
      await request('/sessions', { header: { id: sessionId, createdAt: 1000 }, inheritedEventCount });
      if (events.length) await request(`/sessions/${sessionId}/append`, events);
      await expect(workspace.bindPropertySession(input(sessionId))).rejects.toThrow('requires a new conversation');
    };

    await request('/sessions', { header: { id: 'native-bootstrap', createdAt: 1000 } });
    await request('/sessions/native-bootstrap/append', bootstrap);
    await expect(workspace.bindPropertySession(input('native-bootstrap')))
      .resolves.toMatchObject({ boundEventSeq: 3 });

    await expectRejected('bootstrap-missing', bootstrap.slice(0, 2));
    await expectRejected('bootstrap-reordered', [
      { ...bootstrap[1]!, seq: 0 }, { ...bootstrap[0]!, seq: 1 }, bootstrap[2]!,
    ]);
    await expectRejected('bootstrap-root-extra', [{ ...bootstrap[0]!, forged: true }, bootstrap[1]!, bootstrap[2]!]);
    await expectRejected('bootstrap-data-extra', [
      { ...bootstrap[0]!, data: { preset: 'danger-full-access', source: 'forged' } }, bootstrap[1]!, bootstrap[2]!,
    ]);
    for (const [sessionId, index, data] of [
      ['bootstrap-wrong-preset', 0, { preset: 'custom' }],
      ['bootstrap-wrong-mode', 1, { mode: 'read-only' }],
      ['bootstrap-wrong-policy', 2, { policy: 'on-request' }],
    ] as const) {
      await expectRejected(sessionId, bootstrap.map((event, eventIndex) => eventIndex === index ? { ...event, data } : event));
    }
    for (const [sessionId, type] of [
      ['bootstrap-user-message', 'user/message'], ['bootstrap-tool-call', 'tool/call'],
      ['bootstrap-title', 'session/title'], ['bootstrap-unknown', 'future/bootstrap'],
    ] as const) {
      await expectRejected(sessionId, [...bootstrap, { seq: 3, time: 1004, type, data: {} }]);
    }
    await expectRejected('bootstrap-inherited', bootstrap, 1);
  });

  it('links an existing idle conversation forward-only and rejects unsafe binding states', async () => {
    const { workspace, request, values } = await fixture();
    await request('/sessions', { header: { id: 'existing-chat', createdAt: 1000 } });
    await request('/sessions/existing-chat/append', [{ seq: 0, time: 2000, type: 'session/title', data: { title: 'Existing work' } }]);
    const manual = {
      sessionId: 'existing-chat', propertyId: 'property-1', propertyRevision: 4,
      receipt: 'manual-confirmation-1', bindingMode: 'manual' as const,
    };
    expect(await workspace.bindPropertySession(manual)).toMatchObject({ boundEventSeq: 1, bindingMode: 'manual' });

    await request('/sessions', { header: { id: 'nonempty-launch', createdAt: 1000 } });
    await request('/sessions/nonempty-launch/append', [{ seq: 0, time: 2000, type: 'session/title', data: { title: 'Do not reuse' } }]);
    await expect(workspace.bindPropertySession({ ...manual, sessionId: 'nonempty-launch', receipt: 'launch-receipt-2', bindingMode: 'launch' }))
      .rejects.toThrow('requires a new conversation');

    await request('/sessions', { header: { id: 'pending-chat', createdAt: 1000 } });
    await request('/prompt-receipts/claim', {
      sessionId: 'pending-chat', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime-1',
    });
    await expect(workspace.bindPropertySession({ ...manual, sessionId: 'pending-chat', receipt: 'manual-confirmation-2' }))
      .rejects.toThrow('pending message');

    await request('/sessions', { header: { id: 'running-chat', createdAt: 1000 } });
    values.set('run', { sessionId: 'running-chat', startedAt: 1 });
    await expect(workspace.bindPropertySession({ ...manual, sessionId: 'running-chat', receipt: 'manual-confirmation-3' }))
      .rejects.toThrow('running conversation');
  });

  it('fences run start, prompt claim and event append while a property bind is in flight', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'binding-chat', createdAt: 1000 } });
    const storage = (workspace as any).ctx.storage;
    const transaction = storage.transaction.bind(storage);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const bindingEntered = new Promise<void>(resolve => { entered = resolve; });
    let pauseNext = true;
    storage.transaction = async (callback: unknown) => {
      if (pauseNext) {
        pauseNext = false;
        entered();
        await gate;
      }
      return transaction(callback);
    };
    const binding = workspace.bindPropertySession({
      sessionId: 'binding-chat', propertyId: 'property-1', propertyRevision: 1,
      receipt: 'binding-race-receipt', bindingMode: 'launch',
    });
    await bindingEntered;

    expect((await request('/run/start', { sessionId: 'binding-chat' })).status).toBe(409);
    expect((await request('/prompt-receipts/claim', {
      sessionId: 'binding-chat', requestId: 'request-race', fingerprint: 'a'.repeat(64), owner: 'runtime-1',
    })).status).toBe(409);
    expect((await request('/sessions/binding-chat/append', [{
      seq: 0, time: 2000, type: 'session/title', data: { title: 'Must not append during binding' },
    }])).status).toBe(409);

    release();
    await expect(binding).resolves.toMatchObject({ sessionId: 'binding-chat', boundEventSeq: 0 });
  });

  it('does not expose a runtime route that can create or change a property binding', async () => {
    const { request } = await fixture();
    await request('/sessions', { header: { id: 'private-chat', createdAt: 1000 } });
    expect((await request('/sessions/private-chat/property-binding', {
      propertyId: 'property-1', propertyRevision: 1, receipt: 'bypass-attempt', bindingMode: 'manual',
    })).status).toBe(403);
  });
  it('inherits only the active root binding through a valid delegated session lineage', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'active-property-chat', createdAt: 1000, delegationDepth: 0 } });
    await request('/sessions', { header: {
      id: 'child-agent', createdAt: 1100, origin: 'subagent', parentSession: 'active-property-chat', delegationDepth: 1,
    } });
    await request('/sessions', { header: {
      id: 'grandchild-agent', createdAt: 1200, origin: 'subagent', parentSession: 'child-agent', delegationDepth: 2,
    } });
    await workspace.bindPropertySession({
      sessionId: 'active-property-chat', propertyId: 'property-1', propertyRevision: 2,
      receipt: 'active-binding-receipt', bindingMode: 'launch',
    });
    await request('/run/start', { sessionId: 'active-property-chat' });

    expect((await request('/run/start', { sessionId: 'child-agent' })).status).toBe(200);
    await expect(workspace.activePropertySessionContext('active-property-chat')).resolves.toMatchObject({
      propertyId: 'property-1', propertyRevision: 2,
    });
    await expect(workspace.activePropertySessionContext('child-agent')).resolves.toMatchObject({
      sessionId: 'active-property-chat', propertyId: 'property-1', propertyRevision: 2,
    });
    await expect(workspace.activePropertySessionContext('grandchild-agent')).resolves.toMatchObject({
      sessionId: 'active-property-chat', propertyId: 'property-1', propertyRevision: 2,
    });
    await expect(workspace.activePropertySessionContext('another-chat')).rejects.toThrow('unavailable');
  });
  it('rejects forged, malformed and directly bound delegated lineages', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'root-chat', createdAt: 1000 } });
    await request('/sessions', { header: {
      id: 'ordinary-fork', createdAt: 1100, parentSession: 'root-chat', delegationDepth: 1,
    } });
    await request('/sessions', { header: {
      id: 'depth-skip', createdAt: 1200, origin: 'subagent', parentSession: 'root-chat', delegationDepth: 2,
    } });
    await request('/sessions', { header: {
      id: 'delegated', createdAt: 1300, origin: 'subagent', parentSession: 'root-chat', delegationDepth: 1,
    } });
    await workspace.bindPropertySession({
      sessionId: 'root-chat', propertyId: 'property-1', propertyRevision: 2,
      receipt: 'root-binding-receipt', bindingMode: 'launch',
    });
    await request('/run/start', { sessionId: 'root-chat' });

    await expect(workspace.activePropertySessionContext('ordinary-fork')).rejects.toThrow('Invalid subagent session lineage');
    await expect(workspace.activePropertySessionContext('depth-skip')).rejects.toThrow('Invalid subagent session lineage');
    expect((await request('/run/start', { sessionId: 'ordinary-fork' })).status).toBe(409);
    expect((await request('/run/start', { sessionId: 'depth-skip' })).status).toBe(409);
    await request('/run/end', { sessionId: 'root-chat' });
    expect((await request('/run/start', { sessionId: 'delegated' })).status).toBe(409);
    expect((await request('/run/start', { sessionId: 'missing-session' })).status).toBe(409);
    await expect(workspace.bindPropertySession({
      sessionId: 'delegated', propertyId: 'property-1', propertyRevision: 2,
      receipt: 'delegated-binding-receipt', bindingMode: 'manual',
    })).rejects.toThrow('delegated conversation cannot be linked directly');
  });
  it('atomically commits exact presented bytes and keeps retries and suffix writes ordered', async () => {
    const { workspace, request } = await fixture();
    const objects = new Map<string, Uint8Array>();
    (workspace as any).env.FILES = {
      put: vi.fn(async (key: string, bytes: Uint8Array) => { objects.set(key, bytes.slice()); }),
      get: vi.fn(async (key: string) => {
        const bytes = objects.get(key);
        return bytes ? { body: new Blob([bytes]).stream() } : null;
      }),
      delete: vi.fn(async (key: string) => { objects.delete(key); }),
    };
    await request('/sessions', { header: { id: 'exact-result-chat', createdAt: 1000 } });
    await workspace.bindPropertySession({
      sessionId: 'exact-result-chat', propertyId: 'property-1', instructionId: 'instruction-1',
      propertyRevision: 2, instructionRevision: 4, receipt: 'exact-result-binding', bindingMode: 'launch',
    });
    const artifact = await workspace.putArtifact(
      'output/exact.pdf', new TextEncoder().encode('presented exact bytes'), 'application/pdf', 'generated', 'current',
    );
    await request('/run/start', { sessionId: 'exact-result-chat' });
    const event = {
      seq: 0, time: 1234, type: 'deliverables/presented',
      data: { turn: 1, callId: 'exact-present-call', files: [{ path: '/workspace/output/exact.pdf', exact: true }] },
    };
    const artifacts = [{
      artifactId: artifact.id, filename: artifact.filename, contentType: 'application/pdf',
      bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version,
    }];
    expect((await request('/result-refs/present', { sessionId: 'exact-result-chat', event, artifacts })).status).toBe(200);
    // A lost response retries the same atomic command without duplicating the event or reference.
    expect((await request('/result-refs/present', { sessionId: 'exact-result-chat', event, artifacts })).status).toBe(200);
    const [reference] = await workspace.propertyResults('exact-result-chat');
    expect(reference).toMatchObject({
      filename: 'output/exact.pdf', digest: artifact.digest, artifactVersion: artifact.version,
      propertyId: 'property-1', instructionId: 'instruction-1', attributed: true,
      presentationVerified: true, presentedEventSeq: 0,
    });
    expect(reference!.createdAt).not.toBe(event.time);

    // The generic writer may retry the committed prefix and append its suffix,
    // but it may never introduce a new presented event itself.
    expect((await request('/sessions/exact-result-chat/append', [
      event,
      { seq: 1, time: 1235, type: 'session/title', data: { title: 'Exact result' } },
    ])).status).toBe(200);
    await expect(request('/sessions/exact-result-chat/append', [{
      ...event, seq: 2, data: { ...event.data, callId: 'forged-present' },
    }])).rejects.toThrow('exact-byte presentation command');

    // Overwriting the workspace path cannot move the native event card.
    await workspace.putArtifact(
      'output/exact.pdf', new TextEncoder().encode('replacement bytes'), 'application/pdf', 'generated', 'current',
    );
    const preview = await workspace.propertyResultAtEvent('exact-result-chat', 0, 0);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe('presented exact bytes');
    expect(preview.headers.get('x-office-result-digest')).toBe(artifact.digest);
  });

  it('commits and idempotently retries an exact unbound presentation without property attribution', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'unbound-exact-chat', createdAt: 1000 } });
    const artifact = await workspace.putArtifact(
      'unbound.txt', new TextEncoder().encode('unbound exact'), 'text/plain', 'generated', 'current',
    );
    await request('/run/start', { sessionId: 'unbound-exact-chat' });
    const event = {
      seq: 0, time: 9999, type: 'deliverables/presented',
      data: { turn: 1, callId: 'unbound-present', files: [{ path: '/workspace/unbound.txt', exact: true }] },
    };
    const artifacts = [{
      artifactId: artifact.id, filename: artifact.filename, contentType: 'text/plain', bytes: artifact.bytes,
      digest: artifact.digest, artifactVersion: artifact.version,
    }];
    expect((await request('/result-refs/present', { sessionId: 'unbound-exact-chat', event, artifacts })).status).toBe(200);
    expect((await request('/result-refs/present', { sessionId: 'unbound-exact-chat', event, artifacts })).status).toBe(200);
    expect(await workspace.propertyResults('unbound-exact-chat')).toEqual([
      expect.objectContaining({
        propertyId: null, instructionId: null, attributed: false,
        presentationVerified: true, presentedEventSeq: 0,
      }),
    ]);
  });
  it('keeps legacy unverified references untrusted while allowing a later exact presentation', async () => {
    const { workspace, request } = await fixture();
    const sessionId = 'legacy-result-chat';
    await request('/sessions', { header: { id: sessionId, createdAt: 1000 } });
    const artifact = await workspace.putArtifact(
      'legacy.txt', new TextEncoder().encode('legacy bytes'), 'text/plain', 'generated', 'current',
    );
    const legacyReference = {
      referenceId: crypto.randomUUID(), artifactId: artifact.id, filename: artifact.filename,
      contentType: 'text/plain', bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version,
      propertyId: null, instructionId: null, attributed: false, presentationVerified: false,
      presentedEventSeq: 41, createdAt: 1000,
    };
    (workspace as any).ctx.storage.sql.exec(
      'UPDATE office_sessions SET result_refs_json=? WHERE id=?', JSON.stringify([legacyReference]), sessionId,
    );

    const { artifactId: _artifactId, ...publicLegacyReference } = legacyReference;
    expect(await workspace.propertyResults(sessionId)).toEqual([publicLegacyReference]);
    expect((await workspace.propertyResultAtEvent(sessionId, 41, 0)).status).toBe(404);

    await request('/run/start', { sessionId });
    const event = {
      seq: 0, time: 2000, type: 'deliverables/presented',
      data: { turn: 1, callId: 'exact-after-legacy', files: [{ path: '/workspace/legacy.txt', exact: true }] },
    };
    const exactArtifact = [{
      artifactId: artifact.id, filename: artifact.filename, contentType: 'text/plain',
      bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version,
    }];
    expect((await request('/result-refs/present', { sessionId, event, artifacts: exactArtifact })).status).toBe(200);
    expect((await workspace.propertyResults(sessionId)).map(reference => reference.presentationVerified)).toEqual([true, false]);
    expect((await workspace.propertyResultAtEvent(sessionId, 41, 0)).status).toBe(404);
  });
  it('backfills and lists a populated historical artifact after reopening the workspace', async () => {
    const { workspace } = await fixture();
    const artifact = await workspace.putArtifact(
      'old-timestamp.txt', new TextEncoder().encode('old timestamp'), 'text/plain', 'generated', 'current',
    );
    const context = (workspace as any).ctx;
    const stored = context.storage.sql.exec(
      'SELECT created_at FROM office_artifacts WHERE id=?', artifact.id,
    ).toArray()[0] as { created_at: number };
    context.storage.sql.exec(
      'UPDATE office_artifacts SET created_at_ms=NULL WHERE id=?', artifact.id,
    );
    const reopened = new Workspace({ storage: context.storage, container: { running: false } } as any, (workspace as any).env);

    await expect(reopened.propertyFiles()).resolves.toEqual([
      expect.objectContaining({
        artifactId: artifact.id, filename: artifact.filename, createdAt: stored.created_at * 1000,
      }),
    ]);
  });
  it('keeps old MIME-pinned bytes while presenting an exact typed copy of a generic sync', async () => {
    const { workspace, request } = await fixture();
    const objects = new Map<string, Uint8Array>();
    (workspace as any).env.FILES = {
      put: vi.fn(async (key: string, value: Uint8Array) => { objects.set(key, value.slice()); }),
      get: vi.fn(async (key: string) => objects.has(key) ? { body: new Blob([objects.get(key)!]).stream() } : null),
      delete: vi.fn(async (key: string) => { objects.delete(key); }),
    };
    const sessionId = 'mime-promotion-chat', filename = 'output/result.txt';
    const bytes = new TextEncoder().encode('same immutable result bytes');
    await request('/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await request('/run/start', { sessionId });
    const upload = async (contentType: string) => (await workspace.runtimeRequest(new Request('http://office.internal/files', {
      method: 'POST', headers: { 'content-type': contentType, 'x-filename': encodeURIComponent(filename), 'x-file-kind': 'generated' }, body: bytes,
    }), 'current')).json() as Promise<{ id: string; filename: string; contentType: string; bytes: number; digest: string; version: number }>;
    const generic = await upload('application/octet-stream');
    const tuple = (artifact: typeof generic) => ({ artifactId: artifact.id, filename: artifact.filename,
      contentType: artifact.contentType, bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version });
    const event = (seq: number, callId: string) => ({ seq, time: 2000 + seq, type: 'deliverables/presented',
      data: { turn: 1, callId, files: [{ path: `/workspace/${filename}`, exact: true }] } });
    expect((await request('/result-refs/present', { sessionId, event: event(0, 'old-mime'), artifacts: [tuple(generic)] })).status).toBe(200);
    const exact = await upload('text/plain');
    expect(exact).toMatchObject({ filename, contentType: 'text/plain', bytes: generic.bytes, digest: generic.digest });
    expect(exact.id).not.toBe(generic.id);
    expect((await request('/result-refs/present', { sessionId, event: event(1, 'exact-mime'), artifacts: [tuple(exact)] })).status).toBe(200);
    const references = await workspace.propertyResults(sessionId);
    expect(references.map(reference => reference.contentType)).toEqual(['text/plain', 'application/octet-stream']);
    for (const contentType of ['application/octet-stream', 'text/plain']) {
      const reference = references.find(candidate => candidate.contentType === contentType)!;
      const preview = await workspace.propertyResult(sessionId, reference.referenceId);
      expect(preview.headers.get('content-type')).toBe(contentType);
      expect(await preview.text()).toBe('same immutable result bytes');
    }
  });
  it('rejects unscoped or inexact atomic presentations without advancing history and derives valid descendant scope from its root', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'scope-root', createdAt: 1000, delegationDepth: 0 } });
    await request('/sessions', { header: { id: 'scope-child', createdAt: 1001, origin: 'subagent', parentSession: 'scope-root', delegationDepth: 1 } });
    await request('/sessions', { header: { id: 'scope-unrelated', createdAt: 1002 } });
    await request('/sessions', { header: { id: 'scope-malformed', createdAt: 1003, parentSession: 'scope-root', delegationDepth: 1 } });
    await workspace.bindPropertySession({
      sessionId: 'scope-root', propertyId: 'property-root', instructionId: 'instruction-root',
      propertyRevision: 3, instructionRevision: 5, receipt: 'scope-root-binding', bindingMode: 'launch',
    });
    const artifact = await workspace.putArtifact('scope.txt', new TextEncoder().encode('scoped bytes'), 'text/plain', 'generated', 'current');
    const tuple = { artifactId: artifact.id, filename: artifact.filename, contentType: 'text/plain', bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version };
    const event = (sessionId: string, path = '/workspace/scope.txt') => ({
      seq: 0, time: 5000, type: 'deliverables/presented',
      data: { turn: 1, callId: `present-${sessionId}`, files: [{ path, exact: true }] },
    });
    const state = (sessionId: string) => (workspace as any).ctx.storage.sql.exec(
      'SELECT next_seq,result_refs_json,(SELECT COUNT(*) FROM office_events WHERE session_id=?) AS events FROM office_sessions WHERE id=?',
      sessionId, sessionId,
    ).toArray()[0];
    const rejectUnchanged = async (sessionId: string, exactEvent: unknown, artifacts: unknown[]) => {
      const before = state(sessionId);
      expect((await request('/result-refs/present', { sessionId, event: exactEvent, artifacts })).status).toBe(409);
      expect(state(sessionId)).toEqual(before);
    };

    await rejectUnchanged('scope-child', event('scope-child'), [tuple]);
    await request('/run/start', { sessionId: 'scope-root' });
    await request('/run/end', { sessionId: 'scope-root' });
    await rejectUnchanged('scope-child', event('scope-child'), [tuple]);
    await request('/run/start', { sessionId: 'scope-root' });
    await rejectUnchanged('scope-unrelated', event('scope-unrelated'), [tuple]);
    await rejectUnchanged('scope-malformed', event('scope-malformed'), [tuple]);
    await rejectUnchanged('scope-child', event('scope-child', '/workspace/wrong.txt'), [tuple]);
    await rejectUnchanged('scope-child', event('scope-child'), [{ ...tuple, digest: '0'.repeat(64) }]);
    await rejectUnchanged('scope-child', event('scope-child'), [{ ...tuple, artifactVersion: tuple.artifactVersion + 1 }]);
    const duplicateEvent = event('scope-child');
    duplicateEvent.data.files.push({ path: '/workspace/scope.txt', exact: true });
    await rejectUnchanged('scope-child', duplicateEvent, [tuple, tuple]);
    const deleted = await workspace.putArtifact('deleted.txt', new TextEncoder().encode('deleted'), 'text/plain', 'generated', 'current');
    (workspace as any).ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE id=?", deleted.id);
    await rejectUnchanged('scope-child', event('scope-child', '/workspace/deleted.txt'), [{
      artifactId: deleted.id, filename: deleted.filename, contentType: 'text/plain', bytes: deleted.bytes,
      digest: deleted.digest, artifactVersion: deleted.version,
    }]);

    expect((await request('/result-refs/present', { sessionId: 'scope-child', event: event('scope-child'), artifacts: [tuple] })).status).toBe(200);
    expect(await workspace.propertyResults('scope-child')).toEqual([
      expect.objectContaining({
        propertyId: 'property-root', instructionId: 'instruction-root', attributed: true,
        presentationVerified: true, presentedEventSeq: 0,
      }),
    ]);
    expect(state('scope-child')).toMatchObject({ next_seq: 1, events: 1 });
  });

  it('fails exact result and file reads if their stored version changes while object bytes are loading', async () => {
    const { workspace, request } = await fixture();
    const objects = new Map<string, Uint8Array>();
    let nextGet: { opened: () => void; wait: Promise<void> } | undefined;
    const blockNextGet = () => {
      let opened!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { opened = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      nextGet = { opened, wait };
      return { started, release };
    };
    (workspace as any).env.FILES = {
      put: vi.fn(async (key: string, bytes: Uint8Array) => { objects.set(key, bytes.slice()); }),
      get: vi.fn(async (key: string) => {
        const gate = nextGet;
        nextGet = undefined;
        if (gate) { gate.opened(); await gate.wait; }
        const bytes = objects.get(key);
        return bytes ? { body: new Blob([bytes]).stream() } : null;
      }),
      delete: vi.fn(async (key: string) => { objects.delete(key); }),
    };
    await request('/sessions', { header: { id: 'moving-result', createdAt: 1000 } });
    const artifact = await workspace.putArtifact(
      'moving.pdf', new TextEncoder().encode('moving exact bytes'), 'application/pdf', 'generated', 'current',
    );
    await request('/run/start', { sessionId: 'moving-result' });
    await request('/result-refs/present', {
      sessionId: 'moving-result',
      event: {
        seq: 0, time: 2000, type: 'deliverables/presented',
        data: { turn: 1, callId: 'moving-present', files: [{ path: '/workspace/moving.pdf', exact: true }] },
      },
      artifacts: [{
        artifactId: artifact.id, filename: artifact.filename, contentType: 'application/pdf',
        bytes: artifact.bytes, digest: artifact.digest, artifactVersion: artifact.version,
      }],
    });
    const reference = (await workspace.propertyResults('moving-result'))[0]!;
    await workspace.putArtifact('sentinel.txt', new TextEncoder().encode('sentinel'), 'text/plain', 'generated', 'current');

    const resultGate = blockNextGet();
    const resultRead = workspace.propertyResult('moving-result', reference.referenceId);
    await resultGate.started;
    (workspace as any).ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE id=?", artifact.id);
    resultGate.release();
    expect((await resultRead).status).toBe(409);

    const saved = (workspace as any).ctx.storage.sql.exec(
      'SELECT * FROM office_artifacts WHERE id=?', artifact.id,
    ).toArray()[0] as Record<string, string | number | null>;
    (workspace as any).ctx.storage.sql.exec('DELETE FROM office_artifacts WHERE id=?', artifact.id);
    (workspace as any).ctx.storage.sql.exec(`INSERT INTO office_artifacts
      (id,filename,key,bytes,content_type,digest,status,kind,created_at,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    saved.id, saved.filename, saved.key, saved.bytes, saved.content_type, saved.digest,
    'ready', saved.kind, saved.created_at, saved.created_at_ms);
    const moved = (workspace as any).ctx.storage.sql.exec(
      'SELECT rowid AS version FROM office_artifacts WHERE id=?', artifact.id,
    ).toArray()[0] as { version: number };
    expect(moved.version).not.toBe(reference.artifactVersion);
    expect(await workspace.propertyResults('moving-result')).toEqual([]);
    expect((await workspace.propertyResult('moving-result', reference.referenceId)).status).toBe(404);

    const fileGate = blockNextGet();
    const fileRead = workspace.propertyFile(artifact.id, moved.version, artifact.digest, artifact.bytes);
    await fileGate.started;
    (workspace as any).ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE id=?", artifact.id);
    fileGate.release();
    expect((await fileRead).status).toBe(409);
  });

  it('serves fictional plugin mail only to the current authorised runtime', async () => {
    const { workspace, db } = await fixture();
    const request = () => new Request('http://office.internal/email-demo/v0/inboxes/inbox%40estate-demo.example.com/messages');
    expect((await workspace.runtimeRequest(request(), 'stale')).status).toBe(403);
    const response = await workspace.runtimeRequest(request(), 'current');
    expect(response.status).toBe(200);
    expect((await response.json() as any).messages).toHaveLength(12);
    db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    await expect(workspace.runtimeRequest(request(), 'current')).rejects.toThrow();
  });
  it('shows recently active chats and their saved presented files without starting the workspace', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'first', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'second', createdAt: 2000 } });
    const file = await workspace.putArtifact('output/report.pdf', new TextEncoder().encode('report'), 'application/pdf', 'generated', 'current');
    await request('/sessions/first/append', [
      { seq: 0, time: 3000, type: 'session/title', data: { title: 'Prepare report' } },
    ]);
    await request('/run/start', { sessionId: 'first' });
    await request('/result-refs/present', {
      sessionId: 'first',
      event: {
        seq: 1, time: 4000, type: 'deliverables/presented',
        data: { turn: 1, callId: 'present-today', files: [{ path: '/workspace/output/report.pdf', exact: true }] },
      },
      artifacts: [{
        artifactId: file.id, filename: file.filename, contentType: 'application/pdf',
        bytes: file.bytes, digest: file.digest, artifactVersion: file.version,
      }],
    });
    const launch = vi.spyOn(workspace, 'launch');
    expect(await workspace.todayWork()).toEqual([
      { id: 'first', title: 'Prepare report', updatedAt: 4000, files: [{ id: file.id, filename: 'output/report.pdf' }] },
      { id: 'second', title: 'Untitled chat', updatedAt: 2000, files: [] },
    ]);
    expect(launch).not.toHaveBeenCalled();
  });

  it('finds the earliest active native schedule occurrence', () => {
    expect(nextScheduleWakeAt({ tables: { tasks: {
      paused: { status: 'paused', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } },
      later: { status: 'active', record: { scheduledAt: '2099-02-01T00:00:00.000Z' } },
      missingStatus: { record: { scheduledAt: '2099-01-01T00:00:00.000Z' } },
      invalid: { status: 'active', record: { scheduledAt: 'not-a-date' } },
    } } })).toBe(Date.parse('2099-02-01T00:00:00.000Z'));
    expect(nextScheduleWakeAt({ tables: { tasks: {} } })).toBeUndefined();
  });
  it('arms, advances and removes the durable wake-up with schedule mutations', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const first = new Date(Date.now() + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'active', record: { scheduledAt: first } } });
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);
    expect((await workspace.listSchedules('wakeScheduledTask'))[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(first) - 1000);

    const second = new Date(Date.now() + 240_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'active', record: { scheduledAt: second } } });
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);
    expect((await workspace.listSchedules('wakeScheduledTask'))[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(second) - 1000);

    await Promise.all([
      request('/units/schedule', { op: 'put', table: 'tasks', key: 'two', value: { status: 'active', record: { scheduledAt: first } } }),
      request('/units/schedule', { op: 'put', table: 'tasks', key: 'three', value: { status: 'active', record: { scheduledAt: second } } }),
    ]);
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);

    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'paused', record: { scheduledAt: second } } });
    await request('/units/schedule', { op: 'delete', table: 'tasks', keys: ['two', 'three'] });
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual([]);
  });
  it('starts an authorised workspace for an overdue schedule and leaves a retry watchdog', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask();
    expect(launch).toHaveBeenCalledTimes(1);
    const watchdog = await workspace.listSchedules('wakeScheduledTask');
    expect(watchdog).toHaveLength(1);
    expect(watchdog[0]!.time * 1000).toBeGreaterThanOrEqual(Date.now() + 58_000);
  });
  it('does not start the Container when a stale alarm sees only a future task', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(Date.now() + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'future', value: { status: 'active', record: { scheduledAt } } });
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask({ scheduledAt: '2026-01-01T00:00:00.000Z' });
    expect(launch).not.toHaveBeenCalled();
    const wake = await workspace.listSchedules('wakeScheduledTask');
    expect(wake).toHaveLength(1);
    expect(wake[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(scheduledAt) - 1000);
  });
  it('drops a due wake-up after workspace access is revoked', async () => {
    const { workspace, request, db } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask();
    expect(launch).not.toHaveBeenCalled();
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual([]);
  });
  it('retries a due wake-up after a transient workspace lookup failure', async () => {
    const { workspace, request, env } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let failLookup = true;
    env.DB.prepare = ((query: string) => {
      const statement = originalPrepare(query);
      if (!query.startsWith('SELECT w.* FROM workspaces')) return statement;
      return { bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return { ...bound, first: async () => {
          if (failLookup) { failLookup = false; throw new Error('D1 temporarily unavailable'); }
          return bound.first();
        } };
      } };
    }) as typeof env.DB.prepare;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();

    await workspace.wakeScheduledTask();

    expect(launch).not.toHaveBeenCalled();
    const retry = await workspace.listSchedules('wakeScheduledTask');
    expect(retry).toHaveLength(1);
    expect(retry[0]!.time * 1000).toBeGreaterThanOrEqual(Date.now() + 58_000);
  });
  it('registers and selects the named office outbound handler through the SDK registry', async () => {
    const { workspace } = await fixture();
    const params = { workspaceId: 'a'.repeat(32), epoch: 'e'.repeat(20) };
    await workspace.setOutboundByHost('office.internal', 'office', params);
    const selected = (workspace as any).selectedOutboundByHost('office.internal');
    expect(selected).toMatchObject({ method: 'office', params });
    expect(selected?.handler).toBeTypeOf('function');
  });
  it('routes the authenticated Estate Agents surface through the workspace boundary', async () => {
    const { workspace } = await fixture();
    const response = await workspace.runtimeRequest(new Request('http://office.internal/estate-agents/properties'), 'current');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Estate Agents is not enabled for this agency. Enable it in Properties before creating a brochure.',
      code: 'estate_not_enabled',
      actionUrl: 'https://office.example.com/#properties',
    });
  });
  it('refuses direct Durable Object fetches without a live gateway session hash', async () => {
    const { workspace } = await fixture();
    expect((await workspace.fetch(new Request('https://workspace.internal/'))).status).toBe(401);
    expect((await workspace.fetch(new Request('https://workspace.internal/', { headers: { 'x-office-session-hash': 'spoofed' } }))).status).toBe(401);
    expect((await workspace.fetch(new Request('https://workspace.internal/', { headers: { 'x-office-session-hash': 'x'.repeat(43) } }))).status).toBe(401);
  });
  it('binds a live browser transport to its workspace grant, current organisation and active membership', async () => {
    const { workspace, row, db } = await fixture();
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const forward = vi.fn().mockResolvedValue(new Response('native'));
    Object.assign(workspace, { containerFetch: forward });
    const proxy = () => workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);

    expect((await proxy()).status).toBe(200);
    db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE token_hash=?").run(sessionHash);
    expect((await proxy()).status).toBe(401);
    db.raw.prepare("UPDATE sessions SET organisation_id='org-a' WHERE token_hash=?").run(sessionHash);
    db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await proxy()).status).toBe(401);
    db.raw.prepare("UPDATE memberships SET status='active' WHERE organisation_id='org-a' AND user_id='alice'").run();
    db.raw.prepare('DELETE FROM workspace_sessions WHERE token_hash=?').run(workspaceGrantHash);
    expect((await proxy()).status).toBe(401);
    expect(forward).toHaveBeenCalledTimes(1);
  });
  it('does not publish a Container response when browser authority changes during forwarding', async () => {
    const { workspace, row, db } = await fixture();
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const forward = vi.fn(async () => {
      db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE token_hash=?").run(sessionHash);
      return new Response('private workspace response');
    });
    Object.assign(workspace, { containerFetch: forward });

    const response = await workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('private workspace response');
    expect(forward).toHaveBeenCalledOnce();
  });
  it('admits only one simultaneous task and does not let another session release its claim', async () => {
    const { request, values } = await fixture();
    await request('/sessions', { header: { id: 'a', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'b', createdAt: 1000 } });
    const results = await Promise.all(['a', 'b'].map(sessionId => request('/run/start', { sessionId })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = (values.get('run') as { sessionId: string }).sessionId;
    await request('/run/end', { sessionId: winner === 'a' ? 'b' : 'a' });
    expect(values.get('run')).toMatchObject({ sessionId: winner });
    await request('/run/end', { sessionId: winner });
    expect(values.has('run')).toBe(false);
  });
  it('keeps a running workspace retriable when its save barrier returns 503', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const flush = vi.fn().mockResolvedValue(new Response('Save incomplete', { status: 503 }));
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: flush, destroy });

    await expect(workspace.stopWorkspace()).rejects.toMatchObject({
      name: 'WorkspaceSaveIncompleteError',
      message: 'Workspace save is incomplete. Retry this operation before leaving.',
    });
    expect(flush).toHaveBeenCalledWith('http://container/__bridge/stop', expect.objectContaining({ method: 'POST' }));
    expect(values.get('run')).toMatchObject({ sessionId: 'active' });
    expect(destroy).not.toHaveBeenCalled();

    flush.mockResolvedValue(new Response('{"ok":true}'));
    await workspace.stopWorkspace();
    expect(values.has('run')).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
  it('replaces a quiesced runtime after its first destroy attempt fails', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    const checkpoint = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
    const destroy = vi.fn()
      .mockRejectedValueOnce(new Error('Container control plane unavailable'))
      .mockImplementationOnce(async () => { container.running = false; });
    const start = vi.fn(async () => { container.running = true; });
    Object.assign(workspace, { checkpointRuntime: checkpoint, destroy, startAndWaitForPorts: start });

    await expect(workspace.stopWorkspace()).rejects.toThrow('Container control plane unavailable');
    expect(values.has('epoch')).toBe(false);
    expect(container.running).toBe(true);

    await workspace.launch();

    expect(destroy).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenLastCalledWith('http://container/__bridge/ready', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(values.get('epoch')).toEqual(expect.any(String));
    expect(values.has('initialising')).toBe(false);
  });
  it('destroys a failed bootstrap so the next launch can retry cleanly', async () => {
    const { workspace, values } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const start = vi.fn().mockResolvedValue(undefined);
    const ready = vi.fn()
      .mockResolvedValueOnce(new Response('Harness exited (1)', { status: 503 }))
      .mockResolvedValueOnce(new Response('ready'));
    const destroy = vi.fn().mockResolvedValue(undefined);
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, { startAndWaitForPorts: start, checkpointRuntime: ready, destroy });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status: 503, reason: 'native_exit',
    }));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(values.has('epoch')).toBe(false);

    await workspace.launch();
    expect(start).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenLastCalledWith('http://container/__bridge/ready', expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));
    expect(values.get('epoch')).toEqual(expect.any(String));
    diagnostic.mockRestore();
  });
  it.each([
    ['Native runtime did not provide a launch token', 503, 'missing_launch_token'],
    ['Native authentication exchange failed', 503, 'auth_exchange_failed'],
    ['Gateway timeout', 504, 'timeout'],
    ['unrecognised provider detail', 503, 'upstream_refused'],
  ] as const)('logs a fixed readiness reason for %s', async (body, status, reason) => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockResolvedValue(undefined),
      checkpointRuntime: vi.fn().mockResolvedValue(new Response(body, { status })),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status, reason,
    }));
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain(body);
    diagnostic.mockRestore();
  });
  it('classifies the bounded initial readiness timeout without logging its message', async () => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockResolvedValue(undefined),
      checkpointRuntime: vi.fn().mockRejectedValue(new DOMException('provider included a private diagnostic', 'TimeoutError')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status: null, reason: 'timeout',
    }));
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private diagnostic');
    diagnostic.mockRestore();
  });
  it('starts a shared-host runtime with the public workspace root and account path', async () => {
    const { workspace, env } = await fixture();
    env.WORKSPACE_ROUTING = 'shared';
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const readySignal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(readySignal);
    const start = vi.fn().mockResolvedValue(undefined);
    const ready = vi.fn().mockResolvedValue(new Response('ready'));
    const forwarded = vi.fn();
    Object.assign(workspace, {
      startAndWaitForPorts: start,
      checkpointRuntime: ready,
      containerFetch: forwarded,
    });

    await workspace.launch();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      startOptions: { envVars: expect.objectContaining({
        OFFICE_PUBLIC_URL: env.APP_ORIGIN,
        OFFICE_ACCOUNT_URL: `${env.APP_ORIGIN}/account`,
      }) },
    }));
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(ready).toHaveBeenCalledWith('http://container/__bridge/ready', { signal: readySignal });
    expect(forwarded).not.toHaveBeenCalled();
    timeout.mockRestore();
  });
  it('records non-overlapping cold-start stage durations once for a shared launch', async () => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const originalRecord = (workspace as any).record.bind(workspace);
    vi.spyOn(workspace as any, 'record').mockImplementation(() => {
      clock += 17;
      return originalRecord();
    });
    const diagnostic = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn(async () => { clock += 30; }),
      checkpointRuntime: vi.fn(async () => { clock += 42; return new Response('ready'); }),
    });

    const first = workspace.launch();
    const shared = workspace.launch();
    await Promise.all([first, shared]);

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toEqual([{
      event: 'workspace_start_terminal', outcome: 'success', mode: 'cold', totalMs: 89,
      preparationMs: 17, containerMs: 30, nativeReadyMs: 42,
    }]);
    expect(Number(events[0]!.preparationMs) + Number(events[0]!.containerMs) + Number(events[0]!.nativeReadyMs))
      .toBe(events[0]!.totalMs);
    diagnostic.mockRestore();
    performanceNow.mockRestore();
  });
  it('warms in the Durable Object lifetime without waiting and coalesces an overlapping launch', async () => {
    const { workspace } = await fixture();
    let releaseStart!: () => void;
    const heldStart = new Promise<void>(resolve => { releaseStart = resolve; });
    const start = vi.fn(async () => heldStart);
    let background: Promise<unknown> | undefined;
    const waitUntil = vi.fn((promise: Promise<unknown>) => { background = promise; });
    Object.assign((workspace as any).ctx, { waitUntil });
    Object.assign(workspace, {
      startAndWaitForPorts: start,
      checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')),
    });

    await expect(workspace.warm()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(background).toBeInstanceOf(Promise);
    const shared = workspace.launch();
    expect(start).toHaveBeenCalledTimes(1);
    releaseStart();

    await expect(shared).resolves.toBeUndefined();
    await expect(background).resolves.toBeUndefined();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('contains a background warm failure after launch emits its single terminal diagnostic', async () => {
    const { workspace } = await fixture();
    let background: Promise<unknown> | undefined;
    Object.assign((workspace as any).ctx, {
      waitUntil: vi.fn((promise: Promise<unknown>) => { background = promise; }),
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockRejectedValue(new Error('private warm failure')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.warm()).resolves.toBeUndefined();
    await expect(background).resolves.toBeUndefined();

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: 'failure', mode: 'cold', category: 'Error' });
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private warm failure');
    diagnostic.mockRestore();
  });
  it('records a safe terminal failure without exposing the underlying diagnostic', async () => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const originalRecord = (workspace as any).record.bind(workspace);
    vi.spyOn(workspace as any, 'record').mockImplementation(() => {
      clock += 11;
      return originalRecord();
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn(async () => {
        clock += 23;
        throw new Error('provider included a private startup diagnostic');
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toThrow('provider included a private startup diagnostic');

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toEqual([{
      event: 'workspace_start_terminal', outcome: 'failure', mode: 'cold', category: 'Error', totalMs: 34,
      preparationMs: 11, containerMs: 23, nativeReadyMs: 0,
    }]);
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private startup diagnostic');
    diagnostic.mockRestore();
    performanceNow.mockRestore();
  });
  it('drains a stopped runtime onStop before publishing its replacement epoch', async () => {
    const { workspace, values } = await fixture();
    (workspace as any).testPendingStop = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped_with_code', exitCode: 0 });
    Object.assign(workspace, {
      // A monitor callback can publish another stopped state after the first
      // drain but before the SDK's start-time drain.
      startAndWaitForPorts: vi.fn(async () => { await workspace.onStop(); }),
      checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await workspace.launch();

    expect((workspace as any).testPendingStop).toBe(false);
    expect(values.get('epoch')).toEqual(expect.any(String));
    expect(values.get('epoch')).not.toBe('current');
    expect(values.has('initialising')).toBe(false);
  });
  it('does not signal a physically running runtime when persisted SDK state is stale', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    (workspace as any).testPendingStop = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped_with_code', exitCode: 0 });
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')) });

    await workspace.launch();

    expect((workspace as any).testPendingStop).toBe(true);
    expect(values.get('epoch')).toBe('current');
  });
  it('does not let an old onStop callback erase a replacement epoch', async () => {
    const { workspace, values } = await fixture();
    let revoking!: () => void;
    const atRevoke = new Promise<void>(resolve => { revoking = resolve; });
    let finish!: () => void;
    const revoke = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(workspace, 'revokeBrowserSessions').mockImplementation(async () => { revoking(); await revoke; });

    const stopped = workspace.onStop();
    await atRevoke;
    values.set('epoch', 'replacement');
    values.set('run', { sessionId: 'replacement', startedAt: 1 });
    finish();
    await stopped;

    expect(values.get('epoch')).toBe('replacement');
    expect(values.get('run')).toMatchObject({ sessionId: 'replacement' });
  });
  it('preserves an established runtime when its readiness probe has a transient transport failure', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockRejectedValue(new Error('transient bridge timeout')), destroy });

    await expect(workspace.launch()).rejects.toThrow('transient bridge timeout');
    expect(destroy).not.toHaveBeenCalled();
    expect(values.get('epoch')).toBe('current');
  });
  it('preserves an established runtime when the SDK synthesizes a non-ready response', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockResolvedValue(new Response('No instance', { status: 503 })), destroy });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(destroy).not.toHaveBeenCalled();
    expect(values.get('epoch')).toBe('current');
  });
  it('rejects a new task claim while the runtime checkpoint is draining', async () => {
    const { workspace, request, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    let release!: () => void;
    const draining = new Promise<Response>(resolve => { release = () => resolve(new Response('{"ok":true}')); });
    const bridge = vi.fn(() => draining);
    Object.assign(workspace, { checkpointRuntime: bridge, destroy: vi.fn().mockResolvedValue(undefined) });

    const stop = workspace.stopWorkspace();
    expect((await request('/run/start', { sessionId: 'late' })).status).toBe(409);
    release();
    await stop;
  });
  it('lets an admitted proxy request leave when stop begins during its authority check', async () => {
    const { workspace, env, db, row } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let recordStarted!: () => void;
    const atRecord = new Promise<void>(resolve => { recordStarted = resolve; });
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>(resolve => { releaseRecord = resolve; });
    env.DB.prepare = ((query: string) => {
      const statement = originalPrepare(query);
      if (!query.startsWith('SELECT w.* FROM workspaces')) return statement;
      return { bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return { ...bound, first: async () => { recordStarted(); await recordGate; return bound.first(); } };
      } };
    }) as typeof env.DB.prepare;
    const forward = vi.fn().mockResolvedValue(new Response('native'));
    Object.assign(workspace, { containerFetch: forward });

    const proxy = workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);
    await atRecord;
    const stop = workspace.stopWorkspace();
    releaseRecord();

    expect((await proxy).status).toBe(409);
    await stop;
    expect(forward).not.toHaveBeenCalled();
  });
  it('waits for an ordinary response body to finish before stopping the runtime', async () => {
    const { workspace, row, db, container } = await fixture();
    container.running = true;
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    let finishBody!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part'));
        finishBody = () => controller.close();
      },
    });
    const checkpoint = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, {
      containerFetch: vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'application/octet-stream' } })),
      checkpointRuntime: checkpoint,
      destroy,
    });

    const response = await workspace.proxy(new Request('https://workspace.example.com/download'), sessionHash, workspaceGrantHash);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('part');
    const stop = workspace.stopWorkspace();
    await Promise.resolve();
    expect(checkpoint).not.toHaveBeenCalled();

    finishBody();
    expect((await reader.read()).done).toBe(true);
    await stop;
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });
  it('keeps an active run alive until its deadline and retries an incomplete idle save', async () => {
    const { workspace, values } = await fixture();
    const stop = vi.spyOn(workspace, 'stopWorkspace').mockResolvedValue();
    const renew = vi.spyOn(workspace, 'renewActivityTimeout');
    values.set('run', { sessionId: 'active', startedAt: Math.floor(Date.now() / 1000) });

    await workspace.onActivityExpired();
    expect(stop).not.toHaveBeenCalled();
    expect(renew).toHaveBeenCalledTimes(1);

    values.set('run', { sessionId: 'expired', startedAt: 1 });
    stop.mockRejectedValueOnce(new Error('save failed'));
    await workspace.onActivityExpired();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledTimes(2);
  });
  it('preserves the workspace when the save barrier cannot be reached', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'running' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockRejectedValue(new Error('bridge unavailable')), destroy });

    await expect(workspace.stopWorkspace()).rejects.toMatchObject({ name: 'WorkspaceSaveIncompleteError' });
    expect(values.get('run')).toMatchObject({ sessionId: 'active' });
    expect(destroy).not.toHaveBeenCalled();
  });
  it('does not implicitly restart a physically stopped runtime during stop', async () => {
    const { workspace, values } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const checkpoint = vi.fn();
    const destroy = vi.fn();
    Object.assign(workspace, { checkpointRuntime: checkpoint, destroy });

    await workspace.stopWorkspace();

    expect(checkpoint).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(values.has('epoch')).toBe(false);
  });
  it('lets access revocation force an in-progress ordinary stop after save failure', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    let finishSave!: (response: Response) => void;
    const save = new Promise<Response>(resolve => { finishSave = resolve; });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn(() => save), destroy });

    const ordinaryStop = workspace.stopWorkspace();
    const forcedStop = workspace.stopWorkspace(true);
    finishSave(new Response('Save incomplete', { status: 503 }));
    await Promise.all([ordinaryStop, forcedStop]);

    expect(values.has('run')).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
  it('does not delete an artifact until the running workspace saves successfully', async () => {
    const { workspace, values, files, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    const artifact = await workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain', 'generated', 'current');
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const flush = vi.fn().mockResolvedValue(new Response('Save incomplete', { status: 503 }));
    Object.assign(workspace, { checkpointRuntime: flush, destroy: vi.fn().mockResolvedValue(undefined) });

    await expect(workspace.deleteArtifact(artifact.id, artifact.version)).rejects.toMatchObject({ name: 'WorkspaceSaveIncompleteError' });
    expect(workspace.listArtifacts()).toHaveLength(1);
    expect(files.delete).not.toHaveBeenCalled();
    const startRuntime = vi.spyOn(workspace as any, 'startRuntime').mockResolvedValue(undefined);
    await expect(workspace.launch()).resolves.toBeUndefined();
    expect(startRuntime).toHaveBeenCalledOnce();

    flush.mockResolvedValue(new Response('{"ok":true}'));
    await expect(workspace.deleteArtifact(artifact.id, artifact.version)).resolves.toBe(true);
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('does not delete a newer same-name file through a stale account snapshot', async () => {
    const { workspace, files } = await fixture();
    const first = await workspace.putArtifact('report.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    await workspace.putArtifact('report.txt', new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');

    await expect(workspace.deleteArtifact(first.id, first.version)).resolves.toBe(false);
    expect(workspace.listArtifacts()).toHaveLength(2);
    expect(files.delete).not.toHaveBeenCalled();

    const restored = await workspace.putArtifact('report.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    expect(restored.id).not.toBe(first.id);
    expect(restored.version).toBeGreaterThan(first.version);
    await expect(workspace.deleteArtifact(first.id, first.version)).resolves.toBe(false);
    expect(workspace.listArtifacts()).toHaveLength(3);
    expect(files.delete).not.toHaveBeenCalled();

    await expect(workspace.deleteArtifact(restored.id, restored.version)).resolves.toBe(true);
    expect(workspace.listArtifacts()).toEqual([]);
  });
  it('serialises concurrent destructive file operations and blocks launch until both finish', async () => {
    const { workspace, files } = await fixture();
    const first = await workspace.putArtifact('first.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    const second = await workspace.putArtifact('second.txt', new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');
    let deletionStarted!: () => void;
    let finishDeletion!: () => void;
    const started = new Promise<void>(resolve => { deletionStarted = resolve; });
    const paused = new Promise<void>(resolve => { finishDeletion = resolve; });
    files.delete.mockImplementationOnce(async () => { deletionStarted(); await paused; });
    const startRuntime = vi.spyOn(workspace as any, 'startRuntime').mockResolvedValue(undefined);

    const firstDeletion = workspace.deleteArtifact(first.id, first.version);
    await started;
    const secondDeletion = workspace.deleteArtifact(second.id, second.version);
    await Promise.resolve();

    expect(files.delete).toHaveBeenCalledTimes(1);
    await expect(workspace.launch()).rejects.toThrow('Workspace is unavailable');
    expect(startRuntime).not.toHaveBeenCalled();

    finishDeletion();
    await expect(Promise.all([firstDeletion, secondDeletion])).resolves.toEqual([true, true]);
    expect(files.delete).toHaveBeenCalledTimes(2);
    expect(workspace.listArtifacts()).toEqual([]);
    await expect(workspace.launch()).resolves.toBeUndefined();
  });
  it('does not delete conversation attachments through the account file API', async () => {
    const { workspace, files } = await fixture();
    const attachment = await workspace.putArtifact('__attachments__/chat.txt', new TextEncoder().encode('private chat file'), 'text/plain', 'attachment');

    await expect(workspace.deleteArtifact(attachment.id, attachment.version)).resolves.toBe(false);
    expect(workspace.listArtifacts()).toContainEqual(expect.objectContaining({ id: attachment.id, kind: 'attachment' }));
    expect(files.delete).not.toHaveBeenCalled();
  });
  it('deletes a workspace that has never been initialised', async () => {
    const { workspace, values, row, db } = await fixture(false);

    await workspace.deleteWorkspace(row.id);

    expect(values.get('workspaceId')).toBe(row.id);
    expect(values.get('deleted')).toBe(true);
    expect(values.has('deletionPending')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toMatchObject({ deleted_at: expect.any(Number) });
  });
  it('keeps deletion resumable until every artifact is removed', async () => {
    const { workspace, values, files, row, db } = await fixture();
    await workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain');
    files.delete.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(workspace.deleteWorkspace(row.id)).rejects.toThrow('R2 unavailable');
    expect(values.get('deletionPending')).toMatchObject({ workspaceId: row.id });
    expect(values.has('deleted')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toEqual({ deleted_at: null });

    files.delete.mockResolvedValue(undefined);
    expect(await workspace.resumeWorkspaceDeletion()).toBe(true);
    expect(values.get('deleted')).toBe(true);
    expect(values.has('deletionPending')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toMatchObject({ deleted_at: expect.any(Number) });
    expect(workspace.listArtifacts()).toEqual([]);
    values.set('deletionPending', { workspaceId: row.id });
    expect(await workspace.resumeWorkspaceDeletion()).toBe(false);
    expect(values.has('deletionPending')).toBe(false);
  });
  it('removes an R2 upload that completes after its runtime is replaced', async () => {
    const { workspace, values, files } = await fixture();
    let started!: () => void; const uploadStarted = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void; const upload = new Promise<void>(resolve => { finish = resolve; });
    files.put.mockImplementation(async () => { started(); await upload; });
    const save = workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain', 'generated', 'current');
    const rejection = expect(save).rejects.toThrow('Stale runtime');
    await uploadStarted; values.set('epoch', 'replacement'); finish(); await rejection;
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('creates an immutable artifact version when reverting to earlier bytes', async () => {
    const { workspace, files } = await fixture();
    const save = (text: string) => workspace.putArtifact('draft.txt', new TextEncoder().encode(text), 'text/plain');
    const original = await save('first');
    const updated = await save('second');
    const restored = await save('first');
    expect(restored.id).not.toBe(original.id);
    expect(restored.version).toBeGreaterThan(updated.version);
    expect(workspace.listArtifacts().map(file => file.id)).toEqual([restored.id, updated.id, original.id]);
    expect(files.put).toHaveBeenCalledTimes(3);
  });
  it('keeps a pinned exact preview readable across same-MIME overwrite and revert until explicit deletion', async () => {
    const { workspace, request } = await fixture();
    const objects = new Map<string, Uint8Array>();
    const put = vi.fn(async (key: string, value: Uint8Array) => { objects.set(key, value.slice()); });
    const removeObject = vi.fn(async (key: string) => { objects.delete(key); });
    (workspace as any).env.FILES = { put,
      get: vi.fn(async (key: string) => objects.has(key) ? { body: new Blob([objects.get(key)!]).stream() } : null),
      delete: removeObject };
    const sessionId = 'reverted-result-chat', filename = 'result.txt';
    await request('/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await request('/run/start', { sessionId });
    const original = await workspace.putArtifact(filename, new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    const event = { seq: 0, time: 2000, type: 'deliverables/presented',
      data: { turn: 1, callId: 'pin-original', files: [{ path: `/workspace/${filename}`, exact: true }] } };
    expect((await request('/result-refs/present', { sessionId, event, artifacts: [{
      artifactId: original.id, filename, contentType: original.contentType, bytes: original.bytes,
      digest: original.digest, artifactVersion: original.version,
    }] })).status).toBe(200);
    await workspace.putArtifact(filename, new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');
    const restored = await workspace.putArtifact(filename, new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    expect(restored.id).not.toBe(original.id);
    const reference = (await workspace.propertyResults(sessionId))[0]!;
    const preview = await workspace.propertyResult(sessionId, reference.referenceId);
    expect(await preview.text()).toBe('first');
    const removed = await workspace.runtimeRequest(new Request(`http://office.internal/files/${restored.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(restored.version) },
    }), 'current');
    expect(await removed.json()).toEqual({ deleted: true });
    expect(workspace.listArtifacts()).toEqual([]);
    expect((await workspace.propertyResult(sessionId, reference.referenceId)).status).toBe(404);
    expect(removeObject).toHaveBeenCalledTimes(3);
  });
  it('shares storage and quota for concurrent identical saves', async () => {
    const { workspace, files, env } = await fixture();
    const bytes = new TextEncoder().encode('same report');
    env.MAX_STORAGE_BYTES = String(bytes.length);
    files.put.mockImplementation(async () => { await new Promise<void>(resolve => { setTimeout(resolve, 20); }); });
    const save = () => workspace.putArtifact('report.txt', bytes, 'text/plain');
    const [first, second] = await Promise.all([save(), save()]);
    expect(second).toEqual(first);
    expect(files.put).toHaveBeenCalledTimes(1);
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('isolates MIME and kind identities while sharing only an identical tuple', async () => {
    const { workspace, files, env } = await fixture();
    const bytes = new TextEncoder().encode('same report');
    env.MAX_STORAGE_BYTES = String(bytes.length * 2);
    const generated = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated');
    expect(await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated')).toEqual(generated);
    const source = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'source');
    expect(source.id).not.toBe(generated.id);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/csv', 'generated')).rejects.toThrow('storage limit');
    expect(files.put).toHaveBeenCalledTimes(2);
    expect(workspace.listArtifacts()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: generated.id, kind: 'generated', content_type: 'text/plain' }),
      expect.objectContaining({ id: source.id, kind: 'source', content_type: 'text/plain' }),
    ]));
  });
  it('enforces the private attachment namespace in both directions', async () => {
    const { workspace } = await fixture();
    const bytes = new TextEncoder().encode('attachment');
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'attachment')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__attachments__/report.txt', bytes, 'text/plain', 'generated')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__attachments__/report.txt', bytes, 'text/plain', 'attachment')).resolves.toMatchObject({
      filename: '__attachments__/report.txt', contentType: 'text/plain',
    });
  });
  it('keeps visualization artefacts internal while allowing versioned runtime cleanup', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('<main>Private chart</main>');
    await expect(workspace.putArtifact('chart.html', bytes, 'text/html', 'visualization')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__visualizations__/chart.html', bytes, 'text/html', 'generated')).rejects.toThrow('Reserved file name');
    const visual = await workspace.putArtifact('__visualizations__/chart.html', bytes, 'text/html', 'visualization', 'current');
    await expect(workspace.deleteArtifact(visual.id, visual.version)).resolves.toBe(false);
    expect(files.delete).not.toHaveBeenCalled();
    const stale = await workspace.runtimeRequest(new Request(`http://office.internal/files/${visual.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(visual.version - 1) },
    }), 'current');
    expect(await stale.json()).toEqual({ deleted: false });
    const removed = await workspace.runtimeRequest(new Request(`http://office.internal/files/${visual.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(visual.version) },
    }), 'current');
    expect(await removed.json()).toEqual({ deleted: true });
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('only accepts native removal for the current saved version and allows recreation', async () => {
    const { workspace, files } = await fixture();
    const save = (text: string) => workspace.putArtifact('draft.txt', new TextEncoder().encode(text), 'text/plain', 'generated', 'current');
    const remove = ({ id, version }: { id: string; version: number }) => workspace.runtimeRequest(new Request(`http://office.internal/files/${id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(version) },
    }), 'current');
    const first = await save('first');
    await save('second');
    expect(await (await remove(first)).json()).toEqual({ deleted: false });
    const restored = await save('first');
    expect(await (await remove(first)).json()).toEqual({ deleted: false });
    expect(files.delete).not.toHaveBeenCalled();
    expect(await (await remove(restored)).json()).toEqual({ deleted: true });
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(3);
    await save('second');
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('keeps a deleted file version deleted when the old runtime retries it', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('private report');
    const file = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current');
    await workspace.deleteArtifact(file.id, file.version);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current')).rejects.toThrow('Stale runtime');
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
    // An explicit account upload is a new user action and may restore this content.
    await workspace.putArtifact('report.txt', bytes, 'text/plain', 'source');
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('refuses an expired runtime before any model request or task claim', async () => {
    const { request } = await fixture(); const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await request('/run/start', { sessionId: 'late' }, 'expired')).status).toBe(403);
    expect((await request('/anthropic/v1/messages', {}, 'expired')).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
});
