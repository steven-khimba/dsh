import { MobileLoginRequestError, type MobileLoginClient } from '../../adapters/mobile-login-client.js';

export interface MobileLoginElement {
  hidden: boolean | string;
  disabled?: boolean;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  addEventListener(name: 'click', listener: () => void): void;
}

export interface MobileLoginHost {
  readonly token: string;
  readonly origin: string;
  readonly panel: MobileLoginElement;
  readonly status: MobileLoginElement;
  readonly details: MobileLoginElement;
  readonly confirm: MobileLoginElement;
  readonly retry: MobileLoginElement;
  readonly fallback: MobileLoginElement;
  readonly email: MobileLoginElement;
  readonly organisation: MobileLoginElement;
  clearCapability(): void;
  replace(url: string): void;
  setTimer(callback: () => void, delay: number): number;
  clearTimer(timer: number | undefined): void;
  now(): number;
}

const message = (error: unknown) => error instanceof Error ? error.message : 'This sign-in link could not be checked. Create a new link on your signed-in device.';

export function createMobileLoginController(host: MobileLoginHost, client: MobileLoginClient) {
  let token = host.token;
  let expiryTimer: number | undefined;
  let retryAction: (() => Promise<void>) | undefined;
  host.clearCapability();

  const unavailable = (value: string) => {
    token = '';
    retryAction = undefined;
    host.clearTimer(expiryTimer);
    host.status.textContent = value;
    host.status.hidden = false;
    host.details.hidden = true;
    host.retry.hidden = true;
    host.fallback.hidden = false;
    host.panel.setAttribute('aria-busy', 'false');
  };

  const retryable = (value: string, action: () => Promise<void>) => {
    host.clearTimer(expiryTimer);
    retryAction = action;
    host.status.textContent = value;
    host.status.hidden = false;
    host.details.hidden = true;
    host.retry.disabled = false;
    host.retry.hidden = false;
    host.fallback.hidden = false;
    host.panel.setAttribute('aria-busy', 'false');
  };

  const redeem = async () => {
    host.confirm.disabled = true;
    host.retry.hidden = true;
    host.fallback.hidden = true;
    host.clearTimer(expiryTimer);
    host.confirm.textContent = 'Signing in…';
    host.panel.setAttribute('aria-busy', 'true');
    try {
      const result = await client.redeem(token);
      token = '';
      const destination = new URL(result.url, host.origin);
      if (destination.origin !== host.origin) throw new Error('Sign-in succeeded. Return to DSH Office to continue.');
      host.replace(destination.href);
    } catch (error) {
      host.confirm.disabled = false;
      host.confirm.textContent = 'Sign in on this device';
      if (error instanceof MobileLoginRequestError && error.canRetry) retryable(error.message, redeem);
      else unavailable(message(error));
    }
  };

  const start = async () => {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) {
      unavailable('Open the complete sign-in link from your signed-in device.');
      return;
    }
    host.retry.hidden = true;
    host.fallback.hidden = true;
    host.status.textContent = 'Checking your sign-in link…';
    host.status.hidden = false;
    host.panel.setAttribute('aria-busy', 'true');
    try {
      const info = await client.info(token);
      host.email.textContent = info.email;
      host.organisation.textContent = info.organisationName;
      host.status.hidden = true;
      host.details.hidden = false;
      host.panel.setAttribute('aria-busy', 'false');
      expiryTimer = host.setTimer(() => { unavailable('This sign-in link has expired. Create a new one in Settings on your signed-in device.'); }, Math.max(0, info.expiresAt * 1000 - host.now()));
    } catch (error) {
      if (error instanceof MobileLoginRequestError && error.canRetry) retryable(error.message, start);
      else unavailable(message(error));
    }
  };

  host.confirm.addEventListener('click', () => { redeem().catch(() => undefined); });
  host.retry.addEventListener('click', () => {
    const action = retryAction;
    if (!action) return;
    host.retry.disabled = true;
    host.fallback.hidden = true;
    host.status.textContent = 'Trying again…';
    host.panel.setAttribute('aria-busy', 'true');
    action().catch(() => undefined);
  });
  return { start };
}
