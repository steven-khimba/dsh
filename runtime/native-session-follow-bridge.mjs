/** Narrow internal WebSocket bridge for the native conversation follower. */

export const nativeSessionFollowBridgePath = '/__office/native-session-follow';

/**
 * Rewrite one trusted internal upgrade to the pinned Harness Remote mux.
 * The caller cannot choose a Remote endpoint or forward authentication data;
 * the Workspace owner sends the sole fixed `session/follow` open frame later.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {{ cookie?: string, quiescing: boolean, prepare(req: import('node:http').IncomingMessage): void,
 *   proxy: { ws(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void } }} deps
 * @returns {boolean}
 */
export function handleNativeSessionFollowUpgrade(req, socket, head, deps) {
  let url;
  try { url = new URL(req.url ?? '/', 'http://office.internal'); }
  catch { return false; }
  if (url.pathname !== nativeSessionFollowBridgePath) return false;
  if (req.method !== 'GET' || url.search || !deps.cookie || deps.quiescing) {
    socket.destroy();
    return true;
  }
  req.url = '/api/remote.mux';
  deps.prepare(req);
  deps.proxy.ws(req, socket, head);
  return true;
}
