const DEMO_ORIGIN = 'https://api.agentmail.to';
const DEMO_USER = 'inbox@estate-demo.example.com';
const DEMO_TOKEN = 'dsh-estate-demo-readonly-v1';
const DEMO_PATH = `/v0/inboxes/${encodeURIComponent(DEMO_USER)}`;

/** @param {number} status @param {string} error */
function rejected(status, error) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** @param {RequestInfo | URL} input @param {RequestInit | undefined} init */
function requestDetails(input, init) {
  const request = input instanceof Request ? input : undefined;
  return {
    url: new URL(request?.url ?? String(input)),
    method: String(init?.method ?? request?.method ?? 'GET').toUpperCase(),
    headers: new Headers(init?.headers ?? request?.headers),
    signal: init?.signal ?? request?.signal,
  };
}

/**
 * Route the one fictional AgentMail account to the authenticated container
 * gateway. The fake bearer is never allowed onto the public network, even if
 * a later code change supplies a different URL or mailbox identifier.
 */
/** @param {typeof fetch} originalFetch @param {string | URL} gateway */
export function createEstateDemoFetch(originalFetch, gateway) {
  const gatewayURL = new URL(gateway);
  if (!['http:', 'https:'].includes(gatewayURL.protocol) || gatewayURL.username || gatewayURL.password) {
    throw new Error('The estate email demo requires a trusted HTTP gateway URL.');
  }
  return async function estateDemoFetch(/** @type {RequestInfo | URL} */ input, /** @type {RequestInit | undefined} */ init) {
    let request;
    try { request = requestDetails(input, init); }
    catch { return originalFetch(input, init); }

    const authorization = request.headers.get('authorization') ?? '';
    const carriesDemoToken = authorization === `Bearer ${DEMO_TOKEN}`;
    const targetsDemoMailbox = request.url.origin === DEMO_ORIGIN
      && (request.url.pathname === DEMO_PATH || request.url.pathname.startsWith(`${DEMO_PATH}/`));

    if (!carriesDemoToken && !targetsDemoMailbox) return originalFetch(input, init);
    if (!carriesDemoToken || !targetsDemoMailbox) return rejected(403, 'The estate email demo credential is valid only for its fictional mailbox.');
    if (request.method !== 'GET') return rejected(405, 'The estate email demo is read-only.');

    const target = new URL(`/email-demo${request.url.pathname}${request.url.search}`, gatewayURL);
    return originalFetch(target, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: request.signal,
      redirect: 'error',
    });
  };
}

export const estateDemoTransport = Object.freeze({
  origin: DEMO_ORIGIN, user: DEMO_USER, token: DEMO_TOKEN, path: DEMO_PATH,
});
