import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { createOfficeEmailUI } from './email-client-ui.mjs';
import { limitEmailWorkbench } from '../scripts/limit-email-workbench.mjs';

// dsh-email 0.25.0 has no presentation extension point. Transform only the
// bundled client, never its transport, settings, draft or sending implementation.
const upstreamHash = '294238bfa2312e99750ca460bf09c9f62cc14fca170e211086a6f9512205cf32';
const marker = '/* DSH Office compact email v1 */';

export function transformEmailClient(source) {
  if (source.startsWith(marker)) return source;
  if (createHash('sha256').update(source).digest('hex') !== upstreamHash) {
    throw new Error('dsh-email client changed from pinned 0.25.0. Review the compact email transform before building.');
  }
  let result = limitEmailWorkbench(source);
  function replace(before, after) {
    if (result.split(before).length !== 2) throw new Error('Email presentation anchor must occur exactly once: ' + before.slice(0, 100));
    result = result.replace(before, () => after);
  }
  function between(start, end, after) {
    const from = result.indexOf(start), to = result.indexOf(end, from);
    if (from < 0 || to < from) throw new Error('Email presentation range missing: ' + start);
    replace(result.slice(from, to), after);
  }

  replace('function MailboxWorkbench({active,onDraft,onAccountChange}) {',
    `const OfficeEmail = (${createOfficeEmailUI.toString()})({ React, W, dt, language: uiLanguage });
        function MailboxWorkbench({active,onDraft,onAccountChange,onNavigate,onCompose,composeDisabled}) {`);

  // The mailbox owns account/folder selection; keep its cancellation and reset
  // behaviour and simply give those same handlers to the compact header.
  between(" h('aside',{className:'email-folder-rail'", ' !foldersOpen ? null :', ` h(OfficeEmail.Toolbar, {
    account, accounts, folder, folders, busy, loading, onNavigate, onCompose, composeDisabled,
    onAccount: value => { reset(); setInput(''); setQuery(''); setUnread(false); setAccount(value); },
    onFolder: changeFolder,
    onRefresh: !busy && !loading && account ? () => setRefresh(n => n + 1) : undefined,
    onFolders: !busy && folders.length && accounts.find(a => a.name === account)?.incoming === 'imap' ? () => setFoldersOpen(true) : undefined,
    note: !canTrash ? dt('此协议暂不支持移入废纸篓，请使用邮箱原生客户端删除。', 'To delete messages from this account, use your mail provider’s app.') : undefined,
 }),
`);

  between(" h('form',{className:'email-search'", " isPop3 ? h('p'", ` h('form', { className: 'email-search', role: 'search', onSubmit: event => { event.preventDefault(); reset(); setUnread(false); setQuery(input.trim()); setRefresh(n => n + 1); } },
   h(W.Search, { label: dt('搜索当前文件夹', 'Search current folder'), value: input, maxLength: 500, disabled: busy, enterKeyHint: 'search', onChange: event => setInput(event.target.value) }),
   input || query ? h(W.IconButton, { icon: 'close', label: dt('清除搜索', 'Clear search'), disabled: busy, onClick: () => { reset(); setInput(''); setQuery(''); } }) : null,
   !isPop3 ? h(W.IconButton, { className: 'office-email-filter', icon: 'filter', label: dt('只看未读', 'Unread only'), 'aria-pressed': unread, disabled: busy || !!query, onClick: () => { reset(); setUnread(value => !value); } }) : null),
 unread ? h('p', { className: 'office-email-filter-status', role: 'status' }, dt('只看未读', 'Unread only')) : null,
`);

  replace("list:h('div',null,\n h('form', { className: 'email-search'", "list:h('div',null,\n h(OfficeEmail.ListHeading, { folder, folders }),\n h('form', { className: 'email-search'");
  between("    h('div', { className: 'email-envelope' },", "    h(MailContent,", "    h(OfficeEmail.Envelope, { detail, who, date }),\n");

  // Native rows retain their selection, read, star and batch actions.
  const rowStart = "rows.length ? rows.map(m=>h(W.Row,{key:String(m.uid)";
  const rowEnd = " : h(W.Empty,{icon:'mail',title:error && !result?";
  const from = result.indexOf(rowStart), to = result.indexOf(rowEnd, from);
  const originalRow = result.slice(from, to);
  const title = originalRow.indexOf('title:h(React.Fragment');
  const active = originalRow.indexOf('active:selected===m.uid');
  replace(originalRow, originalRow.slice(0, title).replace('h(W.Row,', 'h(OfficeEmail.Row,').replace('key:String(m.uid),', 'key:String(m.uid),message:m,') + originalRow.slice(active));

  replace("h(W.Page,{workbench,title:dt('邮件','Email'),subtitle:dt('阅读、回复和管理草稿。','Read, reply and manage drafts.'),className:'dshe-settings email-workbench'}",
    "h(OfficeEmail.Page,{workbench,tab:'loading'}");
  between("return __stardustUpdatesInlinePage(React,h(W.Page,{workbench,title:dt('邮件','Email')", '\n h("div", { hidden: tab !== "mailbox"', `return __stardustUpdatesInlinePage(React,h(OfficeEmail.Page,{workbench,tab,onNavigate:setTab,composeDisabled:!!composeRequest,onCompose:()=>{setComposeRequest({id:crypto.randomUUID(),account:composeAccount || accounts[0] || ''});setTab('drafts');}},h('style',null,EMAIL_WORKBENCH_CSS),
 h('div',{className:'w-tabs-layout'},
`);
  replace('onAccountChange:setComposeAccount }', "onAccountChange:setComposeAccount, onNavigate:setTab, composeDisabled:!!composeRequest, onCompose:()=>{setComposeRequest({id:crypto.randomUUID(),account:composeAccount || accounts[0] || ''});setTab('drafts');} }");

  // Match the mailbox's single-pane tablet breakpoint while leaving other
  // workbench splits alone. The upstream bundle contains two UI factory copies.
  result = result.replaceAll('ref.current.clientWidth > 760', "(className === 'email-message-split' ? getComputedStyle(ref.current.querySelector('.w-back')).display === 'none' : ref.current.clientWidth > 760)");

  new Script(result, { filename: 'dsh-email-office-client.js' });
  return marker + '\n' + result;
}
