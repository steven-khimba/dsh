import { createEstateAgentsUI } from './estate-agents.js';
import { createTodayController, todayPage } from './today.js';
import { clearLocalDrafts, clearNativeComposerDrafts, purgeExpiredLocalDrafts } from './private-drafts.js';
import { clearEstateVoiceLocal } from './estate-voice-storage.js';
import { checkpointEstateVoiceDraft } from './estate-voice.js';
import { createCrmPropertiesUI } from './crm-properties.js';
import { createCrmPeopleUI } from './crm-people.js';
const main = document.querySelector('#main');
document.querySelector('.skip-link')?.addEventListener('click', event => {
  event.preventDefault();
  main.focus();
});
const account = document.querySelector('#account');
const primaryNav = document.querySelector('#primary-nav');
const navToggle = document.querySelector('#agency-nav-toggle');
const compactNav = window.matchMedia('(max-width: 700px)');
const notice = document.querySelector('#notice');
const dialog = document.querySelector('#dialog');
const officeLogoDialog = document.querySelector('#office-logo-dialog');
const editOfficeLogo = document.querySelector('#edit-office-logo');
const wordmark = document.querySelector('.wordmark');
const officeLogo = document.querySelector('#office-logo');
const defaultWordmark = document.querySelector('.office-brand-default');
let me; let workspace; let connections = []; let noticeTimer; let activeActions = 0; let refreshingWorkspace = false;
let memberRequestVersion = 0;
let switchingOrganisation = false;
let accountLoadVersion = 0;
let loadingAccount = false;
let renderedRoute;
let focusNavigation = false;
let workspaceLoadError = false;
const appearance = window.officeAppearance;
const inOfficePanel = location.pathname === '/office-panel' && window.parent !== window;
const panelWorkspace = inOfficePanel ? new URL(location.href).searchParams.get('workspace') : null;
const panelOrganisation = inOfficePanel ? new URL(location.href).searchParams.get('organisation') : null;
if (inOfficePanel) document.documentElement.dataset.officePanel = '';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const size = n => n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
const routes = ['today', 'chats', 'work', 'files', 'scheduled', 'connections', 'settings', 'properties', 'catalogue', 'people', 'legacy-properties', 'agency-brand', 'properties/new'];
const propertyLink = () => /^#properties\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?:\/(?:details|assets|campaign|history))?$/u.exec(location.hash);
const legacyCatalogueLink = () => /^#properties\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u.exec(location.hash);
const catalogueLink = () => /^#catalogue\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u.exec(location.hash);
const peopleLink = () => /^#people\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u.exec(location.hash);
const requestedDestination = () => routes.includes(location.hash.slice(1)) || propertyLink() || catalogueLink() || peopleLink() ? location.hash.slice(1) : undefined;
const requestedRoute = (profile = me) => catalogueLink() || (profile?.crmScope && legacyCatalogueLink())
  || (profile?.crmScope && ['#properties', '#legacy-properties'].includes(location.hash)) ? 'catalogue'
  : peopleLink() ? 'people' : propertyLink() || location.hash === '#properties/new' ? 'properties' : requestedDestination();
const homeRoute = (profile = me) => profile?.agencyExperience ? 'today' : profile?.crmScope ? 'properties' : profile?.estateAgents?.enabled ? 'properties' : 'work';
const route = (profile = me) => {
  const requested = requestedRoute(profile);
  if (!requested && profile?.crmScope && homeRoute(profile) === 'properties') return 'catalogue';
  if (requested === 'connections') return 'settings';
  if (!profile?.agencyExperience && requested === 'today') return profile?.crmScope ? 'catalogue' : homeRoute(profile);
  return profile?.agencyExperience && requested === 'work' ? 'chats' : requested ?? homeRoute(profile);
};
const isEstateRoute = page => ['properties', 'legacy-properties', 'agency-brand'].includes(page);
const shouldOpenWorkspace = (profile, url) => !profile.agencyExperience && !inOfficePanel && profile.organisationId && profile.modelConfigured
  && (!url.hash || (url.hash === '#properties' && !profile.crmScope && homeRoute(profile) === 'properties'))
  && !url.searchParams.has('connected') && !url.searchParams.has('workspaceRestart');
const soleUnselectedOrganisation = profile => !profile.organisationId && profile.organisations?.length === 1
  ? profile.organisations[0].id
  : undefined;
const accountPath = () => `/account${requestedDestination() ? location.hash : ''}`;
const invitation = new URL(location.href).searchParams.get('invite');
const signInMessages = new Map([
  ['expired', 'Your Google sign-in attempt expired. Try again below. If you were invited, reopen your invitation link.'],
  ['cancelled', 'Google sign-in was cancelled. Try again below.'],
  ['invitation', 'Use the Google account you joined with, or reopen the invitation sent to your email address.'],
  ['retry', 'Google sign-in could not be completed. Try again in this browser.'],
]);
const signInMessage = signInMessages.get(new URL(location.href).searchParams.get('signIn'));
const entryParameters = new URL(location.href).searchParams;
if (!location.hash && (entryParameters.has('connected') || entryParameters.get('workspaceRestart') === 'pending')) {
  history.replaceState(null, '', `${location.pathname}${location.search}#settings`);
}
if (invitation) history.replaceState(null, '', accountPath());
const currentOrg = () => me.organisations.find(o => o.id === me.organisationId);
const accountIdentity = profile => profile?.user?.id ?? profile?.user?.email;
const isAdmin = () => ['owner', 'admin'].includes(currentOrg()?.role);
const date = value => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value));
const fileType = filename => (filename.split('.').pop() ?? '').toLowerCase();
const generatedFile = file => file.kind === 'generated' && !['py','js','mjs','cjs','ts','tsx','jsx','json','yaml','yml','toml','sh','bash'].includes(fileType(file.filename));
const fileIcon = filename => ({ docx:'W', xlsx:'X', pptx:'P', pdf:'PDF', txt:'TXT', csv:'CSV', png:'IMG', jpg:'IMG', jpeg:'IMG' }[fileType(filename)] ?? 'FILE');

function loginHref() {
  const login = new URL('/auth/login', location.origin);
  login.searchParams.set('provider', 'google');
  const destination = requestedDestination();
  if (invitation) login.searchParams.set('invite', invitation);
  if (destination) login.searchParams.set('returnTo', destination);
  return login.pathname + login.search;
}

