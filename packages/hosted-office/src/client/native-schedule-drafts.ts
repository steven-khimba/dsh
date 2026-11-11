import { localDraftIds } from '../../../../apps/gateway/public/private-drafts.js';
import { createDraftController, nativeDraftRequest, showNativeDraftStatus, type DraftController, type DraftIdentity, type DraftStatus } from './native-drafts.js';

type Fields = Record<string, unknown>;
export interface ScheduleDraftEntry {
  draft: Fields;
  base?: Fields;
  initial?: Fields;
  pending?: boolean;
}
export type ScheduleDraftStore = Record<string, ScheduleDraftEntry | undefined>;
export interface NativeScheduleDraftProps {
  useStore?: (selector: (state: { drafts: ScheduleDraftStore }) => ScheduleDraftStore) => ScheduleDraftStore;
  actions?: { setDraft(key: string, entry: ScheduleDraftEntry): void; clearDraft(key: string): void };
}
type Manager = {
  update(store: ScheduleDraftStore, nativeDefaultWorkspace?: string): void;
  defaultWorkspace(path: string): boolean;
  dispose(): void;
};

function record(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : undefined;
}

function form(value: unknown): Fields | undefined {
  const fields = record(value);
  if (!fields || !['title', 'prompt', 'frequency', 'interval', 'start', 'timeZone', 'rrule', 'dailyTime', 'target', 'sessionId', 'cwd']
    .every(key => typeof fields[key] === 'string')) return undefined;
  if (!['once', 'daily', 'weekly', 'monthly', 'advanced'].includes(fields.frequency as string)
    || !['new', 'new_once', 'session'].includes(fields.target as string)
    || !Array.isArray(fields.weekdays) || !fields.weekdays.every(value => Number.isInteger(value) && value >= 1 && value <= 7)
    || typeof fields.monthDay !== 'number') return undefined;
  return fields;
}

function storedEntry(value: unknown, key: string): ScheduleDraftEntry | undefined {
  const state = record(value);
  const draft = form(state?.draft);
  if (!draft) return undefined;
  if (key === 'new') {
    const initial = form(state?.initial);
    return initial ? { draft, initial } : undefined;
  }
  const base = record(state?.base);
  const target = record(base?.target);
  if (base?.id !== key.slice(5) || typeof base.kind !== 'string' || typeof base.scheduledAt !== 'string' ||
    typeof base.title !== 'string' || typeof base.prompt !== 'string' ||
    (target?.kind === 'session' ? typeof target.sessionId !== 'string' : !record(target?.create))) return undefined;
  return { draft, base };
}

function itemKey(id: string): string | null {
  const key = id.startsWith('schedule:') ? id.slice('schedule:'.length) : null;
  return key && (key === 'new' || /^task:[\w.:-]{1,150}$/u.test(key)) ? key : null;
}

