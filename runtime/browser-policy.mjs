/**
 * Browser capabilities exposed by the hosted Office profile.
 *
 * Harness browser sessions are owner Peers, so its ordinary RemoteAccess policy
 * deliberately does not constrain them.  This product policy is narrower: it
 * describes only the operations used by the UI we ship.  The runtime patch
 * applies it at the carrier and Gateway boundaries before business dispatch.
 */

export const BROWSER_REMOTE_ENDPOINTS = Object.freeze([
  '$events', '$events/result', '$host/home',
  'agentPresets/list', 'agentPresets/select',
  'commands/execute', 'commands/list',
  'fileReferences/list', 'fileUploads/upload',
  'goals/clear', 'goals/edit', 'goals/get', 'goals/pause', 'goals/resume',
  'job/follow', 'job/kill', 'job/list',
  'messageFeedback/delete', 'messageFeedback/list', 'messageFeedback/put',
  'officeKit/generation', 'officeKit/render',
  'permissionPresets/catalog', 'remoteAccess/follow',
  'schedule/catalog', 'schedule/create', 'schedule/deleteInactive',
  'schedule/deliveryLimits', 'schedule/edit', 'schedule/history', 'schedule/run',
  'session/attachment', 'session/cancel', 'session/control',
  'session/create', 'session/follow', 'session/fork',
  'session/list', 'session/modelCatalog', 'session/page', 'session/projections',
  'session/prompt', 'session/rename', 'session/search', 'session/updateQueue',
  'sessionFeedback/record', 'sessionReferenceResolver/candidates',
  'sessionStatus/follow', 'sessionStatus/mark',
  'subagents/interruptByParent', 'subagents/prompt',
  'toolResults/watch', 'userQuestions/answer', 'userQuestions/attachWait',
  'workspace/archiveSession', 'workspace/create', 'workspace/delete', 'workspace/follow',
  'workspace/initializeDefault', 'workspace/insertBefore',
  'workspace/pinSession', 'workspace/rename', 'workspace/unarchiveSession', 'workspace/unpinSession',
  'workspaceFiles/changes', 'workspaceFiles/list',
  'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat',
]);

export const BROWSER_REMOTE_EVENTS = Object.freeze([
  'agent-preset/selected',
  'api-session/activity', 'api-session/added', 'api-session/error',
  'api-session/removed', 'api-session/status',
  'approval/request', 'commands/change', 'goal/activation-changed',
  'llm/adapters-updated', 'llm/models-updated',
  'permission-presets/catalog-changed', 'schedule/changed',
  'user-questions/request',
]);

// A denied streaming route must consume an ordinary small browser body before
// the HTTP bridge closes it, otherwise the upstream proxy observes a reset
// instead of the policy response. Never trust or buffer an unbounded body.
export const BROWSER_DENIED_BODY_DRAIN_LIMIT = 64 * 1024;

/** @param {Request} request @param {number} maximum */
async function readActionBody(request, maximum) {
  if (request.body === null || Number(request.headers.get('content-length')) > maximum) return null;
  const reader = request.clone().body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      length += value.byteLength;
      if (length > maximum) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // The original branch remains available for dispatch or rejection.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const MAILBOX_ACTIONS = Object.freeze([
  'accounts', 'download', 'folderCreate', 'folderDelete', 'folderPreview',
  'folderPurge', 'folderRename', 'folders', 'image', 'list', 'mark', 'read',
  'replyDraft', 'trashConfirm', 'trashPreview', 'undoTrash',
]);

// Recipient rules and mail tasks are installed by dsh-email but are deliberately
// absent from the hosted Office UI.  They are therefore absent here too.
const DRAFT_ACTIONS = Object.freeze([
  'cancelPreview', 'cancelSchedule', 'copy', 'create', 'delete', 'get', 'list',
  'preview', 'schedule', 'send', 'update',
]);

export const BROWSER_FETCH_ROUTES = Object.freeze({
  '/api/agency-email-addresses': Object.freeze({ methods: Object.freeze(['GET']) }),
  '/api/email/ai-reply': Object.freeze({ methods: Object.freeze(['POST']) }),
  '/api/file': Object.freeze({ methods: Object.freeze(['GET', 'HEAD']) }),
  '/api/session/uploadFileBinary': Object.freeze({ methods: Object.freeze(['POST']) }),
  '/api/session.export': Object.freeze({ methods: Object.freeze(['GET', 'HEAD']) }),
  '/api/session.markdown': Object.freeze({ methods: Object.freeze(['GET']) }),
  '/api/dsh-email/mailbox': Object.freeze({ methods: Object.freeze(['POST']), actions: MAILBOX_ACTIONS, bodyLimit: 16 * 1024 }),
  '/api/dsh-email/drafts': Object.freeze({ methods: Object.freeze(['GET', 'POST']), actions: DRAFT_ACTIONS, bodyLimit: 256 * 1024 }),
  '/api/dsh-email/drafts/upload': Object.freeze({ methods: Object.freeze(['POST']), contentType: 'application/octet-stream' }),
});

