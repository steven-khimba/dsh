// Local integration fixture: no provider credentials and no customer data.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
const dataRoot=resolve(process.env.OFFICE_SMOKE_DATA??'.data/smoke');
await mkdir(dataRoot, { recursive: true });
await mkdir('.data/smoke', { recursive: true });
await build({ entryPoints: ['apps/gateway/src/workspace-store.ts'], outfile: '.data/smoke/store.mjs', bundle: true, platform: 'node', format: 'esm' });
const { WorkspaceStore } = await import('../.data/smoke/store.mjs');
const db = new DatabaseSync(resolve(dataRoot,'state.sqlite'));
const storage = { sql: { exec(query, ...bindings) { const s = db.prepare(query); return { toArray: () => s.columns().length ? s.all(...bindings) : (s.run(...bindings), []) }; } },
  transactionSync(callback) { db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
// Durable Object exec runs immediately, even if the caller doesn't inspect its cursor.
storage.sql.exec = (query, ...bindings) => { const statement = db.prepare(query); const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []); return { toArray: () => rows }; };
const store = new WorkspaceStore(storage);
const files = new Map();
const fixture = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost'); const chunks = []; for await (const chunk of req) chunks.push(chunk); const bytes = Buffer.concat(chunks);
    const body = bytes.length && req.headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : undefined;
    let result;
    if (url.pathname === '/files' && req.method === 'GET') result = [...files.values()].map(({ body: _body, ...r }) => r);
    else if (url.pathname === '/files' && req.method === 'POST') { const id = crypto.randomUUID(); const filename = decodeURIComponent(req.headers['x-filename']); const digest = createHash('sha256').update(bytes).digest('hex'); result = { id, filename, bytes: bytes.length, digest, kind: req.headers['x-file-kind'] }; files.set(id, { ...result, body: bytes }); }
    else if (url.pathname.startsWith('/files/')) { res.end(files.get(url.pathname.slice(7))?.body); return; }
    else if (url.pathname.startsWith('/mcp/')) {
      if (req.method !== 'POST') { res.writeHead(405);res.end();return; }
      if (body.id === undefined) { res.writeHead(202); res.end(); return; }
      result = { jsonrpc: '2.0', id: body.id, result: body.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'office-test', version: '1' } } : body.method === 'tools/list' ? { tools: [] } : {} };
    }
    else if (url.pathname.startsWith('/run/')) result = { ok: true };
    else if (url.pathname === '/sessions') result = req.method === 'POST' ? store.createSession(body) : store.listSessions();
    else if (url.pathname.startsWith('/sessions/')) { const [, , id, operation] = url.pathname.split('/'); result = operation === 'append' ? store.append(id, body) : operation === 'events' ? store.readEvents(id, Number(url.searchParams.get('offset')), Number(url.searchParams.get('limit'))) : store.session(id); }
    else if (url.pathname === '/units/open') result = store.openUnit(body);
    else if (url.pathname.startsWith('/units/')) result = req.method === 'POST' ? store.mutateUnit(url.pathname.slice(7), body) : store.loadUnit(url.pathname.slice(7));
    else if (url.pathname === '/models') result = { data: [{ id: 'deepseek-flash' }] };
    else if (url.pathname.endsWith('/messages')) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      const events = [
        ['message_start',{type:'message_start',message:{id:'msg_fixture',type:'message',role:'assistant',model:'deepseek-flash',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:0}}}],
        ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}],
        ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'The local integration test completed successfully.'}}],
        ['content_block_stop',{type:'content_block_stop',index:0}],
        ['message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:8}}],
        ['message_stop',{type:'message_stop'}],
      ];
      for(const[event,data]of events)res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);res.end();return;
    }
    else { res.writeHead(404); res.end('Fixture route missing'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
  } catch (e) { console.error('Fixture:', req.url, e.message); res.writeHead(500); res.end('Fixture failure'); }
});
await new Promise(resolve => fixture.listen(8799, '127.0.0.1', resolve));
const env = { ...process.env, DSH_HOME: resolve(dataRoot,'home'), OFFICE_WORKSPACE_ROOT: resolve(dataRoot,'workspace'), OFFICE_GATEWAY: 'http://127.0.0.1:8799', OFFICE_PUBLIC_URL: 'http://localhost:8080', OFFICE_BRIDGE_HOST: '127.0.0.1' };
const bridge = spawn(process.execPath, ['runtime/bridge.mjs'], { env, stdio: 'inherit' });
const stop = () => { bridge.kill('SIGTERM'); fixture.close(); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
bridge.on('exit', code => { fixture.close(); process.exitCode = code; });
