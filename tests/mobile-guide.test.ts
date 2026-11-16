import { describe, expect, it, vi } from 'vitest';
import { collapseMobileGuide } from '../packages/hosted-office/src/client/mobile-guide.js';

describe('mobile chat guide', () => {
  it('collapses the empty guide while preserving other sidebar tabs', () => {
    const toggleExpanded = vi.fn();
    const sidebar = { mounted: { getSnapshot: () => 'session' }, active: () => ({ id: 'tab', kind: 'guide' }), close: vi.fn(), isExpanded: () => true, toggleExpanded };
    expect(collapseMobileGuide(sidebar, true)).toBe(true);
    expect(toggleExpanded).toHaveBeenCalledOnce();
    expect(collapseMobileGuide({ ...sidebar, active: () => ({ id: 'tab', kind: 'files' }) }, true)).toBe(false);
    expect(collapseMobileGuide(sidebar, false)).toBe(false);
    expect(collapseMobileGuide({ ...sidebar, isExpanded: () => false }, true)).toBe(false);
    expect(toggleExpanded).toHaveBeenCalledOnce();
    expect(sidebar.close).not.toHaveBeenCalled();
  });
});
