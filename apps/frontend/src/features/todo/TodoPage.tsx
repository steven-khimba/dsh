import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { createTodoClient, downloadTodoFile, type TodoChange, type TodoChecklistItem, type TodoFields, type TodoPriority, type TodoSource, type TodoStatus, type TodoTask } from '../../adapters/todo-client.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { subscribeTodoInvalidation } from '../../adapters/todo-invalidation.js';
import type { FeatureProps } from '../../contracts/application.js';
import { Dialog, ConfirmDialog } from '../../shared/Dialog.js';
import { encodeEntityRouteSegment } from '../../contracts/entity-route.js';
import { dateInTimeZone } from '../../shared/date-time.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { editableChecklist, todoPropertyIds } from './model.js';
import { TodoLaunchReviewRequired } from '../../adapters/todo-launch-receipts.js';
import { loadTodoSourceDetail, type TodoSourceDetail } from '../../adapters/todo-source-detail.js';
import { resolveTodoMarketingSources } from '../../adapters/todo-property-context.js';
import { TodoSourceDetailView } from './TodoSourceDetail.js';
import { openDocumentPreview } from '../../shared/document-preview.js';
import { createPropertyClient } from '../../adapters/property-client.js';
import { createPeopleClient } from '../../adapters/people-client.js';
import { createWorkspaceClient } from '../../adapters/workspace-client.js';
import {
  createTodoCreateRecovery,
  TodoCreateRecoveryError,
  type TodoCreateInspection,
  type TodoCreatePayload,
  type TodoCreateReceipt,
} from '../../adapters/todo-create-recovery.js';
import './todo.css';

const statuses: readonly { id: TodoStatus; label: string }[] = [
  { id: 'todo', label: 'To do' }, { id: 'in_progress', label: 'In progress' },
  { id: 'waiting', label: 'Waiting' }, { id: 'done', label: 'Done' },
];
const errorText = (error: unknown) => error instanceof OfficeRequestError && error.status === 409 && (error.code === 'revision_conflict' || error.code === undefined)
  ? 'This task changed elsewhere. The latest version has been loaded.' : error instanceof Error ? error.message : 'Something went wrong. Please try again.';

