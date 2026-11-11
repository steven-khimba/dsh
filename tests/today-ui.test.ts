import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { createTodayController } from '../apps/gateway/public/today.js';

afterEach(() => vi.unstubAllGlobals());

describe('Today overview', () => {
  it('loads property attention independently and drops private data when access changes', async () => {
    vi.stubGlobal('document', { activeElement: null });
    const targets = Object.fromEntries(['attention', 'work', 'schedule'].map(key => [key, {
      isConnected: true,
      contains: () => false,
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
      setAttribute: vi.fn(),
    }]));
    const element = {
      isConnected: true,
      querySelector: (selector: string) => targets[selector.split('"')[1]!],
    };
    let workStatus = 200;
    const api = vi.fn(async (path: string) => {
      const section = path.split('=')[1];
      if (section === 'schedule') throw new Error('Network unavailable');
      if (section === 'work' && workStatus !== 200) throw Object.assign(new Error('Could not load'), { status: workStatus });
      return {
        section,
        updatedAt: '2026-10-24T12:00:00Z',
        items: section === 'work'
          ? [{ id: 'chat-id', title: 'Private conversation', updatedAt: 2 }]
          : [{ propertyId: 'property-id', address: '18 Main Street', action: 'Review marketing', stage: 'campaign' }],
      };
    });
    const controller = createTodayController({ api, isCurrent: () => true, openWorkspace: vi.fn() });
    controller.bind(element, { organisationId: 'org-a', modelConfigured: true, inOfficePanel: false });
    await vi.waitFor(() => {
      expect(targets.attention!.innerHTML).toContain('#properties/org-a/property-id/campaign');
      expect(targets.work!.innerHTML).toContain('Private conversation');
      expect(targets.schedule!.innerHTML).toContain('Try again');
    });
    workStatus = 503;
    controller.refresh();
    await vi.waitFor(() => {
      expect(targets.work!.innerHTML).toContain('Showing the last update');
      expect(targets.work!.innerHTML).toContain('Private conversation');
    });
    workStatus = 403;
    controller.refresh();
    await vi.waitFor(() => expect(targets.work!.innerHTML).not.toContain('Private conversation'));
    expect(targets.attention!.innerHTML).toContain('18 Main Street');
    controller.reset();
  });
});
