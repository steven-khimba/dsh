import { createScheduleDraftManager, type NativeScheduleDraftProps } from './native-schedule-drafts.js';
import type { DraftIdentitySource } from './native-drafts.js';
import {
  preferredScheduleWorkspace,
  scheduleReview,
  workspacePathChoice,
  type ScheduleLabelCatalog,
  type ScheduleLabelName,
  type ScheduleWorkspace,
} from './schedule-ux-model.js';
import {
  applyNativeScheduleBridge,
  type ScheduleComponent as Component,
  type ScheduleUnknownRecord as UnknownRecord,
} from './schedule-ux-bridge.js';

interface ReactRef<T> { current: T }
interface ReactApi {
  createElement(type: unknown, props?: UnknownRecord | null, ...children: unknown[]): unknown;
  useLayoutEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useRef<T>(value: T): ReactRef<T>;
}

interface NativeScheduleModule { apply(context: unknown): void }
interface ScheduleUxConfig { readonly hostedWorkspaceRoot?: string; readonly useDraftIdentity?: DraftIdentitySource }

interface ScheduleSessionsSnapshot {
  readonly byId: Readonly<Record<string, { readonly id: string; readonly retainedBy?: Readonly<Record<string, number | undefined>> } | undefined>>;
}

interface ScheduleWorkspacesSnapshot {
  readonly items: readonly ScheduleWorkspace[];
}

interface ScheduleComponentProps extends UnknownRecord {
  readonly useSessions: (selector: (snapshot: ScheduleSessionsSnapshot) => ScheduleSessionsSnapshot) => ScheduleSessionsSnapshot;
  readonly useWorkspaces: (selector: (snapshot: ScheduleWorkspacesSnapshot) => ScheduleWorkspacesSnapshot) => ScheduleWorkspacesSnapshot;
}

const STYLE_ID = 'dsh-office-schedule-ux';
const STYLE = `
[data-office-schedule-root] [data-office-schedule-behaviour-row] { order: 30; display: none; }
[data-office-schedule-root][data-office-schedule-advanced="true"] [data-office-schedule-behaviour-row] { display: flex; }
[data-office-schedule-root] [data-office-schedule-workspace-row] { order: 10; }
[data-office-schedule-root] [data-office-schedule-advanced-toggle] { order: 20; width: 100%; min-height: 42px; padding: 0; color: var(--dsw-alias-label-secondary); text-align: left; background: transparent; border: 0; cursor: pointer; }
[data-office-schedule-root] [data-office-schedule-draft-status] { padding: 6px 14px; font-size: 13px; color: var(--dsw-alias-label-secondary); }
[data-office-schedule-root] [data-office-schedule-review] { margin-top: 20px; padding: 14px 16px; border: .5px solid var(--dsw-alias-border-l3); border-radius: 14px; background: var(--dsw-alias-bg-layer-1); }
[data-office-schedule-root] [data-office-schedule-review] h3 { margin: 0 0 8px; font-size: 14px; font-weight: 500; }
[data-office-schedule-root] [data-office-schedule-review] p { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
[data-office-schedule-root] [data-office-schedule-review] strong { color: var(--dsw-alias-label-primary); font-weight: 500; }
`;

function text(element: Element | null | undefined): string {
  return element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function matchesLabel(labels: ScheduleLabelCatalog, name: ScheduleLabelName, value: string): boolean {
  return labels[name].includes(value);
}

function buttonWithLabel(root: ParentNode, labels: ScheduleLabelCatalog, name: ScheduleLabelName): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find(button => {
    const marker = Array.from(button.querySelectorAll('span')).find(span => matchesLabel(labels, name, text(span)));
    return marker !== undefined;
  });
}

function selectedValue(root: ParentNode, labels: ScheduleLabelCatalog, name: ScheduleLabelName): string | undefined {
  const ariaButton = Array.from(root.querySelectorAll<HTMLButtonElement>('button[aria-label]'))
    .find(button => matchesLabel(labels, name, button.getAttribute('aria-label') ?? ''));
  if (ariaButton !== undefined) return text(ariaButton.querySelector('span')) || text(ariaButton);
  const button = buttonWithLabel(root, labels, name);
  if (button === undefined) return undefined;
  const marker = Array.from(button.querySelectorAll('span')).find(span => matchesLabel(labels, name, text(span)));
  const value = text(button).slice(text(marker).length).trim();
  return value === '' ? undefined : value;
}