const sourceKey = (source: TodoSource): string => `${source.type}:${source.id}:${typeof source['parentId'] === 'string' ? source['parentId'] : ''}`;
const sourceFallback = (source: TodoSource): string => ({
  property: 'Linked property', person: 'Linked person', email: 'Linked email', calendar: 'Linked calendar event',
  file: 'Linked file', message: 'Linked conversation message', marketing: 'Linked campaign', enquiry: 'Linked enquiry', crm_task: 'Linked CRM task',
}[source.type] ?? 'Linked item');
const recordTitle = (data: Readonly<Record<string, unknown>>): string | undefined => {
  for (const key of ['title', 'subject', 'filename', 'name', 'summary', 'description']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
};

type Filter = 'all' | 'today' | 'overdue';
type Editor = { task: TodoTask; title: string; notes: string; dueDate: string; priority: TodoPriority; checklist: TodoChecklistItem[]; sources: TodoSource[]; newCheck: string };
const editorFor = (task: TodoTask): Editor => ({ task, title: task.title, notes: task.notes, dueDate: task.dueDate ?? '', priority: task.priority, checklist: editableChecklist(task.checklist), sources: [...task.sources], newCheck: '' });
type CreateRecoveryView = { readonly inspection: TodoCreateInspection; readonly receipt?: TodoCreateReceipt; readonly storageError?: string };
const inspectCreateRecovery = (recovery: ReturnType<typeof createTodoCreateRecovery> | undefined): CreateRecoveryView => {
  if (!recovery) return { inspection: { state: 'review', reason: 'invalid' }, storageError: 'The private workspace identity is unavailable. No to-do can be sent safely.' };
  try {
    const inspection = recovery.inspect();
    return { inspection, ...(inspection.state !== 'none' && inspection.receipt ? { receipt: inspection.receipt } : {}) };
  } catch (error) {
    return { inspection: { state: 'review', reason: 'invalid' }, storageError: error instanceof Error ? error.message : 'This tab cannot read the earlier request.' };
  }
};

export function TodoPage(props: FeatureProps & { readonly onStartConversation?: (task: TodoTask, propertyId?: string) => Promise<void>; readonly onCheckConversationRetry?: (taskId: string) => { readonly sessionId: string; readonly attempted: boolean; readonly propertyId?: string } | undefined; readonly onDiscardConversationRetry?: (taskId: string) => void; readonly prepareTask?: { readonly taskId: string; readonly requestId: string }; readonly onPrepareConsumed?: () => void }) {
  const client = useMemo(() => createTodoClient(props.client), [props.client]);
  const propertyClient = useMemo(() => createPropertyClient(props.client), [props.client]);
  const peopleClient = useMemo(() => createPeopleClient(props.client), [props.client]);
  const workspaceClient = useMemo(() => createWorkspaceClient(props.client), [props.client]);
  const createRecovery = useMemo(() => props.profile.organisationId && props.workspaceId ? createTodoCreateRecovery({
    userId: props.profile.user.id, organisationId: props.profile.organisationId, workspaceId: props.workspaceId,
  }) : undefined, [props.profile.organisationId, props.profile.user.id, props.workspaceId]);
  const initialCreateRecovery = useMemo(() => inspectCreateRecovery(createRecovery), [createRecovery]);
  const active = usePanelActive();
  const loadGeneration = useRef(0);
  const historyGeneration = useRef(0);
  const [changes, setChanges] = useState<readonly TodoChange[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [tasks, setTasks] = useState<readonly TodoTask[]>([]);
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const conversationPending = useRef(false);
  const [boardRevision, setBoardRevision] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [statusFilter, setStatusFilter] = useState<TodoStatus | 'all'>('all');
  const [priorityFilter, setPriorityFilter] = useState<TodoPriority | 'all'>('all');
  const [archived, setArchived] = useState(false);
  const [compactList, setCompactList] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [proactive, setProactive] = useState(true);
  const [timeZone, setTimeZone] = useState('Europe/Dublin');
  const [zoneDraft, setZoneDraft] = useState('Europe/Dublin');
  // Titles stay in memory only; a reloaded retryable receipt carries a digest,
  // so the title must be re-entered before the exact same request can retry.
  const [title, setTitle] = useState('');
  const [createView, setCreateView] = useState(initialCreateRecovery);
  const [editor, setEditor] = useState<Editor>();
  const [sourceDetail, setSourceDetail] = useState<TodoSourceDetail>();
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceLabels, setSourceLabels] = useState<Readonly<Record<string, string>>>({});
  const sourceGeneration = useRef(0);
  const sourceLabelGeneration = useRef(0);
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const [removing, setRemoving] = useState<TodoTask>();
  const [dragged, setDragged] = useState<string>();
  const [orderAnnouncement, setOrderAnnouncement] = useState('');
  const [conversationTask, setConversationTask] = useState<TodoTask>();
  const [conversationProperties, setConversationProperties] = useState<readonly { readonly id: string; readonly label: string }[]>([]);
  const [conversationProperty, setConversationProperty] = useState('');
  const [reviewLaunch, setReviewLaunch] = useState<{ task: TodoTask; message: string; reason: TodoLaunchReviewRequired['reason']; propertyId?: string; sessionId?: string }>();
  const closeEditor = () => { sourceGeneration.current += 1; sourceLabelGeneration.current += 1; sourceRequest.current?.abort(); sourceRequest.current = undefined; setSourceLoading(false); setSourceLabels({}); setSourceDetail(undefined); setEditor(undefined); };
  useEffect(() => () => { sourceRequest.current?.abort(); }, []);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 700px)');
    const update = () => { setCompactList(media.matches); };
    update(); media.addEventListener('change', update);
    return () => { media.removeEventListener('change', update); };
  }, []);
  const editorTask = editor?.task;
  useEffect(() => {
    const generation = ++sourceLabelGeneration.current;
    if (!editorTask) return;
    const controller = new AbortController();
    let workspace: ReturnType<typeof workspaceClient.load> | undefined;
    const workspaceSummary = () => { workspace ??= workspaceClient.load(controller.signal); return workspace; };
    const resolve = async (source: TodoSource): Promise<readonly [string, string]> => {
      let label: string | undefined;
      try {
        if (source.type === 'property') {
          const property = await propertyClient.get(source.id); label = property.address || property.title;
        } else if (source.type === 'person') {
          label = (await peopleClient.detail(source.id, controller.signal)).record.name;
        } else if (source.type === 'crm_task' || source.type === 'enquiry') {
          const detail = await loadTodoSourceDetail(props.client, source);
          if (detail.type === 'work') label = recordTitle(detail.record.data);
        } else if (source.type === 'marketing') {
          const detail = await loadTodoSourceDetail(props.client, source);
          if (detail.type === 'marketing') label = detail.campaign.content.headline.trim();
        } else if (source.type === 'file') {
          if (typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:')) {
            const documents = await propertyClient.listWork(source['parentId'].slice(4), 'documents', undefined, undefined, controller.signal);
            label = recordTitle(documents.items.find(item => item.id === source.id)?.data ?? {});
          } else label = (await workspaceSummary()).files.find(file => file.id === source.id)?.filename;
        }
      } catch { /* Keep the stable human label when the owning record is unavailable. */ }
      return [sourceKey(source), label || sourceFallback(source)] as const;
    };
    Promise.all(editorTask.sources.map(resolve)).then(entries => {
      if (!controller.signal.aborted && generation === sourceLabelGeneration.current) setSourceLabels(Object.fromEntries(entries));
    }).catch(() => undefined);
    return () => { controller.abort(); sourceLabelGeneration.current += 1; };
  }, [editorTask, peopleClient, propertyClient, props.client, workspaceClient]);

  const load = useCallback(async (cursor?: string) => {
    const generation = ++loadGeneration.current;
    setLoading(true); setError('');
    try {
      const today = dateInTimeZone(new Date(), timeZone);
      const filters = { query: query.trim(), ...(priorityFilter !== 'all' ? { priority: priorityFilter } : {}), ...(statusFilter !== 'all' ? { status: statusFilter } : {}), ...(filter === 'today' ? { dueOn: today } : {}), ...(filter === 'overdue' ? { dueBefore: today } : {}) };
      let restarted = false;
      let result;
      try { result = await client.list(archived, cursor, filters); }
      catch (reason) {
        if (!cursor || !(reason instanceof OfficeRequestError) || reason.status !== 409 || reason.code !== 'pagination_stale') throw reason;
        if (generation !== loadGeneration.current) return;
        result = await client.list(archived, undefined, filters);
        restarted = true;
      }
      if (generation !== loadGeneration.current) return;
      setTasks(current => cursor && !restarted ? [...current, ...result.tasks] : result.tasks);
      setNext(result.nextCursor ?? undefined); setBoardRevision(result.boardRevision);
      if (restarted) setError('Your to-dos changed. The list has been refreshed.');
      if (!cursor || restarted) {
        const historyRequest = ++historyGeneration.current;
        setHistoryLoading(false);
        client.recent().then(page => { if (historyRequest === historyGeneration.current) { setChanges(page.changes); setHistoryCursor(page.nextCursor); } }).catch((reason: unknown) => { if (historyRequest === historyGeneration.current) setError(errorText(reason)); });
      }
    } catch (reason) { if (generation === loadGeneration.current) setError(errorText(reason)); }
    finally { if (generation === loadGeneration.current) setLoading(false); }
  }, [archived, client, filter, priorityFilter, query, statusFilter, timeZone]);
  const loadMoreHistory = async () => {
    if (!historyCursor || historyLoading) return;
    const generation = ++historyGeneration.current;
    setHistoryLoading(true);
    try {
      const page = await client.recent(historyCursor);
      if (generation !== historyGeneration.current) return;
      setChanges(current => [...current, ...page.changes.filter(change => !current.some(item => item.receiptId === change.receiptId))]);
      setHistoryCursor(page.nextCursor);
    } catch (reason) { if (generation === historyGeneration.current) setError(errorText(reason)); }
    finally { if (generation === historyGeneration.current) setHistoryLoading(false); }
  };
  useEffect(() => { if (!active) return; let cancelled = false; queueMicrotask(() => { if (!cancelled) load().catch((reason: unknown) => { setError(errorText(reason)); }); }); return () => { cancelled = true; loadGeneration.current += 1; historyGeneration.current += 1; }; }, [active, load]);
  useEffect(() => { let cancelled = false; client.preferences().then(result => { if (!cancelled) { setProactive(result.proactive); setTimeZone(result.timeZone); setZoneDraft(result.timeZone); } }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); }); return () => { cancelled = true; }; }, [client]);
  useEffect(() => subscribeTodoInvalidation(() => { if (active) load().catch((reason: unknown) => { setError(errorText(reason)); }); }), [active, load]);
  const replace = (task: TodoTask) => {
    setTasks(current => task.archived === archived ? current.map(item => item.id === task.id ? task : item) : current.filter(item => item.id !== task.id));
  };
  const mutate = async (task: TodoTask, fields: TodoFields) => {
    loadGeneration.current += 1; setBusy(true); setError('');
    try { const updated = await client.update(task, fields); replace(updated); return updated; }
    catch (reason) { if (reason instanceof OfficeRequestError && reason.status === 409) await load(); setError(errorText(reason)); return undefined; }
    finally { setBusy(false); }
  };
  const move = async (task: TodoTask, status: TodoStatus, beforeId: string | null): Promise<boolean> => {
    if (task.id === beforeId) return false;
    loadGeneration.current += 1; setBusy(true); setError(''); setOrderAnnouncement('');
    try { const result = await client.move(task, boardRevision, status, beforeId); setBoardRevision(result.boardRevision); await load(); setOrderAnnouncement(`${task.title} moved.`); return true; }
    catch (reason) { if (reason instanceof OfficeRequestError && reason.status === 409) await load(); setError(errorText(reason)); return false; }
    finally { setBusy(false); }
  };
  const createUncertain = createView.inspection.state !== 'none' || createView.storageError !== undefined;
  const createRetryable = createView.inspection.state === 'retryable' && createView.receipt !== undefined && !createView.storageError;
  const createExpired = createView.inspection.state === 'review';
  const refreshCreateRecovery = (fallback?: string, allowSettled = false, staleReceipt?: TodoCreateReceipt) => {
    const next = inspectCreateRecovery(createRecovery);
    const prior = staleReceipt ?? createView.receipt;
    setCreateView(next.inspection.state === 'none' && (createUncertain || prior) && !allowSettled
      ? { inspection: { state: 'review', reason: 'invalid' }, ...(prior ? { receipt: prior } : {}) }
      : next);
    if (next.storageError) setError(next.storageError);
    else if (fallback) setError(fallback);
  };
  const add = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); const submitted = title; const value = submitted.trim();
    if (!value || busy || archived || !createRecovery || createUncertain && !createRetryable) return;
    loadGeneration.current += 1; setBusy(true); setError('');
    let receipt: TodoCreateReceipt | undefined;
    let definitiveCleared = false;
    const payload: TodoCreatePayload = { title: value };
    try {
      receipt = await createRecovery.reserve(payload, createView.receipt?.requestId ?? null);
      receipt = createRecovery.beginAttempt(receipt.requestId);
      const task = await client.create(payload.title, payload.sources, receipt.requestId);
      createRecovery.confirm(receipt.requestId);
      setTasks(current => task.archived === archived ? [task, ...current.filter(item => item.id !== task.id)] : current);
      setCreateView({ inspection: { state: 'none' } });
      setTitle(current => current === submitted ? '' : current);
    }
    catch (reason) {
      if (receipt && reason instanceof OfficeRequestError && reason.code === 'todo_retry_expired') {
        try { createRecovery.markExpired(receipt.requestId); } catch { /* The refresh below keeps the request blocked. */ }
      } else if (receipt && reason instanceof OfficeRequestError && reason.status >= 400 && reason.status < 500
        && reason.status !== 408 && reason.status !== 429 && reason.code !== 'todo_uncertain'
        && reason.code !== 'organisation_changed' && reason.code !== 'request_conflict') {
        client.discardUncertainCreate(payload.title, payload.sources, receipt.requestId);
        try { if (receipt.leaseId) { createRecovery.failDefinitive(receipt.requestId, receipt.leaseId); definitiveCleared = true; } } catch { /* A retained receipt remains safe to review. */ }
      }
      refreshCreateRecovery(errorText(reason), definitiveCleared, receipt);
    }
    finally { setBusy(false); }
  };
  const save = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!editor || !editor.title.trim()) return;
    const updated = await mutate(editor.task, { title: editor.title.trim(), notes: editor.notes, dueDate: editor.dueDate || null, priority: editor.priority, checklist: editor.checklist, ...(editor.sources.length !== editor.task.sources.length ? { sources: editor.sources } : {}) });
    if (updated) closeEditor();
  };
  const visible = tasks.filter(task => task.archived === archived).filter(task => {
    const text = query.trim().toLocaleLowerCase();
    if (text && !`${task.title} ${task.notes}`.toLocaleLowerCase().includes(text)) return false;
    if (priorityFilter !== 'all' && task.priority !== priorityFilter) return false;
    if (statusFilter !== 'all' && task.status !== statusFilter) return false;
    if (filter === 'today' && (task.dueDate !== dateInTimeZone(new Date(), timeZone) || task.status === 'done')) return false;
    if (filter === 'overdue' && (!task.dueDate || task.dueDate >= dateInTimeZone(new Date(), timeZone) || task.status === 'done')) return false;
    return true;
  });
  const canReorder = !archived && !query.trim() && filter === 'all' && priorityFilter === 'all';
  const editorDirty = editor ? editor.title !== editor.task.title || editor.notes !== editor.task.notes
    || editor.dueDate !== (editor.task.dueDate ?? '') || editor.priority !== editor.task.priority
    || JSON.stringify(editor.checklist) !== JSON.stringify(editableChecklist(editor.task.checklist))
    || JSON.stringify(editor.sources) !== JSON.stringify(editor.task.sources) : false;
  const neighbours = new Map<string, { previous: TodoTask | undefined; next: TodoTask | undefined; afterNext: TodoTask | undefined }>();
  for (const status of statuses) {
    const items = visible.filter(task => task.status === status.id);
    items.forEach((task, index) => { neighbours.set(task.id, { previous: items[index - 1], next: items[index + 1], afterNext: items[index + 2] }); });
  }
  const openSource = async (task: TodoTask, index: number) => {
    const requestGeneration = ++sourceGeneration.current;
    sourceRequest.current?.abort();
    const controller = new AbortController(); sourceRequest.current = controller;
    setSourceLoading(true);
    try {
    const source = await client.source(task, index);
    if (sourceGeneration.current !== requestGeneration) return;
    const org = props.profile.organisationId;
    if (source.type === 'message' && typeof source['parentId'] === 'string') {
      const sequence = Number(source.id);
      if (!props.onOpenTodoMessage || !Number.isSafeInteger(sequence) || sequence < 0) throw new Error('This linked conversation message is unavailable.');
      await props.onOpenTodoMessage(sequence, source['parentId'], controller.signal); return;
    }
    if (source.type === 'calendar') { props.onNavigate(`#calendar/event/${encodeURIComponent(source.id)}`); return; }
    if (source.type === 'email' && typeof source['parentId'] === 'string' && props.onOpenTodoEmail) { props.onOpenTodoEmail(source.id, source['parentId']); return; }
    if (source.type === 'file') {
      if (typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:')) openDocumentPreview({ source: { owner: 'crm', documentId: source.id } });
      else downloadTodoFile(source.id);
      return;
    }
    if (!org) throw new Error('The selected organisation is unavailable.');
    const orgPart = encodeEntityRouteSegment(org);
    if (source.type === 'person') { props.onNavigate(`#people/${orgPart}/${encodeEntityRouteSegment(source.id)}`); return; }
    if (source.type === 'crm_task' || source.type === 'enquiry' || source.type === 'marketing') {
      const detail = await loadTodoSourceDetail(props.client, source);
      await client.source(task, index);
      if (sourceGeneration.current === requestGeneration) setSourceDetail(detail);
      return;
    }
    const propertyId = source.type === 'property' ? source.id : source.type === 'file' && typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:') ? source['parentId'].slice(4) : typeof source['parentId'] === 'string' ? source['parentId'] : undefined;
    if (propertyId && ['property', 'crm_task', 'enquiry', 'marketing', 'file'].includes(source.type)) {
      const tab = source.type === 'file' ? 'documents' : source.type === 'marketing' ? 'marketing' : source.type === 'property' ? 'overview' : 'work';
      props.onNavigate(`#properties/${orgPart}/${encodeEntityRouteSegment(propertyId)}/${tab}`); return;
    }
    throw new Error('This linked item cannot be opened from To-Do yet.');
    } finally { if (sourceRequest.current === controller) sourceRequest.current = undefined; if (sourceGeneration.current === requestGeneration) setSourceLoading(false); }
  };
  const onStartConversation = props.onStartConversation;
  const checkConversationRetry = props.onCheckConversationRetry;
  const launchConversation = useCallback(async (task: TodoTask, propertyId?: string) => {
    if (!onStartConversation || conversationPending.current) return;
    conversationPending.current = true;
    setBusy(true); setError('');
    try {
      await onStartConversation(task, propertyId);
    }
    catch (reason) {
      await load();
      if (reason instanceof TodoLaunchReviewRequired) setReviewLaunch({ task, message: reason.message, reason: reason.reason, ...(propertyId ? { propertyId } : {}), ...(reason.sessionId ? { sessionId: reason.sessionId } : {}) });
      else setError(errorText(reason));
    } finally { conversationPending.current = false; setBusy(false); }
  }, [load, onStartConversation]);
  const startConversation = useCallback(async (task: TodoTask) => {
    if (conversationPending.current) return;
    conversationPending.current = true;
    setBusy(true); setError('');
    try {
      // Recovery must remain reachable even if a linked source is now offline.
      const recovery = checkConversationRetry?.(task.id);
      if (recovery?.attempted) {
        const review = new TodoLaunchReviewRequired(recovery.sessionId, 'uncertain');
        setReviewLaunch({ task, message: review.message, reason: review.reason, sessionId: recovery.sessionId, ...(recovery.propertyId ? { propertyId: recovery.propertyId } : {}) });
        return;
      }
      const resolved = await resolveTodoMarketingSources(task, client, props.client);
      const ids = todoPropertyIds({ sources: task.sources.map((source, index) => resolved.get(index) ?? source) });
      if (ids.length > 1) {
        const properties = await Promise.all(ids.map(async (id, index) => {
          try { const property = await propertyClient.get(id); return { id, label: property.address || property.title || `Property ${String(index + 1)}` }; }
          catch { return { id, label: `Property ${String(index + 1)}` }; }
        }));
        setConversationProperties(properties); setConversationTask(task); setConversationProperty(ids[0] ?? ''); return;
      }
      conversationPending.current = false;
      await launchConversation(task, ids[0]);
    } catch (reason) {
      if (reason instanceof OfficeRequestError && reason.status === 409) await load();
      if (reason instanceof TodoLaunchReviewRequired) setReviewLaunch({ task, message: reason.message, reason: reason.reason, ...(reason.sessionId ? { sessionId: reason.sessionId } : {}) });
      else setError(errorText(reason));
    } finally { conversationPending.current = false; setBusy(false); }
  }, [checkConversationRetry, client, launchConversation, load, propertyClient, props.client]);
  const startNewReviewedConversation = async (task: TodoTask) => {
    if (conversationPending.current) return;
    conversationPending.current = true; setBusy(true); setError('');
    try {
      const current = await client.get(task.id);
      props.onDiscardConversationRetry?.(task.id);
      conversationPending.current = false;
      await startConversation(current);
    } catch (reason) { setError(errorText(reason)); }
    finally { conversationPending.current = false; setBusy(false); }
  };
  const prepareId = props.prepareTask?.taskId;
  const prepareRequest = props.prepareTask?.requestId;
  const prepareConversation = props.onStartConversation;
  const consumePrepare = props.onPrepareConsumed;
  const handledPrepare = useRef(new Set<string>());
  useEffect(() => {
    const handled = handledPrepare.current;
    if (!prepareId || !prepareRequest || !prepareConversation || handled.has(prepareRequest)) return undefined;
    if (busy || conversationPending.current) return undefined;
    conversationPending.current = true;
    const controller = new AbortController();
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return client.get(prepareId);
    }).then(async task => {
      controller.signal.throwIfAborted();
      if (task.archived) throw new Error('Restore this to-do before starting a conversation.');
      handled.add(prepareRequest);
      consumePrepare?.();
      conversationPending.current = false;
      await startConversation(task);
    }).catch((reason: unknown) => { if (!controller.signal.aborted) { conversationPending.current = false; setBusy(false); handled.add(prepareRequest); consumePrepare?.(); setError(errorText(reason)); } });
    return () => { controller.abort(); if (!handled.has(prepareRequest)) conversationPending.current = false; };
  }, [busy, client, prepareConversation, prepareId, prepareRequest, consumePrepare, startConversation]);
  const card = (task: TodoTask) => <article className="todo-card" key={task.id} draggable={!compactList && canReorder && !busy && !loading}
    onDragStart={() => { setDragged(task.id); }} onDragEnd={() => { setDragged(undefined); }}
    onDragOver={event => { if (canReorder && !busy && !loading) event.preventDefault(); }} onDrop={event => { event.preventDefault(); event.stopPropagation(); const moving = tasks.find(item => item.id === dragged); setDragged(undefined); if (canReorder && !busy && !loading && moving) move(moving, task.status, task.id).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
    {!archived ? <label className="todo-card__check"><input type="checkbox" aria-label={`Complete ${task.title}`} checked={task.status === 'done'} disabled={busy}
      onChange={event => { mutate(task, { status: event.target.checked ? 'done' : 'todo' }).catch((reason: unknown) => { setError(errorText(reason)); }); }} /></label> : <span className="todo-card__archived" aria-hidden="true" />}
    <div className="todo-card__content"><button type="button" className="todo-card__title" onClick={() => { sourceGeneration.current += 1; setSourceLoading(false); setSourceDetail(undefined); setEditor(editorFor(task)); }}>{task.title}</button>
    <div className="todo-card__meta">{task.status !== 'todo' && !archived ? <span>{statuses.find(status => status.id === task.status)?.label}</span> : null}{task.dueDate ? <span className={task.status !== 'done' && task.dueDate < dateInTimeZone(new Date(), timeZone) ? 'todo-card__overdue' : ''}>{task.dueDate}</span> : null}
      {task.priority === 'high' ? <span className="todo-card__priority">High priority</span> : null}
      {task.checklist.length ? <span>{task.checklist.filter(item => item.done).length}/{task.checklist.length} steps</span> : null}
      {task.sources.length ? <span>{task.sources.length} linked</span> : null}</div></div>
    {props.onStartConversation && !archived ? <GhostIconButton className="todo-card__conversation" icon="chat" label={`Start conversation for ${task.title}`} disabled={busy} onClick={() => { startConversation(task).catch((reason: unknown) => { setError(errorText(reason)); }); }} /> : null}
  </article>;

  return <main className="todo-page">
    <header className="todo-heading"><div className="todo-heading__title"><h1>To-Do</h1><span aria-label={next ? `${String(visible.length)} to-dos shown, more available` : `${String(visible.length)} to-dos shown`}>{visible.length}{next ? '+' : ''}</span></div>
      <div className="todo-heading__actions">
        <GhostIconButton icon="search" label="Search" aria-pressed={searchOpen || Boolean(query)} onClick={() => { setSearchOpen(value => !value); }} />
        <GhostIconButton className={filter !== 'all' || statusFilter !== 'all' || priorityFilter !== 'all' ? 'todo-icon--active' : ''} icon="filter" label="Filters" aria-pressed={filtersOpen || filter !== 'all' || statusFilter !== 'all' || priorityFilter !== 'all'} onClick={() => { setFiltersOpen(true); }} />
        <GhostIconButton icon="settings" label="To-Do settings" aria-pressed={settingsOpen} onClick={() => { setSettingsOpen(true); }} />
        <GhostIconButton icon={archived ? 'left' : 'archive'} label={archived ? 'Back to tasks' : 'Archive'} disabled={busy} aria-pressed={archived} onClick={() => { setArchived(value => !value); }} />
      </div>
    </header>
    {searchOpen || query ? <div className="todo-search"><label><span className="todo-sr-only">Search to-dos</span><input type="search" value={query} onChange={event => { setQuery(event.target.value); }} placeholder="Search to-dos" /></label>{query ? <GhostIconButton icon="close" label="Clear search" onClick={() => { setQuery(''); }} /> : null}</div> : null}
    {!archived ? <form className="todo-quick" onSubmit={event => { add(event).catch((reason: unknown) => { setError(errorText(reason)); }); }}><label className="todo-sr-only" htmlFor="todo-quick-title">New to-do</label><input id="todo-quick-title" autoComplete="off" maxLength={200} disabled={busy || createUncertain} value={title} onChange={event => { setTitle(event.target.value); }} placeholder="Add a to-do…" /><GhostIconButton icon="add" label={createRetryable ? 'Retry same to-do' : 'Add to-do'} type="submit" disabled={busy || createExpired || !title.trim()} /></form> : null}
    {createUncertain ? <p className="todo-error" role="status">{createView.inspection.state === 'review'
      ? 'This earlier request cannot be retried safely. Check your to-dos, then discard it before starting another.'
      : 'This to-do may already have been saved. Check your to-dos before retrying or discarding the request.'} <button type="button" disabled={busy || createView.storageError !== undefined} onClick={() => {
      if (!createRecovery) return;
      try {
        const receipt = createView.receipt;
        // The persisted receipt is digest-only; after a reload there is no
        // in-memory payload, and the client treats a remounted surface with
        // nothing in flight as safe to discard by request identity.
        if (receipt && !client.discardUncertainCreate(title, undefined, receipt.requestId)) { setError('The previous attempt is still being sent. Wait before discarding it.'); return; }
        if (!createRecovery.discard(receipt?.requestId)) {
          const current = createRecovery.inspect();
          if (current.state !== 'none') { refreshCreateRecovery('The previous attempt is still active in another view.'); return; }
        }
        setCreateView({ inspection: { state: 'none' } }); setTitle(''); setError('');
      } catch (reason) { setError(reason instanceof TodoCreateRecoveryError ? reason.message : 'The previous attempt could not be cleared.'); }
    }}>Discard unconfirmed attempt</button></p> : null}
    {error ? <p className="todo-error" role="alert">{error}</p> : null}
    <p className="todo-sr-only" role="status">{orderAnnouncement}</p>
    {!archived && !canReorder ? <p className="todo-sr-only">Clear search, date and priority filters to reorder.</p> : null}
    {loading && !tasks.length ? <p className="todo-message" role="status">Loading your to-dos…</p> : null}
    {!loading && !visible.length ? <p className="todo-message">{query || filter !== 'all' || statusFilter !== 'all' || priorityFilter !== 'all' ? 'No to-dos match these filters.' : archived ? 'No archived to-dos.' : 'No to-dos yet.'}</p> : null}
    <div className="todo-list">{visible.map(card)}</div>
    {changes.length ? <details className="todo-changes"><summary>Recent assistant changes</summary><ul>{changes.map(change => <li key={change.receiptId}><span>{change.title} <button type="button" onClick={() => { props.onLaunch({ sessionId: change.rootSessionId }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>From conversation</button></span><time dateTime={change.createdAt}>{new Date(change.createdAt).toLocaleDateString('en-IE')}</time>{change.undoable ? <button type="button" disabled={busy} onClick={() => { setBusy(true); client.undo(change.receiptId).then(() => load()).catch((reason: unknown) => { setError(errorText(reason)); }).finally(() => { setBusy(false); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Undo</button> : null}</li>)}</ul>{historyCursor ? <button type="button" disabled={historyLoading} onClick={() => { loadMoreHistory().catch((reason: unknown) => { setError(errorText(reason)); }); }}>{historyLoading ? 'Loading…' : 'Load more changes'}</button> : null}</details> : null}
    {next ? <button type="button" className="todo-more" disabled={loading} onClick={() => { load(next).catch((reason: unknown) => { setError(errorText(reason)); }); }}>{loading ? 'Loading…' : 'Load more'}</button> : null}
    <Dialog open={filtersOpen} title="Filter to-dos" onClose={() => { setFiltersOpen(false); }} presentation="editor">
      <div className="todo-panel-form">
        <label>Due date<select aria-label="Filter by due date" value={filter} onChange={event => { setFilter(event.target.value as Filter); }}><option value="all">All dates</option><option value="today">Due today</option><option value="overdue">Overdue</option></select></label>
        <label>Status<select aria-label="Filter by status" value={statusFilter} onChange={event => { setStatusFilter(event.target.value as TodoStatus | 'all'); }}><option value="all">All statuses</option>{statuses.map(status => <option key={status.id} value={status.id}>{status.label}</option>)}</select></label>
        <label>Priority<select aria-label="Filter by priority" value={priorityFilter} onChange={event => { setPriorityFilter(event.target.value as TodoPriority | 'all'); }}><option value="all">All priorities</option><option value="low">Low priority</option><option value="normal">Normal priority</option><option value="high">High priority</option></select></label>
        <div className="todo-panel-form__actions"><button type="button" disabled={filter === 'all' && statusFilter === 'all' && priorityFilter === 'all'} onClick={() => { setFilter('all'); setStatusFilter('all'); setPriorityFilter('all'); }}>Clear filters</button><button type="button" onClick={() => { setFiltersOpen(false); }}>Done</button></div>
      </div>
    </Dialog>
    <Dialog open={settingsOpen} title="To-Do settings" onClose={() => { setSettingsOpen(false); }} presentation="editor">
      <div className="todo-panel-form">
        {error ? <p className="todo-error" role="alert">{error}</p> : null}
        <label className="todo-proactive"><input type="checkbox" checked={proactive} onChange={event => { const value = event.target.checked; client.setPreferences({ proactive: value }).then(result => { setProactive(result.proactive); }).catch((reason: unknown) => { setError(errorText(reason)); }); }} /><span>Let the assistant maintain to-dos during conversations</span></label>
        <form className="todo-zone" onSubmit={event => { event.preventDefault(); const zone = zoneDraft.trim(); try { dateInTimeZone(new Date(), zone); } catch { setError('Enter a valid time zone, such as Europe/Dublin.'); return; } client.setPreferences({ timeZone: zone }).then(result => { setTimeZone(result.timeZone); setZoneDraft(result.timeZone); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
          <label>Workspace time zone<input value={zoneDraft} onChange={event => { setZoneDraft(event.target.value); }} /></label><button type="submit">Save time zone</button>
        </form>
      </div>
    </Dialog>
    <Dialog open={editor !== undefined} title={sourceDetail ? 'Linked item' : 'Edit to-do'} onClose={closeEditor} busy={busy} presentation="editor">{editor && sourceDetail ? <TodoSourceDetailView detail={sourceDetail} onBack={() => { setSourceDetail(undefined); }} onProperty={() => {
      const org = props.profile.organisationId;
      if (!org) { setError('The selected organisation is unavailable.'); return; }
      const tab = sourceDetail.type === 'marketing' ? 'marketing' : sourceDetail.record.kind === 'document' ? 'documents' : 'work';
      closeEditor();
      props.onNavigate(`#properties/${encodeEntityRouteSegment(org)}/${encodeEntityRouteSegment(sourceDetail.propertyId)}/${tab}`);
    }} /> : editor ? <form className="todo-editor" onSubmit={event => { save(event).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
      {error ? <p className="todo-error" role="alert">{error}</p> : null}
      <div className="todo-editor__task-actions">
        {!archived ? <label><span>Move {editor.task.title}</span><select aria-label={`Move ${editor.task.title}`} value={editor.task.status} disabled={busy} onChange={event => { mutate(editor.task, { status: event.target.value as TodoStatus }).then(updated => { if (updated) setEditor(current => current ? { ...current, task: updated } : current); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>{statuses.map(status => <option key={status.id} value={status.id}>{status.label}</option>)}</select></label> : null}
        {!archived ? <div className="todo-editor__icon-actions" role="group" aria-label={`Actions for ${editor.task.title}`}>
          <GhostIconButton icon="up" label={`Move ${editor.task.title} earlier`} disabled={editorDirty || !canReorder || busy || loading || !neighbours.get(editor.task.id)?.previous} onClick={() => { const previous = neighbours.get(editor.task.id)?.previous; if (previous) move(editor.task, editor.task.status, previous.id).then(moved => { if (moved) closeEditor(); }).catch((reason: unknown) => { setError(errorText(reason)); }); }} />
          <GhostIconButton icon="down" label={`Move ${editor.task.title} later`} disabled={editorDirty || !canReorder || busy || loading || !neighbours.get(editor.task.id)?.next || Boolean(next && !neighbours.get(editor.task.id)?.afterNext)} onClick={() => { const sibling = neighbours.get(editor.task.id); if (sibling?.next && (!next || sibling.afterNext)) move(editor.task, editor.task.status, sibling.afterNext?.id ?? null).then(moved => { if (moved) closeEditor(); }).catch((reason: unknown) => { setError(errorText(reason)); }); }} />
          {props.onStartConversation ? <GhostIconButton icon="chat" label="Start conversation" disabled={editorDirty || busy} onClick={() => { const task = editor.task; closeEditor(); startConversation(task).catch((reason: unknown) => { setError(errorText(reason)); }); }} /> : null}
          <GhostIconButton icon="archive" label="Archive" disabled={editorDirty || busy} onClick={() => { mutate(editor.task, { archived: true }).then(updated => { if (updated) closeEditor(); }).catch((reason: unknown) => { setError(errorText(reason)); }); }} />
        </div> : <div className="todo-editor__icon-actions"><button type="button" disabled={editorDirty || busy} onClick={() => { mutate(editor.task, { archived: false }).then(updated => { if (updated) closeEditor(); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Restore</button><button type="button" disabled={editorDirty || busy} onClick={() => { const task = editor.task; setError(''); closeEditor(); setRemoving(task); }}>Delete</button></div>}
      </div>
      {editorDirty ? <p className="todo-editor__action-hint">{archived ? 'Save changes before restoring or deleting.' : 'Save changes before reordering, archiving or starting a conversation.'}</p> : !archived && !canReorder ? <p className="todo-editor__action-hint">Clear search, date and priority filters to reorder.</p> : null}
      <label>Title<input required maxLength={200} value={editor.title} onChange={event => { setEditor({ ...editor, title: event.target.value }); }} /></label>
      <label>Notes<textarea rows={4} maxLength={10000} value={editor.notes} onChange={event => { setEditor({ ...editor, notes: event.target.value }); }} /></label>
      <div className="todo-editor__row"><label>Due date<input type="date" value={editor.dueDate} onChange={event => { setEditor({ ...editor, dueDate: event.target.value }); }} /></label><label>Priority<select value={editor.priority} onChange={event => { setEditor({ ...editor, priority: event.target.value as TodoPriority }); }}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></label></div>
      {editor.task.conversations.length ? <fieldset><legend>Conversations</legend>{editor.task.conversations.map((sessionId, index) => <button type="button" className="todo-source" key={sessionId} onClick={() => { props.onLaunch({ sessionId }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Open conversation {index + 1}</button>)}</fieldset> : null}
      {editor.sources.length ? <fieldset><legend>Linked items</legend>{sourceLoading ? <p role="status">Opening linked item…</p> : null}{editor.sources.map(source => <div className="todo-source-row" key={sourceKey(source)}><button type="button" className="todo-source" disabled={sourceLoading} onClick={() => { const index = editor.task.sources.indexOf(source); if (index >= 0) openSource(editor.task, index).catch((reason: unknown) => { if (!(reason instanceof DOMException && reason.name === 'AbortError')) setError(errorText(reason)); }); }}>{sourceLabels[sourceKey(source)] ?? sourceFallback(source)}</button><button type="button" disabled={sourceLoading} aria-label={`Unlink ${sourceLabels[sourceKey(source)] ?? sourceFallback(source)}`} onClick={() => { setEditor({ ...editor, sources: editor.sources.filter(item => item !== source) }); }}>Unlink</button></div>)}</fieldset> : null}
      <fieldset><legend>Checklist</legend>{editor.checklist.map(item => <div className="todo-check" key={item.id}><label className="todo-check__toggle"><input type="checkbox" aria-label={`Complete ${item.title}`} checked={item.done} onChange={event => { setEditor({ ...editor, checklist: editor.checklist.map(entry => entry.id === item.id ? { ...entry, done: event.target.checked } : entry) }); }} /><span>{item.title}</span></label><button type="button" onClick={() => { setEditor({ ...editor, checklist: editor.checklist.filter(entry => entry.id !== item.id) }); }} aria-label={`Remove ${item.title}`}>Remove</button></div>)}
        <div className="todo-check-add"><label className="todo-sr-only" htmlFor="todo-check-new">New checklist item</label><input id="todo-check-new" maxLength={200} value={editor.newCheck} onChange={event => { setEditor({ ...editor, newCheck: event.target.value }); }} placeholder="Add a step" /><button type="button" disabled={!editor.newCheck.trim() || editor.checklist.length >= 100} onClick={() => { setEditor({ ...editor, newCheck: '', checklist: [...editor.checklist, { id: crypto.randomUUID(), title: editor.newCheck.trim(), done: false }] }); }}>Add step</button></div></fieldset>
      <div className="todo-editor__actions todo-editor__actions--sticky"><button type="button" onClick={closeEditor} disabled={busy}>Cancel</button><button type="submit" disabled={busy || !editor.title.trim()}>Save changes</button></div>
    </form> : null}</Dialog>
    <Dialog open={conversationTask !== undefined} title="Choose property context" onClose={() => { setConversationTask(undefined); }} presentation="editor">{conversationTask ? <div className="todo-editor"><p>Choose which property this conversation should work on.</p><label>Property<select value={conversationProperty} onChange={event => { setConversationProperty(event.target.value); }}>{conversationProperties.map(property => <option key={property.id} value={property.id}>{property.label}</option>)}</select></label><div className="todo-editor__actions"><button type="button" onClick={() => { setConversationTask(undefined); }}>Cancel</button><button type="button" onClick={() => { const task = conversationTask; const property = conversationProperty; setConversationTask(undefined); launchConversation(task, property).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Continue</button></div></div> : null}</Dialog>
    <Dialog open={reviewLaunch !== undefined} title="Review previous conversation" onClose={() => { setReviewLaunch(undefined); }} presentation="editor">{reviewLaunch ? <div className="todo-editor"><p>{reviewLaunch.message}</p>{error ? <p className="todo-error" role="alert">{error}</p> : null}{reviewLaunch.sessionId ? <button type="button" onClick={() => { if (reviewLaunch.sessionId) { setError(''); props.onLaunch({ sessionId: reviewLaunch.sessionId }).catch((reason: unknown) => { setError(errorText(reason)); }); } }}>Open previous conversation</button> : <p>Review this to-do’s linked conversations before continuing.</p>}<div className="todo-editor__actions"><button type="button" onClick={() => { setReviewLaunch(undefined); }}>Cancel</button>{reviewLaunch.reason === 'expired' ? <button type="button" onClick={() => { const { task } = reviewLaunch; setReviewLaunch(undefined); startNewReviewedConversation(task).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Start a new conversation</button> : reviewLaunch.reason === 'uncertain' ? <button type="button" onClick={() => { const { task, propertyId } = reviewLaunch; setReviewLaunch(undefined); launchConversation(task, propertyId).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Retry conversation</button> : null}</div></div> : null}</Dialog>
    <ConfirmDialog open={removing !== undefined} title="Delete to-do" onClose={() => { setRemoving(undefined); }} busy={busy} confirmLabel="Delete" destructive {...error ? { error } : {}} onConfirm={() => {
      if (!removing) return; const target = removing; setBusy(true); setError('');
      client.remove(target).then(() => { setTasks(current => current.filter(task => task.id !== target.id)); setRemoving(undefined); }).finally(() => { setBusy(false); }).catch((reason: unknown) => { setError(errorText(reason)); });
    }}>This permanently deletes “{removing?.title}”.</ConfirmDialog>
  </main>;
}
