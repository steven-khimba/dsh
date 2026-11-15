/** @typedef {import('node:http').IncomingMessage} IncomingMessage */
/** @typedef {import('node:http').ServerResponse<IncomingMessage>} ServerResponse */

/** @param {IncomingMessage} req @param {string} target */
export function isDocumentPreviewBridgeRequest(req, target) {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return false;
  const url = new URL(req.url, target);
  if (url.origin !== target || url.search || url.hash) return false;
  if (url.pathname === '/__office/document-previews') {
    return req.method === 'POST' && req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
  }
  if (req.method !== 'GET') return false;
  return /^\/__office\/document-previews\/[A-Za-z0-9_-]{43}(?:\/pages\/(?:[1-9]|[1-9]\d|100))?$/u.test(url.pathname);
}

/**
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {{ target: string, cookie?: string, failure?: string, quiescing: boolean,
 *   prepare: (request: IncomingMessage) => void, proxy: { web: (request: IncomingMessage, response: ServerResponse) => void } }} options
 */
export function handleDocumentPreviewBridgeRequest(req, res, options) {
  if (!isDocumentPreviewBridgeRequest(req, options.target)) return false;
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
  options.prepare(req);
  options.proxy.web(req, res);
  return true;
}