function message(text, error = false) { clearTimeout(noticeTimer); notice.textContent = text; notice.hidden = false; notice.className = error ? 'error' : ''; noticeTimer = setTimeout(() => { notice.hidden = true; }, error ? 15000 : 6000); }
function navigate(url) {
  if (inOfficePanel) window.top.location.href = new URL(url, location.origin).href;
  else location.assign(url);
}
function notifyWorkspace(type, value, details = {}) {
  // The parent verifies the account origin and the iframe source.
  if (inOfficePanel) window.parent.postMessage({ type, value, ...details }, '*');
}
function clearParentDrafts() {
  if (!inOfficePanel || !me.agencyExperience) return Promise.resolve();
  const nonce = crypto.randomUUID();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      removeEventListener('message', receive);
      resolve();
    };
    const receive = event => {
      if (event.source === window.parent && event.data?.type === 'dsh-office:signed-out-ack' && event.data.value === nonce) finish();
    };
    const timer = setTimeout(finish, 750);
    addEventListener('message', receive);
    notifyWorkspace('dsh-office:signed-out', nonce);
  });
}
async function api(path, { organisationId = me?.organisationId, ...options } = {}) {
  const pathname = path.split('?')[0];
  const scoped = pathname === '/auth/mobile-link' || pathname === '/connections' || pathname.startsWith('/connections/')
    || (pathname.startsWith('/api/') && !['/api/me', '/api/organisation', '/api/preferences/theme'].includes(pathname));
  const headers = new Headers(options.headers);
  if (scoped && organisationId) headers.set('x-office-organisation', organisationId);
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) {
      const target = accountPath();
      if (inOfficePanel) navigate(target);
      else if (location.pathname + location.search + location.hash === target) location.reload();
      else location.assign(target);
    }
    throw Object.assign(new Error(body.error ?? `The request failed (${response.status}). Try again.`), {
      code: body.code, status: response.status, current: body.current,
    });
  }
  if (scoped && organisationId && response.headers.get('x-office-organisation') !== organisationId) {
    throw Object.assign(new Error('Your organisation changed. Refresh the page and try again.'), { code: 'organisation_changed' });
  }
  return body;
}
const post = (path, data = {}, organisationId) => api(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data), organisationId,
});
function confirmDialog(html, label = 'Continue') { document.querySelector('#dialog-body').innerHTML = html; document.querySelector('#dialog-confirm').textContent = label; dialog.returnValue = ''; dialog.showModal(); return new Promise(resolve => { dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once:true }); }); }
async function action(button, fn) {
  if (switchingOrganisation) return;
  const label = button.textContent;
  activeActions += 1;
  button.disabled = true;
  button.textContent = 'Working…';
  try { await fn(); }
  catch (error) { message(error.message, true); }
  finally { activeActions -= 1; button.disabled = false; button.textContent = label; }
}
async function openWorkspace(button, options = {}, organisationId = me?.organisationId) {
  await action(button, async () => {
    message('Opening your workspace…');
    const result = await post('/api/workspace/launch', options, organisationId);
    navigate(result.url);
  });
}
const estate = createEstateAgentsUI({ api, post, action, message, confirmDialog, openWorkspace, esc, size, date, getMe: () => me, getOrganisation: currentOrg, isAdmin });
const canAccessPeople = () => me?.crmPeopleEnabled === true || me?.crmScope === 'full';
const crmProperties = createCrmPropertiesUI({
  api, getOrganisationId: () => me?.organisationId, getCrmScope: () => me?.crmScope,
  canAccessPeople, getRole: () => currentOrg()?.role,
  canCreateProperty: () => me?.agencyExperience === true && me.estateAgents?.enabled === true,
  getEstateProperties: (query, organisationId) => me?.agencyExperience && me.estateAgents?.enabled
    ? api(`/api/estate-agents/properties?q=${encodeURIComponent(query)}`, { organisationId })
    : Promise.resolve({ properties: [] }),
});
const crmPeople = createCrmPeopleUI({ getOrganisationId: () => me?.organisationId, getCrmScope: () => me?.crmScope, canAccessPeople, getRole: () => currentOrg()?.role });
const today = createTodayController({
  api, openWorkspace,
  isCurrent: organisationId => !switchingOrganisation && me?.authenticated && me.agencyExperience
    && me.organisationId === organisationId && ['today', 'scheduled'].includes(route()),
});
void purgeExpiredLocalDrafts().catch(() => {});
// Match the line icons in the hosted workspace navigation.
const navIcons = {
  today: 'M5 5h14a1 1 0 0 1 1 1v14H4V6a1 1 0 0 1 1-1z M8 3v4m8-4v4 M4 10h16',
  work: 'M4 6h16v14H4z M9 6V3h6v3 M4 11h16',
  properties: 'm3 11 9-7 9 7 M5 10v10h14V10 M10 20v-6h4v6',
  chats: 'M3 4h18v13H9l-5 4v-4H3z M7 9h10m-10 4h7',
  people: 'M15.5 10a3.5 3.5 0 1 0-7 0 3.5 3.5 0 0 0 7 0z M4.5 21a7.5 7.5 0 0 1 15 0 M17.5 5.5a2.5 2.5 0 0 1 0 5',
  scheduled: 'M5 4.5h14a1 1 0 0 1 1 1v14H4v-14a1 1 0 0 1 1-1z M8 2.5v4m8-4v4 M4 9h16 M8 13h3m-3 3.5h7',
  settings: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M19 13.8l1.5 1.2-2 3.5-1.9-.7a8 8 0 0 1-2.1 1.2l-.3 2h-4l-.3-2a8 8 0 0 1-2.1-1.2l-1.9.7-2-3.5 1.5-1.2a8 8 0 0 1 0-2.5L4 10.1l2-3.5 1.9.7A8 8 0 0 1 10 6.1l.3-2h4l.3 2a8 8 0 0 1 2.1 1.2l1.9-.7 2 3.5-1.5 1.2a8 8 0 0 1 0 2.5z',
};
function syncNavToggle() {
  const visible = !inOfficePanel && me?.authenticated && me.organisationId;
  navToggle.hidden = true;
  primaryNav.hidden = !visible;
  if (visible) document.documentElement.dataset.paperNav = '';
  else delete document.documentElement.dataset.paperNav;
}
navToggle.addEventListener('click', () => {
  navToggle.setAttribute('aria-expanded', String(navToggle.getAttribute('aria-expanded') !== 'true'));
  syncNavToggle();
});
compactNav.addEventListener('change', syncNavToggle);
document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('.account-menu[open], .mobile-more[open]')) {
    if (!menu.contains(event.target)) menu.removeAttribute('open');
  }
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const menu = document.querySelector('.account-menu[open]');
  if (menu) { menu.removeAttribute('open'); menu.querySelector('summary')?.focus(); }
});
primaryNav.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (link.hash !== location.hash) focusNavigation = true;
  primaryNav.querySelector('.mobile-more')?.removeAttribute('open');
  if (!navToggle.hidden) {
    navToggle.setAttribute('aria-expanded', 'false');
    syncNavToggle();
  }
});
primaryNav.addEventListener('keydown', event => {
  const more = primaryNav.querySelector('.mobile-more[open]');
  if (event.key === 'Escape' && more) {
    more.removeAttribute('open');
    more.querySelector('summary')?.focus();
  }
  if (event.key === 'Escape' && !navToggle.hidden && !primaryNav.hidden) {
    navToggle.setAttribute('aria-expanded', 'false');
    syncNavToggle();
    navToggle.focus();
  }
});
function renderNav(page) {
  syncNavToggle();
  if (inOfficePanel || !me?.authenticated || !me.organisationId) {
    primaryNav.innerHTML = '';
    return;
  }
  const sections = me.agencyExperience
    ? [['today', 'Today'], ['properties', 'Properties'], ['chats', 'Chats']]
    : me.crmScope ? [['properties', 'Properties']]
    : me.estateAgents?.enabled ? [['properties', 'Properties']]
    : [['work', 'Work'], ['properties', 'Properties']];
  if (canAccessPeople()) sections.push(['people', 'People']);
  sections.push(['scheduled', 'Scheduled tasks'], ['settings', 'Settings']);
  const primaryIds = new Set(me.agencyExperience ? ['today', 'properties', 'chats'] : sections.slice(0, 3).map(([id]) => id));
  const navLink = ([id, label], overflow = false) => {
    const current = page === id || (page === 'catalogue' && id === 'properties') || (page === 'agency-brand' && id === (me.agencyExperience ? 'settings' : 'properties'))
      || (page === 'legacy-properties' && id === 'properties');
    const icon = navIcons[id]
      ? `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${navIcons[id]}"/></svg>` : '';
    return `<a href="#${id}" ${current ? 'aria-current="page"' : ''} title="${label}" class="${!overflow && !primaryIds.has(id) ? 'nav-extra' : 'nav-destination'}">${icon}<span class="nav-label">${label}</span></a>`;
  };
  const extra = sections.filter(([id]) => !primaryIds.has(id));
  primaryNav.innerHTML = sections.map(section => navLink(section)).join('') + (extra.length ? `<details class="mobile-more"><summary aria-label="More navigation" ${extra.some(([id]) => id === page || (page === 'agency-brand' && id === 'settings') || (page === 'legacy-properties' && id === 'properties')) ? 'class="is-current"' : ''}><svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg><span>More</span></summary><div class="nav-overflow">${extra.map(section => navLink(section, true)).join('')}</div></details>` : '');
}
function renderOfficeBranding() {
  const org = me?.authenticated && !invitation ? currentOrg() : null;
  const url = org ? me.officeLogoURL ?? null : null;
  wordmark.href = `#${homeRoute()}`;
  editOfficeLogo.hidden = !org || !isAdmin() || me.agencyExperience === true;
  if (url === officeLogo.getAttribute('src')) return;
  officeLogo.hidden = !url;
  defaultWordmark.hidden = Boolean(url);
  if (url) {
    officeLogo.alt = org.name;
    officeLogo.src = url;
  } else officeLogo.removeAttribute('src');
}

