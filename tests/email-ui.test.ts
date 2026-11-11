import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { createEmailController, emailPage } from '../apps/gateway/public/email.js';

function fixture(launch: ReturnType<typeof vi.fn>, isCurrent = vi.fn(() => true)) {
  const handlers = new Map<string, () => void>();
  const retry = { addEventListener: (_event: string, handler: () => void) => handlers.set('retry', handler) };
  const root = {
    innerHTML: '', isConnected: true, setAttribute: vi.fn(),
    querySelector: vi.fn((selector: string) => selector === '[data-email-retry]' ? retry : undefined),
  };
  const element = { querySelector: vi.fn(() => root) };
  const navigate = vi.fn();
  const controller = createEmailController({ launch, navigate, isCurrent });
  controller.bind(element, { organisationId: 'org-a' });
  return { controller, handlers, isCurrent, launch, navigate, root };
}

describe('Email workspace launch', () => {
  it('opens native Email without reading mail in the account page', async () => {
    const launch = vi.fn().mockResolvedValue({ url: 'https://workspace.example/' });
    const { navigate, root } = fixture(launch);
    expect(emailPage()).toContain('Opening your inbox in your private workspace');
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('https://workspace.example/'));
    expect(launch).toHaveBeenCalledExactlyOnceWith({ intent: 'email' }, 'org-a');
    expect(root.innerHTML).toContain('Opening your inbox in your private workspace');
  });

  it('shows a safe retry when the workspace cannot open', async () => {
    const launch = vi.fn()
      .mockRejectedValueOnce(new Error('<img src=x onerror=alert(1)>'))
      .mockResolvedValueOnce({ url: 'https://workspace.example/' });
    const { handlers, navigate, root } = fixture(launch);
    await vi.waitFor(() => expect(root.innerHTML).toContain('Email could not open'));
    expect(root.innerHTML).toContain('&lt;img');
    expect(root.innerHTML).not.toContain('<img');
    handlers.get('retry')!();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('https://workspace.example/'));
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('does not navigate after leaving Email or switching organisation', async () => {
    let resolve!: (value: { url: string }) => void;
    const launch = vi.fn(() => new Promise<{ url: string }>(done => { resolve = done; }));
    const current = vi.fn(() => true);
    const { controller, navigate } = fixture(launch, current);
    current.mockReturnValue(false);
    controller.reset();
    resolve({ url: 'https://workspace.example/' });
    await new Promise(done => { setTimeout(done, 0); });
    expect(navigate).not.toHaveBeenCalled();
  });
});
