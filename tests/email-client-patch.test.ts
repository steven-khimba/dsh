import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { transformEmailClient } from '../runtime/patch-email-client.mjs';
// @ts-expect-error The compact email view is injected into the native client at build time.
import { createOfficeEmailUI } from '../runtime/email-client-ui.mjs';

type Element = {
  type: unknown;
  props: Record<string, unknown> & { children?: unknown };
};

function reactFixture() {
  const state: unknown[] = [];
  let cursor = 0;
  const React = {
    Fragment: Symbol('fragment'),
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Element {
      return { type, props: { ...props, children: children.length <= 1 ? children[0] : children } };
    },
    useState<T>(initial: T): [T, (next: T | ((previous: T) => T)) => void] {
      const index = cursor++;
      state[index] ??= initial;
      return [state[index] as T, next => { state[index] = typeof next === 'function' ? (next as (previous: T) => T)(state[index] as T) : next; }];
    },
  };
  const render = (node: unknown): unknown => {
    if (node === null || node === undefined || typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map(render);
    const element = node as Element;
    if (element.type === React.Fragment) return render(element.props.children);
    if (typeof element.type === 'function') return render((element.type as (props: Record<string, unknown>) => unknown)(element.props));
    return { ...element, props: { ...element.props, children: render(element.props.children) } };
  };
  return {
    React,
    renderRoot(component: () => unknown) {
      cursor = 0;
      return render(component());
    },
  };
}

function elements(node: unknown, found: Element[] = []): Element[] {
  if (node === null || node === undefined || typeof node === 'string' || typeof node === 'number') return found;
  if (Array.isArray(node)) { for (const child of node) elements(child, found); return found; }
  const element = node as Element;
  found.push(element);
  elements(element.props.children, found);
  return found;
}

function text(node: unknown): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return text((node as Element).props.children);
}

const W = {
  Page: (props: Record<string, unknown>) => ({ type: 'page', props }),
  Button: (props: Record<string, unknown>) => ({ type: 'button', props }),
  IconButton: (props: Record<string, unknown>) => ({ type: 'icon-button', props }),
  Dialog: (props: Record<string, unknown>) => ({ type: 'dialog', props }),
  Icon: (props: Record<string, unknown>) => ({ type: 'icon', props }),
  Row: (props: Record<string, unknown>) => ({ type: 'row', props }),
};

const dt = (_zh: string, en: string) => en;

