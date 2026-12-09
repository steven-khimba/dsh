import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { savePrivateDraft, type PrivateDraftInput } from '../apps/gateway/src/drafts.js';
import { hash, now } from '../apps/gateway/src/security.js';
import type { Env, Principal } from '../apps/gateway/src/types.js';

/** Shared test principal for the seeded alice/org-a identity. */
export function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    userId: 'alice', organisationId: 'org-a',
    email: 'alice@example.com', name: 'alice', sessionHash: 'test-session-hash',
    ...overrides,
  };
}

/** Build a partial Env stub for unit tests that exercise one boundary only. */
export function asEnv(partial: Record<string, unknown>): Env {
  return partial as unknown as Env;
}

export type SerialTransactionStorage<TStorage extends object> = TStorage & {
  transaction<TResult>(fn: (tx: SerialTransactionStorage<TStorage>) => Promise<TResult>): Promise<TResult>;
};

export function withSerialTransactions<TStorage extends object>(storage: TStorage): SerialTransactionStorage<TStorage> {
  let chain: Promise<unknown> = Promise.resolve();
  const serialised = storage as SerialTransactionStorage<TStorage>;
  serialised.transaction = <TResult>(fn: (tx: SerialTransactionStorage<TStorage>) => Promise<TResult>) => {
    const next = chain.then(() => fn(serialised));
    chain = next.catch(() => {});
    return next;
  };
  return serialised;
}

