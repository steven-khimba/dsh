import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { browserPolicySource } from './browser-policy.mjs';

const POLICY_SOURCE = browserPolicySource();
const EXPECTED = Object.freeze({
  gateway: '91abae7edfaa2bf3154680829e77b1f341aa01ba9094795aa70b96ff3e15f52b',
  connection: '0ebcca7583e082716f79b0b55bc1749d48269cc8db2989b043b321b57abd3684',
});

/** @param {string} source */
function digest(source) {
  return createHash('sha256').update(source).digest('hex');
}

const POLICY_DIGEST = digest(POLICY_SOURCE);
const MARKER = `/* DSH Office browser product patch sha256=${POLICY_DIGEST} */`;
const ANY_MARKER = /\/\* DSH Office browser product patch sha256=[a-f\d]{64} \*\//u;
const PATCH_FINGERPRINTS = Object.freeze({
  gateway: Object.freeze([
    'async dispatchRpc(endpoint, payload, signal, peer) {\n\t\tif (__dshOfficeBrowserPeer(peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) return rpcFailure',
    'async openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow) {\n\t\tif (__dshOfficeBrowserPeer(peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) throw new RemoteError',
    '__dshOfficeBrowserEventAllowed(frame.event)) continue',
    '__dshOfficeBrowserEventAllowed(pending.source.event)) return',
    'const validated = validateArguments(descriptor, request.args, endpoint);\n\t\tif (__dshOfficeBrowserPeer(request.peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) throw new RemoteError',
  ]),
  connection: Object.freeze([
    'this.browserPeer.__dshOfficeBrowser = true',
    'peer.__dshOfficeBrowser = true',
    'await __dshOfficeBrowserFetchAllowed(request)',
    'await __dshOfficeBrowserDrainDeniedRequest(request)',
  ]),
});

/** @param {string} source @param {'gateway' | 'connection'} kind @param {string} label */
function acceptMatchingPatch(source, kind, label) {
  const marker = source.match(ANY_MARKER)?.[0];
  if (marker === undefined) return false;
  if (marker !== MARKER) {
    throw new Error(`${label}: the installed browser policy patch has a stale manifest digest; rebuild from the pinned package.`);
  }
  if (!source.includes(POLICY_SOURCE)) {
    throw new Error(`${label}: the installed browser policy patch does not contain the reviewed policy source.`);
  }
  const missing = PATCH_FINGERPRINTS[kind].filter(fingerprint => !source.includes(fingerprint));
  if (missing.length !== 0) {
    throw new Error(`${label}: the installed browser policy enforcement is incomplete; restore the pinned package.`);
  }
  return true;
}