function rowOf(button: HTMLButtonElement | undefined): HTMLElement | undefined {
  const parent = button?.parentElement;
  return parent instanceof HTMLElement ? parent : undefined;
}

function labelledControlValue(
  root: ParentNode,
  labels: ScheduleLabelCatalog,
  name: ScheduleLabelName,
  selector: 'input' | 'textarea',
): string | undefined {
  const labelElement = Array.from(root.querySelectorAll('label')).find(element => matchesLabel(labels, name, text(element)));
  const control = labelElement?.parentElement?.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
    ?? labelElement?.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  const value = control?.value.replace(/\s+/g, ' ').trim();
  return value === '' ? undefined : value;
}

function templateValue(value: string, templates: readonly string[]): string | undefined {
  for (const template of templates) {
    const marker = '{weekday}';
    const index = template.indexOf(marker);
    if (index < 0) continue;
    const before = template.slice(0, index);
    const after = template.slice(index + marker.length);
    if (value.startsWith(before) && value.endsWith(after)) return value.slice(before.length, value.length - after.length).trim();
  }
  return undefined;
}

function visibleRuleDetails(form: HTMLFieldSetElement, labels: ScheduleLabelCatalog): string[] {
  const details: string[] = [];
  const interval = labelledControlValue(form, labels, 'interval', 'input');
  if (interval !== undefined) details.push(`Interval: ${interval}`);
  const monthDay = labelledControlValue(form, labels, 'monthDay', 'input');
  if (monthDay !== undefined) details.push(`Day of the month: ${monthDay}`);
  const weekdays = Array.from(form.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]'))
    .map(button => button.getAttribute('aria-label') ?? '')
    .map(label => templateValue(label, labels.weekdayOption))
    .filter((label): label is string => label !== undefined)
    .filter(Boolean);
  if (weekdays.length > 0) details.push(`Days: ${weekdays.join(', ')}`);
  const customRule = labelledControlValue(form, labels, 'customRule', 'textarea');
  if (customRule !== undefined) details.push(`Rule: ${customRule}`);
  return details;
}

function setReview(root: HTMLElement, form: HTMLFieldSetElement, labels: ScheduleLabelCatalog): void {
  const host = form.parentElement;
  if (host === null) return;
  for (const stale of Array.from(root.querySelectorAll<HTMLElement>('[data-office-schedule-review]'))) {
    if (stale.parentElement !== host) stale.remove();
  }
  let review = host.querySelector<HTMLElement>('[data-office-schedule-review]');
  if (review === null) {
    review = document.createElement('section');
    review.dataset.officeScheduleReview = '';
    const heading = document.createElement('h3');
    heading.textContent = 'Review before saving';
    const when = document.createElement('p');
    when.dataset.officeScheduleWhen = '';
    const result = document.createElement('p');
    result.dataset.officeScheduleResult = '';
    review.append(heading, when, result);
    host.append(review);
  }
  const summary = scheduleReview({
    repeat: selectedValue(form, labels, 'repeat') ?? '',
    details: visibleRuleDetails(form, labels),
    date: selectedValue(form, labels, 'date'),
    time: selectedValue(form, labels, 'time'),
    timeZone: selectedValue(form, labels, 'zone'),
    workspace: selectedValue(form, labels, 'workspace') ?? '',
    sessionBehaviour: selectedValue(form, labels, 'behaviour'),
  });
  const when = review.querySelector<HTMLElement>('[data-office-schedule-when]');
  const result = review.querySelector<HTMLElement>('[data-office-schedule-result]');
  if (when !== null && text(when) !== `When: ${summary.when}`) {
    when.replaceChildren(Object.assign(document.createElement('strong'), { textContent: 'When: ' }), summary.when);
  }
  if (result !== null && text(result) !== `Result: ${summary.result}`) {
    result.replaceChildren(Object.assign(document.createElement('strong'), { textContent: 'Result: ' }), summary.result);
  }
}

