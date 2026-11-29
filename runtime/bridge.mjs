import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import httpProxy from 'http-proxy';
import { prepareProfile } from './profile.mjs';
import { promptResponse } from './prompt-response.js';
import { handleDocumentPreviewBridgeRequest } from './document-preview-bridge.js';
import { handleLiveVoiceBridgeRequest } from './live-voice-bridge.js';
import { handleNativeSessionFollowUpgrade } from './native-session-follow-bridge.mjs';

/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse<IncomingMessage>} ServerResponse */
/** @typedef {{ ok: boolean, status: number, body: string }} StopResult */
/** @typedef {{ sessionId: string, requestId: string, fingerprint: string, owner: string }} PromptDescriptor */
/** @typedef {{ status: number, contentType?: string, response: string }} PromptResult */
/** @typedef {{ state?: string, status?: number, contentType?: string, response?: string }} ReceiptResult */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = process.env.DSH_HOME ?? '/data/dsh';
const workspace = process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace';
const publicURL = new URL(process.env.OFFICE_PUBLIC_URL ?? 'http://localhost:8080');
const gateway = process.env.OFFICE_GATEWAY ?? 'http://office.internal';
const port = Number(process.env.OFFICE_BRIDGE_PORT ?? 8080);
const nativePort = Number(process.env.OFFICE_NATIVE_PORT ?? 3080);
const target = `http://127.0.0.1:${nativePort}`;
const ansiPattern = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const reservedVoiceSession = /^voice-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
await mkdir(workspace, { recursive: true });
await prepareProfile(home, root, gateway);
/** @type {string | undefined} */ let cookie;
/** @type {string | undefined} */ let failure;
let closing = false; let quiescing = false;
/** @type {Promise<StopResult> | undefined} */ let quiesceRequest;
const promptOwner = randomUUID();
/** @type {Map<string, { fingerprint: string, operation: Promise<PromptResult> }>} */
const promptRequests = new Map();
const native = spawn(process.execPath, [resolve(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'hosted-office', '--no-open', '--host', '127.0.0.1', '--port', String(nativePort), '--public-url', publicURL.origin], {
  cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, DSH_HOME: home, OFFICE_GATEWAY: gateway, OFFICE_WORKSPACE_ROOT: workspace,
    OFFICE_GATEWAY_PLACEHOLDER: 'container-identity-is-verified-at-the-gateway', DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' },
});
/** @type {(ready: boolean) => void} */ let resolveReady = () => {};
const ready = new Promise(resolve => { resolveReady = resolve; });
let output = '';
native.stdout.on('data', chunk => {
  output += chunk.toString();
  const lines = output.split('\n'); output = lines.pop() ?? '';
  for (const line of lines) {
    const match = /dsh web:\s+(https?:\/\/\S+)/.exec(line.replace(ansiPattern, ''));
    if (match) void (async () => {
      const url = new URL(match[1]); const token = url.searchParams.get('token'); if (!token) throw new Error('Native runtime did not provide a launch token');
      const exchange = await fetch(`${target}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
      cookie = exchange.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
      if (!cookie || ![302, 303].includes(exchange.status)) throw new Error('Native authentication exchange failed');
      console.log('Harness runtime ready'); resolveReady(true);
    })().catch(error => { failure = error instanceof Error ? error.message : String(error); resolveReady(false); });
    else if (process.env.NODE_ENV !== 'production') console.log(line.replace(/([?&]token=)[^\s&]+/g, '$1[redacted]'));
  }
});
native.stderr.on('data', chunk => { if (process.env.NODE_ENV !== 'production') process.stderr.write(chunk.toString().replace(/([?&]token=)[^\s&]+/g, '$1[redacted]')); else console.error('Harness runtime diagnostic received; inspect task status for details.'); });
native.on('exit', code => { failure = `Harness exited (${code})`; resolveReady(false); if (!closing) setTimeout(() => process.exit(1), 100); });
const proxy = httpProxy.createProxyServer({ target, ws: true, changeOrigin: true });
proxy.on('error', (_error, _req, res) => { if ('writeHead' in res && !res.headersSent) { res.writeHead(502); res.end('Harness connection interrupted. Reopen your workspace.'); } else res.destroy(); });
proxy.on('proxyRes', response => { delete response.headers['set-cookie']; response.headers['cache-control'] = 'private, no-store'; });
/** @param {IncomingMessage} req */
function prepare(req) { req.headers.cookie = cookie; req.headers.host = `127.0.0.1:${nativePort}`; if (req.headers.origin) req.headers.origin = target; delete req.headers.authorization; }
function nativeAuthHeaders() {
  if (!cookie) throw new Error('Native authentication is unavailable');
  return { cookie };
}
/** @param {unknown} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}
/** @param {string} path @param {PromptDescriptor | (PromptDescriptor & PromptResult)} body @param {string} [admissionId] @returns {Promise<ReceiptResult>} */
async function receipt(path, body, admissionId) {
  const headers = { 'content-type': 'application/json', ...(admissionId ? { 'x-office-prompt-admission': admissionId } : {}) };
  const response = await fetch(`${gateway}/prompt-receipts/${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Prompt receipt ${path} failed (${response.status})`);
  return /** @type {Promise<ReceiptResult>} */ (response.json());
}
/** @param {ServerResponse} res @param {PromptResult} result @param {unknown} rpcId */
function sendPromptResponse(res, result, rpcId) {
  let body=result.response;
  try { const envelope=JSON.parse(body);if(envelope&&typeof envelope==='object'&&envelope.result){envelope.type='server-response';envelope.rpcId=rpcId;body=JSON.stringify(envelope);} } catch { /* Preserve non-JSON upstream diagnostics. */ }
  res.writeHead(result.status, { 'content-type': result.contentType ?? 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}
/** @returns {Promise<StopResult>} */
function quiesceNative() {
  if (quiesceRequest) return quiesceRequest;
  quiescing = true;
  quiesceRequest = (async () => {
    let result; let nativeRejected = false;
    try {
      const response = await fetch(`${target}/__office/stop`, {
        method: 'POST', headers: nativeAuthHeaders(), signal: AbortSignal.timeout(55000),
      });
      nativeRejected = response.status === 503;
      result = { ok: response.ok, status: response.status, body: await response.text() };
    } catch {
      result = { ok: false, status: 503, body: 'Save incomplete' };
    }
    if (!result.ok) {
      // A native 503 means its checkpoint ended and normal traffic may safely
      // resume. A transport timeout is ambiguous: the idempotent native stop
      // may still be saving, so keep traffic fenced and let the next stop retry
      // bind to that same in-progress checkpoint.
      if (nativeRejected) quiescing = false;
      quiesceRequest = undefined;
    }
    return result;
  })();
  return quiesceRequest;
}
/** @param {IncomingMessage} req @param {ServerResponse} res */
async function handleRequest(req, res) {
  if (req.url === '/__bridge/ready') { await ready; res.writeHead(cookie ? 200 : 503); res.end(cookie ? 'ready' : failure); return; }
  if (req.url === '/__bridge/stop' && req.method === 'POST') {
    const result = await quiesceNative();
    res.writeHead(result.status); res.end(result.body); return;
  }
  if (req.url === '/__bridge/native-session-rename' && req.method === 'POST') {
    if (!cookie || quiescing) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'Conversation rename is unavailable. Try again.', code: 'service_unavailable' }));
      return;
    }
    req.url = '/__office/native-session-rename';
    prepare(req);
    proxy.web(req, res);
    return;
  }
  if (req.url === '/__bridge/native-session-create' && req.method === 'POST') {
    if (!cookie || quiescing) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'Conversation creation is unavailable. Try again.', code: 'service_unavailable' }));
      return;
    }
    req.url = '/__office/native-session-create';
    prepare(req);
    proxy.web(req, res);
    return;
  }
  if (req.url === '/__bridge/native-session-fork' && req.method === 'POST') {
    if (!cookie || quiescing) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'Conversation fork is unavailable. Try again.', code: 'service_unavailable' }));
      return;
    }
    req.url = '/__office/native-session-fork';
    prepare(req);
    proxy.web(req, res);
    return;
  }
  if (req.url === '/__bridge/native-session-cancel' && req.method === 'POST') {
    if (!cookie || quiescing) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'Stopping the response is unavailable. Try again.', code: 'service_unavailable' }));
      return;
    }
    req.url = '/__office/native-session-cancel';
    prepare(req);
    proxy.web(req, res);
    return;
  }
  if (req.url === '/__bridge/native-session-queue' && req.method === 'POST') {
    if (!cookie || quiescing) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify({ error: 'The queue is unavailable. Try again.', code: 'service_unavailable' }));
      return;
    }
    req.url = '/__office/native-session-queue';
    prepare(req);
    proxy.web(req, res);
    return;
  }
  if (handleDocumentPreviewBridgeRequest(req, res, { target, cookie, failure, quiescing, prepare, proxy })) return;
  if (await handleLiveVoiceBridgeRequest(req, res, { target, cookie, failure, quiescing })) return;
  if (req.url?.startsWith('/__office/') || req.url?.startsWith('/__bridge/')) { res.writeHead(404); res.end(); return; }
  if (!cookie) { res.writeHead(503, { 'retry-after': '2' }); res.end(failure ?? 'Starting your saved workspace…'); return; }
  if (quiescing) { res.writeHead(409); res.end('Workspace is stopping'); return; }
  prepare(req);
  if (req.method === 'POST' && new URL(req.url ?? '/', target).pathname === '/api/session/prompt') {
    // Upstream acknowledges inbox insertion before its asynchronous event writer drains.
    // Make the hosted HTTP acknowledgement a real persistence barrier.
    try {
      let length=0;const chunks=[];
      for await(const chunk of req){length+=chunk.length;if(length>72*1024*1024){res.writeHead(413);res.end('Prompt exceeds the upload limit');return;}chunks.push(chunk);}
      const bytes=Buffer.concat(chunks);let rpc;try{rpc=JSON.parse(bytes.toString('utf8'));}catch{rpc=undefined;}
      const request=rpc?.payload?.args?.request;
      if(!request||typeof request.sessionId!=='string'||typeof request.requestId!=='string') { res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({result:{ok:false,error:{code:'gateway/invalid-request',message:'This message is missing its retry identity.',details:{}}}}));return; }
      if(reservedVoiceSession.test(request.sessionId)){sendPromptResponse(res,{status:404,contentType:'application/json',response:JSON.stringify({result:{ok:false,error:{code:'gateway/not-found',message:'This conversation is unavailable.',details:{}}}})},rpc.rpcId);return;}
      const admissionId = req.headers['x-office-prompt-admission'];
      delete req.headers['x-office-prompt-admission'];
      const fingerprint=createHash('sha256').update(canonical(request)).digest('hex');
      const key=`${request.sessionId}\0${request.requestId}`;
      const descriptor={sessionId:request.sessionId,requestId:request.requestId,fingerprint,owner:promptOwner};
      const active=promptRequests.get(key);
      if(active&&active.fingerprint!==fingerprint){sendPromptResponse(res,{status:409,contentType:'application/json',response:JSON.stringify({result:{ok:false,error:{code:'gateway/conflict',message:'This message retry ID was already used for different content.',details:{}}}})},rpc.rpcId);return;}
      let operation=active?.operation;
      if(!operation){
        const created=(async()=>{
          const claimed=await receipt('claim',descriptor, typeof admissionId === 'string' ? admissionId : undefined);
          if(claimed.state==='conflict') return {status:409,contentType:'application/json',response:JSON.stringify({result:{ok:false,error:{code:'gateway/conflict',message:'This message retry ID was already used for different content.',details:{}}}})};
          if(claimed.state==='complete') {
            if(typeof claimed.status!=='number'||typeof claimed.response!=='string'||claimed.contentType!==undefined&&typeof claimed.contentType!=='string') throw new Error('Completed prompt receipt is invalid');
            return {status:claimed.status,...(claimed.contentType===undefined?{}:{contentType:claimed.contentType}),response:claimed.response};
          }
          // Live duplicate callers share promptRequests above. A later exact
          // retry can be forwarded safely: both the durable receipt and the
          // native controller use requestId to reconcile an acceptance whose
          // response or flush acknowledgement was lost.
          const headers={...req.headers};delete headers['transfer-encoding'];delete headers['connection'];
          const response=await fetch(`${target}${req.url}`,{method:'POST',headers:/** @type {HeadersInit} */ (headers),body:bytes,signal:AbortSignal.timeout(120000)});
          const text=await response.text(),outcome=promptResponse(text);
          if(outcome.disposition==='rejected'){await receipt('release',descriptor).catch(()=>{});return {status:response.status,contentType:response.headers.get('content-type')??'application/json',response:text};}
          if(outcome.disposition==='ambiguous')return {status:response.status,contentType:response.headers.get('content-type')??'application/json',response:text};
          const saved=await fetch(`${target}/__office/flush`,{method:'POST',headers:nativeAuthHeaders(),signal:AbortSignal.timeout(30000)});
          if(!saved.ok)return {status:503,contentType:'application/json',response:JSON.stringify({result:{ok:false,error:{code:'gateway/internal',message:'Your message could not be confirmed saved. Reopen the conversation before retrying.',details:{}}}})};
          const result={status:response.status,contentType:response.headers.get('content-type')??'application/json',response:text};
          await receipt('complete',{...descriptor,...result});
          return result;
        })();
        operation=created;
        promptRequests.set(key,{fingerprint,operation:created});void created.finally(()=>promptRequests.delete(key)).catch(()=>{});
      }
      sendPromptResponse(res,await operation,rpc.rpcId);
    }catch{if(!res.headersSent){res.writeHead(503);res.end('Your message could not be confirmed saved. Reopen the conversation before retrying.');}}
    return;
  }
  proxy.web(req, res);
}
const server = createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    failure = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) { res.writeHead(500); res.end('Workspace request failed'); }
    else res.destroy(error instanceof Error ? error : undefined);
  });
});
server.on('upgrade', (req, socket, head) => {
  if (handleNativeSessionFollowUpgrade(req, socket, head, { cookie, quiescing, prepare, proxy })) return;
  if (!cookie || quiescing || req.url?.startsWith('/__')) { socket.destroy(); return; }
  prepare(req); proxy.ws(req, socket, head);
});
server.listen(port, process.env.OFFICE_BRIDGE_HOST ?? '0.0.0.0');
async function stop() {
  if (closing) return;
  closing = true;
  const saved = await quiesceNative();
  if (!saved.ok) { closing = false; return; }
  native.kill('SIGTERM'); server.close(); setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => { stop().catch(error => { console.error(error); process.exit(1); }); });
process.on('SIGINT', () => { stop().catch(error => { console.error(error); process.exit(1); }); });
