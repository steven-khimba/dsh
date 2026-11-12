import { createMobileLoginClient } from './adapters/mobile-login-client.js';
import { createMobileLoginController, type MobileLoginElement } from './features/mobile-login/controller.js';
import './features/mobile-login/mobile-login.css';

const element = (selector: string): MobileLoginElement => {
  const value = document.querySelector<HTMLElement>(selector);
  if (value === null) throw new Error(`Mobile sign-in is missing ${selector}.`);
  return value;
};

const controller = createMobileLoginController({
  token: location.hash.slice(1),
  origin: location.origin,
  panel: element('#mobile-login-panel'),
  status: element('#mobile-login-status'),
  details: element('#mobile-login-details'),
  confirm: element('#mobile-login-confirm'),
  retry: element('#mobile-login-retry'),
  fallback: element('#mobile-login-fallback'),
  email: element('#mobile-login-email'),
  organisation: element('#mobile-login-organisation'),
  clearCapability() { history.replaceState(null, '', location.pathname); },
  replace(url) { location.replace(url); },
  setTimer(callback, delay) { return window.setTimeout(callback, delay); },
  clearTimer(timer) { if (timer !== undefined) window.clearTimeout(timer); },
  now: Date.now,
}, createMobileLoginClient());

controller.start().catch(() => undefined);
