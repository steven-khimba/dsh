/** Presentation only: the native email client retains its transport and state. */
export function createOfficeEmailUI({ React, W, dt, language }) {
  const h = React.createElement;
  const labels = () => ({ mailbox: dt('收件箱', 'Inbox'), drafts: dt('草稿', 'Drafts') });
  const folderName = f => f?.specialUse === '\\Inbox' || f?.path === 'INBOX' ? labels().mailbox : f?.specialUse === '\\Sent' ? dt('已发送', 'Sent') : f?.specialUse === '\\Trash' ? dt('废纸篓', 'Deleted Items') : f?.name || labels().mailbox;
  const css = `
.office-email { --w-accent:light-dark(#0f6cbd,#479ef5); --w-selected:color-mix(in srgb,var(--w-accent) 14%,var(--w-bg)); font-family:"Segoe UI",var(--dsh-font-family-content,system-ui,sans-serif) }
.office-email.dshe-settings[data-main=true] { padding:calc(12px + var(--dsh-frame-top-clearance,0px)) 16px 0 max(16px,var(--dsh-frame-leading-clearance,0px)) }
.office-email > .w-page-header { align-items:center; padding-bottom:16px }
.office-email[data-email-view=mailbox] > .w-page-header { display:none }
.office-email .w-heading { min-width:0 }
.office-email .w-header-actions { flex-wrap:nowrap; max-width:none }
.office-email .email-mailbox-columns { display:grid; grid-template-columns:168px minmax(0,1fr); grid-template-rows:auto minmax(0,1fr); min-height:0; border:1px solid var(--w-border); border-radius:6px 6px 0 0; overflow:hidden }
.office-email .office-email-header { grid-column:1/-1; flex-shrink:0; display:flex; align-items:center; gap:20px; min-width:0; padding:8px 12px; border-bottom:1px solid var(--w-border); background:var(--w-soft) }
.office-email .office-email-identity { min-width:0; flex:1; display:flex; align-items:center; gap:16px }
.office-email .office-email-folder { display:inline-grid; max-width:100%; position:relative; margin:0; flex-shrink:0 }
.office-email .office-email-folder select { appearance:none; width:100%; font-family:inherit; line-height:1.3; font-size:18px; font-weight:600; border:0; background:transparent; padding:4px 26px 4px 0; min-height:36px; text-overflow:ellipsis }
.office-email .office-email-folder > svg { position:absolute; right:0; top:11px; pointer-events:none }
.office-email .office-email-account { display:block; min-width:0; max-width:100%; color:var(--w-muted); font-size:12px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; line-height:24px }
.office-email select.office-email-account { min-height:36px; padding:4px 20px 4px 0; border:0; background:transparent; width:auto }
.office-email .office-email-actions { display:flex; gap:6px; align-items:center; flex-shrink:0 }
.office-email .office-email-header > .office-email-actions { order:-1; padding-right:16px; border-right:1px solid var(--w-border) }
.office-email .w-button { min-height:36px; border-radius:4px; font-size:13px; transition:background .15s,transform .15s }
.office-email .w-button:not(:disabled):active { transform:translateY(1px) }
.office-email .w-button:focus-visible, .office-email .w-row-button:focus-visible { outline:2px solid var(--w-accent); outline-offset:-2px }
.office-email .w-primary { background:#0f6cbd; border-color:#0f6cbd; color:#fff }
.office-email .w-primary:not(:disabled):hover { background:#115ea3; border-color:#115ea3 }
.office-email .w-icon-button { width:36px; min-width:36px }
.office-email .office-email-folders { min-width:0; overflow:auto; padding:20px 8px; background:var(--w-soft); border-inline-end:1px solid var(--w-border) }
.office-email .office-email-folders-label { margin:0 12px 12px; font-size:12px; font-weight:600; color:var(--w-muted) }
.office-email .office-email-folders nav { display:flex; flex-direction:column; gap:3px }
.office-email .office-email-folder-link { justify-content:flex-start; width:100%; min-width:0; padding:8px 10px; background:transparent; border:1px solid transparent; text-align:start }
.office-email .office-email-folder-link svg { flex-shrink:0 }
.office-email .office-email-folder-link span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.office-email .office-email-folder-link[aria-current=page] { background:var(--w-selected); color:var(--w-accent); font-weight:600 }
.office-email .email-mailbox .email-message-split { min-height:0 }
.office-email .email-message-split { grid-column:2; grid-template-columns:minmax(260px,320px) minmax(0,1fr) }
.office-email .email-message-split > .w-master { background:var(--w-bg); padding-bottom:0 }
.office-email .office-email-list-heading { margin:0; padding:16px 16px 4px; font-size:17px; font-weight:600; line-height:24px }
.office-email .email-search { padding:8px 12px 12px; flex-wrap:nowrap; gap:6px; border-bottom:1px solid var(--w-border) }
.office-email .email-search .w-search { flex:1; width:auto; min-height:36px; border-radius:4px }
.office-email .email-search .w-search input { min-height:36px; font-size:13px }
.office-email .office-email-filter[aria-pressed=true] { background:var(--w-selected); color:var(--w-accent); border-color:var(--w-accent) }
.office-email .office-email-filter-status { padding:8px 16px; color:var(--w-muted); font-size:12px }
.office-email .office-email-row .w-row-button { padding:12px 14px; gap:3px; min-height:74px }
.office-email .office-email-row .w-row-head > strong { display:flex; align-items:center; min-width:0; flex:1; font-size:13px; font-weight:450 }
.office-email .office-email-row.is-unread .w-row-head > strong { font-weight:650 }
.office-email .office-email-sender { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.office-email .office-email-row .w-tag { background:none; padding:0; font-size:11px; flex-shrink:0; color:var(--w-muted) }
.office-email .office-email-row .w-row-meta { color:var(--w-text); font-size:13px; white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
.office-email .office-email-row.is-unread .w-row-meta { color:var(--w-accent) }
.office-email .office-email-row .w-row-description { -webkit-line-clamp:1; font-size:12px }
.office-email .email-unread-dot { flex-shrink:0; width:6px; height:6px }
.office-email .email-message-split > .w-detail { padding:0 24px; background:var(--w-bg) }
.office-email .email-reader-tools { justify-content:flex-start; padding:8px 0; margin:0; gap:4px; border-bottom:1px solid var(--w-border) }
.office-email .email-message .w-detail-title { font-size:21px; font-weight:600; line-height:1.35; margin:22px 0 18px!important; letter-spacing:-.015em }
.office-email .office-email-envelope { display:flex; gap:12px; align-items:flex-start; padding-bottom:18px; border-bottom:1px solid var(--w-border) }
.office-email .office-email-avatar { display:grid; place-items:center; width:38px; height:38px; flex-shrink:0; border-radius:50%; background:var(--w-selected); color:var(--w-accent); font-size:14px; font-weight:600 }
.office-email .email-envelope { flex:1; min-width:0; font-size:12px; gap:5px; line-height:1.5 }
.office-email .office-email-from { color:var(--w-text); font-size:13px; font-weight:600 }
.office-email .office-email-address { color:var(--w-muted); font-weight:400; font-size:12px }
.office-email .email-body { padding:22px 0; margin:0; border-bottom:0 }
.office-email .email-body pre { font-size:14px; line-height:1.75 }
.office-email .email-message .w-detail-footer { margin-top:12px; padding:18px 0; gap:8px }
.office-email .email-message .w-detail-footer .w-muted { flex-basis:100%; font-size:12px }
.office-email .office-email-menu { display:grid; gap:8px }
.office-email .office-email-menu .w-button { justify-content:flex-start; text-align:start }
.office-email .office-email-menu-note { color:var(--w-muted); font-size:13px; margin-top:12px }
.office-email .email-batch-tools label, .office-email .w-row-select { min-height:36px; min-width:32px }
.office-email .w-row-select { padding:16px 0 0 10px }
.office-email .dshe-mail-footer { gap:6px; padding:10px 12px }
.office-email .dshe-mail-footer button { min-height:36px; padding:6px 8px }
@container dsh-workbench (max-width:1100px) {
  .office-email .email-mailbox-columns { grid-template-columns:140px minmax(0,1fr) }
  .office-email .email-message-split { grid-template-columns:minmax(240px,290px) minmax(0,1fr) }
  .office-email .email-message-split > .w-detail { padding-inline:18px }
}
@container dsh-workbench (max-width:900px) {
  .office-email .email-mailbox-columns { display:flex; flex-direction:column }
  .office-email .office-email-folders { display:none }
  .office-email .email-message-split { display:block; overflow:auto }
  .office-email .office-email-list-heading { display:none }
  .office-email .email-message-split[data-selected=false] > .w-detail,
  .office-email .email-message-split[data-selected=true] > .w-master { display:none }
  .office-email .email-message-split > .w-master { border-inline-end:0 }
  .office-email .email-message-split > .w-detail { padding:12px 18px }
  .office-email .email-message-split .w-back { display:inline-flex!important; align-self:flex-start; margin:0 0 8px!important }
  .office-email .w-button { min-height:44px }
  .office-email .w-icon-button { width:44px; min-width:44px }
  .office-email .office-email-header { gap:12px }
  .office-email .office-email-identity { display:block }
  .office-email .office-email-folder select, .office-email select.office-email-account { min-height:44px }
  .office-email .office-email-folder > svg { top:14px }
  .office-email .email-search .w-search input { min-height:44px; font-size:16px }
}
@container dsh-workbench (max-width:480px) {
  .office-email.dshe-settings[data-main=true] { padding-inline:8px }
  .office-email .office-email-header { padding:8px; gap:8px }
  .office-email .office-email-header > .office-email-actions { padding-right:8px }
  .office-email .office-email-compose span { display:none }
  .office-email .office-email-compose { width:44px; padding:8px }
  .office-email .email-message-split > .w-detail { padding-inline:12px }
  .office-email .email-message .w-detail-title { font-size:19px }
}
@media(prefers-reduced-motion:reduce) { .office-email .w-button { transition:none } }
`;

  function Actions({ onCompose, composeDisabled, onRefresh, onFolders, note }) {
    const [open, setOpen] = React.useState(false);
    const action = callback => () => { setOpen(false); callback(); };
    return h('div', { className: 'office-email-actions' },
      h(W.Button, { className: 'office-email-compose', variant: 'primary', icon: 'edit', title: dt('写邮件', 'New mail'), 'aria-label': dt('写邮件', 'New mail'), disabled: composeDisabled, onClick: onCompose }, h('span', null, dt('写邮件', 'New mail'))),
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
    const selected = accounts.find(a => a.name === account);
    return h(React.Fragment, null, h('header', { className: 'office-email-header' },
      h('div', { className: 'office-email-identity' },
        h('h1', { className: 'office-email-folder' },
          h('select', { 'aria-label': dt('邮件文件夹', 'Mail folder'), value: 'folder:' + folder, disabled: busy || loading,
            onChange: event => event.target.value === 'view:drafts' ? onNavigate('drafts') : onFolder(event.target.value.slice(7)) },
            !folder ? h('option', { value: 'folder:' }, labels().mailbox) : null,
            folders.map(f => h('option', { key: f.path, value: 'folder:' + f.path }, folderName(f))),
            h('option', { value: 'view:drafts' }, labels().drafts)), h(W.Icon, { name: 'down', size: 16 })),
        accounts.length > 1 ? h('select', { className: 'office-email-account', 'aria-label': dt('邮箱账号', 'Account'), value: account, disabled: busy, onChange: event => onAccount(event.target.value) },
          accounts.map(a => h('option', { key: a.name, value: a.name }, a.name + ' · ' + a.user))) : h('span', { className: 'office-email-account', title: selected?.user }, selected?.name || account)),
      h(Actions, actions)),
      h('aside', { className: 'office-email-folders', 'aria-label': dt('邮件文件夹', 'Mail folders') },
        h('p', { className: 'office-email-folders-label' }, dt('文件夹', 'Folders')),
        h('nav', { 'aria-label': dt('邮件文件夹', 'Mail folders') },
          folders.map(f => h(W.Button, { key: f.path, className: 'office-email-folder-link', variant: 'ghost',
            icon: f.specialUse === '\\Sent' ? 'reply' : f.specialUse === '\\Trash' ? 'trash' : f.specialUse === '\\Inbox' || f.path === 'INBOX' ? 'mail' : 'folder',
            title: folderName(f), 'aria-current': folder === f.path ? 'page' : undefined, disabled: busy || loading, onClick: () => onFolder(f.path) }, h('span', null, folderName(f)))),
          h(W.Button, { className: 'office-email-folder-link', variant: 'ghost', icon: 'edit', disabled: busy, onClick: () => onNavigate('drafts') }, h('span', null, labels().drafts)))));
  }

  function ListHeading({ folder, folders }) {
    return h('h2', { className: 'office-email-list-heading' }, folderName(folders.find(f => f.path === folder)));
  }

  function Envelope({ detail, who, date }) {
    const sender = detail.from?.[0];
    const name = sender?.name || sender?.address || dt('未知发件人', 'Unknown sender');
    const initials = name.trim().split(/\s+/u).slice(0, 2).map(part => Array.from(part)[0]).join('').toLocaleUpperCase();
    return h('div', { className: 'office-email-envelope' },
      h('span', { className: 'office-email-avatar', 'aria-hidden': true }, initials),
      h('div', { className: 'email-envelope' },
        h('p', { className: 'office-email-from' }, detail.from?.length === 1 ? h(React.Fragment, null, name,
          sender?.name && sender?.address ? h('span', { className: 'office-email-address' }, ' <' + sender.address + '>') : null) : who(detail.from)),
        h('p', null, dt('收件人：', 'To: ') + who(detail.to)),
        detail.cc?.length ? h('p', null, 'Cc: ' + who(detail.cc)) : null,
        h('p', { className: 'w-muted' }, date(detail.date))));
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

  return { Page, Toolbar, Row, ListHeading, Envelope };
}