officeLogo.addEventListener('error', () => {
  officeLogo.hidden = true;
  defaultWordmark.hidden = false;
});

const logoForm = document.querySelector('#office-logo-form');
const logoFile = document.querySelector('#office-logo-file');
const logoError = document.querySelector('#office-logo-error');
const removeOfficeLogo = document.querySelector('#remove-office-logo');
let logoOrganisationId;
editOfficeLogo.onclick = () => {
  if (switchingOrganisation || activeActions) return;
  logoOrganisationId = me.organisationId;
  logoForm.reset();
  logoError.hidden = true;
  removeOfficeLogo.hidden = !me.officeLogoURL;
  officeLogoDialog.showModal();
};
document.querySelector('#cancel-office-logo').onclick = () => officeLogoDialog.close();
officeLogoDialog.addEventListener('cancel', event => { if (activeActions) event.preventDefault(); });
async function saveOfficeLogo(button, file) {
  const organisationId = logoOrganisationId;
  const fields = logoForm.querySelector('fieldset');
  await action(button, async () => {
    fields.disabled = true;
    logoError.hidden = true;
    try {
      if (file?.size > 2 * 1024 * 1024) throw new Error('Choose a logo up to 2 MB.');
      const result = await api('/api/office-logo', file
        ? { organisationId, method: 'PUT', headers: { 'content-type': file.type }, body: file }
        : { organisationId, method: 'DELETE' });
      if (me.organisationId === organisationId) {
        me.officeLogoURL = result.officeLogoURL;
        renderOfficeBranding();
      }
      officeLogoDialog.close();
      message(file ? 'Office logo saved.' : 'Office logo removed.');
    } catch (error) {
      logoError.textContent = error.message;
      logoError.hidden = false;
    } finally { fields.disabled = false; }
  });
}
logoForm.onsubmit = event => {
  event.preventDefault();
  if (logoFile.files.length) void saveOfficeLogo(event.submitter, logoFile.files[0]);
};
removeOfficeLogo.onclick = () => saveOfficeLogo(removeOfficeLogo);
function runtimeState() { if (workspace?.run) return {label:'Working',className:'working',help:'A task is running in your workspace.'}; if (['starting','scheduling'].includes(workspace?.runtime)) return {label:'Starting',className:'starting',help:'Your workspace is getting ready.'}; return {label:'Idle',className:'idle',help:workspace?.runtime === 'stopped' ? 'It will start when you open it.' : 'Ready for your next task.'}; }
function statusCard() { const state = runtimeState(); return `<div class="workspace-state"><span class="status ${state.className}">${state.label}</span><span>${state.help}</span>${workspace?.run ? '<button class="text-button" id="stop">Stop task</button>' : ''}</div>`; }

