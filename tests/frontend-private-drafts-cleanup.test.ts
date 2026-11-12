import { afterEach, describe, expect, it, vi } from 'vitest';

class ChannelDouble {
  static latest: ChannelDouble | undefined;
  readonly messages: unknown[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  constructor(readonly name: string) { ChannelDouble.latest = this; }
  close(): void {}
  postMessage(message: unknown): void { this.messages.push(message); }
  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean { return true; }
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
  ChannelDouble.latest = undefined;
});

describe('frontend private draft cross-tab cleanup', () => {
  it('uses the existing sign-out channel and disposes matching active controllers', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('BroadcastChannel', ChannelDouble);
    const { clearLocalDrafts, createDraftController } = await import('../apps/frontend/src/adapters/private-drafts.js');
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:cleanup', kind: 'chat',
      storage: { get: async () => undefined, put: async () => undefined, remove: async () => undefined },
      request: async () => { throw Object.assign(new Error('Missing'), { status: 404 }); },
    });
    try {
      editor.change({ text: 'Before cleanup' });
      await editor.flush();
      const channel = ChannelDouble.latest;
      expect(channel?.name).toBe('dsh-office-private-drafts-signout');

      channel?.onmessage?.({ data: { userId: 'alice', organisationId: 'agency' } } as MessageEvent<unknown>);
      editor.change({ text: 'Must be ignored after cleanup' });
      expect(editor.snapshot()?.data['text']).toBe('Before cleanup');

      await clearLocalDrafts({ userId: 'alice', organisationId: 'agency' });
      expect(channel?.messages).toContainEqual({ userId: 'alice', organisationId: 'agency' });
    } finally {
      editor.dispose();
    }
  });
});
