// Local integration fixture: no provider credentials and no customer data.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { fixtureEnvironment } from './fixture-environment.mjs';
const dataRoot=resolve(process.env.OFFICE_SMOKE_DATA??'.data/smoke');
await mkdir(dataRoot, { recursive: true });
await mkdir('.data/smoke', { recursive: true });
await build({ entryPoints: ['apps/gateway/src/workspace-store.ts'], outfile: '.data/smoke/store.mjs', bundle: true, platform: 'node', format: 'esm' });
const storeModulePath = '../.data/smoke/store.mjs';
const { WorkspaceStore } = /** @type {{ WorkspaceStore: new (storage: object) => {
 * createSession(input: unknown): unknown, listSessions(runtime?: boolean): StoredSession[], claimPrompt(input: unknown): unknown,
 * completePrompt(input: unknown): unknown, releasePrompt(input: unknown): unknown, append(id: string, input: unknown): unknown,
 * readEvents(id: string, offset: number, limit: number, runtime?: boolean): unknown, session(id: string, runtime?: boolean): StoredSession | null,
 * todoMessageEvents(id: string, before?: number): { events: unknown[], nextBefore: number | null },
 * openUnit(input: unknown): unknown, mutateUnit(name: string, input: unknown): unknown, loadUnit(name: string): unknown
 * } }} */ (await import(storeModulePath));
