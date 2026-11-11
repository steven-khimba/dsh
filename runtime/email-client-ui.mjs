/** Presentation only: the native email client retains its transport and state. */
export function createOfficeEmailUI({ React, W, dt, language }) {
  const h = React.createElement;
  const labels = () => ({ mailbox: dt('收件箱', 'Inbox'), drafts: dt('草稿', 'Drafts') });
  const css = `
.office-email > .w-page-header { align-items:center; padding-bottom:16px }
.office-email[data-email-view=mailbox] > .w-page-header { display:none }
.office-email .w-heading { min-width:0 }
.office-email .w-header-actions { flex-wrap:nowrap; max-width:none }
.office-email .email-mailbox-columns { display:block; min-height:0 }
.office-email .office-email-header { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding-bottom:12px }
.office-email .office-email-identity { min-width:0; flex:1 }
.office-email .office-email-folder { display:inline-grid; max-width:100%; position:relative }
.office-email .office-email-folder select { appearance:none; width:100%; font-size:26px; font-weight:650; line-height:1.3; letter-spacing:-.025em; border:0; background:transparent; padding:4px 28px 4px 0; min-height:44px; text-overflow:ellipsis }
.office-email .office-email-folder > svg { position:absolute; right:0; top:14px; pointer-events:none }
.office-email .office-email-account { display:block; max-width:100%; color:var(--w-muted); font-size:13px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; line-height:24px }
.office-email select.office-email-account { min-height:44px; padding:4px 24px 4px 0; border:0; background:transparent; width:100% }
.office-email .office-email-actions { display:flex; gap:8px; align-items:center; flex-shrink:0 }
.office-email .w-button { min-height:44px; transition:background .15s,transform .15s }
.office-email .w-button:not(:disabled):active { transform:translateY(1px) }
.office-email .w-icon-button { width:44px; min-width:44px }
.office-email .email-search { padding:0 12px 12px 0; flex-wrap:nowrap; gap:8px }
.office-email .email-search .w-search { flex:1; width:auto; min-height:44px }
.office-email .email-search .w-search input { min-height:44px; font-size:16px }
.office-email .office-email-filter[aria-pressed=true] { background:var(--w-selected); color:var(--w-accent); border-color:var(--w-accent) }
.office-email .office-email-filter-status { padding:0 0 10px; color:var(--w-muted); font-size:13px }
.office-email .office-email-row .w-row-button { padding:14px 12px; gap:3px }
.office-email .office-email-row .w-row-head > strong { display:flex; align-items:center; min-width:0; flex:1; font-weight:450 }
.office-email .office-email-row.is-unread .w-row-head > strong { font-weight:650 }
.office-email .office-email-sender { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.office-email .office-email-row .w-tag { background:none; padding:0; font-size:12px }
.office-email .office-email-row .w-row-meta { color:var(--w-text); font-size:14px; white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
.office-email .office-email-row .w-row-description { -webkit-line-clamp:1; font-size:13px }
.office-email .email-unread-dot { flex-shrink:0 }
.office-email .office-email-menu { display:grid; gap:8px }
.office-email .office-email-menu .w-button { justify-content:flex-start; text-align:start }
.office-email .office-email-menu-note { color:var(--w-muted); font-size:13px; margin-top:12px }
.office-email .email-batch-tools label, .office-email .w-row-select { min-height:44px; min-width:44px }
.office-email .dshe-mail-footer button { min-height:44px }
@container dsh-workbench (max-width:900px) {
  .office-email .email-message-split { display:block }
  .office-email .email-message-split[data-selected=false] > .w-detail,
  .office-email .email-message-split[data-selected=true] > .w-master { display:none }
  .office-email .email-message-split > .w-master { border-inline-end:0 }
  .office-email .email-message-split > .w-detail { padding:20px 0 }
  .office-email .email-message-split .w-back { display:inline-flex!important; align-self:flex-start; margin:0 0 16px!important }
  .office-email .email-search { padding-right:0 }
}
@container dsh-workbench (max-width:760px) {
  .office-email .email-search { padding-right:0 }
  .office-email .office-email-row .w-row-button { padding-inline:0 }
  .office-email .office-email-row { border-inline-start:0 }
  .office-email .w-page-header { gap:8px; flex-wrap:nowrap }
}
@container dsh-workbench (max-width:480px) {
  .office-email .office-email-compose span { display:none }
  .office-email .office-email-compose { width:44px; padding:8px }
}
@media(prefers-reduced-motion:reduce) { .office-email .w-button { transition:none } }
`;

  function Actions({ onCompose, composeDisabled, onRefresh, onFolders, note }) {
    const [open, setOpen] = React.useState(false);
    const action = callback => () => { setOpen(false); callback(); };
    return h('div', { className: 'office-email-actions' },
      h(W.Button, { className: 'office-email-compose', variant: 'primary', icon: 'edit', title: dt('写邮件', 'Compose'), 'aria-label': dt('写邮件', 'Compose'), disabled: composeDisabled, onClick: onCompose }, h('span', null, dt('写邮件', 'Compose'))),
      onRefresh || onFolders || note ? h(W.IconButton, { icon: 'more', label: dt('邮件选项', 'Email options'), 'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: () => setOpen(true) }) : null,
      open ? h(W.Dialog, { title: dt('邮件选项', 'Email options'), closeLabel: dt('关闭', 'Close'), onClose: () => setOpen(false) },
        h('div', { className: 'office-email-menu' },
          onRefresh ? h(W.Button, { icon: 'refresh', onClick: action(onRefresh) }, dt('刷新邮件', 'Refresh mail')) : null,
          onFolders ? h(W.Button, { icon: 'folder', onClick: action(onFolders) }, dt('管理文件夹', 'Manage folders')) : null),
        note ? h('p', { className: 'office-email-menu-note' }, note) : null) : null);
  }

  function Page({ tab = 'mailbox', onNavigate, onCompose, composeDisabled, ...props }) {
    return h(W.Page, { ...props, title: labels()[tab] || dt('邮件', 'Email'), subtitle: undefined, className: 'dshe-settings email-workbench office-email', 'data-email-view': tab,
      actions: tab === 'loading' ? null : h(React.Fragment, null,
        h(W.IconButton, { icon: 'left', label: dt('返回收件箱', 'Back to inbox'), onClick: () => onNavigate('mailbox') }),
        h(Actions, { onCompose, composeDisabled })) }, props.children, h('style', null, css));
  }

  function Toolbar({ account, accounts, folder, folders, busy, loading, onAccount, onFolder, onNavigate, ...actions }) {
    const folderName = f => f.specialUse === '\\Inbox' || f.path === 'INBOX' ? labels().mailbox : f.specialUse === '\\Sent' ? dt('已发送', 'Sent') : f.specialUse === '\\Trash' ? dt('废纸篓', 'Trash') : f.name;
    const selected = accounts.find(a => a.name === account);
    return h('header', { className: 'office-email-header' },
      h('div', { className: 'office-email-identity' },
        h('h1', { className: 'office-email-folder' },
          h('select', { 'aria-label': dt('邮件文件夹', 'Mail folder'), value: 'folder:' + folder, disabled: busy || loading,
            onChange: event => event.target.value === 'view:drafts' ? onNavigate('drafts') : onFolder(event.target.value.slice(7)) },
            !folder ? h('option', { value: 'folder:' }, labels().mailbox) : null,
            folders.map(f => h('option', { key: f.path, value: 'folder:' + f.path }, folderName(f))),
            h('option', { value: 'view:drafts' }, labels().drafts)), h(W.Icon, { name: 'down', size: 16 })),
        accounts.length > 1 ? h('select', { className: 'office-email-account', 'aria-label': dt('邮箱账号', 'Account'), value: account, disabled: busy, onChange: event => onAccount(event.target.value) },
          accounts.map(a => h('option', { key: a.name, value: a.name }, a.name + ' · ' + a.user))) : h('span', { className: 'office-email-account', title: selected?.user }, selected?.name || account)),
      h(Actions, actions));
  }

  function compactDate(value) {
    if (!value) return '';
    const date = new Date(value), now = new Date();
    if (!Number.isFinite(date.getTime())) return '';
    const sameDay = date.toDateString() === now.toDateString();
    const locale = language();
    return date.toLocaleString(!locale || locale === 'en' ? 'en-GB' : locale, sameDay ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  }

  function Row({ message, children, ...props }) {
    const unread = message.flagsSupported !== false && !message.seen;
    const sender = (message.from || []).map(a => a.name || a.address).filter(Boolean).join(', ');
    return h(W.Row, { ...props, children, className: 'office-email-row' + (unread ? ' is-unread' : ''),
      title: h(React.Fragment, null,
        unread ? h('span', { className: 'email-unread-dot', role: 'img', 'aria-label': dt('未读', 'Unread') }) : null,
        message.flagged ? h(W.Icon, { name: 'star', size: 14 }) : null,
        h('span', { className: 'office-email-sender' }, sender || dt('未知发件人', 'Unknown sender'))),
      status: h('time', { dateTime: message.date || undefined }, compactDate(message.date)),
      meta: message.subject || dt('（无主题）', '(No subject)'), description: message.preview || message.snippet || message.bodyPreview || undefined });
  }

  return { Page, Toolbar, Row };
}