/** Mirrors the native editor store and leaves all validation and saving to Harness. */
export function createScheduleDraftManager(
  identity: DraftIdentity, root: HTMLElement, actions: NonNullable<NativeScheduleDraftProps['actions']>,
): Manager {
  const editors = new Map<string, { controller: DraftController; notice: HTMLElement }>();
  let current: ScheduleDraftStore = {};
  let active = true;
  let visibleKey: string | undefined;
  let automaticWorkspace: string | undefined;
  let editedNew = false;
  const touched = new Set<string>();

  const get = (key: string) => {
    const previous = editors.get(key);
    if (previous) return previous;
    const notice = document.createElement('div');
    notice.dataset.officeScheduleDraftStatus = '';
    notice.setAttribute('role', 'status');
    notice.hidden = true;
    root.prepend(notice);
    const onStatus = (status: DraftStatus) => {
      showNativeDraftStatus(notice, status);
      if (key !== visibleKey) notice.hidden = true;
      if (status.state !== 'conflict') return;
      const other = storedEntry(status.current?.data, key);
      const mine = current[key];
      if (!mine) return;
      const compare = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Compare scheduled task drafts';
      const otherDescription = document.createElement('p');
      otherDescription.textContent = other ? `${String(other.draft.title)} · ${String(other.draft.prompt)} · ${String(other.draft.frequency)}`
        : 'The other draft was removed.';
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.textContent = 'Keep these edits';
      keep.onclick = () => {
        const latest = current[key];
        if (latest) controller.resolveConflict(status.current, data(latest), baseRevision(latest));
      };
      compare.append(summary, otherDescription, keep);
      if (other) {
        const use = document.createElement('button');
        use.type = 'button';
        use.textContent = 'Use the other draft';
        use.onclick = () => {
          actions.setDraft(key, other);
          controller.resolveConflict(status.current, data(other), baseRevision(other));
        };
        compare.append(use);
      }
      notice.append(compare);
    };
    const controller = createDraftController({
      request: nativeDraftRequest, endpoint: '/office-drafts', identity, id: `schedule:${key}`,
      kind: 'schedule', resourceId: key === 'new' ? null : key.slice(5), onStatus,
    });
    const item = { controller, notice };
    editors.set(key, item);
    return item;
  };

  async function restore() {
    const [local, remote] = await Promise.all([
      localDraftIds(identity),
      nativeDraftRequest('/office-drafts', { organisationId: identity.organisationId })
        .then(result => (result as { drafts?: { kind?: string; id?: string }[] }).drafts ?? [])
        .catch(() => []),
    ]);
    if (!active) return;
    const ids = new Set([...local, ...remote.flatMap(item => item.kind === 'schedule' && typeof item.id === 'string' ? [item.id] : [])]);
    await Promise.all([...ids].map(async id => {
      const key = itemKey(id);
      if (!key) return;
      const snapshot = await get(key).controller.restore();
      if (!active || touched.has(key) || current[key]?.pending || !snapshot) return;
      const entry = storedEntry(snapshot.data, key);
      if (entry) {
        touched.add(key);
        if (key === 'new') editedNew = true;
        actions.setDraft(key, entry);
      }
    }));
  }
  restore().catch(() => {});
  return {
    defaultWorkspace(path) {
      if (current.new?.pending || editedNew) return false;
      automaticWorkspace = path;
      return true;
    },
    update(store, nativeDefaultWorkspace = '') {
      const before = current;
      current = store;
      for (const [key, entry] of Object.entries(store)) {
        if (!itemKey(`schedule:${key}`) || !entry || entry.pending || entry === before[key]) continue;
        if (key === 'new' && entry.initial && !editedNew) {
          const initialWorkspace = automaticWorkspace ?? (entry.initial.cwd || nativeDefaultWorkspace);
          const unchanged = JSON.stringify(entry.draft) === JSON.stringify({ ...entry.initial, cwd: initialWorkspace });
          const untouchedNativeSeed = automaticWorkspace === undefined && JSON.stringify(entry.draft) === JSON.stringify(entry.initial);
          if (unchanged || untouchedNativeSeed) continue;
        }
        touched.add(key);
        if (key === 'new') editedNew = true;
        if (visibleKey !== key) {
          const previous = visibleKey === undefined ? undefined : editors.get(visibleKey);
          if (previous) previous.notice.hidden = true;
          visibleKey = key;
        }
        const editor = get(key);
        editor.notice.hidden = !editor.notice.textContent;
        editor.controller.change(data(entry), baseRevision(entry));
      }
      for (const key of Object.keys(before)) {
        if (store[key] !== undefined) continue;
        touched.add(key);
        if (key === 'new') {
          automaticWorkspace = undefined;
          editedNew = false;
        }
        const controller = editors.get(key)?.controller;
        if (controller) controller.committed(controller.snapshot()).catch(() => {});
      }
    },
    dispose() {
      active = false;
      for (const { controller, notice } of editors.values()) {
        controller.flush().finally(() => controller.dispose()).catch(() => {});
        notice.remove();
      }
    },
  };
}

function data(entry: ScheduleDraftEntry) {
  return {
    draft: entry.draft,
    ...(entry.initial === undefined ? {} : { initial: entry.initial }),
    ...(entry.base === undefined ? {} : { base: entry.base }),
  };
}

function baseRevision(entry: ScheduleDraftEntry) {
  return typeof entry.base?.updatedAt === 'string' ? entry.base.updatedAt : null;
}
