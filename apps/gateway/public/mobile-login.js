let token = location.hash.slice(1);
// Keep the capability out of browser history and subsequent navigation.
history.replaceState(null, '', location.pathname);
const panel = document.querySelector('#mobile-login-panel');
const status = document.querySelector('#mobile-login-status');
const details = document.querySelector('#mobile-login-details');
const confirm = document.querySelector('#mobile-login-confirm');
const retry = document.querySelector('#mobile-login-retry');
const fallback = document.querySelector('#mobile-login-fallback');
let expiryTimer;
let retryAction;

function unavailable(message) {
  token = '';
  retryAction = undefined;
  clearTimeout(expiryTimer);
  status.textContent = message;
  status.hidden = false;
  details.hidden = true;
  retry.hidden = true;
  fallback.hidden = false;
  panel.setAttribute('aria-busy', 'false');
}

function retryable(message, action) {
  clearTimeout(expiryTimer);
  retryAction = action;
  status.textContent = message;
  status.hidden = false;
  details.hidden = true;
  retry.disabled = false;
  retry.hidden = false;
  fallback.hidden = false;
  panel.setAttribute('aria-busy', 'false');
}

class MobileRequestError extends Error {
  constructor(message, canRetry) {
    super(message);
    this.canRetry = canRetry;
  }
}

async function request(path) {
  let response;
  try {
    response = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: {'content-type':'application/json'}, body: JSON.stringify({token}),
    });
  } catch {
    throw new MobileRequestError('DSH Office could not reach the server. Check your connection and try again.', true);
  }
  let result;
  try { result = await response.json(); }
  catch {
    throw new MobileRequestError('DSH Office received an incomplete response. Try again.', true);
  }
  if (!response.ok) {
    const canRetry = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new MobileRequestError(result.error ?? 'This sign-in link could not be checked. Create a new link on your signed-in device.', canRetry);
  }
  return result;
}

async function redeem() {
  confirm.disabled = true;
  retry.hidden = true;
  fallback.hidden = true;
  clearTimeout(expiryTimer);
  confirm.textContent = 'Signing in…';
  panel.setAttribute('aria-busy', 'true');
  try {
    const result = await request('/auth/mobile-redeem');
    token = '';
    const destination = new URL(result.url, location.origin);
    if (destination.origin !== location.origin) throw new Error('Sign-in succeeded. Return to DSH Office to continue.');
    location.replace(destination.href);
  } catch (error) {
    confirm.disabled = false;
    confirm.textContent = 'Sign in on this device';
    if (error instanceof MobileRequestError && error.canRetry) retryable(error.message, redeem);
    else unavailable(error.message);
  }
}

confirm.addEventListener('click', redeem);

retry.addEventListener('click', async () => {
  const action = retryAction;
  if (!action) return;
  retry.disabled = true;
  fallback.hidden = true;
  status.textContent = 'Trying again…';
  panel.setAttribute('aria-busy', 'true');
  await action();
});

async function start() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return unavailable('Open the complete sign-in link from your signed-in device.');
  retry.hidden = true;
  fallback.hidden = true;
  status.textContent = 'Checking your sign-in link…';
  status.hidden = false;
  panel.setAttribute('aria-busy', 'true');
  try {
    const info = await request('/auth/mobile-info');
    document.querySelector('#mobile-login-email').textContent = info.email;
    document.querySelector('#mobile-login-organisation').textContent = info.organisationName;
    status.hidden = true;
    details.hidden = false;
    panel.setAttribute('aria-busy', 'false');
    expiryTimer = setTimeout(() => unavailable('This sign-in link has expired. Create a new one in Settings on your signed-in device.'), Math.max(0, info.expiresAt * 1000 - Date.now()));
  } catch (error) {
    if (error instanceof MobileRequestError && error.canRetry) retryable(error.message, start);
    else unavailable(error.message);
  }
}

start();