function installAdvancedControl(root: HTMLElement, form: HTMLFieldSetElement, labels: ScheduleLabelCatalog): void {
  const behaviour = buttonWithLabel(form, labels, 'behaviour');
  const workspace = buttonWithLabel(form, labels, 'workspace');
  const behaviourRow = rowOf(behaviour);
  const workspaceRow = rowOf(workspace);
  const group = behaviourRow?.parentElement;
  if (behaviourRow === undefined || workspaceRow === undefined || group == null) return;
  behaviourRow.dataset.officeScheduleBehaviourRow = '';
  workspaceRow.dataset.officeScheduleWorkspaceRow = '';
  if (group.querySelector('[data-office-schedule-advanced-toggle]') !== null) return;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.dataset.officeScheduleAdvancedToggle = '';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'Advanced ›';
  toggle.addEventListener('click', () => {
    const expanded = root.dataset.officeScheduleAdvanced !== 'true';
    root.dataset.officeScheduleAdvanced = String(expanded);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? 'Advanced ⌄' : 'Advanced ›';
  });
  group.append(toggle);
}

function chooseWorkspace(
  form: HTMLFieldSetElement,
  workspace: ScheduleWorkspace | undefined,
  timers: Set<number>,
  labels: ScheduleLabelCatalog,
  nativeDefaultWorkspace: string,
  beforeDefault: (path: string) => boolean,
): void {
  if (workspace === undefined || workspace.path === nativeDefaultWorkspace || form.dataset.officeScheduleWorkspaceDefaulted !== undefined) return;
  const name = form.querySelector<HTMLInputElement>('input');
  const instruction = form.querySelector<HTMLTextAreaElement>('textarea');
  if ((name?.value ?? '') !== '' || (instruction?.value ?? '') !== '') return;
  const button = buttonWithLabel(form, labels, 'workspace');
  if (button === undefined) return;
  form.dataset.officeScheduleWorkspaceDefaulted = 'pending';
  button.click();
  let attempts = 0;
  const timer = window.setInterval(() => {
    attempts += 1;
    const choice = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(item => {
      return workspacePathChoice(Array.from(item.querySelectorAll('span'), span => text(span)), workspace.path);
    });
    if (choice !== undefined) {
      window.clearInterval(timer);
      timers.delete(timer);
      if (beforeDefault(workspace.path)) choice.click();
      else button.click();
      form.dataset.officeScheduleWorkspaceDefaulted = workspace.path;
    } else if (attempts >= 20) {
      window.clearInterval(timer);
      timers.delete(timer);
      delete form.dataset.officeScheduleWorkspaceDefaulted;
    }
  }, 25);
  timers.add(timer);
}

function enhance(
  root: HTMLElement, workspace: ScheduleWorkspace | undefined, timers: Set<number>, labels: ScheduleLabelCatalog,
  nativeDefaultWorkspace: string, beforeDefault: (path: string) => boolean,
): void {
  const form = root.querySelector<HTMLFieldSetElement>('fieldset');
  if (form === null) {
    for (const review of Array.from(root.querySelectorAll('[data-office-schedule-review]'))) review.remove();
    for (const timer of timers) window.clearInterval(timer);
    timers.clear();
    return;
  }
  installAdvancedControl(root, form, labels);
  chooseWorkspace(form, workspace, timers, labels, nativeDefaultWorkspace, beforeDefault);
  setReview(root, form, labels);
}

function requestManualForm(root: HTMLElement, timers: Set<number>, labels: ScheduleLabelCatalog): void {
  const more = Array.from(root.querySelectorAll<HTMLButtonElement>('button[aria-label]'))
    .find(button => matchesLabel(labels, 'moreCreate', button.getAttribute('aria-label') ?? ''));
  if (more === undefined) return;
  more.click();
  let attempts = 0;
  const timer = window.setInterval(() => {
    attempts += 1;
    const manual = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(item => matchesLabel(labels, 'manualCreate', text(item)));
    if (manual !== undefined) {
      window.clearInterval(timer);
      timers.delete(timer);
      manual.click();
    } else if (attempts >= 20) {
      window.clearInterval(timer);
      timers.delete(timer);
    }
  }, 25);
  timers.add(timer);
}