export function database() {
  const raw = new DatabaseSync(':memory:');
  const sql = { exec(query: string, ...bindings: any[]) { const statement = raw.prepare(query); const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []); return { toArray: () => rows }; } };
  const storage = { sql, transactionSync<T>(fn: () => T) { raw.exec('BEGIN'); try { const result = fn(); raw.exec('COMMIT'); return result; } catch (e) { raw.exec('ROLLBACK'); throw e; } } };
  function prepare(query: string, bindings: any[] = []): any {
    return { bind: (...values: any[]) => prepare(query, values), first: async (column?: string) => { const row = sql.exec(query, ...bindings).toArray()[0] ?? null; return column && row ? row[column] : row; },
      all: async () => ({ results: sql.exec(query, ...bindings).toArray(), success: true }), run: async () => {
        const results = sql.exec(query, ...bindings).toArray();
        const changes = Number(raw.prepare('SELECT changes() AS count').get()?.count ?? 0);
        return { success: true, results, meta: { changes } };
      } };
  }
  let batches: Promise<unknown> = Promise.resolve();
  const d1 = { prepare, withSession: () => ({ prepare }), batch: (statements: any[]) => { const result=batches.then(async()=>{raw.exec('BEGIN'); try { const result = []; for (const s of statements) result.push(await s.run()); raw.exec('COMMIT'); return result; } catch (e) { raw.exec('ROLLBACK'); throw e; }});batches=result.catch(()=>{});return result; } };
  return { raw, storage, d1 };
}
export async function environment() {
  const db = database(); db.raw.exec(readFileSync('db/schema.sql', 'utf8'));
  const stub = {
    initialise: vi.fn(), hasSession: vi.fn(async (_sessionId: string) => false),
    deletedChatDraftResources: vi.fn(async (_ids: readonly string[]): Promise<string[]> => []),
    saveChatDraft: vi.fn(async (workspaceId: string, draftId: string, input: PrivateDraftInput) => {
      const identity = db.raw.prepare('SELECT organisation_id AS organisationId,user_id AS userId FROM workspaces WHERE id=?')
        .get(workspaceId) as { organisationId: string; userId: string };
      return savePrivateDraft(env, identity, draftId, input);
    }),
    propertySessionContext: vi.fn(async (_sessionId: string) => null),
    valuationDraftSession: vi.fn(async (_valuationId: string, _subjectKey: string): Promise<string | null> => null),
    bindValuationDraftSession: vi.fn(async (_valuationId: string, _subjectKey: string, sessionId: string, _property?: unknown) => sessionId),
    canStartValuationEnquiry: vi.fn(async (_sessionId: string) => false),
    startValuationEnquiryHandoff: vi.fn(async (_sessionId: string): Promise<string | null> => null),
    valuationEnquiryHandoff: vi.fn(async (_token: string): Promise<{ valuationId: string | null; propertyId: string | null } | null> => null),
    listPropertySessions: vi.fn(async (_propertyId: string, _instructionId?: string) => []),
    bindPropertySession: vi.fn(async (binding: Record<string, unknown>) => ({ ...binding, boundAt: 1, boundEventSeq: 0 })),
    propertyResults: vi.fn(async (_sessionId: string) => []),
    propertyResult: vi.fn(async (_sessionId: string, _referenceId: string) => new Response('Private result not found', { status: 404 })),
    propertyFiles: vi.fn(async () => []),
    propertyFile: vi.fn(async (_artifactId: string, _artifactVersion: number, _digest: string, _bytes: number) => new Response('Private file not found', { status: 404 })),
    status: vi.fn(async () => ({ artifacts: [], conversations: [], runtime: 'stopped' })),
    launch: vi.fn(), prewarm: vi.fn(), warm: vi.fn(),
    fetch: vi.fn(async (_request: Request) => new Response('native ui')), artifact: vi.fn(async () => new Response('private file')),
    putArtifact: vi.fn(async (filename: string) => ({ id: 'artifact', filename })), stopWorkspace: vi.fn(), revokeBrowserSessions: vi.fn(),
    revokeNativeLiveVoice: vi.fn((_sessionHash: string) => {}),
    deleteHistory: vi.fn(), deleteWorkspace: vi.fn(), deleteArtifact: vi.fn(async () => true), resumeWorkspaceDeletion: vi.fn(async () => false), purgeDeleted: vi.fn(),
  };
  const grants = {
    access: vi.fn(async () => 'test-provider-token'), save: vi.fn(), stage: vi.fn(), promote: vi.fn(), discard: vi.fn(), disconnectLocal: vi.fn(), disconnect: vi.fn(),
  };
  const env = { ENVIRONMENT: 'test', APP_ORIGIN: 'https://office.example.com', WORKSPACE_DOMAIN: 'workspaces.example.com', DB: db.d1, WORKSPACES: { getByName: vi.fn(() => stub) }, GRANTS: { getByName: vi.fn(() => grants) },
    GOOGLE_LOGIN_CLIENT_ID: '123-test.apps.googleusercontent.com', GOOGLE_LOGIN_CLIENT_SECRET: 'google-login-test', TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64url') }), GOOGLE_CLIENT_ID: 'google-test', GOOGLE_CLIENT_SECRET: 'google-test-secret', MICROSOFT_CLIENT_ID: 'ms-test', MICROSOFT_CLIENT_SECRET: 'ms-test-secret', MICROSOFT_TENANT: 'organizations', DEEPSEEK_API_KEY: 'test-model', DEEPSEEK_MODEL: 'deepseek-flash', MAX_FILE_BYTES: '52428800', MAX_STORAGE_BYTES: '1073741824', MAX_RUN_SECONDS: '900', ASSETS: { fetch: async (request: Request) => new Response(new URL(request.url).pathname === '/workspace-shell' ? 'native ui' : 'account ui', { headers: { 'content-type': 'text/html' } }) }, FILES: {} } as unknown as Env;
  db.raw.prepare('INSERT INTO organisations VALUES(?,?,?,?,NULL)').run('org-a','Organisation A',2,now());
  db.raw.prepare('INSERT INTO organisations VALUES(?,?,?,?,NULL)').run('org-b','Organisation B',2,now());
  for (const [user, org] of [['alice','org-a'],['bob','org-b']]) {
    db.raw.prepare('INSERT INTO users VALUES(?,?,?,?)').run(user!,`${user}@example.com`,user!,now());
    db.raw.prepare('INSERT INTO memberships(organisation_id,user_id,role,status) VALUES(?,?,?,?)').run(org!,user!,'owner','active');
    db.raw.prepare('INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)').run(await hash(user!),user!,org!,now()+3600,now());
  }
  return { env, db, stub, grants };
}
export const accountRequest = (path: string, method = 'GET', body?: unknown, user = 'alice', organisationId = user === 'bob' ? 'org-b' : 'org-a') => new Request(`https://office.example.com${path}`, {
  method,
  headers: {
    cookie: `__Host-office_session=${user}`, origin: 'https://office.example.com', 'content-type': 'application/json',
    ...(!['GET', 'HEAD', 'OPTIONS'].includes(method) ? { 'x-office-organisation': organisationId } : {}),
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});
