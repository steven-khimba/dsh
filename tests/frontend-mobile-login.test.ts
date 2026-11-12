import { describe, expect, it, vi } from 'vitest';
import { createMobileLoginClient } from '../apps/frontend/src/adapters/mobile-login-client.js';
import { createMobileLoginController, type MobileLoginElement, type MobileLoginHost } from '../apps/frontend/src/features/mobile-login/controller.js';

function element(hidden = false): MobileLoginElement & { readonly listeners: Map<string, () => void>; readonly attributes: Map<string, string> } {
  const listeners = new Map<string, () => void>(), attributes = new Map<string, string>();
  return {
    hidden, disabled: false, textContent: '', listeners, attributes,
    setAttribute(name, value) { attributes.set(name, value); },
    addEventListener(name, listener) { listeners.set(name, listener); },
  };
}

function host(token = 'a'.repeat(43)) {
  const panel = element(), status = element(), details = element(true), confirm = element(), retry = element(true), fallback = element(true), email = element(), organisation = element();
  const replace = vi.fn(), clearCapability = vi.fn(), timers = new Map<number, () => void>();
  const value: MobileLoginHost = {
    token, origin: 'https://office.example.com', panel, status, details, confirm, retry, fallback, email, organisation,
    clearCapability, replace,
    setTimer(callback) { timers.set(1, callback); return 1; },
    clearTimer(timer) { if (timer !== undefined) timers.delete(timer); },
    now: () => 1_000_000,
  };
  return { value, elements: { panel, status, details, confirm, retry, fallback, email, organisation }, replace, clearCapability, timers };
}

describe('owned mobile pairing page', () => {
  it('removes the capability from browser history but retains it for a transient retry', async () => {
    const fixture = host();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ email: 'alice@example.com', organisationName: 'Organisation A', expiresAt: 1300 }));
    const controller = createMobileLoginController(fixture.value, createMobileLoginClient(fetchImpl));
    expect(fixture.clearCapability).toHaveBeenCalledOnce();
    await controller.start();
    expect(fixture.elements.retry.hidden).toBe(false);
    fixture.elements.retry.listeners.get('click')?.();
    await vi.waitFor(() => { expect(fixture.elements.details.hidden).toBe(false); });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(call => JSON.parse(String(call[1]?.body)))).toEqual([{ token: 'a'.repeat(43) }, { token: 'a'.repeat(43) }]);
    expect(fixture.elements.email.textContent).toBe('alice@example.com');
    expect(fixture.elements.organisation.textContent).toBe('Organisation A');
    expect(fixture.elements.retry.hidden).toBe(true);
  });

  it('redeems only to the same origin using the normal pairing confirmation', async () => {
    const fixture = host();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ email: 'alice@example.com', organisationName: 'Organisation A', expiresAt: 1300 }))
      .mockResolvedValueOnce(Response.json({ ok: true, url: 'https://office.example.com/account' }));
    const controller = createMobileLoginController(fixture.value, createMobileLoginClient(fetchImpl));
    await controller.start();
    fixture.elements.confirm.listeners.get('click')?.();
    await vi.waitFor(() => { expect(fixture.replace).toHaveBeenCalledWith('https://office.example.com/account'); });
    expect(fixture.elements.confirm.textContent).toBe('Signing in…');
  });

  it('shows the existing fallback for an incomplete link without contacting the server', async () => {
    const fixture = host('short');
    const fetchImpl = vi.fn<typeof fetch>();
    const controller = createMobileLoginController(fixture.value, createMobileLoginClient(fetchImpl));
    await controller.start();
    expect(fixture.elements.status.textContent).toBe('Open the complete sign-in link from your signed-in device.');
    expect(fixture.elements.fallback.hidden).toBe(false);
    expect(fixture.elements.retry.hidden).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
