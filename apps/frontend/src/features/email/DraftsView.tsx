import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { emailPreviewAttachmentUrl, type EmailDraft, type EmailDraftEdit, type EmailDraftList, type EmailDraftPreview } from '../../adapters/email-client.js';
import { localDateTimeInputValue } from '../../shared/date-time.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import type { EmailController } from './controller.js';
import { EmailPreviewBody } from './RichEmailBody.js';

interface DraftForm extends EmailDraftEdit { readonly html: string; readonly sendAt: string }
const formOf = (draft: EmailDraft): DraftForm => ({ account: draft.account, to: draft.to, cc: draft.cc, subject: draft.subject, text: draft.text, html: draft.html ?? '', sendAt: draft.sendAt ?? '', attachments: draft.attachments.map(file => file.id) });
const stateName = (state: EmailDraft['state']) => ({ draft: 'Not sent', scheduled: 'Scheduled', sending: 'Submitting — check mailbox', sent: 'Server receipt saved', uncertain: 'Outcome uncertain — check mailbox' })[state];

export function DraftsView(props: {
  readonly controller: EmailController;
  readonly workspaceId: string;
  readonly initial: EmailDraftList;
  readonly requestedDraft?: string;
  readonly transitioning?: boolean;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onBusyChange?: (busy: boolean) => void;
}) {
  const { controller, requestedDraft, transitioning = false, onDirtyChange, onBusyChange } = props;
  const [data, setData] = useState(props.initial);
  const [selected, setSelected] = useState<EmailDraft>();
  const [form, setForm] = useState<DraftForm>();
  const [preview, setPreview] = useState<EmailDraftPreview>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [format, setFormat] = useState<'text' | 'html'>('text');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmCopy, setConfirmCopy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [discardRequest, setDiscardRequest] = useState<{ readonly message: string; readonly action: () => void }>();
  const operationRef = useRef(false);
  const sendErrorRef = useRef<HTMLParagraphElement>(null);
  const draftButtons = useRef(new Map<string, HTMLButtonElement>());
  const dirty = useMemo(() => selected !== undefined && form !== undefined && JSON.stringify(form) !== JSON.stringify(formOf(selected)), [form, selected]);
  const locked = selected?.state !== 'draft';
  const unavailable = busy || transitioning;
  const adopt = (draft: EmailDraft) => {
    setSelected(draft); setForm(formOf(draft)); setFormat(draft.html ? 'html' : 'text'); setPreview(undefined); setAcknowledged(false); setSendError(''); setConfirmCopy(false); setConfirmDelete(false);
  };

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (dirty) event.preventDefault(); };
    window.addEventListener('beforeunload', guard);
    return () => { window.removeEventListener('beforeunload', guard); };
  }, [dirty]);

  useLayoutEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useLayoutEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  useEffect(() => {
    if (!sendError) return;
    requestAnimationFrame(() => {
      sendErrorRef.current?.scrollIntoView({ block: 'nearest' });
      sendErrorRef.current?.focus({ preventScroll: true });
    });
  }, [sendError]);

  useEffect(() => {
    if (!requestedDraft) return;
    const abort = new AbortController();
    queueMicrotask(() => { if (!abort.signal.aborted) setBusy(true); });
    Promise.all([controller.getDraft(requestedDraft, abort.signal), controller.listDrafts(abort.signal)]).then(([value, list]) => { if (!abort.signal.aborted) { adopt(value); setData(list); } })
      .catch((reason: unknown) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Draft could not load.'); })
      .finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => { abort.abort(); };
  }, [controller, requestedDraft]);

  const reload = async () => { const value = await props.controller.listDrafts(); setData(value); return value; };
  const run = async (operation: () => Promise<void>) => {
    if (operationRef.current) return;
    operationRef.current = true;
    setBusy(true); setError(''); setSendError(''); setNotice('');
    try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : 'Draft action failed.'); }
    finally { operationRef.current = false; setBusy(false); }
  };
  const open = async (id: string) => {
    if (dirty) {
      setDiscardRequest({
        message: 'Discard unsaved edits and open another draft?',
        action: () => { run(async () => { adopt(await props.controller.getDraft(id)); }).catch(() => undefined); },
      });
      return;
    }
    adopt(await props.controller.getDraft(id));
  };
  const save = async () => {
    if (!selected || !form) return undefined;
    const value = await props.controller.updateDraft(selected.id, selected.revision, form);
    adopt(value); await reload(); setNotice('Draft saved. No email was sent.'); return value;
  };
  const review = async () => {
    if (!selected || dirty) return;
    setSendError(''); setPreview(await props.controller.previewDraft(selected.id, selected.revision)); setAcknowledged(false);
  };
  const confirmSend = async () => {
    if (!selected || !preview || !acknowledged) return;
    try {
      const value = preview.draft.sendAt
        ? await props.controller.scheduleDraft(selected.id, preview.id, preview.draft.sendAt)
        : await props.controller.sendDraft(selected.id, preview.id);
      adopt(value);
    } catch (reason) {
      const failure = reason instanceof Error ? reason.message : 'The send request failed.';
      let latest: EmailDraft;
      try {
        latest = await props.controller.getDraft(selected.id);
      } catch {
        setPreview(undefined); setAcknowledged(false);
        setSendError(`${failure} The result could not be confirmed. Check the mailbox before trying again.`);
        return;
      }
      adopt(latest);
      if (latest.state === 'sent' && latest.receipt) {
        setNotice('The response was lost, but the server receipt confirms that the email was submitted.');
      } else if (latest.state === 'sent') {
        setSendError('The refreshed draft is marked as submitted, but no server receipt is available. Check the mailbox before taking any further action; do not resend.');
      } else if (latest.state === 'scheduled') {
        setNotice('The response was lost, but the refreshed draft confirms that the email is scheduled.');
      } else if (latest.state === 'uncertain' || latest.state === 'sending') {
        setSendError(`${latest.error || failure} Check the mailbox before taking any further action; do not resend.`);
      } else {
        setSendError(`${failure} The refreshed draft is still marked as unsent. Review it again before retrying.`);
      }
    }
    await reload().catch(() => { setError('The draft list could not refresh. Use Refresh drafts to see the latest list.'); });
  };
  const cancelPreview = async () => { await props.controller.dismissPreview(); setPreview(undefined); setAcknowledged(false); setNotice('Review cancelled. No email was sent.'); };
  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    if (!selected) return;
    const files = Array.from(event.target.files ?? []); event.target.value = '';
    let current = selected;
    for (const file of files) current = await props.controller.uploadAttachment(current.id, current.revision, file);
    adopt(current); await reload(); setNotice('Attachments added. Review before sending.');
  };
  const copy = async () => { if (selected) { adopt(await props.controller.copyDraft(selected.id, selected.revision)); await reload(); } };
  const remove = async () => { if (selected) { await props.controller.deleteDraft(selected.id, selected.revision); setSelected(undefined); setForm(undefined); await reload(); } };
  const backToDrafts = () => {
    const leave = () => {
      const lastSelected = selected?.id;
      setSelected(undefined); setForm(undefined); setPreview(undefined); setAcknowledged(false); setConfirmCopy(false); setConfirmDelete(false);
      if (lastSelected) requestAnimationFrame(() => { draftButtons.current.get(lastSelected)?.focus(); });
    };
    if (dirty) {
      setDiscardRequest({ message: 'Discard unsaved edits and return to drafts?', action: leave });
      return;
    }
    leave();
  };
  const attachmentCap = form ? data.attachmentLimits[form.account] ?? 20 * 1024 * 1024 : 20 * 1024 * 1024;

  return <div className={`email-drafts${selected ? ' has-open-draft' : ''}`}>
    <section className="email-draft-list"><header><h3>Local drafts · {data.drafts.length}</h3><GhostIconButton type="button" icon="refresh" label="Refresh drafts" disabled={unavailable} onClick={() => { run(async () => { await reload(); }).catch(() => undefined); }} /></header><p>Drafts stay on this device until you explicitly review and confirm sending.</p><ul className="email-rows">{data.drafts.map(draft => <li key={draft.id} className={selected?.id === draft.id ? 'selected' : ''}><button ref={node => { if (node) draftButtons.current.set(draft.id, node); else draftButtons.current.delete(draft.id); }} type="button" aria-current={selected?.id === draft.id ? 'true' : undefined} disabled={unavailable} onClick={() => { run(() => open(draft.id)).catch(() => undefined); }}><strong>{draft.subject || 'Untitled draft'}</strong><span>{draft.account || 'No account selected'} · {stateName(draft.state)}</span></button></li>)}</ul>{data.drafts.length === 0 ? <p className="email-list-empty" role="status">No local drafts yet. Choose Compose to start one.</p> : null}</section>
    <section className="email-draft-editor" aria-label="Draft editor">{error ? <p className="email-alert error" role="alert">{error}</p> : null}{notice ? <p className="email-alert" role="status">{notice}</p> : null}{data.scheduleError ? <p className="email-alert error" role="status">Scheduler: {data.scheduleError}</p> : null}
      {selected && form ? <><button type="button" className="email-draft-editor-back" data-office-native-back="" aria-label="Back to drafts" onClick={backToDrafts}>← Back to drafts</button>{dirty ? <p role="status">Unsaved edits</p> : selected.state !== 'draft' ? <p role="status">{stateName(selected.state)}</p> : null}{selected.reply ? <p className="email-alert">This draft replies in the original thread. Its sending account and subject remain fixed.</p> : null}{selected.error ? <p className="email-alert error" role="status">{selected.error}</p> : null}
        {selected.state === 'scheduled' ? <button type="button" disabled={unavailable} onClick={() => { run(async () => { adopt(await props.controller.cancelSchedule(selected.id, selected.revision)); await reload(); }).catch(() => undefined); }}>Cancel schedule and return to draft</button> : null}
        <div className="email-form"><label>Recipients To<input value={form.to} maxLength={4096} disabled={unavailable || locked} onChange={event => { setForm({ ...form, to: event.target.value }); setPreview(undefined); }} /></label><label>Subject<input value={form.subject} maxLength={500} disabled={unavailable || locked || Boolean(selected.reply)} onChange={event => { setForm({ ...form, subject: event.target.value }); setPreview(undefined); }} /></label>{format === 'html' ? <label>HTML body<textarea rows={10} value={form.html} disabled={unavailable || locked} onChange={event => { setForm({ ...form, html: event.target.value }); setPreview(undefined); }} /></label> : <label>Message<textarea rows={12} value={form.text} maxLength={102400} disabled={unavailable || locked} onChange={event => { setForm({ ...form, text: event.target.value, html: '' }); setPreview(undefined); }} /></label>}<details className="email-draft-extras"><summary>More options</summary><div><label>Copy Cc<input value={form.cc} maxLength={4096} disabled={unavailable || locked} onChange={event => { setForm({ ...form, cc: event.target.value }); setPreview(undefined); }} /></label><label>Schedule (optional, this device’s timezone)<input type="datetime-local" value={localDateTimeInputValue(form.sendAt)} disabled={unavailable || locked} onChange={event => { setForm({ ...form, sendAt: event.target.value ? new Date(event.target.value).toISOString() : '' }); setPreview(undefined); }} /></label><p>Keep DSH running. Missed schedules and uncertain sends are never retried automatically.</p><label>Body format<select value={format} disabled={unavailable || locked} onChange={event => { const next = event.target.value === 'html' ? 'html' : 'text'; setFormat(next); setPreview(undefined); }}>{<><option value="text">Plain text</option><option value="html">Formatted HTML</option></>}</select></label>{format === 'html' ? <label>Plain-text alternative<textarea rows={6} value={form.text} disabled={unavailable || locked} onChange={event => { setForm({ ...form, text: event.target.value }); setPreview(undefined); }} /></label> : null}</div></details></div>
        <ul className="email-files">{selected.attachments.filter(file => form.attachments.includes(file.id)).map(file => <li key={file.id}><span>{file.filename}</span>{!locked ? <GhostIconButton type="button" icon="remove" label={`Remove attachment ${file.filename}`} disabled={unavailable} onClick={() => { setForm({ ...form, attachments: form.attachments.filter(id => id !== file.id) }); setPreview(undefined); }} /> : null}</li>)}</ul>{!locked ? <label className="email-upload">Add attachments (save edits first; up to {Math.floor(attachmentCap / 1024 / 1024)} MiB)<input type="file" multiple disabled={unavailable || dirty} onChange={event => { run(() => upload(event)).catch(() => undefined); }} /></label> : null}
        {sendError ? <p ref={sendErrorRef} tabIndex={-1} className="email-alert error email-send-recovery" role="alert">{sendError}</p> : null}
        {!locked ? <div className="email-actions email-draft-primary-actions"><button type="button" disabled={unavailable || !dirty} onClick={() => { run(async () => { await save(); }).catch(() => undefined); }}>Save draft</button><button type="button" className="primary" disabled={unavailable || dirty || !selected.subject} onClick={() => { run(review).catch(() => undefined); }}>Review before sending</button></div> : null}
        {preview ? <section className="email-review" aria-label="Review before sending"><h3>Review before sending</h3><p>From: {preview.from.name ? `${preview.from.name} <${preview.from.address}>` : preview.from.address}</p><p>To: {preview.draft.to}</p>{preview.draft.cc ? <p>Cc: {preview.draft.cc}</p> : null}<p>Subject: {preview.draft.subject}</p>{preview.draft.sendAt ? <p>Scheduled for: {new Date(preview.draft.sendAt).toLocaleString('en-IE')}</p> : null}{preview.matching.blocked ? <p className="email-alert error" role="alert">A recipient is blocked. Sending is unavailable.</p> : null}<ul>{preview.matching.rows.map((row, index) => <li key={`${row.field}-${row.address}-${String(index)}`}>{row.field.toUpperCase()}: {row.address} · {row.blocked ? `Blocked: ${row.value}` : row.matched ? 'Matches trusted rule' : 'Needs confirmation'}</li>)}</ul><EmailPreviewBody body={preview.body} />{preview.attachments.length ? <ul className="email-files">{preview.attachments.map(file => <li key={file.id}><span>{file.filename} · {Math.ceil(file.size / 1024)} KiB</span><a href={emailPreviewAttachmentUrl(props.workspaceId, preview.id, file.id)} download={file.filename}>Download to check</a></li>)}</ul> : <p>No attachments.</p>}<p>Preview expires at {new Date(preview.expiresAt).toLocaleTimeString('en-IE')} and becomes invalid after any draft or account change.</p><label className="email-check"><input type="checkbox" checked={acknowledged} disabled={unavailable} onChange={event => { setAcknowledged(event.target.checked); }} />I checked the sender, recipients, content and attachments</label><div className="email-actions"><button type="button" disabled={unavailable} onClick={() => { run(cancelPreview).catch(() => undefined); }}>Cancel review</button><button type="button" className="primary" disabled={unavailable || !acknowledged || preview.matching.blocked} onClick={() => { run(confirmSend).catch(() => undefined); }}>{preview.draft.sendAt ? 'Confirm scheduled send' : 'Confirm send'}</button></div></section> : null}
        {selected.receipt ? <div className="email-alert success" role="status"><p>{selected.receipt.rejected.length ? 'Some addresses were rejected. This email will not retry.' : 'Server receipt saved. This draft cannot send again.'}</p><p>Accepted: {selected.receipt.accepted.join(', ') || 'none'}</p><p>Rejected: {selected.receipt.rejected.join(', ') || 'none'}</p><p>This confirms the server response, not inbox delivery.</p></div> : null}{selected.state === 'uncertain' || selected.state === 'sending' ? <p className="email-alert" role="status">{selected.error || 'No receipt yet. Check the mailbox before taking any further action; do not resend.'}</p> : null}
        <div className="email-actions"><button type="button" disabled={unavailable || dirty || selected.state === 'sending'} onClick={() => { setConfirmCopy(true); }}>Copy to new draft</button><button type="button" className="danger" disabled={unavailable || selected.state === 'sending'} onClick={() => { setConfirmDelete(true); }}>Delete local draft</button></div>
        <ConfirmDialog open={confirmCopy} title="Copy to new draft?" confirmLabel="Confirm copy" cancelLabel="Cancel" busy={unavailable} onClose={() => { setConfirmCopy(false); }} onConfirm={() => { run(copy).catch(() => undefined); }}><p>Copy content and attachments to a new unsent draft? Check the mailbox first if this draft may already have been submitted.</p></ConfirmDialog>
        <ConfirmDialog open={confirmDelete} title="Delete local draft?" confirmLabel="Confirm delete" cancelLabel="Cancel" destructive busy={unavailable} onClose={() => { setConfirmDelete(false); }} onConfirm={() => { run(remove).catch(() => undefined); }}><p>Delete this local draft and plugin-owned attachment copies? Provider messages and original files are unchanged.</p></ConfirmDialog>
      </> : <div className="email-empty"><h3>Select a draft</h3><p>Open a draft to edit, review and explicitly confirm delivery.</p></div>}
    </section>
    <ConfirmDialog open={discardRequest !== undefined} title="Discard unsaved edits?" confirmLabel="Discard edits" destructive busy={unavailable} onClose={() => { setDiscardRequest(undefined); }} onConfirm={() => { const action = discardRequest?.action; setDiscardRequest(undefined); action?.(); }}><p>{discardRequest?.message}</p></ConfirmDialog>
  </div>;
}
