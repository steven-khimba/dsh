import { afterEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ controllers: [] as Array<Record<string, unknown>> }));
vi.mock('../apps/gateway/public/private-drafts.js', () => ({
  createDraftController: (options: Record<string, unknown>) => {
    const controller = {
      options, restore: vi.fn(async () => null),
      change: vi.fn(), flush: vi.fn(async () => null), dispose: vi.fn(),
      committed: vi.fn(), discard: vi.fn(async () => {}), resolveConflict: vi.fn(),
    };
    mock.controllers.push(controller);
    return controller;
  },
}));
// @ts-expect-error Browser-native module.
import { createEstateFormDrafts } from '../apps/gateway/public/estate-form-drafts.js';

class Node {
  children: Node[] = [];
  dataset: Record<string, string> = {};
  events = new Map<string, () => void>();
  textContent = '';
  className = '';
  hidden = false;
  type = '';
  parent: Node | null = null;
  setAttribute() {}
  append(...children: Node[]) { for (const child of children) { child.parent = this; this.children.push(child); } }
  prepend(child: Node) { child.parent = this; this.children.unshift(child); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this); }
  addEventListener(name: string, handler: () => void) { this.events.set(name, handler); }
  querySelector(selector: string): Node | null {
    const matches = (node: Node) => selector.startsWith('.')
      ? node.className === selector.slice(1)
      : selector === '[data-estate-discard-draft]' && 'estateDiscardDraft' in node.dataset;
    for (const child of this.children) {
      if (matches(child)) return child;
      const match = child.querySelector(selector);
      if (match) return match;
    }
    return null;
  }
}
function form(initial: string) {
  const result = Object.assign(new Node(), {
    id: 'estate-details-form',
    control: { name: 'address', dataset: {}, type: 'text', value: initial, labels: [{ textContent: 'Address' }] },
    querySelectorAll() { return [this.control]; },
  });
  return result;
}
function fixture() {
  vi.stubGlobal('document', { createElement: () => new Node() });
  let revision = 1;
  let current = form('Original');
  const manager = createEstateFormDrafts({
    request: vi.fn(), getIdentity: () => ({ userId: 'user', organisationId: 'agency' }),
    descriptor: () => ({ id: 'property-details:one', kind: 'property-details', resourceId: 'one', baseRevision: revision }),
  });
  const root = { querySelectorAll: () => [current] };
  manager.bind(root);
  const controller = mock.controllers.at(-1)!;
  return {
    manager, controller, current: () => current,
    update(value: string) { current.control.value = value; current.events.get('input')?.(); },
    remount(value: string, version = revision) { revision = version; current = form(value); manager.bind(root); },
  };
}

describe('estate form draft recovery', () => {
  afterEach(() => { vi.unstubAllGlobals(); mock.controllers.length = 0; });
  it('retains explicitly resolved draft values through later rerenders', () => {
    const ui = fixture();
    ui.update('My address');
    ui.remount('A colleague’s address', 2);
    const conflict = ui.current().querySelector('.estate-draft-conflict')!;
    expect(conflict.children[1]?.children[0]?.textContent).toContain('Shared record: A colleague’s address');
    conflict.children[2]?.events.get('click')?.();
    expect(ui.current().control.value).toBe('My address');
    ui.remount('A colleague’s address', 2);
    expect(ui.current().control.value).toBe('My address');
    expect(ui.current().querySelector('.estate-draft-conflict')).toBeNull();
    ui.manager.reset();
  });

  it('compares only edited fields and keeps the fresh shared baseline', () => {
    const ui = fixture();
    ui.update('My address');
    ui.remount('Current shared address', 2);
    expect(ui.current().querySelector('.estate-draft-conflict')).not.toBeNull();
    expect(ui.current().control.value).toBe('Current shared address');
    expect(ui.manager.hasChanges(ui.current())).toBe(true);
    const conflict = ui.current().querySelector('.estate-draft-conflict')!;
    conflict.children[3]?.events.get('click')?.();
    expect(ui.current().control.value).toBe('Current shared address');
    expect(ui.manager.hasChanges(ui.current())).toBe(false);
    ui.manager.reset();
  });
});
