import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { createTodoClient, downloadTodoFile, type TodoChange, type TodoChecklistItem, type TodoFields, type TodoPriority, type TodoSource, type TodoStatus, type TodoTask } from '../../adapters/todo-client.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { subscribeTodoInvalidation } from '../../adapters/todo-invalidation.js';
import type { FeatureProps } from '../../contracts/application.js';
import { Dialog, ConfirmDialog } from '../../shared/Dialog.js';
import { encodeEntityRouteSegment } from '../../contracts/entity-route.js';
import { dateInTimeZone } from '../../shared/date-time.js';
import { PageHeader } from '../../shared/PageHeader.js';
import './todo.css';

const columns: readonly { id: TodoStatus; label: string }[] = [
  { id: 'todo', label: 'To do' }, { id: 'in_progress', label: 'In progress' },
  { id: 'waiting', label: 'Waiting' }, { id: 'done', label: 'Done' },
];
const errorText = (error: unknown) => error instanceof OfficeRequestError && error.status === 409
  ? 'This task changed elsewhere. The latest version has been loaded.' : error instanceof Error ? error.message : 'Something went wrong. Please try again.';

type Filter = 'all' | 'today' | 'overdue' | 'high';
type Editor = { task: TodoTask; title: string; notes: string; dueDate: string; priority: TodoPriority; checklist: TodoChecklistItem[]; sources: TodoSource[]; newCheck: string };
const editorFor = (task: TodoTask): Editor => ({ task, title: task.title, notes: task.notes, dueDate: task.dueDate ?? '', priority: task.priority, checklist: [...task.checklist], sources: [...task.sources], newCheck: '' });