function workPage() {
  const conversations = [...(workspace?.conversations ?? [])].sort((a,b) => new Date(b.header.createdAt).getTime() - new Date(a.header.createdAt).getTime()).slice(0,5); const deliverables = (workspace?.artifacts ?? []).filter(generatedFile).slice(0,4);
  const starters = [['Create a document','Draft a polished document. Ask me what it is for and who will read it before writing.'],['Analyse a spreadsheet','Help me analyse a spreadsheet. Ask me to add the file and what decision I need to make.'],['Research a topic','Research a topic using current web sources and give me a concise, cited briefing. Ask what I need to decide.'],['Summarise a file','Summarise a file for me. Ask me to add it and what level of detail I need.']];
  return `<section class="work-hero"><div><p class="eyebrow">${esc(currentOrg()?.name ?? 'YOUR WORKSPACE')}</p><h1>What would you like to get done?</h1><p>Create useful work from your files, connected sources and the web.</p>${statusCard()}</div><button class="primary-action" data-open-workspace data-intent="new" ${me.modelConfigured ? '' : 'disabled'}>New task <span aria-hidden="true">→</span></button></section>
    ${me.modelConfigured ? '' : '<p class="configuration-note">Your deployment administrator needs to configure the model connection before tasks can start.</p>'}<section class="starter-grid" aria-label="Popular tasks">${starters.map(([title,prompt]) => `<button class="starter" data-starter="${esc(prompt)}" ${me.modelConfigured ? '' : 'disabled'}><span>${title}</span><small>Open as a draft</small></button>`).join('')}</section>
    <div class="dashboard-grid"><section class="panel"><div class="panel-heading"><div><h2>Recent work</h2><p>Continue where you left off.</p></div></div>${conversations.length ? `<ul class="compact-list">${conversations.map(s => `<li><button class="resume-item" data-session-id="${esc(s.header.id)}" ${me.modelConfigured ? '' : 'disabled'}><span><strong>${esc(s.title ?? 'Untitled task')}</strong><small>${date(s.header.createdAt)}</small></span><span aria-hidden="true">Resume →</span></button></li>`).join('')}</ul>` : '<div class="empty"><strong>No tasks yet.</strong>Choose an option above to begin.</div>'}</section><section class="panel"><div class="panel-heading"><div><h2>Recent files</h2><p>Finished work ready to use.</p></div></div>${deliverables.length ? `<ul class="compact-list">${deliverables.map(file => fileRow(file,false)).join('')}</ul>` : '<div class="empty"><strong>No finished files yet.</strong>Your generated documents will appear here.</div>'}</section></div>`;
}
function chatsPage() {
  const conversations = [...(workspace?.conversations ?? [])].sort((a,b) => new Date(b.header.createdAt).getTime() - new Date(a.header.createdAt).getTime());
  return `<header class="page-heading"><div><h1>Chats</h1><p>Private to you</p></div><button type="button" data-open-workspace ${me.modelConfigured ? '' : 'disabled'}>New chat</button></header>
    ${me.modelConfigured ? '' : '<p class="configuration-note">Your administrator needs to set up the model connection before you can open a chat.</p>'}
    <section class="panel"><h2>Saved chats</h2>${conversations.length
      ? `<ul class="compact-list">${conversations.map(session => `<li><button type="button" class="resume-item" data-session-id="${esc(session.header.id)}" ${me.modelConfigured ? '' : 'disabled'}><span><strong>${esc(session.title ?? 'Untitled chat')}</strong><small>${date(session.header.createdAt)}</small></span><span aria-hidden="true">Open chat →</span></button></li>`).join('')}</ul>`
      : '<div class="empty"><strong>No chats yet.</strong>Start a chat to work on a document, spreadsheet or question.</div>'}</section>`;
}
function fileRow(file, allowDelete = true) { return `<li class="asset-row"><span class="file-icon" aria-hidden="true">${fileIcon(file.filename)}</span><span class="asset-copy"><strong>${esc(file.filename)}</strong><small>${size(file.bytes)} · ${date(file.created_at * 1000)}</small></span><span class="row-actions"><a href="/api/files/${encodeURIComponent(file.id)}" download>Download</a>${allowDelete ? `<button class="text-button danger-link" data-delete-file="${esc(file.id)}" data-filename="${esc(file.filename)}">Delete</button>` : ''}</span></li>`; }
function filesPage() { const files = workspace?.artifacts ?? []; const deliverables = files.filter(generatedFile); const supporting = files.filter(f => !generatedFile(f)); const list = items => items.length ? `<ul class="asset-list">${items.map(file => fileRow(file)).join('')}</ul>` : '<div class="empty"><strong>Nothing here yet.</strong></div>'; return `<header class="page-heading"><div><p class="eyebrow">FILES</p><h1>Your files</h1><p>Finished work and uploaded sources, kept in your private workspace.</p></div><label class="upload-label button secondary">Upload file<input type="file" id="upload"></label></header><section class="panel"><div class="panel-heading"><div><h2>Finished work</h2><p>Documents, spreadsheets, presentations and PDFs.</p></div></div>${list(deliverables)}</section><details class="panel supporting" ${supporting.length ? '' : 'hidden'}><summary>Source and supporting files <span>${supporting.length}</span></summary>${list(supporting)}</details>`; }
function scheduledPage() {
  if (me.agencyExperience) return `<header class="page-heading"><div><h1>Scheduled tasks</h1><p>Private to you</p></div><button data-open-workspace data-intent="schedule" ${me.modelConfigured ? '' : 'disabled'}>Manage scheduled tasks</button></header>
    <section class="panel"><h2>Upcoming and recent</h2><div data-today-section="schedule" aria-busy="true"><p role="status">Loading…</p></div></section>`;
  return `<header class="page-heading"><div><p class="eyebrow">SCHEDULED TASKS</p><h1>Work that runs when you need it</h1><p>Create, review and pause one-off or recurring tasks in the workspace.</p></div><button data-open-workspace data-intent="schedule" ${me.modelConfigured ? '' : 'disabled'}>Manage scheduled tasks <span aria-hidden="true">→</span></button></header><section class="panel schedule-guide"><div><span class="step">1</span><h3>Describe the result</h3><p>Say what should be created or checked.</p></div><div><span class="step">2</span><h3>Choose when</h3><p>Set a date, time and repeat pattern.</p></div><div><span class="step">3</span><h3>Find it in your workspace</h3><p>The result appears in the linked chat.</p></div></section>`;
}
function providerCard(provider,title,description) { const conn = connections.find(c => c.provider === provider); const active = conn?.status === 'connected'; const problem = conn?.status === 'needs_auth'; const configured = me.providers[provider]; const ownerHelp = isAdmin() ? 'An OAuth application and callback credentials must be configured by the deployment administrator.' : 'Your administrator has not enabled this connection yet.'; return `<article class="connection"><div class="connection-head"><div><h2>${title}</h2><p>${description}</p></div><span class="status ${active ? 'connected' : problem ? 'problem' : ''}">${active ? 'Connected' : problem ? 'Reconnect needed' : configured ? 'Available' : 'Not available'}</span></div>${active || problem ? `<p class="connection-account">${esc(conn.email)}</p>` : ''}<p class="scope">Estate CRM can request separate consent for confirmed changes to designated calendars.</p><div class="actions">${configured ? `<button class="secondary" data-connect="${provider}">${active ? 'Manage access' : problem ? 'Reconnect' : 'Connect'}</button>` : '<a class="button secondary" href="#settings">Setup guidance</a>'}${active || problem ? `<button class="text-button" data-disconnect="${provider}">Disconnect</button>` : ''}</div>${configured ? '' : `<p class="availability-note">${ownerHelp}</p>`}</article>`; }
function connectionsSettingsSection() { return `<section id="settings-connections" class="panel settings-connections"><div class="panel-heading"><div><h2>Connections</h2><p>Choose which email, calendar and document sources DSH can use.</p></div></div><div class="connection-grid">${providerCard('google','Google Workspace','Gmail, Calendar, Drive, Docs, Sheets and Slides.')}${providerCard('microsoft','Microsoft 365','Outlook, Calendar, OneDrive and SharePoint.')}</div></section>`; }
function connectorSetupGuide() { const origin = esc(location.origin); return `<section class="panel connector-setup"><div class="panel-heading"><div><h2>Connector setup</h2><p>Deployment administrators can use the steps below to enable either provider. Client secrets stay in deployment secrets and are never entered or displayed in this UI.</p></div></div><details><summary>Set up Google Workspace</summary><ol><li>Create a Google OAuth <strong>Web application</strong>, enable Gmail, Calendar, Drive, Docs, Sheets and Slides APIs, and configure the consent screen and beta users.</li><li>Add this exact authorised redirect URI: <code>${origin}/connections/google/callback</code></li><li>Set <code>googleClientId</code> in <code>deployment.production.json</code> and store the secret as <code>GOOGLE_CLIENT_SECRET</code> in the deployment secrets file or Cloudflare Worker secret.</li></ol></details><details><summary>Set up Microsoft 365</summary><ol><li>Register a confidential web application using delegated permissions. Use an organisations-only or specific-tenant authority.</li><li>Add this exact redirect URI: <code>${origin}/connections/microsoft/callback</code></li><li>Set <code>microsoftClientId</code> and <code>microsoftTenant</code> in <code>deployment.production.json</code>, and store the secret as <code>MICROSOFT_CLIENT_SECRET</code> in the deployment secrets file or Cloudflare Worker secret.</li></ol></details><p class="setup-finish">Redeploy after saving the provider settings, then return to <a href="#settings">Settings</a> to connect an account.</p></section>`; }
function voiceSettings() {
  if (!isAdmin()) return '';
  const enabled = me.estateAgents?.voiceEnabled === true;
  return `<div class="setting-row agency-voice-setting"><div><h3>Voice notes</h3><p>${enabled ? 'Agents can record or upload notes and transcribe them with Deepgram.' : 'Enable recording and transcription for your agency.'}</p></div><button type="button" class="secondary" id="settings-voice-toggle">${enabled ? 'Disable voice notes' : 'Enable voice notes'}</button></div>`;
}
function settingsPage() { const org = currentOrg(); const histories = workspace?.conversations ?? []; const switcher = me.organisations.length > 1 ? `<section class="panel"><h2>Organisation</h2>${organisationSelector()}</section>` : ''; const history = workspaceLoadError ? '<section class="panel"><h2>Conversation history</h2><p>Saved conversations couldn’t be loaded.</p><button type="button" class="secondary" id="retry-workspace-history">Try again</button></section>' : histories.length ? `<section class="panel"><div class="panel-heading"><div><h2>Conversation history</h2><p>Delete an individual saved conversation.</p></div></div><ul class="member-list">${histories.map(s => `<li><span><strong>${esc(s.title ?? 'Untitled task')}</strong><small>${date(s.header.createdAt)}</small></span><button class="text-button danger-link" data-delete-conversation="${esc(s.header.id)}">Delete</button></li>`).join('')}</ul></section>` : ''; return `<header class="page-heading"><div><p class="eyebrow">SETTINGS</p><h1>Account and workspace settings</h1><p>Manage your organisation, team and saved data.</p></div></header>${switcher}${me.agencyExperience ? `<section class="panel"><div class="panel-heading"><div><h2>Agency settings</h2><p>Manage the brand used in your agency’s marketing packs.</p></div><div class="settings-brand-actions"><a class="button secondary" href="#agency-brand">Agency brand</a>${isAdmin() ? '<button type="button" class="secondary" id="settings-edit-office-logo" aria-haspopup="dialog">Edit office logo</button>' : ''}</div></div>${voiceSettings()}</section>` : ''}<section class="panel settings-panel"><h2>Appearance</h2><div class="setting-row"><div><label for="appearance-mode">Colour scheme</label><p>Paper, in light or dark. System follows your device.</p></div><select id="appearance-mode" aria-describedby="appearance-status">${[['system','System'],['light','Light'],['dark','Dark']].map(([value,label]) => `<option value="${value}" ${(me.theme?.appearance ?? 'system') === value ? 'selected' : ''}>${label}</option>`).join('')}</select></div><p id="appearance-status" class="small" role="status"></p></section>${connectionsSettingsSection()}<section class="panel"><h2>Sign in on your phone</h2><p>Create a private, one-use link to open your account on another device without signing in again. The link is valid for up to five minutes. Your phone stays signed in until this session expires.</p><button class="secondary" id="create-mobile-link">Create mobile sign-in link</button><div id="mobile-link-result" aria-live="polite"></div></section><details class="panel supporting"><summary>Workspace troubleshooting</summary><p>Restart if your workspace is not reconnecting or has not picked up an update. Saved files and conversations stay available.</p><button class="secondary" id="restart-workspace">Restart workspace</button></details>${isAdmin() ? `<section class="panel"><div class="panel-heading"><div><h2>Your team</h2><p>Invite a colleague with a private link. Each person gets their own workspace.</p></div></div><form id="invite" class="member-form"><div><label for="invite-email">Email address</label><input type="email" id="invite-email" autocomplete="email" required placeholder="colleague@company.com"></div><div><label for="invite-role">Role</label><select id="invite-role"><option value="member">Member</option>${org.role === 'owner' ? '<option value="admin">Administrator</option>' : ''}</select></div><button class="secondary">Create invitation</button></form><div id="invite-result"></div><div id="members"></div></section>${connectorSetupGuide()}` : ''}${history}<section class="panel danger-zone"><div><h2>Delete saved work</h2><p>Permanently remove files and conversation history from this organisation’s workspace. Your account and connections remain.</p></div><button id="delete-workspace" class="danger">Delete workspace data</button></section>`; }

