import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { subscribeTodoInvalidation } from '../../adapters/todo-invalidation.js';
import { createTodoClient } from '../../adapters/todo-client.js';
import { errorMessage } from '../../shared/Status.js';
import { GhostIconLink } from '../../shared/GhostIconButton.js';
import { VisibilityBadge } from '../../shared/VisibilityBadge.js';

interface SummaryTask {
  readonly id: string;
  readonly title: string;
  readonly dueDate: string;
  readonly status: string;
  readonly archived: boolean;
  readonly revision: number;
}

function parseSummary(value: unknown): { tasks: SummaryTask[]; today: string } {
  if (!value || typeof value !== 'object' || !('tasks' in value) || !Array.isArray(value.tasks)) throw new Error('To-Do could not be read.');
  const today = 'today' in value && typeof value.today === 'string' ? value.today : undefined;
  if (!today || !/^\d{4}-\d{2}-\d{2}$/u.test(today)) throw new Error('To-Do could not be read.');
  const tasks = value.tasks.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('To-Do could not be read.');
    const task = item as Record<string, unknown>;
    if (typeof task['id'] !== 'string' || typeof task['title'] !== 'string' || typeof task['dueDate'] !== 'string'
      || typeof task['status'] !== 'string' || typeof task['archived'] !== 'boolean' || typeof task['revision'] !== 'number') throw new Error('To-Do could not be read.');
    return { id: task['id'], title: task['title'], dueDate: task['dueDate'], status: task['status'], archived: task['archived'], revision: task['revision'] };
  });
  return { tasks, today };
}

/** An independently refreshed projection of due tasks, never an editable task owner. */
export function TodoSummary({ client, profile, onNavigate }: FeatureProps) {
  const active = usePanelActive();
  const todoClient = useMemo(() => createTodoClient(client), [client]);
  const scope = JSON.stringify([profile.user.id, profile.organisationId]);
  const [snapshot, setSnapshot] = useState<{ scope: string; tasks: SummaryTask[]; today: string }>();
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState<string>();
  const generation = useRef(0);
  const today = snapshot?.scope === scope ? snapshot.today : '';

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const current = ++generation.current;
    client.request<unknown>('/api/todo/tasks/due-summary', { signal: controller.signal }).then(parseSummary).then(({ tasks, today: workspaceToday }) => {
      if (!controller.signal.aborted && generation.current === current) {
        setSnapshot({ scope, tasks, today: workspaceToday }); setFailure(undefined);
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted || generation.current !== current) return;
      if (error instanceof OfficeRequestError && ([401, 403, 404].includes(error.status) || error.code === 'organisation_changed')) setSnapshot(undefined);
      setFailure({ scope, message: errorMessage(error) });
    });
    return () => { controller.abort(); };
  }, [active, client, refresh, scope, todoClient]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setRefresh(value => value + 1); }, 30_000);
    return () => { window.clearInterval(timer); };
  }, [active]);

  useEffect(() => subscribeTodoInvalidation(() => { if (active) setRefresh(value => value + 1); }), [active]);

  const tasks = snapshot?.scope === scope ? snapshot.tasks : undefined;
  const message = failure?.scope === scope ? failure.message : undefined;
  const complete = async (task: SummaryTask) => {
    ++generation.current;
    setPending(task.id); setFailure(undefined);
    try {
      await todoClient.complete(task.id, task.revision);
      setSnapshot(current => current?.scope === scope ? { ...current, tasks: current.tasks.filter(item => item.id !== task.id) } : current);
    } catch (error: unknown) {
      setFailure({ scope, message: error instanceof OfficeRequestError && error.status === 409 ? 'This to-do changed. The list has been refreshed.' : errorMessage(error) });
    } finally { setPending(undefined); setRefresh(value => value + 1); }
  };

  return <section className="today-section today-section--todo" aria-labelledby="today-todo">
    <header className="section-heading"><div><div className="today-section__title"><h2 id="today-todo">To-Do</h2><VisibilityBadge visibility="private" /></div><p className="muted">Due today and overdue</p></div>
      <GhostIconLink className="today-section__action" icon="right" label="View To-Do" href="#todo" onClick={event => { event.preventDefault(); onNavigate('#todo'); }} />
    </header>
    {message ? <p role="alert" className="error-panel">{message} <button type="button" className="text-button" onClick={() => { setRefresh(value => value + 1); }}>Try again</button></p> : null}
    {!tasks && !message ? <p className="today-empty" role="status">Loading to-dos…</p> : null}
    {tasks?.length === 0 ? <p className="today-empty">Nothing due today.</p> : null}
    <ul className="today-todos">{tasks?.map(task => <li key={task.id}><button type="button" className="today-todos__complete" aria-label={`Complete ${task.title}`} disabled={pending !== undefined} onClick={() => { complete(task).catch(() => undefined); }}><span aria-hidden="true" /></button><div><strong>{task.title}</strong><span>{task.dueDate < today ? `Overdue · ${task.dueDate}` : 'Today'}</span></div></li>)}</ul>
  </section>;
}
