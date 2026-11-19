import { useMemo, useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { createTodoClient, type TodoSource } from '../../adapters/todo-client.js';
import {
  createTodoCreateRecovery,
  TodoCreateRecoveryError,
  type TodoCreateIdentity,
  type TodoCreateInspection,
  type TodoCreatePayload,
  type TodoCreateReceipt,
} from '../../adapters/todo-create-recovery.js';
import { Dialog } from '../../shared/Dialog.js';

export interface TodoCaptureInput { readonly title: string; readonly source?: TodoSource }
type RecoveryView = { readonly inspection: TodoCreateInspection; readonly receipt?: TodoCreateReceipt; readonly storageError?: string };

const recoveryView = (recovery: ReturnType<typeof createTodoCreateRecovery>): RecoveryView => {
  try {
    const inspection = recovery.inspect();
    return { inspection, ...(inspection.state !== 'none' && inspection.receipt ? { receipt: inspection.receipt } : {}) };
  } catch (error) {
    return { inspection: { state: 'review', reason: 'invalid' }, storageError: error instanceof Error ? error.message : 'This tab cannot read the earlier request.' };
  }
};

export function TodoCaptureDialog({ input, identity, client, onClose, onReview, onSaved }: {
  readonly input: TodoCaptureInput;
  readonly identity: TodoCreateIdentity;
  readonly client: OfficeClient;
  readonly onClose: () => void;
  readonly onReview?: () => void;
  readonly onSaved: () => void;
}) {
  const todo = useMemo(() => createTodoClient(client), [client]);
  const { userId, organisationId, workspaceId } = identity;
  const recovery = useMemo(() => createTodoCreateRecovery({ userId, organisationId, workspaceId }), [userId, organisationId, workspaceId]);
  const initial = useMemo(() => recoveryView(recovery), [recovery]);
  const [view, setView] = useState(initial);
  const [title, setTitle] = useState(initial.receipt?.payload.title ?? input.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initial.storageError ?? '');
  const submitting = useRef(false);
  const uncertain = view.inspection.state !== 'none' || view.storageError !== undefined;
  const retryable = view.inspection.state === 'retryable' && view.receipt !== undefined && !view.storageError;
  const sources = view.receipt?.payload.sources ?? (input.source ? [input.source] : []);

  const refreshRecovery = (fallback?: string, allowSettled = false, staleReceipt?: TodoCreateReceipt) => {
    const next = recoveryView(recovery);
    const prior = staleReceipt ?? view.receipt;
    setView(next.inspection.state === 'none' && (uncertain || prior) && !allowSettled
      ? { inspection: { state: 'review', reason: 'invalid' }, ...(prior ? { receipt: prior } : {}) }
      : next);
    if (next.receipt) setTitle(next.receipt.payload.title);
    if (next.storageError) setError(next.storageError);
    else if (fallback) setError(fallback);
  };
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !title.trim() || uncertain && !retryable) return;
    submitting.current = true; setBusy(true); setError('');
    let receipt: TodoCreateReceipt | undefined;
    let definitiveCleared = false;
    try {
      const payload: TodoCreatePayload = view.receipt?.payload ?? { title: title.trim(), ...(input.source ? { sources: [input.source] } : {}) };
      receipt = recovery.reserve(payload, view.receipt?.requestId ?? null);
      receipt = recovery.beginAttempt(receipt.requestId);
      setView({ inspection: { state: 'retryable', receipt }, receipt }); setTitle(receipt.payload.title);
      await todo.create(receipt.payload.title, receipt.payload.sources, receipt.requestId);
      recovery.confirm(receipt.requestId);
      onSaved();
    } catch (reason) {
      if (receipt && reason instanceof OfficeRequestError && reason.code === 'todo_retry_expired') {
        try { recovery.markExpired(receipt.requestId); } catch { /* The refresh below preserves the safer blocked state. */ }
      } else if (receipt && reason instanceof OfficeRequestError && reason.status >= 400 && reason.status < 500
        && reason.status !== 408 && reason.status !== 429 && reason.code !== 'todo_uncertain'
        && reason.code !== 'organisation_changed' && reason.code !== 'request_conflict') {
        todo.discardUncertainCreate(receipt.payload.title, receipt.payload.sources, receipt.requestId);
        try { if (receipt.leaseId) { recovery.failDefinitive(receipt.requestId, receipt.leaseId); definitiveCleared = true; } } catch { /* A retained receipt remains safe to review. */ }
      }
      refreshRecovery(reason instanceof Error ? reason.message : 'Could not add this to To-Do.', definitiveCleared, receipt);
    } finally { submitting.current = false; setBusy(false); }
  };
  const discard = () => {
    if (busy) return;
    try {
      const receipt = view.receipt;
      if (receipt && !todo.discardUncertainCreate(receipt.payload.title, receipt.payload.sources, receipt.requestId)) {
        setError('The previous attempt is still being sent. Wait before discarding it.'); return;
      }
      if (!recovery.discard(receipt?.requestId)) {
        const current = recovery.inspect();
        if (current.state !== 'none') { refreshRecovery('The previous attempt is still active in another view.'); return; }
      }
      setView({ inspection: { state: 'none' } }); setTitle(input.title); setError('');
    } catch (reason) {
      setError(reason instanceof TodoCreateRecoveryError ? reason.message : 'The previous attempt could not be cleared.');
    }
  };
  const reviewMessage = view.inspection.state === 'review' && view.inspection.reason === 'expired'
    ? 'This request is too old to retry safely. Check To-Do, then explicitly discard it before starting another.'
    : view.inspection.state === 'review'
      ? 'This earlier request cannot be retried safely. Check To-Do, then explicitly discard it before starting another.'
      : 'This to-do may already have been saved. Check To-Do before retrying or discarding the exact request.';

  return <Dialog open title="Add to To-Do" presentation={input.source?.type === 'calendar' ? 'confirmation' : 'editor'} busy={busy} onClose={uncertain ? (onReview ?? onClose) : onClose}>
    <form onSubmit={event => { submit(event).catch(() => undefined); }}>
      <label>To-do<input required disabled={busy || uncertain} maxLength={200} value={title} onChange={event => { setTitle(event.currentTarget.value); }} /></label>
      {sources.length ? <p>Linked to the selected {sources[0]?.type.replaceAll('_', ' ')}.</p> : null}
      {error ? <p className="error-panel" role="alert">{error}</p> : null}
      {uncertain ? <p role="status">{reviewMessage} <button type="button" disabled={busy || view.storageError !== undefined} onClick={discard}>Discard unconfirmed attempt</button></p> : null}
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={uncertain ? (onReview ?? onClose) : onClose}>{uncertain ? 'Review To-Do' : 'Cancel'}</button><button type="submit" disabled={busy || uncertain && !retryable || !title.trim()}>{busy ? 'Adding…' : retryable ? 'Retry same to-do' : 'Add to To-Do'}</button></div>
    </form>
  </Dialog>;
}