function render() {
  if (location.hash === '#connections') history.replaceState(null, '', '#settings');
  if (me?.crmScope && ['#catalogue', '#legacy-properties'].includes(location.hash)) history.replaceState(null, '', '#properties');
  const org = currentOrg();
  const page = route();
  if (page === 'catalogue' && !catalogueLink() && !legacyCatalogueLink() && location.hash !== '#properties') {
    history.replaceState(null, '', '#properties');
  }
  if (!org || !isEstateRoute(page)) estate.deactivate?.();
  if (page !== 'catalogue' || !me?.crmScope) crmProperties.reset();
  if (page !== 'people' || !canAccessPeople()) crmPeople.reset();
  document.documentElement.toggleAttribute?.('data-agency-experience', Boolean(org && me.agencyExperience));
  if (org && isEstateRoute(page)) {
    if (!requestedRoute()) {
      const url = new URL(location.href);
      url.hash = page;
      history.replaceState(null, '', url);
    }
    document.documentElement.dataset.estatePage = '';
  } else delete document.documentElement.dataset.estatePage;
  renderOfficeBranding();
  account.innerHTML = `<details class="account-menu"><summary aria-label="Account menu" title="Account"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="9" r="3"/><path d="M5 19c1-5 13-5 14 0"/></svg></summary><div class="account-popover"><strong>${esc(org?.name ?? 'Your account')}</strong><span class="email">${esc(me.user.email)}</span><a href="#settings">Account settings</a><button class="text-button" id="logout">Sign out</button></div></details>`;
  renderNav(page);
  const linkedOrganisation = propertyLink()?.[1] ?? catalogueLink()?.[1] ?? peopleLink()?.[1];
  if (linkedOrganisation && (linkedOrganisation !== org?.id || (page === 'catalogue' && !me.crmScope)
    || (page === 'people' && !canAccessPeople()) || (page === 'properties' && !me.agencyExperience))) {
    estate.deactivate?.();
    const item = page === 'people' ? 'person' : 'property';
    const back = page === 'people' ? homeRoute() : 'properties';
    main.innerHTML = `<div class="intro"><h1>${item[0].toUpperCase()}${item.slice(1)} unavailable</h1><p>This ${item} may have been removed, or your account may not have access.</p><a class="button secondary" href="#${back}">Back to ${back}</a></div>`;
    renderedRoute = page;
    main.setAttribute('aria-busy', 'false');
    bind();
    return;
  }
  main.innerHTML = org
    ? ({today:()=>todayPage(org, me.modelConfigured, inOfficePanel),chats:chatsPage,work:workPage,files:filesPage,scheduled:scheduledPage,settings:settingsPage,properties:estate.page,catalogue:crmProperties.page,people:crmPeople.page,'legacy-properties':estate.page,'agency-brand':estate.page})[page]()
    : `<div class="intro"><p class="eyebrow">YOUR ACCOUNT</p><h1>Choose a workspace</h1><p>Select the organisation you want to work in.</p>${organisationSelector()}</div>`;
  renderedRoute = org ? page : undefined;
  main.setAttribute('aria-busy', 'false');
  bind();
  if (focusNavigation) {
    focusNavigation = false;
    main.focus({ preventScroll: true });
    window.scrollTo?.({ top: 0, behavior: 'instant' });
  }
  if (org && me.agencyExperience && ['today', 'scheduled'].includes(page)) today.bind(main, { organisationId: org.id, modelConfigured: me.modelConfigured, inOfficePanel });
  if (org && isEstateRoute(page)) estate.bind(main);
  if (org && page === 'catalogue' && me.crmScope) crmProperties.bind(main);
  if (org && page === 'people' && canAccessPeople()) crmPeople.bind(main);
  if (page === 'settings' && isAdmin()) void loadMembers();
}
function organisationSelector() { return `<div class="organisation"><label for="organisation">Organisation</label><select id="organisation"><option value="">Choose an organisation</option>${me.organisations.map(o => `<option value="${esc(o.id)}" ${o.id === me.organisationId ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select></div>`; }
function bind() {
  const organisationId = me.organisationId;
  const boundApi = (path, options) => api(path, { ...options, organisationId });
  const boundPost = (path, data) => post(path, data, organisationId);
  document.querySelector('#logout').onclick = e => action(e.currentTarget, async () => {
    await checkpointEstateVoiceDraft(main.querySelector('[data-estate-voice]')).catch(() => {});
    const result = await post('/auth/logout');
    estate.deactivate?.();
    clearNativeComposerDrafts();
    if (me.user.id) await Promise.allSettled([
      clearLocalDrafts({ userId: me.user.id }),
      ...me.organisations.map(org => clearEstateVoiceLocal(org.id, me.user.id)),
      clearParentDrafts(),
    ]);
    today.reset();
    navigate(result.url ?? '/');
  });
  const appearanceMode = document.querySelector('#appearance-mode');
  if (appearanceMode) appearanceMode.addEventListener('change', async () => {
    const previous = me.theme?.appearance ?? 'system';
    const selected = appearanceMode.value;
    const status = document.querySelector('#appearance-status');
    appearanceMode.disabled = true;
    status.textContent = 'Saving appearance…';
    try {
      const result = await post('/api/preferences/theme', { appearance: selected });
      me.theme = result.theme;
      appearance?.setPreference(result.theme.appearance);
      notifyWorkspace('dsh-office:appearance-changed', result.theme.appearance);
      status.textContent = 'Appearance saved.';
    } catch (error) {
      appearanceMode.value = previous;
      status.textContent = error.message;
    } finally { appearanceMode.disabled = false; }
  });
  const settingsLogo = document.querySelector('#settings-edit-office-logo');
  if (settingsLogo) settingsLogo.onclick = editOfficeLogo.onclick;
  document.querySelector('#settings-voice-toggle')?.addEventListener('click', event => action(event.currentTarget, async () => {
    const result = await boundApi('/api/estate-agents/voice-status', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: !me.estateAgents.voiceEnabled }),
    });
    notifyWorkspace('dsh-office:profile-changed');
    await load();
    message(result.enabled ? 'Voice notes enabled.' : 'Voice notes disabled.');
  }));
  document.querySelector('#organisation')?.addEventListener('change', async e => {
    const select = e.currentTarget;
    if (!select.value || switchingOrganisation || activeActions || dialog.open) {
      select.value = me.organisationId ?? '';
      return;
    }
    switchingOrganisation = true;
    select.disabled = true;
    memberRequestVersion++;
    try {
      await post('/api/organisation', { organisationId: select.value });
      if (inOfficePanel && me.agencyExperience) navigate('/account');
      else if (inOfficePanel) navigate((await post('/api/workspace/launch', {}, select.value)).url);
      else await load();
    } catch (error) {
      select.value = me.organisationId ?? '';
      message(error.message, true);
    } finally {
      switchingOrganisation = false;
      const currentSelect = document.querySelector('#organisation');
      if (currentSelect) currentSelect.disabled = false;
      if (route() === 'settings' && me?.authenticated && isAdmin()) void loadMembers();
      if (['today', 'scheduled'].includes(route())) today.refresh();
    }
  });
  document.querySelectorAll('[data-open-workspace]').forEach(button => { button.onclick = () => openWorkspace(button,{intent:button.dataset.intent ?? 'new'},organisationId); });
  document.querySelectorAll('[data-session-id]').forEach(button => { button.onclick = () => openWorkspace(button,{sessionId:button.dataset.sessionId},organisationId); });
  document.querySelectorAll('[data-starter]').forEach(button => {
    button.onclick = () => inOfficePanel
      ? notifyWorkspace('dsh-office:new-task', button.dataset.starter)
      : openWorkspace(button, { intent: 'new', prompt: button.dataset.starter }, organisationId);
  });
  document.querySelector('#create-mobile-link')?.addEventListener('click', e => action(e.currentTarget, async () => {
    const target = document.querySelector('#mobile-link-result');
    target.replaceChildren();
    const result = await boundPost('/auth/mobile-link');
    if (!target.isConnected || me.organisationId !== organisationId) return;
    target.className = 'mobile-link-result';
    target.innerHTML = `<label for="mobile-sign-in-url">Your private sign-in link</label><input id="mobile-sign-in-url" type="text" readonly autocomplete="off" spellcheck="false" value="${esc(result.url)}"><p class="small">Open this link on your phone. It signs in as ${esc(me.user.email)}, so keep it private. Expires at ${esc(new Date(result.expiresAt * 1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}))}. Creating another link replaces this one.</p><div class="actions"><button class="secondary" id="copy-mobile-link">Copy link</button>${navigator.share ? '<button class="secondary" id="share-mobile-link">Share to your phone</button>' : ''}</div>`;
    const input = target.querySelector('input');
    input.onclick = () => input.select();
    target.querySelector('#copy-mobile-link').onclick = async () => {
      try { await navigator.clipboard.writeText(input.value); message('Sign-in link copied. Open it on your phone.'); }
      catch { input.focus(); input.select(); message('Select and copy the link above.'); }
    };
    target.querySelector('#share-mobile-link')?.addEventListener('click', async () => {
      try { await navigator.share({title:'Your private DSH sign-in link',url:input.value}); }
      catch (error) { if (error.name !== 'AbortError') message('Copy the link above to open it on your phone.', true); }
    });
  }));
  document.querySelector('#restart-workspace')?.addEventListener('click', e => action(e.currentTarget, async () => { if (!await confirmDialog('<h2>Restart workspace?</h2><p>Any active task will stop. Your saved files and conversations will be kept.</p>','Restart workspace')) return; await boundPost('/api/workspace/stop'); message('Opening your workspace…'); const result = await boundPost('/api/workspace/launch'); navigate(result.url); }));
  document.querySelector('#retry-workspace-history')?.addEventListener('click', () => { void load(); });
  document.querySelector('#stop')?.addEventListener('click', e => action(e.currentTarget, async () => { await boundPost('/api/workspace/stop'); await load(); message('Task stopped.'); }));
  document.querySelectorAll('[data-connect]').forEach(button => { button.onclick = () => action(button, async () => { const provider = button.dataset.connect; const org = currentOrg(); const choices = [['mail','Email','Search and read messages and their contents.'],['calendar','Calendar','Read events and availability.'],['calendar-write',provider === 'google' ? 'Google Calendar changes for Estate CRM' : 'Microsoft Calendar changes for Estate CRM','Allow confirmed CRM bookings, reschedules and cancellations. CRM asks you to confirm each change.'],['files','Files','Search, read and download documents.']]; if (provider === 'microsoft') choices.push(['calendar-shared-write','Shared Outlook calendar changes for Estate CRM','Allow confirmed CRM changes in Outlook calendars you can edit, including shared calendars.']); if (provider === 'microsoft' && ['owner','admin'].includes(org.role)) choices.push(['sharepoint','SharePoint','Read sites and document libraries you can access.']); const accepted = await confirmDialog(`<h2>Connect ${provider === 'google' ? 'Google Workspace' : 'Microsoft 365'}</h2><p>Choose what DSH can access. The optional Estate CRM calendar permission covers separately confirmed changes and may send invitations to the attendees shown in CRM.</p>${choices.map(([value,title,help]) => `<label class="choice"><input type="checkbox" name="capability" value="${value}" ${value === 'files' ? 'checked' : ''}><span><strong>${title}</strong><small>${help}</small></span></label>`).join('')}<p class="small">Existing permissions are retained when adding access. Disconnect first to remove permissions or change account.</p>`,'Continue to sign in'); if (!accepted) return; const capabilities = [...dialog.querySelectorAll('input:checked')].map(i => i.value); if (!capabilities.length) throw new Error('Choose at least one source.'); navigate((await boundPost(`/connections/${provider}/connect`,{capabilities})).url); }); });
  document.querySelectorAll('[data-disconnect]').forEach(button => { button.onclick = () => action(button, async () => { if (!await confirmDialog('<h2>Disconnect this account?</h2><p>DSH will lose access to these sources. Files already saved remain until you delete them.</p>','Disconnect')) return; const result = await boundPost(`/connections/${button.dataset.disconnect}/disconnect`); await load(); message(result.providerRevocation ?? 'Account disconnected.'); }); });
  document.querySelector('#upload')?.addEventListener('change', async e => {
    const input = e.currentTarget;
    const file = input.files[0];
    if (!file || switchingOrganisation || activeActions) return;
    activeActions += 1;
    input.disabled = true;
    try {
      if (file.size > 52428800) throw new Error('Choose a file smaller than 50 MB.');
      message(`Saving ${file.name}…`);
      await boundApi('/api/workspace/upload', {
        method: 'POST',
        headers: { 'x-filename': encodeURIComponent(file.name), 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      if (me.organisationId !== organisationId) return;
      if (route() === 'files') await load();
      message('File saved.');
    } catch (error) {
      message(error.message, true);
    } finally {
      activeActions -= 1;
      input.disabled = false;
      input.value = '';
    }
  });
  document.querySelectorAll('[data-delete-file]').forEach(button => { button.onclick = () => action(button, async () => { if (!await confirmDialog(`<h2>Delete ${esc(button.dataset.filename)}?</h2><p>This permanently removes the saved file and its earlier versions. Any active task will stop.</p>`,'Delete file')) return; await boundApi(`/api/files/${encodeURIComponent(button.dataset.deleteFile)}`,{method:'DELETE'}); await load(); message('File deleted.'); }); });
  document.querySelectorAll('[data-delete-conversation]').forEach(button => { button.onclick = () => action(button, async () => { if (!await confirmDialog('<h2>Delete this conversation?</h2><p>Its history will be permanently removed. Any active task will stop.</p>','Delete conversation')) return; await boundApi(`/api/conversations/${encodeURIComponent(button.dataset.deleteConversation)}`,{method:'DELETE'}); await load(); message('Conversation deleted.'); }); });
  document.querySelector('#delete-workspace')?.addEventListener('click', e => action(e.currentTarget, async () => {
    if (!await confirmDialog('<h2>Delete all saved work?</h2><p>This permanently removes files and conversation history. Any active task will stop. Your account and office connections stay available.</p>', 'Delete all saved work')) return;
    await boundApi('/api/workspace', { method: 'DELETE' });
    if (inOfficePanel) return navigate((await boundPost('/api/workspace/launch')).url);
    location.hash = homeRoute();
    await load();
    message('Workspace data deleted. A new empty workspace is ready.');
  }));
  document.querySelector('#invite')?.addEventListener('submit', e => { e.preventDefault(); action(e.submitter, async () => { const result = await boundPost('/api/invitations',{email:document.querySelector('#invite-email').value,role:document.querySelector('#invite-role').value}); const target = document.querySelector('#invite-result'); target.className='invite-result'; target.innerHTML = `<strong>Invitation ready</strong><p>Share this link with your colleague. It expires in seven days and only works for the invited email.</p><p><a href="${esc(result.url)}">${esc(result.url)}</a></p>`; }); });
}
async function loadMembers() {
  const target = document.querySelector('#members');
  const organisationId = me?.organisationId;
  if (!target || !organisationId || switchingOrganisation) return;
  const requestVersion = ++memberRequestVersion;
  const isCurrentView = () => !switchingOrganisation && me?.organisationId === organisationId && target.isConnected;
  try {
    const result = await api('/api/members');
    if (!isCurrentView() || requestVersion !== memberRequestVersion || result?.organisationId !== organisationId) return;
    const role = currentOrg()?.role;
    target.innerHTML = `<ul class="member-list">${result.members.filter(m => m.status === 'active').map(m => `<li><span><strong>${esc(m.email)}</strong><small>${esc(m.role)}</small></span>${m.role !== 'owner' && (role === 'owner' || m.role === 'member') ? `<button class="text-button" data-remove-member="${esc(m.id)}">Remove access</button>` : ''}</li>`).join('')}</ul>`;
    target.querySelectorAll('button').forEach(button => { button.onclick = () => action(button, async () => {
      if (!isCurrentView()) return;
      if (!await confirmDialog('<h2>Remove this person’s access?</h2><p>Their active sessions and tasks will stop. Their saved work stays retained.</p>', 'Remove access')) return;
      if (!isCurrentView() || !button.isConnected) return;
      await api(`/api/members/${encodeURIComponent(button.dataset.removeMember)}`, {
        method: 'DELETE',
        organisationId,
      });
      if (isCurrentView()) await loadMembers();
    }); });
  } catch (error) {
    if (isCurrentView() && requestVersion === memberRequestVersion) message(error.message, true);
  }
}
async function refreshWorkPage() {
  const section = route();
  if (refreshingWorkspace || loadingAccount || activeActions || switchingOrganisation || document.visibilityState !== 'visible'
    || !['work', 'chats'].includes(section) || renderedRoute !== section || !me?.authenticated || !me.organisationId || dialog.open) return;
  refreshingWorkspace = true;
  const organisationId = me.organisationId;
  const version = accountLoadVersion;
  try {
    const updated = await api('/api/workspace', { organisationId });
    if (version !== accountLoadVersion || loadingAccount || activeActions || switchingOrganisation || renderedRoute !== section
      || route() !== section || dialog.open || me.organisationId !== organisationId) return;
    const snapshot = value => JSON.stringify([
      value?.runtime, value?.run, (value?.artifacts ?? []).map(f => [f.id, f.filename, f.bytes]),
      (value?.conversations ?? []).map(s => [s.header.id, s.title]),
    ]);
    if (snapshot(updated) !== snapshot(workspace)) {
      workspace = updated;
      render();
    }
  } catch (error) {
    if (version !== accountLoadVersion || renderedRoute !== section || route() !== section) return;
    if (error.code === 'organisation_changed' && !activeActions && !switchingOrganisation && !dialog.open) await load();
    else if (error.code !== 'organisation_changed') message(error.message, true);
  } finally {
    refreshingWorkspace = false;
  }
}

async function load(retryOrganisationChange = true) {
  const version = ++accountLoadVersion;
  loadingAccount = true;
  try {
    let nextMe = await api('/api/me');
    if (version === accountLoadVersion && nextMe.authenticated) appearance?.setPreference(nextMe.theme?.appearance ?? 'system');
    if (version !== accountLoadVersion) return;
    const linkedOrganisation = propertyLink()?.[1] ?? catalogueLink()?.[1] ?? peopleLink()?.[1];
    const destinationOrganisation = linkedOrganisation
      ? nextMe.organisations?.find(org => org.id === linkedOrganisation)?.id
      : soleUnselectedOrganisation(nextMe);
    if (!inOfficePanel && !invitation && nextMe.authenticated && destinationOrganisation
      && destinationOrganisation !== nextMe.organisationId && !activeActions && !dialog.open) {
      await post('/api/organisation', { organisationId: destinationOrganisation });
      if (version !== accountLoadVersion) return;
      nextMe = await api('/api/me');
      if (version !== accountLoadVersion) return;
    }
    if (!nextMe.authenticated || invitation) {
      estate.reset();
      crmProperties.reset();
      crmPeople.reset();
      me = nextMe;
      today.reset();
      syncNavToggle();
      renderOfficeBranding();
      renderedRoute = undefined;
      delete document.documentElement.dataset.estatePage;
      document.documentElement.removeAttribute('data-agency-experience');
      const target = inOfficePanel ? ' target="_top"' : '';
      const googleAvailable = me.loginProviders?.google ?? me.loginConfigured;
      const loginActions = googleAvailable
        ? `<a href="${esc(loginHref())}"${target} class="button secondary">Continue with Google</a><button class="secondary" disabled>Continue with Microsoft <span class="small">Coming soon</span></button>`
        : '';
      const signInNotice = signInMessage ? `<p class="setup-note" role="alert">${esc(signInMessage)}</p>` : '';
      primaryNav.hidden=true; account.innerHTML='<span class="status">Private beta</span>'; main.innerHTML=`<div class="intro signed-out"><p class="eyebrow">A PLACE TO GET WORK DONE</p><h1>From scattered sources<br>to finished work.</h1><p>Work with email, calendar and files. Create documents, spreadsheets and presentations in your own private workspace.</p>${signInNotice}${loginActions ? `<div class="actions">${loginActions}</div><p class="small">${invitation ? 'Sign in with the email address on your invitation.' : 'An invitation from your organisation is required.'}</p>` : '<div class="setup-note"><h3>This workspace is being prepared.</h3><p>Sign-in will be available once account setup is complete.</p></div>'}</div>`; main.setAttribute('aria-busy','false');
      return;
    }

    const organisationId = nextMe.organisationId;
    const entryURL = new URL(location.href);
    if (shouldOpenWorkspace(nextMe, entryURL) && !activeActions && !dialog.open) {
      me = nextMe;
      renderedRoute = undefined;
      primaryNav.hidden = true;
      main.setAttribute('aria-busy', 'true');
      main.innerHTML = '<div class="intro"><p class="eyebrow">YOUR WORKSPACE</p><h1>Opening your workspace…</h1><p>Getting your private workspace ready.</p></div>';
      const result = await post('/api/workspace/launch', homeRoute(nextMe) === 'properties' ? { intent: 'properties' } : {}, organisationId);
      if (version !== accountLoadVersion) return;
      // Honour account navigation made while the workspace was starting.
      if (location.href !== entryURL.href) return load();
      location.replace(result.url);
      return;
    }
    const section = route(nextMe);
    const legacyPanelCheck = inOfficePanel && !panelOrganisation;
    const legacyData = !['catalogue', 'people'].includes(section)
      && !nextMe.agencyExperience && (inOfficePanel || !isEstateRoute(section));
    const needsWorkspace = legacyPanelCheck || legacyData || ['chats', 'files', 'settings'].includes(section);
    const needsConnections = legacyData || section === 'settings';
    const workspaceRequest = organisationId && needsWorkspace
      ? api('/api/workspace', { organisationId }).then(value => ({ value, failed: false })).catch(error => {
        if (section !== 'settings' || legacyPanelCheck || [401, 403].includes(error.status) || error.code === 'organisation_changed') throw error;
        return { value: null, failed: true };
      })
      : { value: null, failed: false };
    const [workspaceResult, nextConnections] = await Promise.all([
      workspaceRequest,
      organisationId && needsConnections ? api('/connections', { organisationId }) : { connections: [] },
    ]);
    const nextWorkspace = workspaceResult.value;
    if (version !== accountLoadVersion) return;
    if (inOfficePanel && (panelOrganisation ? panelOrganisation !== organisationId : nextWorkspace?.id !== panelWorkspace)) {
      me = null;
      account.innerHTML = '';
      throw new Error('This workspace is no longer active. Reopen it from your DSH Office account.');
    }
    if (me?.organisationId !== organisationId || accountIdentity(me) !== accountIdentity(nextMe)) {
      // An open action or confirmation still belongs to the currently rendered view.
      if (activeActions || dialog.open) return;
      estate.reset();
      today.reset();
      crmProperties.reset();
      crmPeople.reset();
    }
    me = nextMe;
    workspaceLoadError = workspaceResult.failed;
    workspace = nextWorkspace;
    connections = nextConnections.connections;
    render();
  } catch (error) {
    if (version !== accountLoadVersion) return;
    if (error.code === 'organisation_changed' && retryOrganisationChange) return load(false);
    renderedRoute = undefined;
    main.setAttribute('aria-busy', 'false');
    const recovery = inOfficePanel
      ? '<a class="button secondary" href="/account" target="_top">Return to your account</a>'
      : '<a class="button secondary" href="/account#settings">Account settings</a>';
    main.innerHTML = `<div class="intro"><h1>We couldn’t load your account.</h1><div class="error-panel">${esc(error.message)}</div><div class="actions"><button id="retry">Try again</button>${recovery}</div></div>`;
    document.querySelector('#retry').onclick = () => load();
  } finally {
    if (version === accountLoadVersion) loadingAccount = false;
  }
}

let checkingOrganisation = false;
async function refreshAccountOrganisation() {
  if (checkingOrganisation || loadingAccount || switchingOrganisation || activeActions || dialog.open || officeLogoDialog.open || !me?.authenticated) return;
  checkingOrganisation = true;
  const version = accountLoadVersion;
  try {
    const current = await api('/api/me');
    if (version !== accountLoadVersion || switchingOrganisation || activeActions || dialog.open || officeLogoDialog.open) return;
    if (!current.authenticated || current.organisationId !== me.organisationId || accountIdentity(current) !== accountIdentity(me)
      || current.crmScope !== me.crmScope || current.crmPeopleEnabled !== me.crmPeopleEnabled
      || homeRoute(current) !== homeRoute()
      || current.estateAgents?.voiceEnabled !== me.estateAgents?.voiceEnabled
      || (!inOfficePanel && soleUnselectedOrganisation(current))) await load();
    else {
      me.officeLogoURL = current.officeLogoURL;
      renderOfficeBranding();
      void refreshWorkPage();
      if (['today', 'scheduled'].includes(route()) && !activeActions && !dialog.open) today.refresh();
    }
  } catch (error) {
    message(error.message, true);
  } finally {
    checkingOrganisation = false;
  }
}
const initialSection = requestedRoute() ?? route();
addEventListener('hashchange', () => {
  const section = route();
  if (['properties', 'catalogue', 'people'].includes(section)) notifyWorkspace('dsh-office:destination', section, { destination: location.hash });
  if (section !== (renderedRoute ?? initialSection) && !['agency-brand', 'legacy-properties'].includes(section) && !propertyLink() && !catalogueLink() && !peopleLink() && location.hash !== '#properties/new') notifyWorkspace('dsh-office:section', section, { destination: location.hash });
  if (!me) return;
  if (shouldOpenWorkspace(me, new URL(location.href)) && !activeActions && !dialog.open) {
    void load();
    return;
  }
  const linkedOrganisation = propertyLink()?.[1] ?? catalogueLink()?.[1] ?? peopleLink()?.[1];
  if (!inOfficePanel && linkedOrganisation && linkedOrganisation !== me.organisationId
    && me.organisations?.some(org => org.id === linkedOrganisation)) {
    void load();
    return;
  }
  if (renderedRoute === 'properties' && section === 'properties' && estate.routeChanged) estate.routeChanged();
  else if (renderedRoute && ['catalogue', 'people'].includes(section)) render();
  else if (me.agencyExperience && renderedRoute && (isEstateRoute(section) || section === 'today')) render();
  else if (!me.agencyExperience && renderedRoute && (workspace || isEstateRoute(section))) render();
  else void load();
});
addEventListener('focus', () => { void refreshAccountOrganisation(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshAccountOrganisation(); });
setInterval(() => {
  void refreshWorkPage();
  if (['today', 'scheduled'].includes(route()) && document.visibilityState === 'visible' && !loadingAccount && !activeActions && !dialog.open) today.refresh();
}, 15000);
await load();

const returnURL = new URL(location.href);
if (me?.authenticated && returnURL.searchParams.get('workspaceRestart') === 'pending') {
  message('Your account is connected. Restart your workspace from Settings when your work is saved to use the new connection.');
  returnURL.searchParams.delete('workspaceRestart');
  returnURL.searchParams.delete('connected');
  history.replaceState(null, '', returnURL);
}
