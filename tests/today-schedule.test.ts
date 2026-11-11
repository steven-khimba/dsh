import { describe, expect, it } from 'vitest';
import { todayScheduleItems } from '../apps/gateway/src/workspace-schedule.js';

describe('Today’s native schedule projection', () => {
  it('uses native occurrences, shows delivery receipts, and excludes paused or distant tasks from upcoming work', () => {
    const now = Date.parse('2026-10-24T12:00:00Z');
    const active = (id: string, scheduledAt: string) => ({ status: 'active', record: { id, title: id, scheduledAt, timeZone: 'Europe/Dublin' } });
    const items = todayScheduleItems({
      afterClockChange: active('after-clock-change', '2026-10-25T09:00:00Z'),
      beforeClockChange: active('before-clock-change', '2026-10-24T08:00:00Z'),
      distant: active('distant', '2026-11-20T08:00:00Z'),
      paused: { ...active('paused', '2026-10-25T08:00:00Z'), status: 'paused' },
      sending: { ...active('sending', '2026-10-24T10:00:00Z'), pendingDelivery: { targetSessionId: 'session-pending' } },
      delivered: {
        ...active('delivered', '2026-10-24T10:00:00Z'), status: 'ended',
        lastDelivery: { deliveredAt: '2026-10-24T10:00:04Z', targetSessionId: 'session-delivered' },
      },
    }, now);
    expect(items.map(item => item.id)).toEqual(['sending', 'before-clock-change', 'after-clock-change', 'delivered']);
    expect(items[0]?.running).toBe(true);
    expect(items[2]).toMatchObject({ timezone: 'Europe/Dublin', scheduledAt: '2026-10-25T09:00:00.000Z' });
    expect(items[3]?.scheduledAt).toBeUndefined();
    expect(items[3]?.lastDelivery).toEqual({ deliveredAt: '2026-10-24T10:00:04.000Z', targetSessionId: 'session-delivered' });
  });
});