const sharedMailboxReadPath = /^\/api\/email\/microsoft\/shared\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\/(?:inbox|messages\/[A-Za-z0-9_.~!$&'()*+,;=:@%-]{1,3072})$/u;

const remoteEndpoints = new Set(BROWSER_REMOTE_ENDPOINTS);
const remoteEvents = new Set(BROWSER_REMOTE_EVENTS);

/** @param {string} endpoint */
export function browserRemoteAllowed(endpoint) {
  return remoteEndpoints.has(endpoint);
}

/** @param {string} event */
export function browserEventAllowed(event) {
  return remoteEvents.has(event);
}

/** @param {Request} request */
export async function browserFetchAllowed(request) {
  const routes = /** @type {Readonly<Record<string, { methods: readonly string[], actions?: readonly string[], bodyLimit?: number, contentType?: string }>>} */ (BROWSER_FETCH_ROUTES);
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && sharedMailboxReadPath.test(path)) return true;
  const route = routes[path];
  if (route === undefined || !route.methods.includes(request.method)) return false;
  if (route.contentType !== undefined && request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== route.contentType) return false;
  if (route.actions === undefined || request.method === 'GET' || request.method === 'HEAD') return true;
  try {
    const body = await readActionBody(request, route.bodyLimit ?? 0);
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      && typeof body.action === 'string' && route.actions.includes(body.action);
  } catch {
    return false;
  }
}

/** @param {Request} request @param {number} maximum */
async function drainDeniedBody(request, maximum) {
  if (request.body === null || request.bodyUsed) return true;
  const declared = request.headers.get('content-length');
  if (declared === null || !/^\d+$/u.test(declared)) return false;
  const bytes = Number(declared);
  if (!Number.isSafeInteger(bytes) || bytes > maximum) return false;
  const reader = request.body.getReader();
  let received = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return received === bytes;
      received += value.byteLength;
      if (received > bytes) return false;
    }
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** @param {Request} request */
export function drainDeniedBrowserRequest(request) {
  return drainDeniedBody(request, BROWSER_DENIED_BODY_DRAIN_LIMIT);
}

/** Source embedded in the pinned upstream bundles by patch-browser-policy.mjs. */
export function browserPolicySource() {
  return `/* DSH Office browser product policy v1 */\n` +
    `const __dshOfficeBrowserRemoteEndpoints = new Set(${JSON.stringify(BROWSER_REMOTE_ENDPOINTS)});\n` +
    `const __dshOfficeBrowserEvents = new Set(${JSON.stringify(BROWSER_REMOTE_EVENTS)});\n` +
    `const __dshOfficeBrowserFetchRoutes = ${JSON.stringify(BROWSER_FETCH_ROUTES)};\n` +
    `const __dshOfficeSharedMailboxReadPath = ${String(sharedMailboxReadPath)};\n` +
    `const __dshOfficeBrowserDeniedBodyDrainLimit = ${BROWSER_DENIED_BODY_DRAIN_LIMIT};\n` +
    `const __dshOfficeReadActionBody = ${readActionBody.toString()};\n` +
    `const __dshOfficeDrainDeniedBody = ${drainDeniedBody.toString()};\n` +
    `const __dshOfficeBrowserPeer = peer => peer?.__dshOfficeBrowser === true;\n` +
    `const __dshOfficeBrowserRemoteAllowed = endpoint => __dshOfficeBrowserRemoteEndpoints.has(endpoint);\n` +
    `const __dshOfficeBrowserEventAllowed = event => __dshOfficeBrowserEvents.has(event);\n` +
    `async function __dshOfficeBrowserFetchAllowed(request) {\n` +
    `  const path = new URL(request.url).pathname;\n` +
    `  if (request.method === "GET" && __dshOfficeSharedMailboxReadPath.test(path)) return true;\n` +
    `  const route = __dshOfficeBrowserFetchRoutes[path];\n` +
    `  if (route === undefined || !route.methods.includes(request.method)) return false;\n` +
    `  if (route.contentType !== undefined && request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== route.contentType) return false;\n` +
    `  if (route.actions === undefined || request.method === "GET" || request.method === "HEAD") return true;\n` +
    `  try { const body = await __dshOfficeReadActionBody(request, route.bodyLimit ?? 0); return typeof body === "object" && body !== null && !Array.isArray(body) && typeof body.action === "string" && route.actions.includes(body.action); }\n` +
    `  catch { return false; }\n` +
    `}\n` +
    `const __dshOfficeBrowserDrainDeniedRequest = request => __dshOfficeDrainDeniedBody(request, __dshOfficeBrowserDeniedBodyDrainLimit);\n` +
    `/* DSH Office browser product policy v1 end */`;
}
