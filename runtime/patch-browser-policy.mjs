import { harnessVersion } from './upstream-version.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { browserPolicySource } from './browser-policy.mjs';

const POLICY_SOURCE = browserPolicySource();
const EXPECTED = Object.freeze({
  gateway: '9040b94bf15da33ff8a0756e7cd408b269c149657d5ca3a1b1692892a22bf1b0',
  connection: 'afb7e16a34fa8fb4f765cf2dbe0775eaabe1cafb62b9f1bbe91a9690b2d57987',
  authentication: 'd71fb0cdbfcdd3c756e36727ecdf2e7c5076952483c643175321295dcc25edba',
});

/** @param {string} source */
function digest(source) {
  return createHash('sha256').update(source).digest('hex');
}

const POLICY_DIGEST = digest(POLICY_SOURCE);
const MARKER = `/* DSH Office browser product patch sha256=${POLICY_DIGEST} */`;
const ANY_MARKER = /\/\* DSH Office browser product patch sha256=[a-f\d]{64} \*\//u;
const REVIEWED_PRIOR_POLICY_DIGESTS = new Set([
  // Policy before the bounded email action reader.
  'c4453e2e631d76da6712b39c630fe60fc91904dddf3cc296507995732005b401',
  // Browser policy immediately preceding the agency shared-mailbox read routes.
  '4aea29aeb318664c8b2818aab763317d628b8754ef23b1c6d77af3d887d02cca',
]);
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
    'await __dshOfficeBrowserFetchAllowed(request)',
    'await __dshOfficeBrowserDrainDeniedRequest(request)',
  ]),
  authentication: Object.freeze(['peer.__dshOfficeBrowser = true']),
});

/** @param {string} source @param {'gateway' | 'connection' | 'authentication'} kind @param {string} label */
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

/** Refresh only the reviewed policy prelude in an already fingerprinted patch.
 * @param {string} source @param {'gateway' | 'connection' | 'authentication'} kind @param {string} label
 */
function refreshInstalledPolicy(source, kind, label) {
  const marker = source.match(ANY_MARKER)?.[0];
  if (marker === undefined) return undefined;
  if (marker === MARKER) {
    if (!acceptMatchingPatch(source, kind, label)) throw new Error(`${label}: the current browser policy patch could not be verified.`);
    return source;
  }
  const priorDigest = /sha256=([a-f\d]{64})/u.exec(marker)?.[1];
  if (!priorDigest || !REVIEWED_PRIOR_POLICY_DIGESTS.has(priorDigest)) {
    throw new Error(`${label}: the installed browser policy patch has an unreviewed stale manifest digest; rebuild from the pinned package.`);
  }
  const missing = PATCH_FINGERPRINTS[kind].filter(fingerprint => !source.includes(fingerprint));
  if (missing.length !== 0) {
    throw new Error(`${label}: the installed browser policy enforcement is incomplete; restore the pinned package.`);
  }
  const block = /\/\* DSH Office browser product patch sha256=[a-f\d]{64} \*\/\n\/\* DSH Office browser product policy v1 \*\/[\s\S]*?\/\* DSH Office browser product policy v1 end \*\//u;
  const matches = source.match(new RegExp(block.source, 'gu')) ?? [];
  if (matches.length !== 1) throw new Error(`${label}: the installed browser policy prelude is incomplete; restore the pinned package.`);
  const priorPolicySource = matches[0].slice(marker.length + 1);
  if (digest(priorPolicySource) !== priorDigest) {
    throw new Error(`${label}: the installed browser policy prelude does not match its reviewed manifest digest; restore the pinned package.`);
  }
  const refreshed = source.replace(block, () => `${MARKER}\n${POLICY_SOURCE}`);
  if (!acceptMatchingPatch(refreshed, kind, label)) throw new Error(`${label}: the refreshed browser policy could not be verified.`);
  return refreshed;
}

