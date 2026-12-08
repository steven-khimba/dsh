import { cacheHitPercent, compactCount, usageDateRange } from '../../adapters/usage-client.js';
import type { OrganisationUsage, UsagePeriod } from '../../adapters/settings-client.js';
import type { UsageCounts, UserUsageRow } from '../../adapters/usage-client.js';

interface UsagePanelProps {
  readonly value: OrganisationUsage;
  readonly onPeriodChange: (period: UsagePeriod) => void;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly error: string | undefined;
}

const periods: ReadonlyArray<readonly [UsagePeriod, string]> = [['day', 'Day'], ['week', 'Week'], ['month', 'Month']];

function label(row: UserUsageRow): string {
  return row.name && row.email && row.name !== row.email ? `${row.name} · ${row.email}` : row.email ?? row.name ?? (row.role === 'system' ? 'Automation' : 'Removed member');
}

function roleBadge(row: UserUsageRow): string {
  if (row.role === 'system') return 'Background jobs';
  if (row.role === 'removed') return 'No longer in this agency';
  if (row.status === 'inactive') return `${row.role} · inactive`;
  return row.role;
}

function subtitle(row: UserUsageRow): string {
  const badge = roleBadge(row);
  const name = label(row);
  return badge === name ? '' : badge;
}

function Summary({ totals, usage }: { readonly totals: UsageCounts; readonly usage: OrganisationUsage }) {
  const cacheHit = cacheHitPercent(totals);
  const max = Math.max(1, ...usage.users.map(row => row.totalTokens));
  const activeCount = usage.users.filter(row => row.status === 'active').length;
  const otherCount = usage.users.length - activeCount;
  return <div className="usage-summary">
    <div className="usage-stat"><span>Total tokens</span><strong>{compactCount(totals.totalTokens)}</strong><small>{totals.totalTokens.toLocaleString('en-IE')} tokens in this period</small></div>
    <div className="usage-stat"><span>Input / output</span><strong>{compactCount(totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens)} / {compactCount(totals.outputTokens)}</strong><small>{cacheHit === null ? 'No cached input' : `${String(cacheHit)}% cache hit`}{totals.reasoningTokens > 0 ? ` · ${compactCount(totals.reasoningTokens)} reasoning` : ''}</small></div>
    <div className="usage-stat"><span>Requests</span><strong>{totals.requests.toLocaleString('en-IE')}</strong><small>Today: {usage.todayRequests} of {usage.dailyRequestLimit} daily limit</small></div>
    <div className="usage-stat"><span>Team</span><strong>{activeCount}</strong><small>{otherCount > 0 ? `${String(otherCount)} additional (automation or removed members)` : 'active members in this agency'}</small></div>
    {totals.totalTokens > 0 ? <div className="usage-bar" aria-hidden="true">{usage.users.filter(row => row.totalTokens > 0).map((row, index) => <span key={row.userId} style={{ flexGrow: row.totalTokens / max, opacity: 0.55 + 0.45 * (index % 3) / 2 }} />)}</div> : null}
  </div>;
}

/** Administrator usage table with a Calendar period switcher. */
export function UsagePanel({ value, onPeriodChange, refreshing, onRefresh, error }: UsagePanelProps) {
  const range = usageDateRange(value.startDay, value.endDay);
  return <section className="settings-card usage-panel" aria-busy={refreshing} aria-labelledby="usage-title">
    <header><h2 id="usage-title">Model usage</h2><p>Requests and provider-reported tokens for this agency, grouped by the person who made the request. {range} (UTC).</p></header>
    <div className="usage-toolbar"><div className="usage-periods" role="group" aria-label="Usage period">{periods.map(([id, title]) => <button key={id} type="button" aria-pressed={value.period === id} disabled={refreshing} onClick={() => { onPeriodChange(id); }}>{title}</button>)}</div><button type="button" className="settings-button quiet" disabled={refreshing} onClick={onRefresh}>{refreshing ? 'Refreshing…' : 'Refresh'}</button></div>
    {error ? <p role="alert" className="settings-error">{error}</p> : null}
    <Summary totals={value.totals} usage={value} />
    {value.users.every(row => row.requests === 0) ? <div className="settings-empty"><strong>No model usage yet</strong><p>Usage from chat, email drafts, marketing jobs and CRM AI appears here. Tracking starts from the release that introduced this report.</p></div> : <>
      <div className="usage-table-wrap">
        <table className="usage-table">
          <thead><tr><th scope="col">User</th><th scope="col">Requests</th><th scope="col">Input</th><th scope="col">Cached</th><th scope="col">Output</th><th scope="col">Total tokens</th></tr></thead>
          <tbody>{value.users.map(row => <tr key={row.userId}>
            <th scope="row"><span>{label(row)}</span>{subtitle(row) ? <small>{subtitle(row)}</small> : null}</th>
            <td>{row.requests.toLocaleString('en-IE')}</td>
            <td>{compactCount(row.inputTokens)}</td>
            <td>{compactCount(row.cacheReadTokens + row.cacheWriteTokens)}{cacheHitPercent(row) !== null ? <small>{cacheHitPercent(row)}% hit</small> : null}</td>
            <td>{compactCount(row.outputTokens)}</td>
            <td><strong>{compactCount(row.totalTokens)}</strong><small>{row.totalTokens.toLocaleString('en-IE')}</small></td>
          </tr>)}</tbody>
          <tfoot><tr><th scope="row">Agency total</th><td>{value.totals.requests.toLocaleString('en-IE')}</td><td>{compactCount(value.totals.inputTokens)}</td><td>{compactCount(value.totals.cacheReadTokens + value.totals.cacheWriteTokens)}</td><td>{compactCount(value.totals.outputTokens)}</td><td><strong>{compactCount(value.totals.totalTokens)}</strong></td></tr></tfoot>
        </table>
      </div>
      <details className="usage-daily"><summary>Daily totals</summary>{value.dailySeries.length === 0 ? <p>No daily activity in this period.</p> : <table className="usage-table"><thead><tr><th scope="col">Day (UTC)</th><th scope="col">Requests</th><th scope="col">Tokens</th></tr></thead><tbody>{value.dailySeries.map(day => <tr key={day.day}><th scope="row">{usageDateRange(day.day, day.day)}</th><td>{day.requests.toLocaleString('en-IE')}</td><td>{compactCount(day.totalTokens)}</td></tr>)}</tbody></table>}</details>
    </>}
    <p className="usage-note">Cache hits are billed input reads; reasoning tokens are a subset of output. Automated CRM work is shown as a separate Automation row. No prompts, messages or file contents are included.</p>
  </section>;
}