function scheduleComponent(React: ReactApi, NativeComponent: Component, hostedWorkspaceRoot: string, labels: () => ScheduleLabelCatalog, useDraftIdentity?: DraftIdentitySource): Component {
  return function OfficeScheduleUx(rawProps: UnknownRecord): unknown {
    const props = rawProps as ScheduleComponentProps;
    const sessions = props.useSessions(snapshot => snapshot);
    const workspaces = props.useWorkspaces(snapshot => snapshot);
    const workspace = preferredScheduleWorkspace(sessions.byId, workspaces.items, hostedWorkspaceRoot);
    // Match the pinned Harness scheduler's projectChoices default.
    const nativeDefaultWorkspace = (workspaces.items.find(item => item.title === 'default-workspace') ?? workspaces.items[0])?.path ?? '';
    const rootRef = React.useRef<HTMLElement | null>(null);
    const draftProps = rawProps as NativeScheduleDraftProps;
    const identity = useDraftIdentity?.() ?? null;
    const editorDrafts = draftProps.useStore?.(state => state.drafts);
    const draftManager = React.useRef<ReturnType<typeof createScheduleDraftManager> | null>(null);
    const draftActions = React.useRef(draftProps.actions);
    draftActions.current = draftProps.actions;
    const hasDraftActions = draftProps.actions !== undefined;
    React.useLayoutEffect(() => {
      if (!rootRef.current || !identity || !hasDraftActions) return;
      const manager = createScheduleDraftManager(identity, rootRef.current, {
        setDraft: (key, entry) => draftActions.current?.setDraft(key, entry),
        clearDraft: key => draftActions.current?.clearDraft(key),
      });
      draftManager.current = manager;
      return () => { manager.dispose(); draftManager.current = null; };
    }, [identity?.userId, identity?.organisationId, hasDraftActions]);
    React.useLayoutEffect(() => {
      if (editorDrafts) draftManager.current?.update(editorDrafts, nativeDefaultWorkspace);
    }, [editorDrafts, identity?.userId, identity?.organisationId, nativeDefaultWorkspace]);
    const timersRef = React.useRef(new Set<number>());

    React.useLayoutEffect(() => {
      const root = rootRef.current;
      if (root === null) return;
      let frame = 0;
      const refresh = () => {
        window.cancelAnimationFrame(frame);
        frame = window.requestAnimationFrame(() => enhance(root, workspace, timersRef.current, labels(), nativeDefaultWorkspace,
          path => draftManager.current?.defaultWorkspace(path) ?? true));
      };
      const observer = new MutationObserver(refresh);
      observer.observe(root, { subtree: true, childList: true, characterData: true });
      root.addEventListener('input', refresh);
      root.addEventListener('change', refresh);
      refresh();
      return () => {
        observer.disconnect();
        root.removeEventListener('input', refresh);
        root.removeEventListener('change', refresh);
        window.cancelAnimationFrame(frame);
        for (const timer of timersRef.current) window.clearInterval(timer);
        timersRef.current.clear();
      };
    }, [workspace?.path, nativeDefaultWorkspace]);

    return React.createElement('div', {
      ref: rootRef,
      'data-office-schedule-root': '',
      'data-office-schedule-advanced': 'false',
      onClickCapture: (event: Event) => {
        const target = event.target;
        const button = target instanceof Element ? target.closest('button') : null;
        const currentLabels = labels();
        if (!(button instanceof HTMLButtonElement) || !matchesLabel(currentLabels, 'newTask', text(button))) return;
        const group = button.closest('[role="group"]');
        if (!matchesLabel(currentLabels, 'createGroup', group?.getAttribute('aria-label') ?? '')) return;
        event.preventDefault();
        event.stopPropagation();
        requestManualForm(rootRef.current ?? button, timersRef.current, currentLabels);
      },
    }, React.createElement(NativeComponent, rawProps));
  };
}

/**
 * Apply the exact-version native scheduler through first-party presentation
 * seams. Native remotes, validation, recurrence, pause/resume and history stay
 * authoritative; only its English copy and mounted `main:schedules` face change.
 */
export function applyScheduleUx(
  context: unknown,
  React: ReactApi,
  nativeSchedule: NativeScheduleModule,
  options: ScheduleUxConfig = {},
): void {
  if (typeof document !== 'undefined' && document.getElementById(STYLE_ID) === null) {
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE;
    document.head.append(style);
  }
  applyNativeScheduleBridge(
    context,
    nativeSchedule,
    (component, labels) => scheduleComponent(React, component, options.hostedWorkspaceRoot ?? '/workspace', labels, options.useDraftIdentity),
  );
}
