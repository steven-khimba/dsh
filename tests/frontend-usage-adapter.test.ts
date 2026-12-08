import { describe, expect, it } from 'vitest';
import { cacheHitPercent, compactCount, parseOrganisationUsage, usageDateRange } from '../apps/frontend/src/adapters/usage-client.js';

const response = (overrides: Record<string, unknown> = {}) => ({
  organisationId: 'org-a', period: 'month', startDay: '2026-12-01', endDay: '2026-12-08',
  dailyRequestLimit: 100, todayRequests: 3,
  totals: { requests: 4, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175 },
  users: [{
    userId: 'alice', name: 'Alice', email: 'alice@example.com', role: 'owner', status: 'active',
    requests: 3, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175,
  }, {
    userId: 'system', name: 'Automation', email: null, role: 'system', status: 'system',
    requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
  }],
  dailySeries: [{ day: '2026-12-08', requests: 4, inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8, totalTokens: 175 }],
  ...overrides,
});

describe('frontend usage adapter', () => {
  it('accepts a valid organisation-scoped report', () => {
    const value = parseOrganisationUsage(response(), 'org-a');
    expect(value.users).toHaveLength(2);
    expect(value.totals.totalTokens).toBe(175);
    expect(value.dailySeries[0]?.day).toBe('2026-12-08');
  });

  it('rejects a response for another organisation or with malformed counts', () => {
    expect(() => parseOrganisationUsage(response(), 'org-b')).toThrow(/different organisation/u);
    expect(() => parseOrganisationUsage(response({ totals: { requests: -1 } }), 'org-a')).toThrow(/not valid/u);
    expect(() => parseOrganisationUsage(response({ startDay: 'yesterday' }), 'org-a')).toThrow(/invalid/u);
    expect(() => parseOrganisationUsage(response({ dailySeries: [{ day: 'not-a-day', requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 }] }), 'org-a')).toThrow(/not valid/u);
    expect(() => parseOrganisationUsage(response({ users: [{ userId: 'x' }] }), 'org-a')).toThrow(/not valid/u);
  });

  it('formats compact counts, cache hit and UTC date ranges', () => {
    expect(compactCount(999)).toBe('999');
    expect(compactCount(1500)).toBe('1.5K');
    expect(compactCount(2_500_000)).toBe('2.5M');
    expect(cacheHitPercent({ requests: 1, inputTokens: 100, outputTokens: 0, cacheReadTokens: 25, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 125 })).toBe(20);
    expect(cacheHitPercent({ requests: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 })).toBeNull();
    expect(usageDateRange('2026-12-08', '2026-12-08')).toBe('08/12/2026');
    expect(usageDateRange('2026-12-01', '2026-12-08')).toBe('01/12/2026 – 08/12/2026');
  });
});
