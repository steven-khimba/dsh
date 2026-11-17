import { useEffect, useMemo, useState } from 'react';
import {
  createSharedMailboxClient,
  type AgencyEmailAddress,
  type SharedMailboxClient,
  type SharedMailboxDetail,
  type SharedMailboxPage,
} from '../../adapters/agency-email-client.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { PageHeader } from '../../shared/PageHeader.js';
import type { FeatureProps } from '../../contracts/application.js';
type TodoCaptureInput = Parameters<NonNullable<FeatureProps['onAddTodo']>>[0];

const displayDate = (value: string) => Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString('en-IE')
  : '';

export function SharedMailboxView({ organisationId, mailbox, onAddTodo, requestedMessageId, requestedMessageKey, createClient = createSharedMailboxClient }: {
  readonly organisationId: string;
  readonly mailbox: AgencyEmailAddress;
  readonly createClient?: (organisationId: string) => SharedMailboxClient;
  readonly onAddTodo?: (input: TodoCaptureInput) => void;
  readonly requestedMessageId?: string;
  readonly requestedMessageKey?: string;
}) {
  const client = useMemo(() => createClient(organisationId), [createClient, organisationId]);
  const [page, setPage] = useState<SharedMailboxPage>();
  const [cursor, setCursor] = useState<string>();
  const [previous, setPrevious] = useState<readonly (string | undefined)[]>([]);
  const [selected, setSelected] = useState<string>();
  const [detail, setDetail] = useState<SharedMailboxDetail>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!requestedMessageId) return undefined;
    let active = true;
    queueMicrotask(() => { if (active) { setSelected(requestedMessageId); setDetail(undefined); setError(''); } });
    return () => { active = false; };
  }, [requestedMessageId, requestedMessageKey]);

  useEffect(() => {
    const abort = new AbortController();
    client.list(mailbox.id, cursor, abort.signal).then(value => {
      if (!abort.signal.aborted) setPage(value);
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Messages could not be loaded.');
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => { abort.abort(); };
  }, [client, cursor, mailbox.id, reload]);

  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    client.read(mailbox.id, selected, abort.signal).then(value => {
      if (!abort.signal.aborted) setDetail(value);
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'The message could not be loaded.');
    });
    return () => { abort.abort(); };
  }, [client, mailbox.id, selected]);

  const openNext = () => {
    if (!page?.nextCursor) return;
    setLoading(true); setError(''); setPrevious(values => [...values, cursor]); setCursor(page.nextCursor); setSelected(undefined); setDetail(undefined);
  };
  const openPrevious = () => {
    if (previous.length === 0) return;
    setLoading(true); setError(''); setCursor(previous.at(-1)); setPrevious(values => values.slice(0, -1)); setSelected(undefined); setDetail(undefined);
  };

  return <section className="email-page" aria-labelledby="email-title" aria-busy={loading}>
    <PageHeader id="email-title" title={mailbox.label} description={mailbox.address}
      actions={<GhostIconButton icon="refresh" label="Refresh messages" disabled={loading} onClick={() => { setLoading(true); setError(''); setReload(value => value + 1); }} />} />
    <div className={`email-workbench email-shared-workbench${selected ? ' has-open-message' : ''}`}>
      <div className="email-mailbox-toolbar" aria-label="Mailbox information">
        <strong>Microsoft 365 shared inbox</strong><span>Read only</span>
      </div>
      <section className="email-list" aria-label={`${mailbox.label} messages`}>
        {error && !selected ? <p className="email-alert error" role="alert">{error}</p> : null}
        {loading ? <p role="status">Loading messages…</p> : null}
        {!loading && !error && page?.messages.length === 0 ? <div className="email-empty"><p>No messages in this inbox.</p></div> : null}
        <ul className="email-rows">{page?.messages.map(message => <li key={message.id} className={[selected === message.id ? 'selected' : '', message.unread ? 'is-unread' : ''].filter(Boolean).join(' ')}>
          <button type="button" aria-current={selected === message.id ? 'true' : undefined} onClick={() => { setSelected(message.id); setDetail(undefined); setError(''); }}>
            <strong>{message.unread ? <span className="email-unread" aria-label="Unread">●</span> : null}{message.subject || '(No subject)'}</strong>
            <span>{message.from}</span><span>{message.snippet}</span><time>{displayDate(message.date)}</time>
          </button>
        </li>)}</ul>
        <footer className="email-pager"><GhostIconButton type="button" icon="left" label="Previous mailbox page" disabled={previous.length === 0 || loading} onClick={openPrevious} /><span>Page {previous.length + 1}</span><GhostIconButton type="button" icon="right" label="Next mailbox page" disabled={!page?.nextCursor || loading} onClick={openNext} /></footer>
      </section>
      <section className="email-reader" aria-label="Message detail">
        {detail && selected ? <div className="email-reader-toolbar email-reader-toolbar--readonly">
          <button type="button" className="email-reader-back" data-office-native-back="" aria-label="Back to messages" onClick={() => { setSelected(undefined); setDetail(undefined); setError(''); }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
            <span>Email</span>
          </button>
          {onAddTodo ? <GhostIconButton icon="add" label="Add to To-Do" onClick={() => { onAddTodo({ title: `Follow up: ${detail.subject || 'Email'}`, source: { type: 'email', id: selected, parentId: `shared:${mailbox.id}` } }); }} /> : null}<span>Read only</span>
        </div> : <button type="button" className="email-reader-back" data-office-native-back={selected ? '' : undefined} onClick={() => { setSelected(undefined); setDetail(undefined); setError(''); }}>← Back to messages</button>}
        {error && selected ? <p className="email-alert error" role="alert">{error}</p> : null}
        {detail && selected ? <article><header><h3>{detail.subject || '(No subject)'}</h3><div className="email-message-meta"><p title={detail.from}><strong>From</strong> {detail.from}</p><time dateTime={detail.date}>{displayDate(detail.date)}</time></div></header><pre className="email-body">{detail.text || detail.snippet || '(Empty message)'}</pre></article>
          : selected && !error ? <p role="status">Loading message…</p>
            : <div className="email-empty"><h3>Select a message</h3><p>Open a message to read it.</p></div>}
      </section>
    </div>
  </section>;
}