/** @param {string} source @param {string} before @param {string} after @param {string} label */
function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label}: expected one patch anchor, found ${count}`);
  return source.replace(before, () => after);
}

/** @param {string} source */
export function patchGatewaySource(source) {
  const refreshed = refreshInstalledPolicy(source, 'gateway', 'dsh-api-gateway');
  if (refreshed !== undefined) return refreshed;
  if (digest(source) !== EXPECTED.gateway) {
    throw new Error(`dsh-api-gateway changed from pinned ${harnessVersion}; review the browser product policy before building.`);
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
  const refreshed = refreshInstalledPolicy(source, 'connection', 'dsh-client-connection');
  if (refreshed !== undefined) return refreshed;
  if (digest(source) !== EXPECTED.connection) {
    throw new Error(`dsh-client-connection changed from pinned ${harnessVersion}; review the browser product policy before building.`);
  }
  let next = replaceOnce(source, 'import { createScope } from "@deepseek-ai/dsh-scope";\n',
    `import { createScope } from "@deepseek-ai/dsh-scope";\n${MARKER}\n${POLICY_SOURCE}\n`, 'client-connection policy prelude');
  next = replaceOnce(next, '\t\tthis.browserPeer = new Peer(ctx, { principal: { kind: "owner" } });\n',
    '\t\tthis.browserPeer = new Peer(ctx, { principal: { kind: "owner" } });\n\t\tthis.browserPeer.__dshOfficeBrowser = true;\n', 'client-connection browser peer');
  next = replaceOnce(next, '\t\t\tfetch: (request, peer) => {\n', '\t\t\tfetch: async (request, peer) => {\n', 'client-connection fetch async');
  next = replaceOnce(next, '\t\t\t\tif (route?.methods.has(request.method) === true) {\n\t\t\t\t\tif (peer.principal.kind !== "owner") return Promise.resolve(new Response("forbidden", { status: 403 }));\n\t\t\t\t\treturn route.fetch(request);\n',
    '\t\t\t\tif (route?.methods.has(request.method) === true) {\n\t\t\t\t\tif (peer.principal.kind !== "owner") return new Response("forbidden", { status: 403 });\n\t\t\t\t\tif (__dshOfficeBrowserPeer(peer) && !await __dshOfficeBrowserFetchAllowed(request)) {\n\t\t\t\t\t\tawait __dshOfficeBrowserDrainDeniedRequest(request);\n\t\t\t\t\t\treturn Response.json({ ok: false, error: { code: "product-policy", message: "This operation is not available in DSH Office." } }, { status: 403 });\n\t\t\t\t\t}\n\t\t\t\t\treturn route.fetch(request);\n', 'client-connection exact fetch policy');
  return next;
}

/** Mark only the cookie-authenticated Web peer. API credentials and other
 * in-process peers retain their independently reviewed capabilities.
 * @param {string} source
 */
export function patchAuthenticationSource(source) {
  const refreshed = refreshInstalledPolicy(source, 'authentication', 'dsh-host-authentication-token');
  if (refreshed !== undefined) return refreshed;
  if (digest(source) !== EXPECTED.authentication) {
    throw new Error(`dsh-host-authentication-token changed from pinned ${harnessVersion}; review the browser product policy before building.`);
  }
  let next = replaceOnce(source, 'import { Context } from "@deepseek-ai/cordis";\n',
    `import { Context } from "@deepseek-ai/cordis";\n${MARKER}\n${POLICY_SOURCE}\n`, 'authentication-token policy prelude');
  next = replaceOnce(next, '\tconst peer = ctx.connection.createPeer({ principal: { kind: "owner" } });\n',
    '\tconst peer = ctx.connection.createPeer({ principal: { kind: "owner" } });\n\tpeer.__dshOfficeBrowser = true;\n', 'authentication-token browser peer');
  return next;
}

/** @param {{ gatewayPath?: URL, connectionPath?: URL, authenticationPath?: URL }} [options] */
export async function patchBrowserPolicy({
  gatewayPath = new URL(import.meta.resolve('@deepseek-ai/dsh-api-gateway')),
  connectionPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-connection')),
  authenticationPath = new URL(import.meta.resolve('@deepseek-ai/dsh-host-authentication-token')),
} = {}) {
  const [gateway, connection, authentication] = await Promise.all([
    readFile(gatewayPath, 'utf8'), readFile(connectionPath, 'utf8'), readFile(authenticationPath, 'utf8'),
  ]);
  const nextGateway = patchGatewaySource(gateway);
  const nextConnection = patchConnectionSource(connection);
  const nextAuthentication = patchAuthenticationSource(authentication);
  await Promise.all([
    nextGateway === gateway ? undefined : writeFile(gatewayPath, nextGateway),
    nextConnection === connection ? undefined : writeFile(connectionPath, nextConnection),
    nextAuthentication === authentication ? undefined : writeFile(authenticationPath, nextAuthentication),
  ]);
}

/** @param {{ gatewayPath?: URL, connectionPath?: URL, authenticationPath?: URL }} [options] */
export async function assertBrowserPolicyUnpatched({
  gatewayPath = new URL(import.meta.resolve('@deepseek-ai/dsh-api-gateway')),
  connectionPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-connection')),
  authenticationPath = new URL(import.meta.resolve('@deepseek-ai/dsh-host-authentication-token')),
} = {}) {
  const [gateway, connection, authentication] = await Promise.all([
    readFile(gatewayPath, 'utf8'), readFile(connectionPath, 'utf8'), readFile(authenticationPath, 'utf8'),
  ]);
  const patched = [
    gateway.match(ANY_MARKER)?.[0] === undefined ? undefined : 'dsh-api-gateway',
    connection.match(ANY_MARKER)?.[0] === undefined ? undefined : 'dsh-client-connection',
    authentication.match(ANY_MARKER)?.[0] === undefined ? undefined : 'dsh-host-authentication-token',
  ].filter(Boolean);
  if (patched.length !== 0) {
    throw new Error(`Browser product policy proof patch remains installed in ${patched.join(', ')} while DSH_ENABLE_BROWSER_PRODUCT_POLICY is disabled. Restore the pinned packages before building.`);
  }
}
