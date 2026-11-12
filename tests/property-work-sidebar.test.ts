import { describe, expect, it, vi } from 'vitest';
import {
  propertyWorkBinding,
  removeUnsupportedPropertyWork,
} from '../packages/hosted-office/src/client/property-work-sidebar.js';

function fixture(options: { mounted?: string; kind?: string } = {}) {
  const close = vi.fn();
  const toggleExpanded = vi.fn();
  return {
    close, toggleExpanded,
    sidebar: {
      mounted: { getSnapshot: () => options.mounted ?? 'session-1' },
      active: () => ({ id: 'tab-1', kind: options.kind ?? 'property-work' }),
      close,
      isExpanded: () => true,
      toggleExpanded,
    },
  };
}

describe('restored Property work sidebar', () => {
  it('accepts only a complete binding for the mounted private conversation', () => {
    const binding = {
      sessionId: 'session-1', propertyId: 'property-1', instructionId: null,
      propertyRevision: 2, instructionRevision: null, boundAt: 100, boundEventSeq: 3,
      bindingMode: 'manual' as const,
    };
    expect(propertyWorkBinding(binding, 'session-1')).toEqual(binding);
    expect(propertyWorkBinding(null, 'session-1')).toBeNull();
    expect(propertyWorkBinding(binding, 'session-2')).toBeNull();
    expect(propertyWorkBinding({ ...binding, propertyRevision: 0 }, 'session-1')).toBeNull();
  });

  it('removes an unsupported saved Property tab before it can cover the conversation', () => {
    const { sidebar, close, toggleExpanded } = fixture();
    expect(removeUnsupportedPropertyWork(sidebar, 'session-1', false)).toBe(true);
    expect(close).toHaveBeenCalledExactlyOnceWith('tab-1');
    expect(toggleExpanded).toHaveBeenCalledOnce();
  });

  it('preserves supported, other-tab, and stale-session surfaces', () => {
    const supported = fixture();
    expect(removeUnsupportedPropertyWork(supported.sidebar, 'session-1', true)).toBe(false);
    const otherTab = fixture({ kind: 'files' });
    expect(removeUnsupportedPropertyWork(otherTab.sidebar, 'session-1', false)).toBe(false);
    const stale = fixture({ mounted: 'session-2' });
    expect(removeUnsupportedPropertyWork(stale.sidebar, 'session-1', false)).toBe(false);
    for (const item of [supported, otherTab, stale]) {
      expect(item.close).not.toHaveBeenCalled();
      expect(item.toggleExpanded).not.toHaveBeenCalled();
    }
  });
});