await build({ entryPoints: ['apps/gateway/src/email-mock.ts'], outfile: '.data/smoke/email-mock.mjs', bundle: true, platform: 'node', format: 'esm' });
const emailModulePath = '../.data/smoke/email-mock.mjs';
const { estateDemoMail } = /** @type {{ estateDemoMail(request: Request): Response }} */ (await import(emailModulePath));
await build({ entryPoints: ['apps/gateway/src/property-price-register.ts'], outfile: '.data/smoke/property-price-register.mjs', bundle: true, platform: 'node', format: 'esm' });
const priceRegisterModulePath = '../.data/smoke/property-price-register.mjs';
const { checkPropertyPriceRegister, lookupEircode, searchPropertyPriceRegister } = /** @type {{ checkPropertyPriceRegister(input: unknown, files: { get(key: string): Promise<unknown> }, signal: AbortSignal): Promise<Record<string, unknown>>, lookupEircode(input: unknown, files: { get(key: string): Promise<unknown> }, signal: AbortSignal): Promise<Record<string, unknown>>, searchPropertyPriceRegister(input: unknown, files: { get(key: string): Promise<unknown> }, signal: AbortSignal): Promise<Record<string, unknown>> }} */ (await import(priceRegisterModulePath));
const db = new DatabaseSync(resolve(dataRoot,'state.sqlite'));
/** @typedef {string | number | bigint | null | Uint8Array} SqlValue */
/** @param {string} query @param {SqlValue[]} bindings */
const executeSql = (query, ...bindings) => { const statement = db.prepare(query); const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []); return { toArray: () => rows }; };
const storage = { sql: { exec: executeSql },
  /** @template T @param {() => T} callback @returns {T} */
  transactionSync(callback) { db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
// Durable Object exec runs immediately, even if the caller doesn't inspect its cursor.
storage.sql.exec = executeSql;
const store = new WorkspaceStore(storage);
/** @typedef {{ header: { voiceTranscript?: boolean, cwd?: string }, revision: string, eventCount: number }} StoredSession */
let legacyTranscriptIndex = false;
/** @param {StoredSession | null} value */
function fixtureSession(value) {
  return legacyTranscriptIndex && value?.header.voiceTranscript
    ? { ...value, header: { ...value.header, cwd: undefined }, revision: String(value.eventCount) } : value;
}
// Use the real To-Do domain and the same metered WorkspaceStore for the local
// prepare-card proof. The smoke host remains an unauthenticated fixture; this
// is not a substitute for testing the production authorisation boundary.
await build({ entryPoints: ['apps/gateway/src/todo.ts'], outfile: '.data/smoke/todo-domain.mjs', bundle: true, platform: 'node', format: 'esm' });
const todoModulePath = '../.data/smoke/todo-domain.mjs';
const { handleTodoRequest } = /** @type {{ handleTodoRequest(request: Request, store: unknown): Promise<Response> }} */ (await import(todoModulePath));
const todoFixtureResponse = await handleTodoRequest(new Request('http://office.internal/todo/tasks', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Local prepare proof' }),
}), store);
if (!todoFixtureResponse.ok) throw new Error('Could not seed the local To-Do owner fixture.');
const todoFixture = /** @type {{ task: { id: string } }} */ (await todoFixtureResponse.json());
await build({ entryPoints: ['apps/gateway/src/todo-workspace-sources.ts'], outfile: '.data/smoke/todo-sources.mjs', bundle: true, platform: 'node', format: 'esm' });
const todoSourcesPath = '../.data/smoke/todo-sources.mjs';
const { todoCaptureMessage } = /** @type {{ todoCaptureMessage(event: unknown): { sequence: number, label: string } | undefined }} */ (await import(todoSourcesPath));
/** @typedef {{ id: string, filename: string, bytes: number, digest: string, contentType: string, kind?: string, version: number, body: Buffer }} FixtureFile */
/** @type {Map<string, FixtureFile>} */
const files = new Map();
const fixtureFilesPath = resolve(dataRoot, 'files.json');
try {
  const saved = /** @type {Array<Omit<FixtureFile, 'body'> & { body: string }>} */ (JSON.parse(await readFile(fixtureFilesPath, 'utf8')));
  for (const file of saved) files.set(file.id, { ...file, body: Buffer.from(file.body, 'base64') });
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}
const runLeases = new Set();
const failNextRunEnd = new Set();
let fileVersion = Math.max(0, ...[...files.values()].map(file => file.version));
const saveFixtureFiles = () => writeFile(fixtureFilesPath, `${JSON.stringify([...files.values()].map(file => ({ ...file, body: file.body.toString('base64') })), null, 2)}\n`);
const recoveryEnabled = process.env.OFFICE_SMOKE_RECOVERY === '1';
const fixturePort = Number(process.env.OFFICE_SMOKE_GATEWAY_PORT ?? 8799);
const bridgePort = Number(process.env.OFFICE_BRIDGE_PORT ?? 8080);
/** @type {(() => void) | undefined} */
let releaseValuationResearch;
const valuationParentPrepared = new Promise(resolvePrepared => {
  releaseValuationResearch = () => resolvePrepared(undefined);
});
const recoveryMarkers = {
  automatic: resolve(dataRoot, 'workspace', 'recovery-auto-side-effect.txt'),
  steered: resolve(dataRoot, 'workspace', 'recovery-steer-side-effect.txt'),
  early: resolve(dataRoot, 'workspace', 'recovery-early-steer-side-effect.txt'),
  rateLimit: resolve(dataRoot, 'workspace', 'recovery-rate-limit-side-effect.txt'),
  malformed: resolve(dataRoot, 'workspace', 'recovery-malformed-side-effect.txt'),
  malformedCap: resolve(dataRoot, 'workspace', 'recovery-malformed-cap-side-effect.txt'),
};
/** @type {Map<string, import('node:http').ServerResponse>} */
const heldRecoveryStreams = new Map();
const recoveryState = {
  modelRequests: 0,
  autoPostToolRequests: 0,
  autoInterruptedStreams: 0,
  autoRetryCompletions: 0,
  steerPostToolRequests: 0,
  steerInterruptedStreams: 0,
  earlySteerPostToolRequests: 0,
  rateLimitPostToolRequests: 0,
  malformedPostToolRequests: 0,
  malformedRetryCompletions: 0,
  malformedCapPostToolRequests: 0,
  staleToolResponses: 0,
  steeredRequests: 0,
  queuedRequests: 0,
  cancelRequests: 0,
  cancelInterruptedStreams: 0,
  failedRunEnds: 0,
};
const valuationEircodeState = { hostedWebSearches: 0 };
const priceRegisterHeader = 'Date of Sale (dd/mm/yyyy),Address,County,Eircode,Price (€),Not Full Market Price,VAT Exclusive,Description of Property,Property Size Description';
const priceRegisterSnapshotId = 'f'.repeat(64);
const priceRegisterShardKey = `property-price-register/snapshots/${priceRegisterSnapshotId}/2025/Kildare.csv`;
const priceRegisterCsv = [
  priceRegisterHeader,
  '"12/09/2025","7 THE PADDOCKS, TIPPER RD, NAAS","Kildare","W91F5PE","€656,000.00","No","No","Second-Hand Dwelling house /Apartment",""',
].join('\r\n');
const priceRegisterShard = Buffer.from(priceRegisterCsv, 'utf8');
const priceRegisterEircodeKey = `property-price-register/snapshots/${priceRegisterSnapshotId}/eircodes/W91.csv`;
const priceRegisterEircodes = Buffer.from('Eircode,Year,County,Record\nW91F5PE,2025,Kildare,1\n', 'utf8');
const priceRegisterManifest = {
  version: 2,
  snapshotId: priceRegisterSnapshotId,
  sourceUrl: 'https://www.propertypriceregister.ie/website/npsra/ppr/npsra-ppr.nsf/Downloads/PPR-ALL.zip/$FILE/PPR-ALL.zip',
  sourceLastModified: 'Wed, 18 Nov 2026 17:49:10 GMT',
  refreshedAt: '2026-11-20T00:00:00.000Z',
  checkedAt: '2026-11-20T00:00:00.000Z',
  records: 1,
  shards: {
    '2025/Kildare': {
      key: priceRegisterShardKey,
      records: 1,
      bytes: priceRegisterShard.length,
      sha256: createHash('sha256').update(priceRegisterShard).digest('hex'),
    },
  },
  eircodeShards: {
    W91: { key: priceRegisterEircodeKey, records: 1, bytes: priceRegisterEircodes.length,
      sha256: createHash('sha256').update(priceRegisterEircodes).digest('hex') },
  },
};
const priceRegisterObjects = new Map([
  ['property-price-register/current.json', Buffer.from(JSON.stringify(priceRegisterManifest), 'utf8')],
  [priceRegisterShardKey, priceRegisterShard],
  [priceRegisterEircodeKey, priceRegisterEircodes],
]);
const priceRegisterFiles = {
  async get(key) {
    const snapshotDirectory = process.env.DSH_VERIFY_PRICE_REGISTER_SNAPSHOT_DIR;
    if (snapshotDirectory) {
      try {
        const body = await readFile(resolve(snapshotDirectory, key));
        return { size: body.length, etag: `snapshot-${key.length}`, body: new Response(body).body };
      } catch {
        return null;
      }
    }
    const body = priceRegisterObjects.get(key);
    return body ? { size: body.length, etag: `fixture-${key.length}`, body: new Response(body).body } : null;
  },
};
/** @param {import('node:http').ServerResponse} res @param {string} event @param {unknown} data */
function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
/** @param {import('node:http').ServerResponse} res */
function malformedToolResponse(res) {
  sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_malformed', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${crypto.randomUUID()}`, name: 'write', input: {} } });
  sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/workspace/recovery-output.txt","content":"unterminated' } });
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}
/** @param {import('node:http').ServerResponse} res @param {unknown} contentBlock */
function startResponse(res, contentBlock) {
  sse(res, 'message_start', { type: 'message_start', message: { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: contentBlock });
}
/** @param {import('node:http').ServerResponse} res @param {string} stopReason */
function endResponse(res, stopReason) {
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 8 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}
/** @param {import('node:http').ServerResponse} res @param {string} text */
function textResponse(res, text) {
  startResponse(res, { type: 'text', text: '' });
  sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  endResponse(res, 'end_turn');
}
/** @param {import('node:http').ServerResponse} res @param {string} description @param {string} command @param {Record<string, unknown>} [options] */
function toolResponse(res, description, command, options = {}) {
  toolUseResponse(res, 'bash', { description, command, ...options });
}
/** @param {import('node:http').ServerResponse} res @param {string} name @param {Record<string, unknown>} input */
function toolUseResponse(res, name, input) {
  const toolId = `toolu_${crypto.randomUUID()}`;
  startResponse(res, { type: 'tool_use', id: toolId, name, input: {} });
  sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } });
  endResponse(res, 'tool_use');
}
/** @param {import('node:http').ServerResponse} res @param {string} text */
function hostedWebSearchResponse(res, text) {
  // The model gateway normalises a hosted server_tool_use block to this safe
  // progress text before the Harness sees it; model.test.ts covers that SSE
  // normalisation itself. This browser fixture exercises the resulting chat.
  textResponse(res, `_Web search requested…_\n\n${text}`);
}
/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
const handleFixtureRequest = async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost'); const chunks = []; for await (const chunk of req) chunks.push(chunk); const bytes = Buffer.concat(chunks);
    const body = bytes.length && req.headers['content-type']?.startsWith('application/json')
      ? /** @type {Record<string, unknown> & { id?: unknown, method?: string, sessionId?: string, messages?: unknown[], tools?: Array<{ name?: string }> }} */ (JSON.parse(bytes.toString('utf8')))
      : undefined;
    let result;
    if (url.pathname.startsWith('/email-demo/')) {
      const response = estateDemoMail(new Request(`http://office.internal${req.url}`, { method: req.method }));
      res.writeHead(response.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(await response.text()); return;
    }
    if (url.pathname === '/files' && req.method === 'GET') result = [...files.values()].reverse().map(({ body: _body, ...r }) => r);
    else if (url.pathname === '/files' && req.method === 'POST') { const id = crypto.randomUUID(); const filenameHeader = req.headers['x-filename']; const filename = decodeURIComponent(Array.isArray(filenameHeader) ? filenameHeader[0] ?? '' : filenameHeader ?? ''); const contentType = req.headers['content-type'] ?? 'application/octet-stream'; const kindHeader = req.headers['x-file-kind']; const kind = Array.isArray(kindHeader) ? kindHeader[0] : kindHeader; const digest = createHash('sha256').update(bytes).digest('hex'); result = { id, filename, bytes: bytes.length, digest, contentType, kind, version: ++fileVersion }; files.set(id, { ...result, body: bytes }); await saveFixtureFiles(); }
    else if (url.pathname.startsWith('/files/') && req.method === 'DELETE') {
      const id = url.pathname.slice(7);
      const target = files.get(id);
      const current = target && [...files.values()].reverse().find(file => file.filename === target.filename);
      const deleted = current?.id === id && current.kind !== 'attachment' && String(current.version) === req.headers['x-file-version'];
      if (deleted && target) { for (const file of files.values()) if (file.filename === target.filename) files.delete(file.id); await saveFixtureFiles(); }
      result = { deleted };
    }
    else if (url.pathname.startsWith('/files/')) { res.end(files.get(url.pathname.slice(7))?.body); return; }
    else if (url.pathname === '/result-refs/present' && req.method === 'POST') {
      if (!body?.sessionId || !body.event || !Array.isArray(body.artifacts) || body.artifacts.length < 1) {
        throw new Error('Exact presentation fixture requires a session, event and artifact.');
      }
      const event = /** @type {{ seq?: unknown, type?: unknown, data?: { files?: Array<{ path?: unknown }> } }} */ (body.event);
      if (!Number.isSafeInteger(event.seq) || event.type !== 'deliverables/presented'
        || !Array.isArray(event.data?.files) || event.data.files.length !== body.artifacts.length) {
        throw new Error('Exact presentation fixture received an invalid presentation event.');
      }
      const sessionId = body.sessionId;
      const eventSeq = event.seq;
      if (typeof eventSeq !== 'number') throw new Error('Exact presentation fixture received an invalid event sequence.');
      for (let index = 0; index < body.artifacts.length; index += 1) {
        const artifact = /** @type {{ artifactId?: unknown, artifactVersion?: unknown, filename?: unknown, contentType?: unknown, bytes?: unknown, digest?: unknown }} */ (body.artifacts[index]);
        const saved = typeof artifact.artifactId === 'string' ? files.get(artifact.artifactId) : undefined;
        if (!saved || saved.version !== artifact.artifactVersion || saved.filename !== artifact.filename
          || saved.contentType !== artifact.contentType || saved.bytes !== artifact.bytes || saved.digest !== artifact.digest
          || event.data.files[index]?.path !== `/workspace/${saved.filename}`) {
          throw new Error('Exact presentation fixture could not verify the saved artifact.');
        }
      }
      storage.transactionSync(() => {
        const session = executeSql('SELECT next_seq FROM office_sessions WHERE id=?', sessionId).toArray()[0];
        if (!session || typeof session.next_seq !== 'number') throw new Error('Exact presentation fixture session is unavailable.');
        const encoded = JSON.stringify(event);
        const existing = executeSql('SELECT event FROM office_events WHERE session_id=? AND seq=?', sessionId, eventSeq).toArray()[0];
        if (existing) {
          if (existing.event !== encoded) throw new Error('Exact presentation fixture history conflict.');
          return;
        }
        if (eventSeq !== session.next_seq) throw new Error('Exact presentation fixture sequence gap.');
        executeSql('INSERT INTO office_events VALUES(?,?,?)', sessionId, eventSeq, encoded);
        executeSql('UPDATE office_sessions SET next_seq=? WHERE id=?', eventSeq + 1, sessionId);
      });
      result = { results: [] };
    }
    else if (url.pathname.startsWith('/mcp/')) {
      if (req.method !== 'POST') { res.writeHead(405);res.end();return; }
      if (body?.id === undefined) { res.writeHead(202); res.end(); return; }
      result = { jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'office-test', version: '1' } } : body.method === 'tools/list' ? { tools: [] } : {} };
    }
    else if (url.pathname === '/run/start' && body?.sessionId) { runLeases.add(body.sessionId); result = { ok: true }; }
    else if (url.pathname === '/run/end') {
      if (!body?.sessionId) throw new Error('Run end fixture requires a session id.');
      if (failNextRunEnd.delete(body.sessionId)) {
        recoveryState.failedRunEnds += 1;
        res.writeHead(503); res.end('Transient fixture failure'); return;
      }
      runLeases.delete(body.sessionId); result = { ok: true };
    }
    else if (url.pathname === '/sessions') result = req.method === 'POST' ? store.createSession(body) : store.listSessions(true).map(fixtureSession);
    else if (url.pathname === '/prompt-receipts/claim') result = store.claimPrompt(body);
    else if (url.pathname === '/prompt-receipts/complete') result = store.completePrompt(body);
    else if (url.pathname === '/prompt-receipts/release') result = store.releasePrompt(body);
    else if (url.pathname.startsWith('/sessions/')) {
      const [, , id, operation] = url.pathname.split('/'); if (!id) throw new Error('Session fixture requires an id.');
      result = operation === 'append' ? store.append(id, body) : operation === 'events' ? store.readEvents(id, Number(url.searchParams.get('offset')), Number(url.searchParams.get('limit')), !legacyTranscriptIndex) : fixtureSession(store.session(id, true));
    }
    else if (url.pathname === '/units/open') result = store.openUnit(body);
    else if (url.pathname.startsWith('/units/')) result = req.method === 'POST' ? store.mutateUnit(url.pathname.slice(7), body) : store.loadUnit(url.pathname.slice(7));
    else if (url.pathname === '/fixture/todo-proof' && req.method === 'GET') result = { taskId: todoFixture.task.id };
    else if (url.pathname === '/fixture/todo-messages' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      if (!sessionId) throw new Error('A session ID is required.');
      const before = url.searchParams.get('before');
      const page = store.todoMessageEvents(sessionId, before === null ? undefined : Number(before));
      result = { messages: page.events.flatMap(event => { const item = todoCaptureMessage(event); return item ? [item] : []; }), nextBefore: page.nextBefore };
    }
    else if (url.pathname === `/todo/tasks/${todoFixture.task.id}` && req.method === 'GET') {
      const response = await handleTodoRequest(new Request(`http://office.internal${req.url}`, { method: 'GET' }), store);
      res.writeHead(response.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(await response.text()); return;
    }
    else if (url.pathname === '/models') result = { data: [{ id: 'deepseek-flash' }] };
    else if (url.pathname === '/fixture/recovery-state' && recoveryEnabled) result = recoveryState;
    else if (url.pathname === '/fixture/valuation-eircode-state') result = valuationEircodeState;
    else if (url.pathname === '/fixture/legacy-transcript-index' && process.env.OFFICE_SMOKE_LIVE_VOICE === '1' && req.method === 'POST') {
      legacyTranscriptIndex = body?.enabled === true;
      result = { ok: true };
    }
    else if (url.pathname === '/fixture/run-leases') result = [...runLeases];
    else if (url.pathname === '/fixture/live-voice-storage' && process.env.OFFICE_SMOKE_LIVE_VOICE === '1') {
      const identity = url.searchParams.get('id');
      if (!identity || !/^voice-[a-f0-9-]{36}$/u.test(identity)) throw new Error('Live voice proof needs a temporary session identity.');
      result = db.prepare(`SELECT
        (SELECT count(*) FROM office_sessions WHERE id = ?) AS sessions,
        (SELECT count(*) FROM office_events WHERE session_id = ? OR instr(event, 'VOICE_TEMPORARY_PROOF') > 0) AS events,
        (SELECT count(*) FROM office_prompt_receipts WHERE session_id = ?) AS receipts,
        (SELECT count(*) FROM office_records WHERE record_key = ? OR instr(value, ?) > 0 OR instr(value, 'VOICE_TEMPORARY_PROOF') > 0) AS records`
      ).get(identity, identity, identity, identity, identity);
    }
    else if (url.pathname === '/fixture/fail-run-end' && recoveryEnabled && req.method === 'POST') {
      if (!body?.sessionId) throw new Error('Run-end failure fixture requires a session id.');
      failNextRunEnd.add(body.sessionId); result = { ok: true };
    }
    else if (url.pathname.startsWith('/fixture/recovery-stream/') && recoveryEnabled) {
      const scenario = url.pathname.split('/').at(-1);
      if (!scenario) throw new Error('Recovery stream fixture requires a scenario.');
      const stream = heldRecoveryStreams.get(scenario);
      if (req.method === 'POST' && stream) stream.end();
      result = { held: Boolean(stream) };
    }
    else if (url.pathname === '/estate-agents/valuations/properties' && req.method === 'GET') {
      const query = url.searchParams.get('q');
      if (process.env.OFFICE_SMOKE_LIVE_VOICE === '1' && query === 'W91 Y04D') {
        result = { candidates: [{
          id: 'crm.property:w91-y04d', address: 'Synthetic Valuation Subject, W91 Y04D',
          category: 'residential', marketingType: 'sale', factsStatus: 'confirmed', revision: 4, sourceRevision: 7,
        }], truncated: false };
      }
      else if (query !== 'W91 X0T2' && query !== 'Example Register Property') {
        throw new Error('Valuation fixture received an unexpected CRM search.');
      }
      else result = { candidates: [] };
    }
    else if (url.pathname === '/estate-agents/valuations/properties/crm.property%3Aw91-y04d'
      && req.method === 'GET' && process.env.OFFICE_SMOKE_LIVE_VOICE === '1') {
      result = { source: 'crm', property: {
        id: 'crm.property:w91-y04d', address: 'Synthetic Valuation Subject, W91 Y04D',
        category: 'residential', marketingType: 'sale', factsStatus: 'confirmed',
        revision: 4, sourceRevision: 7, facts: { bedrooms: 3 },
      } };
    }
    else if (url.pathname === '/estate-agents/valuations/property-price-register/search' && req.method === 'POST') {
      result = await searchPropertyPriceRegister(body, priceRegisterFiles, AbortSignal.timeout(5_000));
    }
    else if (url.pathname === '/estate-agents/valuations/property-price-register/eircode' && req.method === 'POST') {
      result = await lookupEircode(body, priceRegisterFiles, AbortSignal.timeout(5_000));
    }
    else if (url.pathname === '/estate-agents/valuations/property-price-register' && req.method === 'POST') {
      result = await checkPropertyPriceRegister(body, priceRegisterFiles, AbortSignal.timeout(5_000));
    }
    else if (url.pathname.endsWith('/messages')) {
      const messages = JSON.stringify(body?.messages ?? []);
      const lastMessage = /** @type {{ content?: Array<{ type?: string, text?: string }> }} */ (body?.messages?.at(-1));
      const lastText = Array.isArray(lastMessage?.content)
        ? lastMessage.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
        : '';
      const lastToolResult = Array.isArray(lastMessage?.content)
        ? lastMessage.content.find(block => block.type === 'tool_result')
        : undefined;
      const lastToolResultText = JSON.stringify(lastToolResult ?? null);
      const modelSession = req.headers['x-deepseek-harness-session-id'];
      if (process.env.OFFICE_SMOKE_LIVE_VOICE === '1' && messages.includes('VOICE_TEMPORARY_PROOF')) {
        const tools = body?.tools?.map(tool => tool.name) ?? [];
        if (!body || typeof modelSession !== 'string' || !modelSession.startsWith('voice-')
          || !['skill', 'lookup_eircode', 'estate_valuation_property_search'].every(name => tools.includes(name))
          || tools.some(name => name !== undefined && ['bash', 'write', 'present', 'todo_create', 'schedule_create'].includes(name))) {
          throw new Error(`Temporary voice used an unexpected agent tool surface: ${tools.join(', ')}`);
        }
        if (!messages.includes('TYPED_BEFORE_VOICE') || JSON.stringify(body.system ?? '').includes('TYPED_BEFORE_VOICE')) {
          throw new Error('Saved chat context was missing or elevated to system instructions.');
        }
        if (Object.hasOwn(body, 'dsh_session_log')) throw new Error('The reasoning provider received an archived voice journal.');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (!lastToolResult) toolUseResponse(res, 'skill', { name: 'property-valuation' });
        else if (lastToolResultText.includes('Prepare an evidence-led working report')) {
          toolUseResponse(res, 'estate_valuation_property_search', { query: 'W91 Y04D' });
        } else if (lastToolResultText.includes('Synthetic Valuation Subject')
          && lastToolResultText.includes('exact_eircode') && lastToolResultText.includes('sourceRevision')) {
          toolUseResponse(res, 'prepare_voice_todo', { title: 'Call the synthetic seller' });
        } else if (lastToolResultText.includes('The to-do is ready to review')) textResponse(res, 'Your to-do is ready to review.');
        else textResponse(res, `Unexpected synthetic skill or lookup result: ${lastToolResultText.slice(0, 500)}`);
        return;
      }
      if (process.env.OFFICE_SMOKE_VALUATION_INPUT && typeof modelSession === 'string'
        && modelSession.startsWith('session-valuation-comparables-')) {
        const names = body?.tools?.map(tool => tool.name) ?? [];
        if (names.length !== 1 || names[0] !== 'structured_output') {
          throw new Error(`The comparable research child received the wrong tool inventory: ${names.join(', ')}`);
        }
        if (!messages.includes('Research completed residential sales using public web search and fetch.')
          || !messages.includes('Naas') || !messages.includes('Kildare')
          || JSON.stringify(body).includes('PARENT_ONLY_VALUATION_PRIVATE_PROOF')) {
          throw new Error('The comparable research child did not receive only the expected public criteria.');
        }
        // Make overlap observable: the child cannot deliver until the parent has
        // independently written report inputs and requested its next model step.
        const deadline = new AbortController();
        try {
          await Promise.race([
            valuationParentPrepared,
            delay(20_000, undefined, { signal: deadline.signal }).then(() => {
              throw new Error('The parent did not prepare the report inputs while comparable research was pending.');
            }),
          ]);
        } finally { deadline.abort(); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        toolUseResponse(res, 'structured_output', { candidates: [{
          address: 'Synthetic nearby sales address',
          sale_date: '2026-02-03',
          price_eur: 475000,
          sale_source_url: 'https://example.com/sale',
          sale_source_kind: 'secondary',
          market_price_flag: 'unknown',
          comparison_notes: 'Synthetic example only.',
        }], limitations: [] });
        return;
      }
      let pendingQuestionReply;
      try {
        const candidate = JSON.parse(lastText);
        if (candidate && typeof candidate === 'object' && candidate.kind === 'answer_to_pending_question') pendingQuestionReply = candidate;
      } catch { /* Ordinary prompts and injected instructions are not reply envelopes. */ }
      const transcript = recoveryEnabled ? messages : '';
      const rateLimited = transcript.includes('RATE_LIMIT_STEER_RECOVERY');
      const rateLimitPostTool = rateLimited && transcript.includes('tool_result') && !transcript.includes('STEERED_OK');
      if (recoveryEnabled) recoveryState.modelRequests++;
      if (rateLimitPostTool && ++recoveryState.rateLimitPostToolRequests === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Fixture rate limit' } }));
        return;
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      if (recoveryEnabled) {
        if (transcript.includes('DETACHED_LEASE_FIXTURE')) {
          if (transcript.includes('tool_result')) textResponse(res, 'BACKGROUND_LEASE_STARTED');
          else toolResponse(res, 'Keep an idle agent’s lease while a job waits',
            `while [ ! -f ${JSON.stringify(resolve(dataRoot, 'release-background-lease'))} ]; do sleep 0.05; done; printf 'settled\\n' > lease-marker.txt`,
            { run_in_background: true });
          return;
        }
        if (transcript.includes('DETACHED_JOB_FIXTURE')) {
          if (transcript.includes('tool_result')) textResponse(res, 'BACKGROUND_STARTED');
          else toolResponse(
            res,
            'Exercise workspace stop with a detached file-producing job',
            "printf 'started\\n' > background-marker.txt; sleep 30; printf 'late\\n' >> background-marker.txt",
            { run_in_background: true },
          );
          return;
        }
        if (transcript.includes('QUIESCENCE_FIXTURE')) {
          toolResponse(res, 'Exercise workspace stop during a file-producing tool', "printf 'started\\n' > stop-marker.txt; sleep 30; printf 'late\\n' >> stop-marker.txt");
          return;
        }
        if (transcript.includes('CANCEL_RECOVERY')) {
          recoveryState.cancelRequests++;
          recoveryState.cancelInterruptedStreams++;
          sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_cancel_interrupted', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
          sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          res.end();
          return;
        }
        if (transcript.includes('STEERED_OK')) {
          recoveryState.steeredRequests++;
          textResponse(res, 'STEERED_OK');
          return;
        }
        if (transcript.includes('QUEUED_RECOVERY_OK')) {
          recoveryState.queuedRequests++;
          textResponse(res, 'QUEUED_RECOVERY_OK');
          return;
        }
        if (transcript.includes('tool_result') && transcript.includes('MALFORMED_RECOVERY')) {
          recoveryState.malformedPostToolRequests++;
          if (recoveryState.malformedPostToolRequests === 1) {
            malformedToolResponse(res);
            return;
          }
          recoveryState.malformedRetryCompletions++;
          textResponse(res, 'MALFORMED_RECOVERY_OK');
          return;
        }
        if (transcript.includes('tool_result') && transcript.includes('MALFORMED_CAP')) {
          recoveryState.malformedCapPostToolRequests++;
          malformedToolResponse(res);
          return;
        }
        if (transcript.includes('tool_result') && transcript.includes('AUTO_RECOVERY')) {
          recoveryState.autoPostToolRequests++;
          if (recoveryState.autoPostToolRequests === 1) {
            recoveryState.autoInterruptedStreams++;
            sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_interrupted', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
            sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Connection interrupted while finishing.' } });
            res.flushHeaders();
            heldRecoveryStreams.set('automatic', res);
            res.once('close', () => heldRecoveryStreams.delete('automatic'));
            return;
          }
          recoveryState.autoRetryCompletions++;
          textResponse(res, 'RECOVERY_OK');
          return;
        }
        if (transcript.includes('tool_result') && transcript.includes('STEER_RECOVERY')) {
          const early = transcript.includes('EARLY_STEER_RECOVERY');
          const markerPath = recoveryMarkers[rateLimited ? 'rateLimit' : early ? 'early' : 'steered'];
          const requests = rateLimited ? recoveryState.rateLimitPostToolRequests : early ? ++recoveryState.earlySteerPostToolRequests : ++recoveryState.steerPostToolRequests;
          if (requests === 1) {
            recoveryState.steerInterruptedStreams++;
            sse(res, 'message_start', { type: 'message_start', message: { id: 'msg_steer_interrupted', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
            sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            if (early) {
              res.flushHeaders();
              heldRecoveryStreams.set('early', res);
              res.once('close', () => heldRecoveryStreams.delete('early'));
            } else res.end();
            return;
          }
          recoveryState.staleToolResponses++;
          toolResponse(res, 'This stale retry must never run', `printf 'stale\\n' >> ${JSON.stringify(markerPath)}`);
          return;
        }
        const automatic = transcript.includes('AUTO_RECOVERY');
        const malformed = transcript.includes('MALFORMED_RECOVERY');
        const malformedCap = transcript.includes('MALFORMED_CAP');
        const marker = automatic ? 'auto-once' : malformed ? 'malformed-once' : malformedCap ? 'malformed-cap-once' : 'steer-once';
        const markerPath = automatic ? recoveryMarkers.automatic : malformed ? recoveryMarkers.malformed : malformedCap ? recoveryMarkers.malformedCap : recoveryMarkers[rateLimited ? 'rateLimit' : transcript.includes('EARLY_STEER_RECOVERY') ? 'early' : 'steered'];
        toolResponse(res, 'Create the recovery marker once', `printf '${marker}\\n' >> ${JSON.stringify(markerPath)}`);
        return;
      }
      if (messages.includes('VALUATION_INTAKE_RESUME_FIXTURE')) {
        if (pendingQuestionReply) {
          if (!messages.includes('W91 X0T2') || !messages.includes('no_matches')
            || !lastText.includes('"id":"inspection_scope"') || !lastText.includes('Desktop review only') || !messages.includes('BER A2')) {
            throw new Error('Valuation intake did not retain the supplied Eircode, CRM miss and resumed property details.');
          }
          textResponse(res, 'VALUATION_INTAKE_RESUMED');
        } else if (lastToolResultText.includes('pending') && lastToolResultText.includes('callId')) {
          textResponse(res, 'VALUATION_INTAKE_PENDING');
        } else if (lastToolResultText.includes('no_matches')) {
          toolUseResponse(res, 'ask_user_question', {
            questions: [{
              id: 'inspection_scope', header: 'Inspection scope',
              question: 'What inspection scope should the draft use for Example House?',
            }],
            timeout: 1,
          });
        } else {
          toolUseResponse(res, 'estate_valuation_property_search', { query: 'W91 X0T2' });
        }
        return;
      }
      if (messages.includes('VALUATION_REGISTER_BROWSER_FIXTURE')) {
        if (lastToolResultText.includes('matched') && lastToolResultText.includes('snapshot')) {
          textResponse(res, 'The register records 7 The Paddocks at €656,000 on 12 September 2025.\n\nVALUATION_REGISTER_BROWSER_COMPLETE');
        } else {
          toolUseResponse(res, 'estate_valuation_search_price_register', {
            county: 'Kildare', locality: 'Naas', valuation_date: '2026-11-20',
          });
        }
        return;
      }
      if (messages.includes('VALUATION_EIRCODE_FALLBACK_FIXTURE')) {
        if (!(body?.tools ?? []).some(tool => tool.name === 'lookup_eircode')) {
          throw new Error('Valuation workspace did not discover lookup_eircode.');
        }
        if (lastToolResultText.includes('unavailable') || lastToolResultText.includes('no_match')) {
          valuationEircodeState.hostedWebSearches++;
          hostedWebSearchResponse(res, 'No Eircode-specific match was found in the local register, so I searched the public web using W91 X0T2 without asking you to confirm the address.\n\nVALUATION_EIRCODE_WEB_FALLBACK_COMPLETE');
        } else {
          toolUseResponse(res, 'lookup_eircode', { eircode: 'W91 X0T2' });
        }
        return;
      }
      if (messages.includes('VALUATION_RESTRICTION_RELEASE_FIXTURE')) {
        textResponse(res, 'VALUATION_RESTRICTION_RELEASE_COMPLETE');
        return;
      }
      if (/"text":"\/help *"/u.test(messages)) {
        if (lastToolResultText.includes('Connect work email')) textResponse(res, 'Choose a guide.');
        else if (messages.includes('Use `office_help` to present the relevant bundled guide.')) toolUseResponse(res, 'office_help', {});
        else toolUseResponse(res, 'skill', { name: 'help' });
        return;
      }
      if (messages.includes('OFFICE_HELP_NATURAL_PROOF') || messages.includes('OFFICE_HELP_SLASH_PROOF')) {
        const natural = messages.includes('OFFICE_HELP_NATURAL_PROOF');
        const toolInput = natural ? { query: 'start a property valuation', step_id: 'start-valuation' } : { query: 'approve a brochure' };
        const lastMessage = JSON.stringify(body?.messages?.at(-1) ?? null);
        const instructions = messages.includes('Use `office_help` to present the relevant bundled guide.');
        const guideTitle = natural ? 'Start a valuation from a property' : 'Prepare and approve a brochure';
        if (lastMessage.includes('"type":"tool_result"') && lastMessage.includes(guideTitle)) {
          textResponse(res, natural ? 'OFFICE_HELP_NATURAL_COMPLETE' : 'OFFICE_HELP_SLASH_COMPLETE');
        } else if (!instructions) {
          if (natural) toolUseResponse(res, 'skill', { name: 'help' });
          else textResponse(res, 'OFFICE_HELP_SKILL_MISSING');
        } else {
          toolUseResponse(res, 'office_help', toolInput);
        }
        return;
      }
      if (messages.includes('VALUATION_WORKFLOW_FIXTURE')) {
        if (!messages.includes('Enter property details')) {
          throw new Error('Valuation workflow fixture did not receive the off-file skill instructions.');
        }
        const history = /** @type {Array<{ role?: string, content?: Array<{type?: string, name?: string}> }>} */ (body?.messages ?? []);
        const researchStarted = history.some(message => message.role === 'assistant' && Array.isArray(message.content)
          && message.content.some(block => block.type === 'tool_use' && block.name === 'estate_valuation_comparables_start'));
        if (messages.includes('Presented /workspace/valuation-qualification.docx')) {
          textResponse(res, 'VALUATION_WORKFLOW_COMPLETE');
        } else if (/Rendered \d+ images? of /u.test(lastToolResultText)) {
          if (!lastToolResultText.includes('"type":"image"')) throw new Error('Rendered pages did not reach the model.');
          toolUseResponse(res, 'present', { files: [{
            path: 'valuation-qualification.docx',
            description: 'Synthetic off-file property valuation qualification report',
          }] });
        } else if (lastToolResultText.includes('VALUATION_BUILD_COMPLETE')) {
          toolUseResponse(res, 'skill', { name: 'office' });
        } else if (messages.includes('VALUATION_BUILD_COMPLETE')) {
          if (!body?.tools?.some(tool => tool.name === 'document_render')) throw new Error('Loading Office did not expose the renderer.');
          if (lastToolResultText.includes('"is_error":true')) throw new Error(`Valuation render failed: ${lastToolResultText.slice(0, 600)}`);
          toolUseResponse(res, 'document_render', { input: 'valuation-qualification.docx', dpi: 96 });
        } else if (lastToolResultText.includes('Synthetic nearby sales address') && lastToolResultText.includes('completed')) {
          const command = process.env.OFFICE_SMOKE_VALUATION_COMMAND;
          if (!command) throw new Error('Valuation workflow fixture command is unavailable.');
          toolResponse(res, 'Build a staged off-file valuation report', command);
        } else if (lastToolResultText.includes('Created file')) {
          releaseValuationResearch?.();
          toolUseResponse(res, 'estate_valuation_comparables_collect', {});
        } else if (researchStarted && lastToolResultText.includes('started')) {
          const inputPath = process.env.OFFICE_SMOKE_VALUATION_INPUT;
          if (!inputPath) throw new Error('Valuation workflow fixture input is unavailable.');
          toolUseResponse(res, 'write', { file_path: 'valuation-inputs/report.json', content: await readFile(inputPath, 'utf8') });
        } else if (!researchStarted) {
          if (!body?.tools?.some(tool => tool.name === 'estate_valuation_comparables_start')) {
            throw new Error('The valuation skill did not expose its comparable research tool.');
          }
          toolUseResponse(res, 'estate_valuation_comparables_start', {
            locality: 'Naas', county: 'Kildare', valuation_date: '2026-11-20', property_type: 'detached', bedrooms: 5,
          });
        } else {
          throw new Error(`Unexpected valuation research result: ${lastToolResultText.slice(0, 600)}`);
        }
        return;
      }
      if (messages.includes('TODO_PREPARE_NATIVE_PROOF')) {
        if (messages.includes('tool_result')) textResponse(res, 'The local integration test completed successfully.');
        else {
          startResponse(res, { type: 'text', text: '' });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First assistant note before tool call.' } });
          sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
          sse(res, 'content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: `toolu_${crypto.randomUUID()}`, name: 'todo_prepare_conversation', input: {} } });
          sse(res, 'content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ task_id: todoFixture.task.id }) } });
          sse(res, 'content_block_stop', { type: 'content_block_stop', index: 1 });
          sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } });
          sse(res, 'message_stop', { type: 'message_stop' });
          res.end();
        }
        return;
      }
      if (messages.includes('VISUALIZE_PLUGIN_UPDATE')) {
        if (messages.includes('"new_str":"script-restored"')) textResponse(res, 'VISUALIZE_PLUGIN_UPDATED');
        else {
          const path = /saved copy at ([^)]+\.html)\)/u.exec(messages)?.[1];
          if (!path) throw new Error('Visualization update fixture could not find the created card path');
          toolUseResponse(res, 'visualize', {
            action: 'update', path, title: 'Hosted visualization proof', mode: 'inline',
            old_str: 'script-ready', new_str: 'script-restored',
          });
        }
        return;
      }
      if (messages.includes('VISUALIZE_PLUGIN_PROOF')) {
        if (messages.includes('tool_result')) textResponse(res, 'VISUALIZE_PLUGIN_READY');
        else toolUseResponse(res, 'visualize', {
          action: 'create',
          title: 'Hosted visualization proof',
          mode: 'inline',
          fragment: '<section style="padding:24px;background:var(--viz-surface);color:var(--viz-text)"><h2 style="margin:0 0 12px">Hosted visualization proof</h2><img data-viz-src="viz-proof.png" alt="Embedded proof" width="1" height="1"><button id="viz-proof-button" type="button">Run interaction</button><output id="viz-proof-output" style="display:block;margin-top:12px">script-pending</output><script>const button=document.getElementById("viz-proof-button");const output=document.getElementById("viz-proof-output");output.textContent="script-ready";button.addEventListener("click",()=>{output.textContent="interaction-ready"})</script></section>',
        });
        return;
      }
      const fixtureText = messages.includes('SCROLL_TABLE_PROOF')
        ? `The local integration test completed successfully.\n\n| Property | Type | Beds | Baths | Price | Area | County | Town | Status | Stage | Agent | Final column |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| Example | House | 3 | 2 | 450000 | 110 | Kildare | Maynooth | For sale | Review | Agent | Table end |`
        : 'The local integration test completed successfully.';
      const valuationSkillProof = messages.includes('VALUATION_SLASH_PROOF')
        && messages.includes('Stop and ask the user to reconcile contradictions that affect identity, scope, basis, inspection, calculations or the conclusion.')
        ? '\n\nThe model received the valuation skill instructions.' : '';
      const events = [
        ['message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:'deepseek-flash',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}],
        ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}],
        ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:fixtureText + valuationSkillProof}}],
        ['content_block_stop',{type:'content_block_stop',index:0}],
        ['message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:8}}],
        ['message_stop',{type:'message_stop'}],
      ];
      for(const[event,data]of events)res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);res.end();return;
    }
    else { res.writeHead(404); res.end('Fixture route missing'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
  } catch (e) { console.error('Fixture:', req.url, e instanceof Error ? e.message : String(e)); res.writeHead(500); res.end('Fixture failure'); }
};
const fixture = createServer((req, res) => {
  handleFixtureRequest(req, res).catch(error => {
    console.error('Unhandled fixture request:', req.url, error);
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(error instanceof Error ? error : undefined); return; }
    res.writeHead(500);
    res.end('Fixture failure');
  });
});
await new Promise(resolvePromise => { fixture.listen(fixturePort, '127.0.0.1', () => resolvePromise(undefined)); });
const env = { ...fixtureEnvironment(), DSH_HOME: resolve(dataRoot,'home'), OFFICE_WORKSPACE_ROOT: resolve(dataRoot,'workspace'), OFFICE_GATEWAY: `http://127.0.0.1:${fixturePort}`, OFFICE_PUBLIC_URL: `http://localhost:${bridgePort}`, OFFICE_BRIDGE_HOST: '127.0.0.1', OFFICE_BRIDGE_PORT: String(bridgePort) };
const bridge = spawn(process.execPath, ['runtime/bridge.mjs'], { env, stdio: 'inherit', detached: true });
/** @type {NodeJS.Timeout | undefined} */
let stopTimer;
function stop() {
  if (stopTimer || bridge.exitCode !== null || bridge.signalCode !== null) return;
  bridge.kill('SIGTERM');
  // Keep the gateway fixture reachable while the bridge checkpoints. Bound
  // cleanup of the isolated fixture process group if checkpointing fails.
  stopTimer = setTimeout(() => {
    if (bridge.pid && bridge.exitCode === null && bridge.signalCode === null) process.kill(-bridge.pid, 'SIGKILL');
  }, 4_000);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
bridge.on('exit', (code, signal) => {
  clearTimeout(stopTimer);
  fixture.close();
  fixture.closeAllConnections();
  process.exitCode = code ?? (signal ? 1 : 0);
});
