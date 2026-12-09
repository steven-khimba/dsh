import { useEffect, useMemo, useRef, useState } from 'react';
import { OfficeRequestError, type OfficeClient } from '../../adapters/office-client.js';
import { createValuationLearningClient, type ValuationPolicyChange } from '../../adapters/valuation-learning-client.js';
import { formatDisplayDateTime } from '../../shared/date-time.js';
import { errorMessage } from '../../shared/Status.js';

const labels = { pending: 'Pending proposal', trial: 'Trial', active: 'Active' } as const;
const notices = {
  start_trial: 'Valuation trial started.', activate_rule: 'Valuation rule activated.', disable_rule: 'Valuation rule disabled.',
  pause: 'Valuation learning paused.', resume: 'Valuation learning resumed.', rollback: 'Valuation policy restored.', erase: 'Valuation learning erased.',
} as const;
type Confirmation = readonly [title: string, body: string, action: string];

export function ValuationLearningReview({ client, confirm }: {
  readonly client: OfficeClient;
  readonly confirm: (...message: Confirmation) => Promise<boolean>;
}) {
  const valuation = useMemo(() => createValuationLearningClient(client), [client]);
  const [review, setReview] = useState<Awaited<ReturnType<typeof valuation.load>>>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ readonly text: string; readonly error?: boolean }>();
  const [selectedVersion, setSelectedVersion] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => { request.current?.abort(); }, []);

  const refresh = (change?: ValuationPolicyChange, confirmation?: Confirmation) => {
    if (request.current || (change && !review)) return;
    const pending = new AbortController();
    const { signal } = pending;
    request.current = pending;
    setBusy(true);
    setMessage(undefined);
    (async () => {
      let result: typeof message;
      try {
        if (change && review) {
          if (confirmation && (!await confirm(...confirmation) || signal.aborted)) return;
          try {
            await valuation.change(change, review.revision, signal);
            if (change.action === 'rollback' || change.action === 'erase') setSelectedVersion('');
            result = { text: notices[change.action] };
          } catch (error) {
            if (!(error instanceof OfficeRequestError) || error.status !== 409 || error.code === 'organisation_changed') throw error;
            result = { text: `${error.message} Review the latest rules before trying again.`, error: true };
          }
        }
        const current = await valuation.load(signal);
        if (!signal.aborted) {
          setReview(current);
          setMessage(result);
        }
      } catch (error) {
        if (!signal.aborted) {
          setReview(undefined);
          setMessage({ text: errorMessage(error), error: true });
        }
      } finally {
        if (request.current === pending) request.current = null;
        if (!signal.aborted) setBusy(false);
      }
    })().catch(() => undefined);
  };

  const version = review?.history.find(item => String(item.version) === selectedVersion)?.version;

  return <details className="settings-card settings-details settings-valuation-review" onToggle={event => { if (event.target === event.currentTarget && event.currentTarget.open) refresh(); }}>
    <summary>Valuation rules</summary>
    <p>A trial needs five positive reports before activation. Check the evidence behind the submitted reviews.</p>
    <div aria-busy={busy}>
      {message ? <p role={message.error ? 'alert' : 'status'} className={message.error ? 'settings-error' : undefined}>{message.text}</p> : null}
      {!review && busy ? <p role="status">Loading valuation rules…</p> : null}
      {!review && message?.error ? <button type="button" className="settings-button quiet" disabled={busy} onClick={() => { refresh(); }}>Try again</button> : null}
      {review ? <>
        <div className="settings-row">
          <p>{review.learningEnabled ? 'Valuation learning is on.' : 'Valuation learning is paused.'}</p>
          {review.learningEnabled
            ? <button type="button" className="settings-button quiet" disabled={busy} onClick={() => { refresh({ action: 'pause' }, ['Pause valuation learning?', 'The agency will stop applying shared valuation rules and trials until learning resumes.', 'Pause learning']); }}>Pause learning</button>
            : <button type="button" className="settings-button quiet" disabled={busy} onClick={() => { refresh({ action: 'resume' }, ['Resume valuation learning?', 'Shared rules and trials will apply to new valuation work again.', 'Resume learning']); }}>Resume learning</button>}
        </div>
        {review.rules.length === 0 ? <p>No rules to review.</p> : <ul className="settings-member-list">
          {review.rules.map(rule => <li key={rule.id}>
            <span><strong>{rule.instruction}</strong><small>{labels[rule.status]} · {rule.category} · {rule.propertyType} · {rule.section}</small>
              {rule.status === 'trial' ? <small>Submitted, unverified reviews · {rule.positiveReports} positive · {rule.adverseReports} adverse</small> : null}
            </span>
            <div className="settings-actions">
              {rule.status === 'pending' ? <button type="button" className="settings-button quiet" disabled={busy || !review.learningEnabled} onClick={() => { refresh({ action: 'start_trial', ruleId: rule.id }); }}>Start trial</button> : null}
              {rule.status === 'trial' ? <button type="button" className="settings-button" disabled={busy || !review.learningEnabled || rule.positiveReports < 5} onClick={() => { refresh({ action: 'activate_rule', ruleId: rule.id }, [
                'Activate this valuation rule?',
                `Confirm that you checked the supporting reviews and want to apply this rule across the agency. “${rule.instruction}”`,
                'Confirm activation',
              ]); }}>Activate rule</button> : null}
              <button type="button" className="settings-button text danger-text" disabled={busy} onClick={() => { refresh({ action: 'disable_rule', ruleId: rule.id }); }}>{rule.status === 'pending' ? 'Dismiss proposal' : 'Disable rule'}</button>
            </div>
          </li>)}
        </ul>}
        <details className="settings-details settings-separated">
          <summary>Policy history and erasure</summary>
          <div className="settings-row">
            <label className="settings-select">Policy version<select value={version ?? ''} disabled={busy || review.history.length === 0} onChange={event => { setSelectedVersion(event.target.value); }}>
              <option value="">Choose a version</option>
              {review.history.map(item => <option key={item.version} value={item.version}>Version {item.version} · {formatDisplayDateTime(new Date(item.createdAt * 1000))}</option>)}
            </select></label>
            <button type="button" className="settings-button quiet" disabled={busy || version === undefined} onClick={() => {
              if (version !== undefined) refresh({ action: 'rollback', version }, [`Restore valuation policy version ${String(version)}?`, 'The agency will use the shared rules and pause setting saved in this version.', 'Restore version']);
            }}>Restore version</button>
          </div>
          <div className="settings-actions">
            <button type="button" className="settings-button danger" disabled={busy} onClick={() => { refresh({ action: 'erase' }, ['Erase valuation learning?', 'This permanently removes the agency’s valuation rules, proposals, reviews and policy history.', 'Erase valuation learning']); }}>Erase valuation learning</button>
          </div>
        </details>
      </> : null}
    </div>
  </details>;
}
