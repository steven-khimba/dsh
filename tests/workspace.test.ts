import { describe, it, expect, vi } from 'vitest';
import { nextScheduleWakeAt } from '../apps/gateway/src/workspace-schedule.js';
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

describe('workspace lifecycle races', () => {
  it('lists older ready files after more than 500 newer files', async () => {
    const { workspace } = await fixture();
    const sql = (workspace as any).ctx.storage.sql;
    for (let i = 0; i < 501; i += 1) {
      sql.exec("INSERT INTO office_artifacts(id,filename,key,bytes,content_type,digest,status,kind,created_at,created_at_ms) VALUES(?,?,?,?,?,?,'ready','generated',?,?)",
        `file-${i}`, `file-${i}.txt`, `key-${i}`, 1, 'text/plain', 'a'.repeat(64), i, i * 1000);
    }
    expect(await workspace.listArtifacts()).toHaveLength(501);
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
  it('allows Eircode lookups only from the active private workspace conversation', async () => {
    const { env, workspace, request } = await fixture();
    const get = vi.fn(async () => null);
    env.FILES = { get } as unknown as R2Bucket;
    await request('/sessions', { header: { id: 'active-chat', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'other-chat', createdAt: 1100 } });
    const lookup = (sessionId: string, eircode = 'W91 X0T2', epoch = 'current') =>
      workspace.runtimeRequest(new Request('http://office.internal/estate-agents/valuations/property-price-register/eircode', {
        method: 'POST', headers: { 'x-office-session-id': sessionId }, body: JSON.stringify({ eircode }),
      }), epoch);
    expect((await lookup('active-chat')).status).toBe(403);
    expect((await request('/run/start', { sessionId: 'active-chat' })).status).toBe(200);
    expect((await lookup('other-chat')).status).toBe(403);
    expect((await lookup('active-chat', 'W91 X0T2', 'stale')).status).toBe(403);
    const invalid = await lookup('active-chat', 'invalid');
    expect(invalid.status).toBe(200);
    expect(await invalid.json()).toMatchObject({ outcome: 'invalid_eircode', match: null });
    expect(get).not.toHaveBeenCalled();
    const response = await lookup('active-chat');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'unavailable', eircode: 'W91 X0T2', match: null });
    expect(get).toHaveBeenCalledExactlyOnceWith('property-price-register/current.json');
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
    const replacement = await workspace.putArtifact(
      'output/report.pdf', new TextEncoder().encode('another report'), 'application/pdf', 'generated', 'current',
    );
    expect(replacement.id).not.toBe(file.id);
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
  it('leaves workspace identity and an already-armed future wake unchanged on warm reads', async () => {
    const { workspace, row, db, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'future', value: { status: 'active', record: { scheduledAt } } });
    const before = await workspace.listSchedules('wakeScheduledTask');
    const put = vi.spyOn((workspace as any).ctx.storage, 'put');
    const schedule = vi.spyOn(workspace, 'schedule');
    const remove = vi.spyOn(workspace, 'deleteSchedules');

    await Promise.all([workspace.initialise(row.id), workspace.initialise(row.id)]);

    expect(put).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual(before);
    db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    await expect(workspace.initialise(row.id)).rejects.toThrow('Workspace access has been revoked');
  });
  it('repairs an unverified wake when the SDK lists only one of several rows', async () => {
    const { workspace, row, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'future', value: { status: 'active', record: { scheduledAt } } });
    workspace.deleteSchedules('wakeScheduledTask');
    const unverified = await workspace.schedule(new Date(scheduledAt), 'wakeScheduledTask', { scheduledAt });
    await workspace.schedule(new Date(scheduledAt), 'wakeScheduledTask', { scheduledAt });
    const allSchedules = workspace.listSchedules.bind(workspace);
    vi.spyOn(workspace, 'listSchedules').mockImplementation(async name => (await allSchedules(name)).slice(0, 1));

    await workspace.initialise(row.id);

    const pending = await allSchedules('wakeScheduledTask');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ payload: { scheduledAt } });
    expect(pending[0]?.taskId).not.toBe(unverified.taskId);
  });
  it.each(['missing', 'late'] as const)('repairs a %s platform alarm without replacing the matching wake row', async state => {
    const { workspace, row, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'future', value: { status: 'active', record: { scheduledAt } } });
    const before = await workspace.listSchedules('wakeScheduledTask');
    const storage = (workspace as any).ctx.storage;
    if (state === 'missing') await storage.deleteAlarm();
    else await storage.setAlarm(Date.parse(scheduledAt) + 120_000);

    await workspace.initialise(row.id);

    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual(before);
    expect(await storage.getAlarm()).toEqual(expect.any(Number));
    expect(await storage.getAlarm()).toBeLessThanOrEqual(Date.parse(scheduledAt));
  });
  it('leaves a queued overdue wake in place so warm reads cannot postpone its delivery', async () => {
    const { workspace, row, request } = await fixture();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(startedAt - 60_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt } } });
    const before = await workspace.listSchedules('wakeScheduledTask');
    const storage = (workspace as any).ctx.storage;
    const alarmAt = await storage.getAlarm();
    clock.mockReturnValue(startedAt + 2_000);

    await Promise.all([workspace.initialise(row.id), workspace.initialise(row.id)]);

    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual(before);
    expect(await storage.getAlarm()).toBe(alarmAt);
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.alarm();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual([
      expect.objectContaining({ delayInSeconds: 60, payload: { scheduledAt } }),
    ]);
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
});
