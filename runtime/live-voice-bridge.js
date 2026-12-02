/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse<IncomingMessage>} ServerResponse */

const liveVoicePaths = new Set([
  '/__office/live-voice/start',
  '/__office/live-voice/turn',
  '/__office/live-voice/progress',
  '/__office/live-voice/end',
  '/__office/live-voice/stop',
]);
const draftPolicyPath = '/__office/voice-draft-policy';
const maximumBodyBytes = 64 * 1024;
// Keep the native request alive through ten minutes of capture, the gateway's
// two-minute settlement grace, and a small transport scheduling margin.
const turnTimeoutMs = (12 * 60 + 15) * 1_000;

/** @param {string} pathname */
export function liveVoiceBridgeTimeout(pathname) {
  if (pathname === '/__office/live-voice/turn') return turnTimeoutMs;
  if (pathname === '/__office/live-voice/progress' || pathname === draftPolicyPath) return 3_000;
  if (pathname === '/__office/live-voice/start') return 70_000;
  return 120_000;
}

/** @param {IncomingMessage} req @param {string} target */
export function isLiveVoiceBridgeRequest(req, target) {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return false;
  const url = new URL(req.url, target);
  if (url.origin !== target || url.search || url.hash) return false;
  if (url.pathname === draftPolicyPath) return req.method === 'GET';
  return req.method === 'POST' && liveVoicePaths.has(url.pathname)
    && req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

/**
 * Forward the gateway's narrow internal live-voice contract to the native
 * runtime. This route is selected before the bridge's blanket /__office deny,
 * but remains unavailable until the private native cookie exists.
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {{ target: string, cookie?: string, failure?: string, quiescing: boolean }} options
 * @returns {Promise<boolean>}
 */
export async function handleLiveVoiceBridgeRequest(req, res, options) {
  if (!isLiveVoiceBridgeRequest(req, options.target)) return false;
  if (!options.cookie) {
    res.writeHead(503, { 'retry-after': '2' });
    res.end(options.failure ?? 'Starting your saved workspace…');
    return true;
  }
  if (options.quiescing) {
    res.writeHead(409);
    res.end('Workspace is stopping');
    return true;
  }
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maximumBodyBytes) {
    res.writeHead(413);
    res.end('Live voice request exceeds the internal limit');
    return true;
  }
  const disconnected = new AbortController();
  const onAborted = () => disconnected.abort(new Error('Live voice caller disconnected'));
  const onClosed = () => { if (!res.writableEnded) onAborted(); };
  req.once('aborted', onAborted);
  res.once('close', onClosed);
  const url = new URL(req.url ?? '/', options.target);
  const timeout = AbortSignal.timeout(liveVoiceBridgeTimeout(url.pathname));
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > maximumBodyBytes) {
        res.writeHead(413);
        res.end('Live voice request exceeds the internal limit');
        return true;
      }
      chunks.push(chunk);
    }
    const response = await fetch(`${options.target}${req.url}`, {
      ...(req.method === 'GET' ? { method: 'GET', headers: { cookie: options.cookie } }
        : { method: 'POST', headers: { 'content-type': 'application/json', cookie: options.cookie }, body: Buffer.concat(chunks) }),
      signal: AbortSignal.any([timeout, disconnected.signal]),
    });
    /** @type {Record<string, string>} */
    const headers = { 'cache-control': 'private, no-store' };
    const contentType = response.headers.get('content-type');
    if (contentType) headers['content-type'] = contentType;
    const body = Buffer.from(await response.arrayBuffer());
    if (!res.destroyed) {
      res.writeHead(response.status, headers);
      res.end(body);
    }
    return true;
  } catch {
    if (disconnected.signal.aborted || res.destroyed) return true;
    res.writeHead(timeout.aborted ? 504 : 502, { 'cache-control': 'private, no-store' });
    res.end(timeout.aborted ? 'Live voice runtime timed out' : 'Live voice runtime is unavailable');
    return true;
  } finally {
    req.removeListener('aborted', onAborted);
    res.removeListener('close', onClosed);
  }
}