export function TodoPage(props: FeatureProps & { readonly onStartConversation?: (task: TodoTask, propertyId?: string) => Promise<void> }) {
  const client = useMemo(() => createTodoClient(props.client), [props.client]);
  const active = usePanelActive();
  const loadGeneration = useRef(0);
  const createRequest = useRef<string | undefined>(undefined);
  const [changes, setChanges] = useState<readonly TodoChange[]>([]);
  const [tasks, setTasks] = useState<readonly TodoTask[]>([]);
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [boardRevision, setBoardRevision] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [archived, setArchived] = useState(false);
  const [view, setView] = useState<'board' | 'list'>('board');
  const [proactive, setProactive] = useState(true);
  const [timeZone, setTimeZone] = useState('Europe/Dublin');
  const [zoneDraft, setZoneDraft] = useState('Europe/Dublin');
  const [title, setTitle] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const [removing, setRemoving] = useState<TodoTask>();
  const [dragged, setDragged] = useState<string>();
  const [conversationTask, setConversationTask] = useState<TodoTask>();
  const [conversationProperty, setConversationProperty] = useState('');

  const load = useCallback(async (cursor?: string) => {
    const generation = ++loadGeneration.current;
    setLoading(true); setError('');
    try {
      const today = dateInTimeZone(new Date(), timeZone);
      const result = await client.list(archived, cursor, { query: query.trim(), ...(filter === 'high' ? { priority: 'high' as const } : {}), ...(filter === 'today' ? { dueOn: today } : {}), ...(filter === 'overdue' ? { dueBefore: today } : {}) });
      if (generation !== loadGeneration.current) return;
      setTasks(current => cursor ? [...current, ...result.tasks] : result.tasks);
      setNext(result.nextCursor ?? undefined); setBoardRevision(result.boardRevision);
      client.recent().then(items => { if (generation === loadGeneration.current) setChanges(items); }).catch((reason: unknown) => { if (generation === loadGeneration.current) setError(errorText(reason)); });
    } catch (reason) { if (generation === loadGeneration.current) setError(errorText(reason)); }
    finally { if (generation === loadGeneration.current) setLoading(false); }
  }, [archived, client, filter, query, timeZone]);
  useEffect(() => { if (!active) return; let cancelled = false; queueMicrotask(() => { if (!cancelled) load().catch((reason: unknown) => { setError(errorText(reason)); }); }); return () => { cancelled = true; loadGeneration.current += 1; }; }, [active, load]);
  useEffect(() => { let cancelled = false; client.preferences().then(result => { if (!cancelled) { setView(result.view); setProactive(result.proactive); setTimeZone(result.timeZone); setZoneDraft(result.timeZone); } }).catch((reason: unknown) => { if (!cancelled) setError(errorText(reason)); }); return () => { cancelled = true; }; }, [client]);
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
  const move = async (task: TodoTask, status: TodoStatus, beforeId: string | null) => {
    if (task.id === beforeId) return;
    loadGeneration.current += 1; setBusy(true); setError('');
    try { const result = await client.move(task, boardRevision, status, beforeId); setBoardRevision(result.boardRevision); await load(); }
    catch (reason) { if (reason instanceof OfficeRequestError && reason.status === 409) await load(); setError(errorText(reason)); }
    finally { setBusy(false); }
  };
  const add = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); const submitted = title; const value = submitted.trim(); if (!value || busy) return;
    const requestId = createRequest.current ??= crypto.randomUUID();
    loadGeneration.current += 1; setBusy(true); setError('');
    try { const task = await client.create(value, undefined, requestId); setTasks(current => [task, ...current]); if (createRequest.current === requestId) createRequest.current = undefined; setTitle(current => current === submitted ? '' : current); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  };
  const save = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!editor || !editor.title.trim()) return;
    const updated = await mutate(editor.task, { title: editor.title.trim(), notes: editor.notes, dueDate: editor.dueDate || null, priority: editor.priority, checklist: editor.checklist, ...(editor.sources.length !== editor.task.sources.length ? { sources: editor.sources } : {}) });
    if (updated) setEditor(undefined);
  };
  const visible = tasks.filter(task => {
    const text = query.trim().toLocaleLowerCase();
    if (text && !`${task.title} ${task.notes}`.toLocaleLowerCase().includes(text)) return false;
    if (filter === 'high' && task.priority !== 'high') return false;
    if (filter === 'today' && (task.dueDate !== dateInTimeZone(new Date(), timeZone) || task.status === 'done')) return false;
    if (filter === 'overdue' && (!task.dueDate || task.dueDate >= dateInTimeZone(new Date(), timeZone) || task.status === 'done')) return false;
    return true;
  });
  const openSource = async (task: TodoTask, index: number) => {
    const source = await client.source(task, index);
    const org = props.profile.organisationId;
    if (source.type === 'message' && typeof source['parentId'] === 'string') { await props.onLaunch({ sessionId: source['parentId'] }); return; }
    if (source.type === 'calendar') { props.onNavigate(`#calendar/event/${encodeURIComponent(source.id)}`); return; }
    if (source.type === 'email') { props.onNavigate('#email'); return; }
    if (source.type === 'file' && !(typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:'))) { downloadTodoFile(source.id); return; }
    if (!org) throw new Error('The selected organisation is unavailable.');
    const orgPart = encodeEntityRouteSegment(org);
    if (source.type === 'person') { props.onNavigate(`#people/${orgPart}/${encodeEntityRouteSegment(source.id)}`); return; }
    const propertyId = source.type === 'property' ? source.id : source.type === 'file' && typeof source['parentId'] === 'string' && source['parentId'].startsWith('crm:') ? source['parentId'].slice(4) : typeof source['parentId'] === 'string' ? source['parentId'] : undefined;
    if (propertyId && ['property', 'crm_task', 'enquiry', 'marketing', 'file'].includes(source.type)) {
      const tab = source.type === 'file' ? 'documents' : source.type === 'marketing' ? 'marketing' : source.type === 'property' ? 'overview' : 'work';
      props.onNavigate(`#properties/${orgPart}/${encodeEntityRouteSegment(propertyId)}/${tab}`); return;
    }
    throw new Error('This linked item cannot be opened from To-Do yet.');
  };
  const propertyIds = (task: TodoTask) => [...new Set(task.sources.flatMap(source => {
    if (source.type === 'property') return [source.id];
    if (['crm_task', 'enquiry', 'marketing'].includes(source.type) && typeof source['parentId'] === 'string') return [source['parentId']];
    return [];
  }))];
  const startConversation = (task: TodoTask) => {
    const ids = propertyIds(task);
    if (ids.length > 1) { setConversationTask(task); setConversationProperty(ids[0] ?? ''); return; }
    if (props.onStartConversation) props.onStartConversation(task, ids[0]).catch((reason: unknown) => { setError(errorText(reason)); });
  };
  const changeView = (value: 'board' | 'list') => {
    client.setPreferences({ view: value }).then(result => { setView(result.view); }).catch((reason: unknown) => { setError(errorText(reason)); });
  };
  const card = (task: TodoTask) => <article className="todo-card" key={task.id} draggable={!archived && !busy}
    onDragStart={() => { setDragged(task.id); }} onDragEnd={() => { setDragged(undefined); }}
    onDragOver={event => { if (!archived) event.preventDefault(); }} onDrop={event => { event.preventDefault(); event.stopPropagation(); const moving = tasks.find(item => item.id === dragged); setDragged(undefined); if (moving) move(moving, task.status, task.id).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
    <div className="todo-card__top"><button type="button" className="todo-card__title" onClick={() => { setEditor(editorFor(task)); }}>{task.title}</button>
      {!archived ? <label className="todo-card__check"><input type="checkbox" aria-label={`Complete ${task.title}`} checked={task.status === 'done'} disabled={busy}
        onChange={event => { mutate(task, { status: event.target.checked ? 'done' : 'todo' }).catch((reason: unknown) => { setError(errorText(reason)); }); }} /></label> : null}</div>
    {task.notes ? <p className="todo-card__notes">{task.notes}</p> : null}
    <div className="todo-card__meta">{task.dueDate ? <span className={task.status !== 'done' && task.dueDate < dateInTimeZone(new Date(), timeZone) ? 'todo-card__overdue' : ''}>{task.dueDate}</span> : null}
      {task.priority === 'high' ? <span className="todo-card__priority">High priority</span> : null}
      {task.checklist.length ? <span>{task.checklist.filter(item => item.done).length}/{task.checklist.length} steps</span> : null}
      {task.sources.length ? <span>{task.sources.length} linked</span> : null}</div>
    <div className="todo-card__actions">{!archived ? <label><span className="todo-sr-only">Move {task.title}</span><select aria-label={`Move ${task.title}`} value={task.status} disabled={busy} onChange={event => { mutate(task, { status: event.target.value as TodoStatus }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>{columns.map(column => <option key={column.id} value={column.id}>{column.label}</option>)}</select></label> : null}
      {props.onStartConversation && !archived ? <button type="button" disabled={busy} onClick={() => { startConversation(task); }}>Start conversation</button> : null}
      {archived ? <><button type="button" disabled={busy} onClick={() => { mutate(task, { archived: false }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Restore</button><button type="button" disabled={busy} onClick={() => { setRemoving(task); }}>Delete</button></> : <button type="button" disabled={busy} onClick={() => { mutate(task, { archived: true }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Archive</button>}</div>
  </article>;

  return <main className="todo-page">
    <PageHeader title="To-Do" description="A clear view of what needs your attention." />
    <form className="todo-quick" onSubmit={event => { add(event).catch((reason: unknown) => { setError(errorText(reason)); }); }}><label className="todo-sr-only" htmlFor="todo-quick-title">New to-do</label><input id="todo-quick-title" maxLength={200} value={title} onChange={event => { createRequest.current = undefined; setTitle(event.target.value); }} placeholder="Add a to-do…" /><button type="submit" disabled={busy || !title.trim()}>Add to-do</button></form>
    <div className="todo-toolbar"><div className="todo-toolbar__views" role="group" aria-label="To-Do view"><button type="button" aria-pressed={view === 'board'} onClick={() => { changeView('board'); }}>Board</button><button type="button" aria-pressed={view === 'list'} onClick={() => { changeView('list'); }}>List</button></div>
      <label><span className="todo-sr-only">Search to-dos</span><input type="search" value={query} onChange={event => { setQuery(event.target.value); }} placeholder="Search to-dos" /></label>
      <label><span className="todo-sr-only">Filter to-dos</span><select value={filter} onChange={event => { setFilter(event.target.value as Filter); }}><option value="all">All tasks</option><option value="today">Due today</option><option value="overdue">Overdue</option><option value="high">High priority</option></select></label>
      <button type="button" className="todo-archive-toggle" aria-pressed={archived} onClick={() => { setArchived(value => !value); }}>{archived ? 'Back to tasks' : 'Archive'}</button></div>
    <label className="todo-proactive"><input type="checkbox" checked={proactive} onChange={event => { const value = event.target.checked; client.setPreferences({ proactive: value }).then(result => { setProactive(result.proactive); }).catch((reason: unknown) => { setError(errorText(reason)); }); }} /> Let the assistant maintain to-dos during conversations</label>
    <details className="todo-zone"><summary>Time zone · {timeZone}</summary><form onSubmit={event => { event.preventDefault(); const zone = zoneDraft.trim(); try { dateInTimeZone(new Date(), zone); } catch { setError('Enter a valid time zone, such as Europe/Dublin.'); return; } client.setPreferences({ timeZone: zone }).then(result => { setTimeZone(result.timeZone); setZoneDraft(result.timeZone); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}><label>Workspace time zone<input value={zoneDraft} onChange={event => { setZoneDraft(event.target.value); }} /></label><button type="submit">Save time zone</button></form></details>
    {error ? <p className="todo-error" role="alert">{error}</p> : null}
    {loading && !tasks.length ? <p className="todo-message" role="status">Loading your to-dos…</p> : null}
    {!loading && !visible.length ? <p className="todo-message">{query || filter !== 'all' ? 'No to-dos match these filters.' : archived ? 'No archived to-dos.' : 'Your board is clear. Add a to-do to get started.'}</p> : null}
    {view === 'board' && !archived ? <><p className="todo-board-hint">Swipe to see all columns</p><div className="todo-board" role="region" aria-label="To-do board" tabIndex={0}>{columns.map(column => {
      const items = visible.filter(task => task.status === column.id);
      return <section className="todo-column" key={column.id} onDragOver={event => { event.preventDefault(); }} onDrop={event => { event.preventDefault(); const task = tasks.find(item => item.id === dragged); setDragged(undefined); if (task) move(task, column.id, null).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
        <header><h2>{column.label}</h2><span aria-label={`${String(items.length)} shown`}>{items.length}{next ? ' shown' : ''}</span></header><div className="todo-column__items">{items.map(card)}</div></section>;
    })}</div></> : <div className="todo-list">{visible.map(card)}</div>}
    {changes.length ? <details className="todo-changes"><summary>Recent assistant changes</summary><ul>{changes.map(change => <li key={change.receiptId}><span>{change.title} <button type="button" onClick={() => { props.onLaunch({ sessionId: change.rootSessionId }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>From conversation</button></span><time dateTime={change.createdAt}>{new Date(change.createdAt).toLocaleDateString('en-IE')}</time>{change.undoable ? <button type="button" disabled={busy} onClick={() => { setBusy(true); client.undo(change.receiptId).then(() => load()).catch((reason: unknown) => { setError(errorText(reason)); }).finally(() => { setBusy(false); }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Undo</button> : null}</li>)}</ul></details> : null}
    {next ? <button type="button" className="todo-more" disabled={loading} onClick={() => { load(next).catch((reason: unknown) => { setError(errorText(reason)); }); }}>{loading ? 'Loading…' : 'Load more'}</button> : null}
    <Dialog open={editor !== undefined} title="Edit to-do" onClose={() => { setEditor(undefined); }} busy={busy} presentation="editor">{editor ? <form className="todo-editor" onSubmit={event => { save(event).catch((reason: unknown) => { setError(errorText(reason)); }); }}>
      {error ? <p className="todo-error" role="alert">{error}</p> : null}
      <label>Title<input required maxLength={200} value={editor.title} onChange={event => { setEditor({ ...editor, title: event.target.value }); }} /></label>
      <label>Notes<textarea rows={4} maxLength={10000} value={editor.notes} onChange={event => { setEditor({ ...editor, notes: event.target.value }); }} /></label>
      <div className="todo-editor__row"><label>Due date<input type="date" value={editor.dueDate} onChange={event => { setEditor({ ...editor, dueDate: event.target.value }); }} /></label><label>Priority<select value={editor.priority} onChange={event => { setEditor({ ...editor, priority: event.target.value as TodoPriority }); }}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></label></div>
      {editor.task.conversations.length ? <fieldset><legend>Conversations</legend>{editor.task.conversations.map((sessionId, index) => <button type="button" className="todo-source" key={sessionId} onClick={() => { props.onLaunch({ sessionId }).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Open conversation {index + 1}</button>)}</fieldset> : null}
      {editor.sources.length ? <fieldset><legend>Linked items</legend>{editor.sources.map(source => <div className="todo-source-row" key={`${source.type}:${source.id}`}><button type="button" className="todo-source" onClick={() => { const index = editor.task.sources.indexOf(source); if (index >= 0) openSource(editor.task, index).catch((reason: unknown) => { setError(errorText(reason)); }); }}>{source.type.replaceAll('_', ' ')} · {source.id}</button><button type="button" aria-label={`Unlink ${source.type} ${source.id}`} onClick={() => { setEditor({ ...editor, sources: editor.sources.filter(item => item !== source) }); }}>Unlink</button></div>)}</fieldset> : null}
      <fieldset><legend>Checklist</legend>{editor.checklist.map(item => <div className="todo-check" key={item.id}><input type="checkbox" aria-label={`Complete ${item.title}`} checked={item.done} onChange={event => { setEditor({ ...editor, checklist: editor.checklist.map(entry => entry.id === item.id ? { ...entry, done: event.target.checked } : entry) }); }} /><span>{item.title}</span><button type="button" onClick={() => { setEditor({ ...editor, checklist: editor.checklist.filter(entry => entry.id !== item.id) }); }} aria-label={`Remove ${item.title}`}>Remove</button></div>)}
        <div className="todo-check-add"><label className="todo-sr-only" htmlFor="todo-check-new">New checklist item</label><input id="todo-check-new" maxLength={200} value={editor.newCheck} onChange={event => { setEditor({ ...editor, newCheck: event.target.value }); }} placeholder="Add a step" /><button type="button" disabled={!editor.newCheck.trim() || editor.checklist.length >= 100} onClick={() => { setEditor({ ...editor, newCheck: '', checklist: [...editor.checklist, { id: crypto.randomUUID(), title: editor.newCheck.trim(), done: false }] }); }}>Add step</button></div></fieldset>
      <div className="todo-editor__actions"><button type="button" onClick={() => { setEditor(undefined); }} disabled={busy}>Cancel</button><button type="submit" disabled={busy || !editor.title.trim()}>Save changes</button></div>
    </form> : null}</Dialog>
    <Dialog open={conversationTask !== undefined} title="Choose property context" onClose={() => { setConversationTask(undefined); }} presentation="editor">{conversationTask ? <div className="todo-editor"><p>Choose which property this conversation should work on.</p><label>Property<select value={conversationProperty} onChange={event => { setConversationProperty(event.target.value); }}>{propertyIds(conversationTask).map(id => <option key={id} value={id}>{id}</option>)}</select></label><div className="todo-editor__actions"><button type="button" onClick={() => { setConversationTask(undefined); }}>Cancel</button><button type="button" onClick={() => { const task = conversationTask; const property = conversationProperty; setConversationTask(undefined); if (props.onStartConversation) props.onStartConversation(task, property).catch((reason: unknown) => { setError(errorText(reason)); }); }}>Continue</button></div></div> : null}</Dialog>
    <ConfirmDialog open={removing !== undefined} title="Delete to-do" onClose={() => { setRemoving(undefined); }} busy={busy} confirmLabel="Delete" destructive onConfirm={() => {
      if (!removing) return; const target = removing; setBusy(true); setError('');
      client.remove(target).then(() => { setTasks(current => current.filter(task => task.id !== target.id)); setRemoving(undefined); }).finally(() => { setBusy(false); }).catch((reason: unknown) => { setError(errorText(reason)); });
    }}>This permanently deletes “{removing?.title}”.</ConfirmDialog>
  </main>;
}