/** @param {string} source @param {string} before @param {string} after @param {string} label */
function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label}: expected one patch anchor, found ${count}`);
  return source.replace(before, after);
}

/** @param {string} source */
export function patchGatewaySource(source) {
  if (acceptMatchingPatch(source, 'gateway', 'dsh-api-gateway')) return source;
  if (digest(source) !== EXPECTED.gateway) {
    throw new Error('dsh-api-gateway changed from pinned 0.2.2-rc.2; review the browser product policy before building.');
  }
  let next = replaceOnce(source, 'import WebSocket, { WebSocketServer } from "ws";\n',
    `import WebSocket, { WebSocketServer } from "ws";\n${MARKER}\n${POLICY_SOURCE}\n`, 'api-gateway policy prelude');
  next = replaceOnce(next, '\tasync dispatchRpc(endpoint, payload, signal, peer) {\n',
    '\tasync dispatchRpc(endpoint, payload, signal, peer) {\n\t\tif (__dshOfficeBrowserPeer(peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) return rpcFailure(new RemoteError("remote-access/denied", "browser product policy denied " + endpoint, { action: endpoint, reason: "product-policy" }));\n', 'api-gateway unary policy');
  next = replaceOnce(next, '\tasync openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow) {\n',
    '\tasync openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow) {\n\t\tif (__dshOfficeBrowserPeer(peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) throw new RemoteError("remote-access/denied", "browser product policy denied " + endpoint, { action: endpoint, reason: "product-policy" });\n', 'api-gateway stream policy');
  next = replaceOnce(next, '\t\tfor (const client of this.remoteEventClients.values()) {\n\t\t\tif (!client.answers) {',
    '\t\tfor (const client of this.remoteEventClients.values()) {\n\t\t\tif (__dshOfficeBrowserPeer(client.peer) && !__dshOfficeBrowserEventAllowed(frame.event)) continue;\n\t\t\tif (!client.answers) {', 'api-gateway notification policy');
  next = replaceOnce(next, '\t\tif (client.answers) for (const pending of this.pendingRemoteEvents.values()) this.deliverRemoteEvent(pending, client);',
    '\t\tif (client.answers) for (const pending of [...this.pendingRemoteEvents.values()]) {\n\t\t\tthis.deliverRemoteEvent(pending, client);\n\t\t\tif (pending.deliveries.size === 0 && __dshOfficeBrowserPeer(client.peer) && !__dshOfficeBrowserEventAllowed(pending.source.event)) this.settleRemoteEvent(pending, { kind: "next" });\n\t\t}', 'api-gateway pending event policy');
  next = replaceOnce(next, '\t\t\telse for (const client of this.remoteEventClients.values()) if (client.answers) this.deliverRemoteEvent(pending, client);',
    '\t\t\telse {\n\t\t\t\tfor (const client of this.remoteEventClients.values()) if (client.answers) this.deliverRemoteEvent(pending, client);\n\t\t\t\tif (pending.deliveries.size === 0 && [...this.remoteEventClients.values()].some((client) => client.answers)) this.settleRemoteEvent(pending, { kind: "next" });\n\t\t\t}', 'api-gateway event delivery policy');
  next = replaceOnce(next, '\tdeliverRemoteEvent(pending, client) {\n\t\tpending.deliveries.add(client);',
    '\tdeliverRemoteEvent(pending, client) {\n\t\tif (__dshOfficeBrowserPeer(client.peer) && !__dshOfficeBrowserEventAllowed(pending.source.event)) return;\n\t\tpending.deliveries.add(client);', 'api-gateway waterfall recipient policy');
  next = replaceOnce(next, '\t\tconst validated = validateArguments(descriptor, request.args, endpoint);\n',
    '\t\tconst validated = validateArguments(descriptor, request.args, endpoint);\n\t\tif (__dshOfficeBrowserPeer(request.peer) && !__dshOfficeBrowserRemoteAllowed(endpoint)) throw new RemoteError("remote-access/denied", "browser product policy denied " + endpoint, { action: endpoint, reason: "product-policy" });\n', 'api-gateway invocation policy');
  return next;
}

/** @param {string} source */
export function patchConnectionSource(source) {
  if (acceptMatchingPatch(source, 'connection', 'dsh-client-connection')) return source;
  if (digest(source) !== EXPECTED.connection) {
    throw new Error('dsh-client-connection changed from pinned 0.2.2-rc.2; review the browser product policy before building.');
  }
  let next = replaceOnce(source, 'import { createScope } from "@deepseek-ai/dsh-scope";\n',
    `import { createScope } from "@deepseek-ai/dsh-scope";\n${MARKER}\n${POLICY_SOURCE}\n`, 'client-connection policy prelude');
  next = replaceOnce(next, '\t\tthis.browserPeer = new Peer(ctx, { principal: { kind: "owner" } });\n',
    '\t\tthis.browserPeer = new Peer(ctx, { principal: { kind: "owner" } });\n\t\tthis.browserPeer.__dshOfficeBrowser = true;\n', 'client-connection browser peer');
  next = replaceOnce(next, '\t\tconst peer = new Peer(this.owner, {\n\t\t\tprincipal: { kind: "owner" },\n\t\t\tinteractions\n\t\t});\n',
    '\t\tconst peer = new Peer(this.owner, {\n\t\t\tprincipal: { kind: "owner" },\n\t\t\tinteractions\n\t\t});\n\t\tpeer.__dshOfficeBrowser = true;\n', 'client-connection published peer');
  next = replaceOnce(next, '\t\t\tfetch: (request, peer) => {\n', '\t\t\tfetch: async (request, peer) => {\n', 'client-connection fetch async');
  next = replaceOnce(next, '\t\t\t\tif (route?.methods.has(request.method) === true) {\n\t\t\t\t\tif (peer.principal.kind !== "owner") return Promise.resolve(new Response("forbidden", { status: 403 }));\n\t\t\t\t\treturn route.fetch(request);\n',
    '\t\t\t\tif (route?.methods.has(request.method) === true) {\n\t\t\t\t\tif (peer.principal.kind !== "owner") return new Response("forbidden", { status: 403 });\n\t\t\t\t\tif (__dshOfficeBrowserPeer(peer) && !await __dshOfficeBrowserFetchAllowed(request)) {\n\t\t\t\t\t\tawait __dshOfficeBrowserDrainDeniedRequest(request);\n\t\t\t\t\t\treturn Response.json({ ok: false, error: { code: "product-policy", message: "This operation is not available in DSH Office." } }, { status: 403 });\n\t\t\t\t\t}\n\t\t\t\t\treturn route.fetch(request);\n', 'client-connection exact fetch policy');
  return next;
}

/** @param {{ gatewayPath?: URL, connectionPath?: URL }} [options] */
export async function patchBrowserPolicy({
  gatewayPath = new URL(import.meta.resolve('@deepseek-ai/dsh-api-gateway')),
  connectionPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-connection')),
} = {}) {
  const [gateway, connection] = await Promise.all([
    readFile(gatewayPath, 'utf8'), readFile(connectionPath, 'utf8'),
  ]);
  const nextGateway = patchGatewaySource(gateway);
  const nextConnection = patchConnectionSource(connection);
  await Promise.all([
    nextGateway === gateway ? undefined : writeFile(gatewayPath, nextGateway),
    nextConnection === connection ? undefined : writeFile(connectionPath, nextConnection),
  ]);
}

/** @param {{ gatewayPath?: URL, connectionPath?: URL }} [options] */
export async function assertBrowserPolicyUnpatched({
  gatewayPath = new URL(import.meta.resolve('@deepseek-ai/dsh-api-gateway')),
  connectionPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-connection')),
} = {}) {
  const [gateway, connection] = await Promise.all([
    readFile(gatewayPath, 'utf8'), readFile(connectionPath, 'utf8'),
  ]);
  const patched = [
    gateway.match(ANY_MARKER)?.[0] === undefined ? undefined : 'dsh-api-gateway',
    connection.match(ANY_MARKER)?.[0] === undefined ? undefined : 'dsh-client-connection',
  ].filter(Boolean);
  if (patched.length !== 0) {
    throw new Error(`Browser product policy proof patch remains installed in ${patched.join(', ')} while DSH_ENABLE_BROWSER_PRODUCT_POLICY is disabled. Restore the pinned packages before building.`);
  }
}