describe('pinned dsh-email compact client transform', () => {
  it('transforms the installed 0.25.0 client once, preserves syntax, and remains idempotent', async () => {
    const source = await readFile('node_modules/dsh-email/lib/client.js', 'utf8');
    expect(createHash('sha256').update(source).digest('hex')).toBe('294238bfa2312e99750ca460bf09c9f62cc14fca170e211086a6f9512205cf32');
    const transformed = transformEmailClient(source);
    expect(transformed).toMatch(/^\/\* DSH Office compact email v1 \*\//u);
    expect(transformed).toContain('OfficeEmail.Toolbar');
    expect(transformed).toContain('OfficeEmail.Row');
    expect(transformed).toContain('OfficeEmail.Page');
    expect(transformed).not.toContain("h(W.Page,{workbench,title:dt('邮件','Email'),subtitle:dt('阅读、回复和管理草稿。','Read, reply and manage drafts.'),className:'dshe-settings email-workbench'}");
    expect(transformEmailClient(transformed)).toBe(transformed);
    expect(() => new Script(transformed, { filename: 'dsh-email-office-client.js' })).not.toThrow();
  });

  it('rejects drift rather than applying a substring patch to a different email client', async () => {
    const source = await readFile('node_modules/dsh-email/lib/client.js', 'utf8');
    await expect(Promise.resolve().then(() => transformEmailClient(source.replace('MailboxWorkbench', 'MailboxChanged'))))
      .rejects.toThrow(/pinned 0\.25\.0/i);
  });
});

describe('compact email presentation helpers', () => {
  function fixture() {
    const runtime = reactFixture();
    const ui = createOfficeEmailUI({ React: runtime.React, W, dt, language: () => 'en-GB' });
    return { ...runtime, ui };
  }

  it('uses one folder chooser, routes local Drafts internally, and changes account through the supplied callbacks', () => {
    const { renderRoot, ui } = fixture();
    const onNavigate = vi.fn();
    const onFolder = vi.fn();
    const onAccount = vi.fn();
    const account = { name: 'Estate agency demo', user: 'inbox@estate-demo.example.com', incoming: 'agentmail' };
    const view = () => ui.Toolbar({
      account: account.name, accounts: [account], folder: 'INBOX', folders: [
        { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
        { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
      ], busy: false, loading: false, onAccount, onFolder, onNavigate, onCompose: vi.fn(),
    });
    let tree = renderRoot(view);
    const selects = elements(tree).filter(element => element.type === 'select');
    expect(selects).toHaveLength(1);
    const folderSelect = selects[0]!;
    (folderSelect.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'view:drafts' } });
    expect(onNavigate).toHaveBeenCalledWith('drafts');
    (folderSelect.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'folder:Sent' } });
    expect(onFolder).toHaveBeenCalledWith('Sent');

    const secondary = { name: 'Team inbox', user: 'team@estate-demo.example.com', incoming: 'agentmail' };
    const accountsView = () => ui.Toolbar({
      account: account.name, accounts: [account, secondary], folder: 'INBOX', folders: [], busy: false, loading: false,
      onAccount, onFolder, onNavigate, onCompose: vi.fn(),
    });
    tree = renderRoot(accountsView);
    const accountSelect = elements(tree).filter(element => element.type === 'select')[1]!;
    (accountSelect.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: secondary.name } });
    expect(onAccount).toHaveBeenCalledWith(secondary.name);
  });

  it('limits Email options to mailbox actions and protocol notes', () => {
    const { renderRoot, ui } = fixture();
    const onNavigate = vi.fn();
    const onRefresh = vi.fn();
    const onFolders = vi.fn();
    const view = () => ui.Toolbar({
      account: 'Estate agency demo', accounts: [{ name: 'Estate agency demo', user: 'inbox@estate-demo.example.com' }],
      folder: 'INBOX', folders: [], busy: false, loading: false, onAccount: vi.fn(), onFolder: vi.fn(), onNavigate,
      onCompose: vi.fn(), onRefresh, onFolders, note: 'To delete messages from this account, use your mail provider’s app.',
    });
    let tree = renderRoot(view);
    const menu = elements(tree).find(element => element.type === 'icon-button' && element.props.label === 'Email options')!;
    (menu.props.onClick as () => void)();
    tree = renderRoot(view);
    const menuText = text(tree);
    expect(menuText).toContain('Refresh mail');
    expect(menuText).toContain('Manage folders');
    expect(menuText).not.toMatch(/Accounts|Recipient rules|Mail tasks/);
    expect(menuText).toContain('To delete messages from this account');
    const refresh = elements(tree).find(element => element.type === 'button' && text(element) === 'Refresh mail')!;
    (refresh.props.onClick as () => void)();
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onFolders).not.toHaveBeenCalled();
  });

  it('renders compact message rows without exposing the sender address', () => {
    const { renderRoot, ui } = fixture();
    const tree = renderRoot(() => ui.Row({
      message: {
        seen: false, flagsSupported: true, flagged: false,
        from: [{ name: 'Aoife Byrne', address: 'aoife.byrne@example.com' }],
        subject: 'Viewing request', preview: 'Could we arrange a viewing this week?', date: '2026-11-11T10:45:00Z',
      }, onClick: vi.fn(), children: undefined,
    }));
    const row = elements(tree).find(element => element.type === 'row')!;
    const rowText = text([row.props.title, row.props.meta, row.props.description]);
    expect(rowText).toContain('Aoife Byrne');
    expect(rowText).toContain('Viewing request');
    expect(rowText).toContain('Could we arrange a viewing this week?');
    expect(rowText).not.toContain('aoife.byrne@example.com');
    expect(row.props.className).toContain('is-unread');
  });
});
