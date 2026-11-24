import { createTodoCreateRecovery, type TodoCreateReceipt } from '../../../../apps/frontend/src/adapters/todo-create-recovery.js';
import type { TodoSource } from '../../../../apps/frontend/src/adapters/todo-client.js';
import type { SnapshotStore } from './launch-intent.js';
import { latestTodoPrepareAction } from './todo-prepare-action.js';
import { todoMessageExcerpt, todoMessagePage, type TodoMessageChoice } from './todo-message-capture.js';
import type { AccountPanelSharedState } from './account-panel.js';
import type { ClientContext, OfficeContext, ReactModule } from './index.js';
import { liveVoiceTodoDraft } from '../live-voice-workflows.js';

interface TodoComponentsRuntime {
  React: ReactModule;
  contextStore: SnapshotStore<OfficeContext | null>;
  bridgeRequestId: RegExp;
  todoInvalidationListeners: Set<() => void>;
  shared: AccountPanelSharedState;
  TodoIcon: (props: Record<string, unknown>) => unknown;
  openAccountDestination(
    ctx: ClientContext,
    section: string,
    destination: string,
    signal: AbortSignal,
  ): Promise<string>;
}

export function createTodoComponents(runtime: TodoComponentsRuntime) {
  const {
    React, contextStore, bridgeRequestId, todoInvalidationListeners, shared,
    TodoIcon, openAccountDestination,
  } = runtime;
  const h = React.createElement;
  const todoCaptureScope = (owner: OfficeContext | null): string => JSON.stringify([
    owner?.userId ?? null,
    owner?.organisationId ?? null,
    owner?.workspaceId ?? null,
  ]);

  const GlobalTodoCapture = () => {
    const [open, setOpen] = React.useState(false);
    const [title, setTitle] = React.useState('');
    const [sources, setSources] = React.useState<readonly TodoSource[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [uncertain, setUncertain] = React.useState(false);
    const [replacementWaiting, setReplacementWaiting] = React.useState(false);
    const dialog = React.useRef<HTMLDialogElement | null>(null);
    const submitting = React.useRef(false);
    const uncertainRequest = React.useRef(false);
    const requestId = React.useRef<string>(crypto.randomUUID());
    const firstSentAt = React.useRef<number | undefined>(undefined);
    const scope = React.useRef(todoCaptureScope(contextStore.getSnapshot()));
    const recovery = React.useRef<ReturnType<typeof createTodoCreateRecovery> | undefined>(undefined);
    const request = React.useRef<AbortController | undefined>(undefined);
    const generation = React.useRef(0);
    // Keep the whole draft together when reopening the same message after an
    // uncertain response. A new capture must never inherit only its title.
    const draft = React.useRef<{ title: string; sources?: readonly TodoSource[] }>({ title: '' });
    // null means a new plain capture; undefined means no replacement queued.
    const replacement = React.useRef<{ title: string; sources: readonly TodoSource[] } | null | undefined>(undefined);
    const synchroniseRecovery = (fallback = '') => {
      if (!recovery.current) return;
      try {
        const current = recovery.current.inspect();
        if (current.state !== 'none' && current.receipt) {
          requestId.current = current.receipt.requestId; firstSentAt.current = current.receipt.firstSentAt;
          draft.current = current.receipt.payload; uncertainRequest.current = true;
          setTitle(draft.current.title); setSources(draft.current.sources ?? []); setUncertain(true);
        } else if (current.state === 'review') {
          requestId.current = ''; uncertainRequest.current = true; setUncertain(true);
        } else if (uncertainRequest.current) {
          // Another surface settled or discarded the receipt. Keep this
          // stale draft blocked until the user explicitly acknowledges it.
          requestId.current = ''; firstSentAt.current = undefined; setUncertain(true);
        }
        if (fallback) setError(fallback);
      } catch (reason) {
        requestId.current = ''; uncertainRequest.current = true; setUncertain(true);
        setError(reason instanceof Error ? reason.message : fallback || 'This tab cannot read the earlier to-do request.');
      }
    };
    React.useEffect(() => {
      const onContext = () => {
        const owner = contextStore.getSnapshot();
        const next = todoCaptureScope(owner);
        if (next === scope.current && recovery.current !== undefined) return;
        scope.current = next; generation.current += 1; request.current?.abort(); request.current = undefined;
        submitting.current = false; requestId.current = crypto.randomUUID(); firstSentAt.current = undefined; draft.current = { title: '' };
        uncertainRequest.current = false; replacement.current = undefined;
        recovery.current = owner?.userId && owner.organisationId && owner.workspaceId
          ? createTodoCreateRecovery({ userId: owner.userId, organisationId: owner.organisationId, workspaceId: owner.workspaceId }) : undefined;
        let recoveryError = '';
        if (recovery.current) {
          try {
            const existing = recovery.current.inspect();
            if (existing.state !== 'none' && existing.receipt) {
              requestId.current = existing.receipt.requestId; firstSentAt.current = existing.receipt.firstSentAt;
              draft.current = existing.receipt.payload; uncertainRequest.current = true;
            } else if (existing.state === 'review') { requestId.current = ''; uncertainRequest.current = true; }
          } catch (reason) {
            requestId.current = ''; uncertainRequest.current = true;
            recoveryError = reason instanceof Error ? reason.message : 'This tab cannot read the earlier to-do request.';
          }
        }
        setOpen(false); setBusy(false); setTitle(draft.current.title); setSources(draft.current.sources ?? []); setError(recoveryError); setUncertain(uncertainRequest.current); setReplacementWaiting(false);
      };
      const unsubscribe = contextStore.subscribe(onContext);
      onContext();
      return () => { unsubscribe(); generation.current += 1; request.current?.abort(); };
    }, []);
    React.useEffect(() => {
      const openCapture = (
        incoming: { title: string; sources: readonly TodoSource[] } | null,
        matches: (current: typeof draft.current) => boolean,
      ) => {
        if (submitting.current) return;
        synchroniseRecovery();
        const sameSource = matches(draft.current);
        if (uncertainRequest.current) {
          replacement.current = sameSource ? undefined : incoming;
          setReplacementWaiting(!sameSource);
        } else if (incoming === null || !sameSource) {
          draft.current = incoming ?? { title: '' };
          requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
        }
        setTitle(draft.current.title); setSources(draft.current.sources ?? []);
        setError(''); setOpen(true);
      };
      const show = (event: Event) => {
        const value = (event as CustomEvent<unknown>).detail;
        if (value && typeof value === 'object') {
          const input = value as { title?: unknown; source?: { type?: unknown; id?: unknown; parentId?: unknown } };
          if (typeof input.title !== 'string' || input.source?.type !== 'message' || typeof input.source.id !== 'string' || typeof input.source.parentId !== 'string') return;
          const sources = [{ type: 'message' as const, id: input.source.id, parentId: input.source.parentId }];
          openCapture({ title: input.title, sources }, current => JSON.stringify(current.sources ?? []) === JSON.stringify(sources));
        } else {
          openCapture(null, current => current.sources === undefined);
        }
      };
      const reviewVoiceTodo = (event: Event) => {
        if (!contextStore.getSnapshot()?.capabilities?.liveVoice) return;
        const value = (event as CustomEvent<unknown>).detail;
        const title = typeof value === 'object' && value !== null && 'title' in value ? liveVoiceTodoDraft(value.title) : undefined;
        if (title) openCapture({ title, sources: [] }, current => !current.sources?.length && current.title === title);
      };
      window.addEventListener('dsh-office:open-todo-capture', show);
      window.addEventListener('dsh-office:review-voice-todo', reviewVoiceTodo);
      return () => {
        window.removeEventListener('dsh-office:open-todo-capture', show);
        window.removeEventListener('dsh-office:review-voice-todo', reviewVoiceTodo);
      };
    }, []);
    React.useEffect(() => {
      const node = dialog.current;
      if (open && node && !node.open) node.showModal();
      else if (!open && node?.open) node.close();
    }, [open]);
    const submit = (event: Event) => {
      event.preventDefault();
      const current = contextStore.getSnapshot();
      const value = title.trim();
      if (submitting.current || !value) return;
      if (uncertainRequest.current && !bridgeRequestId.test(requestId.current)) {
        setError('This earlier request changed in another view. Review To-Do, then explicitly discard this local attempt before sending another.'); return;
      }
      if (!current?.userId || !current.organisationId || !current.workspaceId || scope.current !== todoCaptureScope(current) || !recovery.current) { setError('Choose an organisation before adding a to-do.'); return; }
      let receipt: TodoCreateReceipt;
      try {
        const payload = uncertainRequest.current ? draft.current : { title: value, ...(sources.length ? { sources } : {}) };
        receipt = recovery.current.reserve(payload, uncertainRequest.current ? requestId.current : null);
        receipt = recovery.current.beginAttempt(receipt.requestId);
        requestId.current = receipt.requestId; firstSentAt.current = receipt.firstSentAt; draft.current = receipt.payload;
        setTitle(receipt.payload.title); setSources(receipt.payload.sources ?? []);
      } catch (reason) {
        uncertainRequest.current = true; setUncertain(true);
        synchroniseRecovery(reason instanceof Error ? reason.message : 'The earlier to-do request must be reviewed first.');
        return;
      }
      const operation = generation.current;
      const controller = new AbortController(); request.current = controller;
      submitting.current = true;
      setBusy(true); setError('');
      let definitiveFailure = false;
      fetch('/office-todo/tasks', {
        method: 'POST', credentials: 'same-origin', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        headers: { 'content-type': 'application/json', 'x-office-organisation': current.organisationId, 'idempotency-key': requestId.current },
        body: JSON.stringify(receipt.payload),
      }).then(async response => {
        if (generation.current !== operation) return;
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
          if (generation.current !== operation) return;
          const code = body?.error?.code;
          if (code === 'request_expired' || code === 'request_receipt_invalid') recovery.current?.markExpired(receipt.requestId);
          definitiveFailure = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)
            && code !== 'request_conflict' && code !== 'request_expired' && code !== 'request_receipt_invalid';
          if (definitiveFailure && receipt.leaseId) recovery.current?.failDefinitive(receipt.requestId, receipt.leaseId);
          throw new Error(body?.error?.message ?? 'Could not add this to-do.');
        }
        recovery.current?.confirm(receipt.requestId);
        uncertainRequest.current = false; replacement.current = undefined; setUncertain(false); setReplacementWaiting(false);
        draft.current = { title: '' }; setTitle(''); setSources([]); setOpen(false); requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
        for (const listener of todoInvalidationListeners) listener();
      }).catch((reason: unknown) => {
        if (generation.current !== operation) return;
        if (!definitiveFailure || uncertainRequest.current) { uncertainRequest.current = true; setUncertain(true); }
        else firstSentAt.current = undefined;
        setError(reason instanceof DOMException && reason.name === 'TimeoutError'
          ? 'The request could not be confirmed. You can retry it or check To-Do first.'
          : reason instanceof Error ? reason.message : 'Could not add this to-do.');
      })
        .finally(() => { if (generation.current === operation) { request.current = undefined; submitting.current = false; setBusy(false); } });
    };
    const discardPending = () => {
      if (submitting.current || !uncertainRequest.current) return;
      try {
        if (!recovery.current?.discard(bridgeRequestId.test(requestId.current) ? requestId.current : undefined)) {
          const current = recovery.current?.inspect();
          if (current?.state !== 'none') {
            synchroniseRecovery('The pending request is still active in another view. Wait, then review To-Do before discarding it.'); return;
          }
        }
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'The pending request could not be cleared.'); return;
      }
      const next = replacement.current === undefined ? draft.current : replacement.current ?? { title: '' };
      draft.current = next; replacement.current = undefined; uncertainRequest.current = false;
      requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
      setTitle(next.title); setSources(next.sources ?? []); setUncertain(false); setReplacementWaiting(false); setError('');
    };
    return h('dialog', { ref: dialog, className: 'dsh-todo-global', 'aria-labelledby': 'dsh-todo-global-title', onCancel: (event: Event) => { event.preventDefault(); if (!busy) setOpen(false); } },
      h('h2', { id: 'dsh-todo-global-title' }, 'Add to To-Do'),
      h('form', { onSubmit: submit }, h('label', null, 'To-do', h('input', { required: true, disabled: busy || uncertain, maxLength: 200, value: title, onChange: (event: Event) => { if (submitting.current || uncertainRequest.current) return; const value = (event.target as HTMLInputElement).value; requestId.current = crypto.randomUUID(); firstSentAt.current = undefined; draft.current = { ...draft.current, title: value }; setTitle(value); } })),
        sources.length ? h('p', null, sources.length === 1 && sources[0]?.type === 'message' ? 'Linked to the selected conversation message.' : `Linked to ${String(sources.length)} selected ${sources.length === 1 ? 'item' : 'items'}.`) : null,
        error ? h('p', { role: 'alert' }, error) : null,
        uncertain ? h('p', { role: 'status' }, replacementWaiting ? 'Your earlier request may already have been saved. Check To-Do before discarding it to start another.' : 'This request may already have been saved. Check To-Do before discarding it or starting another.') : null,
        uncertain ? h('button', { type: 'button', disabled: busy, onClick: discardPending }, 'Discard pending request') : null,
        h('div', { className: 'dsh-todo-global__actions' }, h('button', { type: 'button', disabled: busy, onClick: () => { setOpen(false); } }, 'Cancel'), h('button', { type: 'submit', disabled: busy || !title.trim() || uncertain && !bridgeRequestId.test(requestId.current) }, busy ? 'Adding…' : uncertain ? 'Retry same to-do' : 'Add to-do'))));
  };
  const ConversationValuationEnquiry = (ctx: ClientContext) => (props: Record<string, unknown>) => {
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
    const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
    const sessions = React.useSyncExternalStore(ctx.sessions.list.subscribe, ctx.sessions.list.getSnapshot, ctx.sessions.list.getSnapshot);
    const session = sessions.byId[sessionId];
    const [availableFor, setAvailableFor] = React.useState<string | undefined>(undefined);
    const [error, setError] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const fullCrm = context?.crmScope === 'full';
    const workspaceId = context?.workspaceId;
    const availabilityKey = workspaceId && sessionId ? `${workspaceId}:${sessionId}` : '';
    React.useEffect(() => {
      if (!fullCrm || !availabilityKey) return;
      const controller = new AbortController();
      void fetch(`/sessions/${encodeURIComponent(sessionId)}/valuation-enquiry`, { signal: controller.signal })
        .then(async response => {
          const result = response.ok ? await response.json() as { available?: unknown } : null;
          if (!controller.signal.aborted) setAvailableFor(result?.available === true ? availabilityKey : undefined);
        })
        .catch(() => { if (!controller.signal.aborted) setAvailableFor(undefined); });
      return () => controller.abort();
    }, [availabilityKey, fullCrm, sessionId, session?.blank, session?.displayTitle]);
    if (!fullCrm || !availabilityKey || availableFor !== availabilityKey) return null;
    const openForm = async () => {
      if (!workspaceId || saving) return;
      setSaving(true);
      setError('');
      const signal = ctx.layout.beginNavigation();
      try {
        const result = await fetch(`/sessions/${encodeURIComponent(sessionId)}/valuation-enquiry`, {
          method: 'POST', signal, headers: { 'x-office-workspace-id': workspaceId },
        });
        if (!result.ok) throw new Error('The valuation handoff could not be prepared.');
        const { token } = await result.json() as { token?: unknown };
        if (typeof token !== 'string' || !bridgeRequestId.test(token)) throw new Error('Invalid valuation handoff.');
        await openAccountDestination(ctx, 'properties', `#properties/prospects/new/${token}`, signal);
      } catch {
        if (!signal.aborted) setError('Could not open the valuation enquiry form.');
      } finally {
        setSaving(false);
      }
    };
    return h('span', null,
      h('button', { type: 'button', disabled: saving, onClick: () => { openForm().catch(() => undefined); } },
        saving ? 'Opening enquiry…' : 'Save as valuation enquiry'),
      error ? h('span', { role: 'alert' }, error) : null);
  };
  const ConversationTodoCapture = () => (props: Record<string, unknown>) => {
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
    const [picker, setPicker] = React.useState<{ sessionId: string; messages: readonly TodoMessageChoice[]; before?: number; previous: readonly (number | undefined)[]; nextBefore: number | null } | undefined>(undefined);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState('');
    const generation = React.useRef(0);
    const pending = React.useRef(false);
    const request = React.useRef<AbortController | undefined>(undefined);
    const dialog = React.useRef<HTMLDialogElement | null>(null);
    const close = () => {
      generation.current += 1;
      request.current?.abort(); request.current = undefined;
      pending.current = false; setLoading(false); setPicker(undefined); setError('');
    };
    React.useEffect(() => () => { generation.current += 1; request.current?.abort(); request.current = undefined; pending.current = false; }, [sessionId]);
    const showingPicker = picker?.sessionId === sessionId;
    React.useEffect(() => {
      const node = dialog.current;
      if (showingPicker && node && !node.open) node.showModal();
      else if (!showingPicker && node?.open) node.close();
    }, [showingPicker]);
    const load = () => {
      if (!sessionId || pending.current) return;
      generation.current += 1; setPicker({ sessionId, messages: [], previous: [], nextBefore: null });
      page(undefined, []);
    };
    const page = (before: number | undefined, previous: readonly (number | undefined)[]) => {
      if (pending.current) return;
      const current = generation.current;
      const controller = new AbortController(); request.current = controller;
      pending.current = true; setLoading(true); setError('');
      void todoMessagePage(sessionId, before, controller.signal).then(result => {
        if (current === generation.current) setPicker({ ...result, sessionId, before, previous });
      }).catch((reason: unknown) => { if (current === generation.current) setError(reason instanceof Error ? reason.message : 'Older messages could not be loaded.'); })
        .finally(() => { if (current === generation.current) { request.current = undefined; pending.current = false; setLoading(false); } });
    };
    return h('div', null,
      h('button', { type: 'button', className: 'dsh-todo-message-trigger', onClick: load, disabled: loading && showingPicker, 'aria-label': 'Add a message to To-Do', title: 'Add a message to To-Do' },
        h(TodoIcon, { size: 20 }), h('span', { className: 'dsh-todo-message-trigger__label' }, 'Add message to To-Do')),
      h('dialog', { ref: dialog, 'aria-labelledby': 'dsh-todo-message-picker-title', 'aria-describedby': 'dsh-todo-message-picker-description', className: 'dsh-todo-message-picker', onCancel: (event: Event) => { event.preventDefault(); close(); } },
        h('header', { className: 'dsh-todo-message-picker__header' },
          h('h2', { id: 'dsh-todo-message-picker-title' }, 'Add a message to To-Do'),
          h('p', { id: 'dsh-todo-message-picker-description' }, 'Choose the message that the to-do should link back to.')),
        h('div', { className: 'dsh-todo-message-picker__body' },
          error ? h('p', { className: 'dsh-todo-message-picker__state', role: 'alert' }, error)
            : loading && (!showingPicker || !picker?.messages.length) ? h('p', { className: 'dsh-todo-message-picker__state', role: 'status' }, 'Loading messages…')
              : showingPicker && picker?.messages.length ? h('ul', { className: 'dsh-todo-message-picker__list' }, ...picker.messages.map(choice => {
                const excerpt = todoMessageExcerpt(choice.label);
                return h('li', { key: choice.sequence }, h('button', { className: 'dsh-todo-message-picker__choice', type: 'button', disabled: loading, onClick: () => {
                  close();
                  window.dispatchEvent(new CustomEvent('dsh-office:open-todo-capture', { detail: { title: excerpt.text.slice(0, 200), source: { type: 'message', id: String(choice.sequence), parentId: sessionId } } }));
                } }, h('span', { className: 'dsh-todo-message-picker__speaker' }, excerpt.speaker), h('span', { className: 'dsh-todo-message-picker__excerpt' }, excerpt.text)));
              })) : h('p', { className: 'dsh-todo-message-picker__state', role: 'status' }, picker?.nextBefore !== null ? 'There are no messages on this page.' : 'There are no messages to add yet.')),
        h('footer', { className: 'dsh-todo-message-picker__footer' },
          h('div', { className: 'dsh-todo-message-picker__paging' },
            showingPicker && picker?.previous.length ? h('button', { type: 'button', disabled: loading, onClick: () => { page(picker.previous.at(-1), picker.previous.slice(0, -1)); } }, 'Newer') : null,
            showingPicker && picker?.nextBefore !== null && picker?.nextBefore !== undefined ? h('button', { type: 'button', disabled: loading, onClick: () => { page(picker.nextBefore ?? undefined, [...picker.previous, picker.before]); } }, loading ? 'Loading…' : 'Older') : null),
          h('button', { type: 'button', onClick: close }, 'Cancel'))));
  };
  const ConversationTodoPrepareCard = (ctx: ClientContext) => (props: Record<string, unknown>) => {
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
    const [action, setAction] = React.useState<{ sessionId: string; taskId: string; sequence: number } | undefined>(undefined);
    const [dismissed, setDismissed] = React.useState<{ sessionId: string; sequence: number } | undefined>(undefined);
    React.useEffect(() => {
      if (!sessionId) return undefined;
      const sessions = ctx.sessions as unknown as { retain(id: string, options: { source: 'controllerOperation' }): { ready: Promise<{ eventSource: { getSnapshot(): unknown; subscribe(listener: () => void): () => void } }>; release(): void } };
      let reference: ReturnType<typeof sessions.retain>;
      try { reference = sessions.retain(sessionId, { source: 'controllerOperation' }); } catch { return undefined; }
      let closed = false; let unsubscribe: (() => void) | undefined;
      void reference.ready.then(({ eventSource }) => {
        if (closed) return;
        const update = () => { const next = latestTodoPrepareAction(eventSource.getSnapshot()); setAction(next ? { ...next, sessionId } : undefined); };
        unsubscribe = eventSource.subscribe(update); update();
      }).catch(() => undefined);
      return () => { closed = true; unsubscribe?.(); reference.release(); };
    }, [sessionId]);
    if (!action || action.sessionId !== sessionId || dismissed?.sessionId === sessionId && action.sequence <= dismissed.sequence) return null;
    return h('div', { className: 'dsh-todo-prepare-card' }, h('span', null, 'Your assistant prepared a To-Do conversation action.'),
      h('button', { type: 'button', onClick: () => {
        const owner = contextStore.getSnapshot();
        if (!owner?.userId || !owner.organisationId || !owner.workspaceId) return;
        shared.pendingTodoPrepare = { taskId: action.taskId, requestId: crypto.randomUUID(), userId: owner.userId, organisationId: owner.organisationId, workspaceId: owner.workspaceId };
        setDismissed({ sessionId, sequence: action.sequence }); ctx.layout.selectPanel('office-todo');
      } }, 'Prepare conversation'));
  };
  return {
    GlobalTodoCapture,
    ConversationValuationEnquiry,
    ConversationTodoCapture,
    ConversationTodoPrepareCard,
  };
}
