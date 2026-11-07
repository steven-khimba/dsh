const main = document.querySelector('#main');
const account = document.querySelector('#account');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#dialog');
let me; let workspace; let connections = []; let noticeTimer;
const invitation = new URL(location.href).searchParams.get('invite');
if (invitation) history.replaceState(null, '', '/');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size = n => n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
function message(text, error = false) { clearTimeout(noticeTimer); notice.textContent = text; notice.hidden = false; notice.className = error ? 'error' : ''; noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 15000 : 6000); }
async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) { if (response.status === 401) { location.assign('/'); return; } throw new Error(body.error ?? `The request failed (${response.status}). Try again.`); }
  return body;
}
const post = (path, data = {}) => api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
function confirmDialog(html, label = 'Continue') {
  document.querySelector('#dialog-body').innerHTML = html; document.querySelector('#dialog-confirm').textContent = label; dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
async function action(button, fn) { const label = button.textContent; button.disabled = true; button.textContent = 'Working…'; try { await fn(); } catch (e) { message(e.message, true); } finally { button.disabled = false; button.textContent = label; } }
function providerRow(provider, title, description) {
  const conn = connections.find(c => c.provider === provider); const active = conn?.status === 'connected'; const problem = conn?.status === 'needs_auth';
  return `<article class="connection"><div class="connection-head"><h3>${title}</h3><span class="status ${active ? 'connected' : problem ? 'problem' : ''}">${active ? 'Connected' : problem ? 'Reconnect needed' : 'Not connected'}</span></div><p class="connection-info">${active || problem ? esc(conn.email) : description}</p><p class="scope">Read access only. Generated files stay in your workspace.</p><div class="actions"><button class="secondary" data-connect="${provider}" ${me.providers[provider] ? '' : 'disabled'}>${active ? 'Manage access' : problem ? 'Reconnect' : 'Connect'}</button>${active || problem ? `<button class="text-button" data-disconnect="${provider}">Disconnect</button>` : ''}</div>${me.providers[provider] ? '' : '<p class="small">Available when your administrator finishes setup.</p>'}</article>`;
}
function render() {
  const org = me.organisations.find(o => o.id === me.organisationId); const admin = ['owner', 'admin'].includes(org?.role);
  account.innerHTML = `<span class="email">${esc(me.user.email)}</span><button class="text-button" id="logout">Sign out</button>`;
  const selector = me.organisations.length > 1 ? `<div class="organisation"><label for="organisation">Organisation</label><select id="organisation"><option value="">Choose an organisation</option>${me.organisations.map(o => `<option value="${esc(o.id)}" ${o.id === me.organisationId ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select></div>` : '';
  main.innerHTML = `<div class="intro"><p class="eyebrow">${esc(org?.name ?? 'YOUR ACCOUNT')}</p><h1>Your work, ready to continue.</h1><p>Bring your sources. Leave with the document, spreadsheet or presentation you need.</p>${selector}</div>${!org ? '<div class="empty">Choose an organisation to open your private workspace.</div>' : `
    <section class="launch"><div><h2>Private workspace</h2><p>Pick up a conversation or start something new. Your files and history stay saved until you delete them.</p>${me.modelConfigured ? '' : '<p class="small">Your administrator needs to configure the model connection before you can start.</p>'}</div><div class="actions"><button id="launch" ${me.modelConfigured ? '' : 'disabled'}>Open workspace <span aria-hidden="true">↗</span></button>${workspace?.runtime === 'running' || workspace?.runtime === 'healthy' ? '<button class="secondary" id="stop">Stop task</button>' : ''}</div></section>
    <section class="section"><div class="section-heading"><div><h2>Connections</h2><p>Choose which sources your assistant can read.</p></div></div><div class="connection-grid">${providerRow('google','Google Workspace','Gmail, Calendar, Drive, Docs, Sheets and Slides.')}${providerRow('microsoft','Microsoft 365','Outlook, Calendar, OneDrive and SharePoint.')}</div></section>
    <section class="section"><div class="section-heading"><div><h2>Saved files</h2><p>Source files and finished work. Up to 50 MB per file.</p></div><label class="upload-label button secondary">Upload file<input type="file" id="upload"></label></div>${renderFiles()}</section>
    <section class="section"><div class="section-heading"><div><h2>Conversations</h2><p>Open the workspace to continue. Deleting a conversation removes its saved history.</p></div></div>${renderConversations()}</section>
    ${admin ? '<section class="section"><div class="section-heading"><div><h2>Your team</h2><p>Invite a colleague with a private link. Each person has their own workspace.</p></div></div><form id="invite" class="member-form"><div><label for="invite-email">Email address</label><input type="email" id="invite-email" autocomplete="email" required placeholder="colleague@company.com"></div><div><label for="invite-role">Role</label><select id="invite-role"><option value="member">Member</option>'+(org.role === 'owner' ? '<option value="admin">Administrator</option>' : '')+'</select></div><button class="secondary">Create invitation</button></form><div id="invite-result"></div><div id="members"></div></section>' : ''}
    <section class="section delete-section"><div><h2>Delete saved work</h2><p>Remove your files and conversations from this organisation’s workspace.</p></div><button id="delete-workspace" class="danger">Delete workspace data</button></section>`}`;
  main.setAttribute('aria-busy','false'); bind(); if (admin) void loadMembers();
}
function renderFiles() {
  const files = (workspace?.artifacts ?? []).filter(f => f.kind !== 'attachment');
  if (!files.length) return '<div class="empty"><strong>No saved files yet.</strong>Upload a source here, or create your first document in the workspace.</div>';
  return `<ul class="file-list">${files.map(f => `<li class="file-row"><div><div class="file-name">${esc(f.filename)}</div><div class="file-meta">${size(f.bytes)} · ${new Date(f.created_at * 1000).toLocaleDateString()}</div></div><div class="row-actions"><a href="/api/files/${encodeURIComponent(f.id)}" download>Download</a><button class="text-button" data-delete-file="${esc(f.id)}" data-filename="${esc(f.filename)}">Delete</button></div></li>`).join('')}</ul>`;
}
function renderConversations() {
  const sessions = workspace?.conversations ?? [];
  if (!sessions.length) return '<div class="empty"><strong>No conversations yet.</strong>Your first conversation will appear here after you open the workspace.</div>';
  return `<ul class="file-list">${sessions.map(s => `<li class="file-row"><div><div class="file-name">${esc(s.title ?? 'Untitled conversation')}</div><div class="file-meta">${new Date(s.header.createdAt).toLocaleDateString()}</div></div><button class="text-button" data-delete-conversation="${esc(s.header.id)}">Delete</button></li>`).join('')}</ul>`;
}
function bind() {
  document.querySelector('#logout').onclick = e => action(e.currentTarget, async () => { const result = await post('/auth/logout'); location.assign(result.url ?? '/'); });
  document.querySelector('#organisation')?.addEventListener('change', async e => { if (!e.target.value) return; try { await post('/api/organisation', { organisationId: e.target.value }); await load(); } catch (error) { message(error.message, true); } });
  document.querySelector('#launch')?.addEventListener('click', e => action(e.currentTarget, async () => { message('Opening your saved workspace…'); const result = await post('/api/workspace/launch'); location.assign(result.url); }));
  document.querySelector('#stop')?.addEventListener('click', e => action(e.currentTarget, async () => { await post('/api/workspace/stop'); await load(); message('Task stopped.'); }));
  document.querySelectorAll('[data-connect]').forEach(button => button.onclick = () => action(button, async () => {
    const provider = button.dataset.connect; const org = me.organisations.find(o => o.id === me.organisationId);
    const choices = [['mail','Email','Search and read messages and their contents.'],['calendar','Calendar','Read events and availability.'],['files','Files','Search, read and download documents.']];
    if (provider === 'microsoft' && ['owner','admin'].includes(org.role)) choices.push(['sharepoint','SharePoint','Read sites and document libraries you can access.']);
    const accepted = await confirmDialog(`<h2>Connect ${provider === 'google' ? 'Google Workspace' : 'Microsoft 365'}</h2><p>Choose what your assistant can read. Nothing will be sent or changed in this account.</p><div class="actions"></div>${choices.map(([value,title,help]) => `<label class="choice"><input type="checkbox" name="capability" value="${value}" ${value === 'files' ? 'checked' : ''}><span><strong>${title}</strong><small>${help}</small></span></label>`).join('')}<p class="small">Existing permissions are retained when adding access. Disconnect first to remove permissions or change the connected account.</p>`, 'Continue to sign in');
    if (!accepted) return;
    const capabilities = [...dialog.querySelectorAll('input:checked')].map(i => i.value); if (!capabilities.length) throw new Error('Choose at least one source.');
    location.assign((await post(`/connections/${provider}/connect`, { capabilities })).url);
  }));
  document.querySelectorAll('[data-disconnect]').forEach(button => button.onclick = () => action(button, async () => {
    if (!await confirmDialog('<h2>Disconnect this account?</h2><p>The assistant will lose access to these sources. Files already saved in your workspace remain until you delete them.</p>', 'Disconnect')) return;
    const result = await post(`/connections/${button.dataset.disconnect}/disconnect`); await load(); message(result.providerRevocation ?? 'Account disconnected.');
  }));
  document.querySelector('#upload')?.addEventListener('change', async e => { const file = e.target.files[0]; if (!file) return; try { if (file.size > 52428800) throw new Error('Choose a file smaller than 50 MB.'); message(`Saving ${file.name}…`); await api('/api/workspace/upload', { method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name), 'content-type': file.type || 'application/octet-stream' }, body: file }); await load(); message('File saved.'); } catch (error) { message(error.message, true); } });
  document.querySelectorAll('[data-delete-file]').forEach(button => button.onclick = () => action(button, async () => { if (!await confirmDialog(`<h2>Delete ${esc(button.dataset.filename)}?</h2><p>This removes the saved file and its earlier versions. Any active task will stop.</p>`, 'Delete file')) return; await api(`/api/files/${encodeURIComponent(button.dataset.deleteFile)}`, { method: 'DELETE' }); await load(); message('File deleted.'); }));
  document.querySelectorAll('[data-delete-conversation]').forEach(button => button.onclick = () => action(button, async () => { if (!await confirmDialog('<h2>Delete this conversation?</h2><p>Its history will be permanently removed. Any active task will stop.</p>', 'Delete conversation')) return; await api(`/api/conversations/${encodeURIComponent(button.dataset.deleteConversation)}`, { method: 'DELETE' }); await load(); }));
  document.querySelector('#delete-workspace')?.addEventListener('click', e => action(e.currentTarget, async () => { if (!await confirmDialog('<h2>Delete all saved work?</h2><p>This permanently removes your files and conversation history in this organisation. Any active task will stop. Your account and office connections stay available.</p>', 'Delete all saved work')) return; await api('/api/workspace', { method: 'DELETE' }); await load(); message('Workspace data deleted. A new empty workspace is ready.'); }));
  document.querySelector('#invite')?.addEventListener('submit', e => { e.preventDefault(); action(e.submitter, async () => { const result = await post('/api/invitations', { email: document.querySelector('#invite-email').value, role: document.querySelector('#invite-role').value }); const target = document.querySelector('#invite-result'); target.className = 'invite-result'; target.innerHTML = `<strong>Invitation ready</strong><p>Share this link with your colleague. It expires in seven days and only works for the invited email address.</p><p><a href="${esc(result.url)}">${esc(result.url)}</a></p>`; }); });
}
async function loadMembers() {
  try { const result = await api('/api/members'); const target = document.querySelector('#members'); if (!target) return; const role = me.organisations.find(o => o.id === me.organisationId)?.role;
    target.innerHTML = `<ul class="file-list">${result.members.filter(m => m.status === 'active').map(m => `<li class="file-row"><div><div>${esc(m.email)}</div><div class="file-meta">${esc(m.role)}</div></div>${m.role !== 'owner' && (role === 'owner' || m.role === 'member') ? `<button class="text-button" data-remove-member="${esc(m.id)}">Remove access</button>` : ''}</li>`).join('')}</ul>`;
    target.querySelectorAll('button').forEach(button => button.onclick = () => action(button, async () => { if (!await confirmDialog('<h2>Remove this person’s access?</h2><p>Their active sessions and tasks will stop. Their saved work stays retained.</p>', 'Remove access')) return; await api(`/api/members/${encodeURIComponent(button.dataset.removeMember)}`, { method: 'DELETE' }); await loadMembers(); }));
  } catch (e) { message(e.message,true); }
}
async function load() {
  try {
    me = await api('/api/me');
    if (!me.authenticated || invitation) {
      account.innerHTML = '<span class="status">Private beta</span>';
      main.innerHTML = `<div class="intro signed-out"><p class="eyebrow">A PLACE TO GET WORK DONE</p><h1>From scattered sources<br>to finished work.</h1><p>Work with your email, calendar and files. Create documents, spreadsheets and presentations in your own private workspace.</p>${me.loginProviders?.auth0 ? `<div class="actions"><a href="/auth/login${invitation ? `?invite=${encodeURIComponent(invitation)}` : ''}" class="button secondary">Sign in with Khimba</a></div><p class="small">${invitation ? 'Use your Khimba account with the email address on your invitation.' : 'Use your Khimba account. An invitation from your organisation is required.'}</p>` : '<div class="setup-note"><h3>This workspace is being prepared.</h3><p>Sign-in will be available once your administrator finishes account setup. Your invitation will give you access when it’s ready.</p></div>'}<div class="capabilities"><div><h3>Your sources, connected</h3><p>Google Workspace and Microsoft 365, with read access you choose.</p></div><div><h3>Finished files, ready to use</h3><p>Download Word, Excel, PowerPoint and PDF files from your workspace.</p></div></div></div>`; main.setAttribute('aria-busy','false'); return;
    }
    if (me.organisationId) { const results = await Promise.all([api('/api/workspace'), api('/connections')]); workspace = results[0]; connections = results[1].connections; } else { workspace = null; connections = []; }
    render();
  } catch (error) { main.setAttribute('aria-busy','false'); main.innerHTML = `<div class="intro"><h1>We couldn’t load your workspace.</h1><div class="error-panel"><p>${esc(error.message)}</p></div><div class="actions"><button id="retry">Try again</button></div></div>`; document.querySelector('#retry').onclick = load; }
}
await load();
