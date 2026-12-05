import { useId, useRef, useState, type SubmitEvent } from 'react';
import type { PartyRecord, PeopleClient, PersonData } from '../../adapters/people-client.js';
import { errorMessage, idempotencyFor } from './model.js';

export function PortalEmailReview({ record, client, onSaved }: {
  readonly record: PartyRecord;
  readonly client: PeopleClient;
  readonly onSaved: (record: PartyRecord) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined);
  const labelId = useId();
  const emails = new Map((record.data as PersonData).emails.map(contact => [contact.value, contact.provenance]));
  if (emails.size === 0) return null;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = fields.get('email');
    const reason = fields.get('reason');
    const decision = fields.get('decision');
    if (typeof email !== 'string' || typeof reason !== 'string' || (decision !== 'confirmed' && decision !== 'disputed')) return;
    const input = { personId: record.id, expectedRevision: record.revision, email, decision, reason: reason.trim() } as const;
    pending.current = idempotencyFor(pending.current, input);
    setBusy(true);
    setFailure('');
    setNotice('');
    try {
      const saved = await client.reviewPortalEmail(input, pending.current.key);
      await onSaved(saved);
      pending.current = undefined;
      form.reset();
      setNotice(decision === 'confirmed' ? 'Email confirmed for portal access.' : 'Email disputed. Portal access for this address is suspended.');
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <details>
    <summary>Review email for portal access</summary>
    <form className="people-editor" onSubmit={event => { submit(event).catch(() => undefined); }}>
      <label><span id={`${labelId}-address`}>Email address</span><select name="email" aria-labelledby={`${labelId}-address`} required>
        <option value="">Choose an address on this person’s record</option>
        {[...emails].map(([email, review]) => <option key={email} value={email}>
          {email}{review?.source === 'staff_contact_review' ? ` · ${review.verificationStatus}` : ''}
        </option>)}
      </select></label>
      <label><span id={`${labelId}-decision`}>Decision</span><select name="decision" aria-labelledby={`${labelId}-decision`} required>
        <option value="">Choose a decision</option>
        <option value="confirmed">Confirm I checked this email belongs to this person</option>
        <option value="disputed">Mark this email as disputed</option>
      </select></label>
      <label>Reason<input name="reason" required minLength={10} maxLength={1_000} /></label>
      <button className="secondary" type="submit" disabled={busy}>{busy ? 'Recording…' : 'Record email review'}</button>
      {failure ? <p className="people-error" role="alert">{failure}</p> : null}
      {notice ? <p className="people-status" role="status">{notice}</p> : null}
    </form>
  </details>;
}
