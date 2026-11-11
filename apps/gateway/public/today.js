const sections = {
  attention: { label: 'Agency work', scope: 'Shared with your agency', empty: 'You’re up to date.', next: 'Open properties', href: '#properties' },
  work: { label: 'Private to you', scope: 'Recent chats and drafts', empty: 'Your recent chats and private drafts will appear here.', next: 'Open chats', href: '#chats' },
  schedule: { label: 'Your scheduled work', scope: 'Private to you', empty: 'No tasks due in the next seven days.', next: 'Open scheduled tasks', href: '#scheduled' },
};

const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const dayTime = (value, timeZone) => {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(value));
  } catch {
    return '';
  }
};

const rowIcons = {
  property: 'm3 11 9-7 9 7 M5 10v10h14V10 M10 20v-6h4v6',
  chat: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H8l-5 2 1.5-5A8.5 8.5 0 1 1 21 11.5Z',
  file: 'M5 3h9l5 5v13H5z M14 3v5h5 M8 13h8m-8 4h6',
};
const rowIcon = kind => `<svg class="today-row-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${rowIcons[kind]}"/></svg>`;
const chevron = '<svg class="today-chevron" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m9 5 7 7-7 7"/></svg>';

export function todayPage(organisation, modelConfigured, inOfficePanel) {
  const add = inOfficePanel ? 'href="/account#properties/new" target="_top"' : 'href="#properties/new"';
  return `<header class="today-heading"><h1>Today</h1><p class="today-organisation">${esc(organisation.name)}</p></header>
    <div class="today-grid" id="today-overview">${Object.entries(sections).map(([id, section]) => {
      const action = id === 'attention' ? `<a class="today-text-action" ${add}>Add property</a>`
        : id === 'work' ? `<button type="button" class="text-button" data-open-workspace ${modelConfigured ? '' : 'disabled'}>New chat</button>`
          : `<a class="today-text-action" href="${section.href}">View tasks</a>`;
      return `<section class="today-section" aria-labelledby="today-${id}"><header class="today-section-header">
        <div><h2 id="today-${id}">${section.label}</h2><p class="today-scope">${section.scope}</p></div>${action}
      </header><div data-today-section="${id}" aria-busy="true"><p role="status">Loading…</p></div>
      </section>`;
    }).join('')}</div>`;
}

function propertyHref(organisationId, item, inOfficePanel) {
  const stages = ['details', 'assets', 'campaign'];
  const stage = stages.includes(item.stage) ? item.stage : 'details';
  const hash = `#properties/${encodeURIComponent(organisationId)}/${encodeURIComponent(item.propertyId)}/${stage}`;
  return inOfficePanel ? `href="/account${hash}" target="_top"` : `href="${hash}"`;
}

function draftHref(value, organisationId) {
  if (typeof value !== 'string') return undefined;
  if (['#properties/new', '#agency-brand', '#chats', '#scheduled'].includes(value)) return value;
  const property = /^#properties\/([A-Za-z0-9_.:-]+)\/[A-Za-z0-9_.:-]+(?:\/(?:details|assets|campaign|history))?$/u.exec(value);
  return property?.[1] === organisationId ? value : undefined;
}

function workWithDrafts(result, organisationId) {
  const routes = {
    'property-details': ['Property details', 'details'],
    'property-facts': ['Fact review', 'details'],
    'property-assistant': ['Property assistant', 'details'],
    'marketing': ['Marketing pack', 'campaign'],
    'transcript': ['Transcript correction', 'assets'],
  };
  const chats = new Map(result.items.map(item => [item.id, item]));
  const drafts = (Array.isArray(result.drafts) ? result.drafts : []).flatMap(draft => {
    const destination = routes[draft.kind];
    const updatedAt = Number(draft.updatedAt) * 1000;
    let title = 'Private draft';
    let href;
    if (destination && typeof draft.resourceId === 'string') {
      [title] = destination;
      href = `#properties/${encodeURIComponent(organisationId)}/${encodeURIComponent(draft.resourceId)}/${destination[1]}`;
    } else if (draft.kind === 'property-create') {
      title = 'New property';
      href = '#properties/new';
    } else if (draft.kind === 'brand') {
      title = 'Agency brand';
      href = '#agency-brand';
    } else if (draft.kind === 'schedule') {
      title = 'Scheduled task';
      href = '#scheduled';
    } else if (draft.kind === 'chat' && typeof draft.resourceId === 'string') {
      const chat = chats.get(draft.resourceId);
      chats.set(draft.resourceId, {
        ...chat, id: draft.resourceId, title: chat?.title ?? 'Unsent chat message',
        updatedAt: Math.max(Number(chat?.updatedAt) || 0, updatedAt), hasDraft: true,
      });
      return [];
    }
    return [{ id: draft.id, kind: 'draft', title, href, updatedAt }];
  });
  return [...chats.values(), ...drafts].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)).slice(0, 5);
}

function sectionRows(section, items, { organisationId, modelConfigured, inOfficePanel }) {
  if (!items.length) return `<p class="today-empty">${sections[section].empty}</p>`;
  const rows = items.map(item => {
    if (section === 'attention') return `<a class="today-row today-row--property" ${propertyHref(organisationId, item, inOfficePanel)}>${rowIcon('property')}<span class="today-row-copy"><strong>${esc(item.address)}</strong><span class="today-row-action">${esc(item.action)}</span></span></a>`;
    if (section === 'work') {
      const draft = item.kind === 'draft' && draftHref(item.href, organisationId);
      if (item.kind === 'draft') return draft
        ? `<a class="today-row" href="${inOfficePanel ? '/account' : ''}${esc(draft)}"${inOfficePanel ? ' target="_top"' : ''}><strong>${esc(item.title)}</strong><span>Private draft · ${esc(dayTime(item.updatedAt))}</span></a>`
        : `<div class="today-row"><strong>${esc(item.title)}</strong><span>Private draft · ${esc(dayTime(item.updatedAt))}</span></div>`;
      const files = (Array.isArray(item.files) ? item.files : []).map(file =>
        `<a href="/api/files/${encodeURIComponent(file.id)}" download>${rowIcon('file')}<span>${esc(file.filename)}</span></a>`).join('');
      return `<button class="text-button today-row" type="button" data-today-chat="${esc(item.id)}" ${modelConfigured ? '' : 'disabled'}>${rowIcon('chat')}<span class="today-row-copy"><strong>${esc(item.title)}</strong><span>${item.hasDraft ? 'Private draft · ' : ''}${esc(dayTime(item.updatedAt))}</span></span>${chevron}</button>${files ? `<div class="today-files">${files}</div>` : ''}`;
    }
    const delivery = item.lastDelivery;
    const next = dayTime(item.scheduledAt, item.timezone);
    const status = item.running ? 'Delivery in progress'
      : item.scheduledAt && Date.parse(item.scheduledAt) < Date.now() ? 'Waiting to deliver'
        : next ? `Next: ${next} (${item.timezone})` : 'Delivered to chat';
    const open = delivery?.targetSessionId && modelConfigured
      ? `<button class="text-button" type="button" data-today-chat="${esc(delivery.targetSessionId)}">Open chat</button>` : '';
    return `<div class="today-row"><strong>${esc(item.title)}</strong><span>${esc(status)}</span>
      ${delivery && next ? `<span>Last delivered ${esc(dayTime(delivery.deliveredAt, item.timezone))}</span>` : ''}${open}</div>`;
  });
  return `<ul class="today-list">${rows.map(row => `<li>${row}</li>`).join('')}</ul>`;
}

/** Refresh sections independently so a private-work or schedule failure cannot hide the properties. */
export function createTodayController({ api, openWorkspace, isCurrent }) {
  let abort;
  const latest = new Map();
  let root;
  let context;
  const requests = new Set();
  const loaded = new Map();

  function reset() {
    abort?.abort();
    latest.clear();
    root = undefined;
    context = undefined;
    requests.clear();
    loaded.clear();
  }

  async function refreshSection(id) {
    if (!root?.isConnected || !isCurrent(context.organisationId) || requests.has(id)) return;
    const target = root.querySelector(`[data-today-section="${id}"]`);
    if (!target) return;
    const signal = abort.signal;
    const activeContext = context;
    requests.add(id);
    const retry = target.querySelector('[data-today-retry]');
    if (retry) retry.disabled = true;
    let errorMessage = '';
    let accessChanged = false;
    try {
      const result = await api(`/api/today?section=${id}`, { organisationId: activeContext.organisationId, signal });
      if (result.section !== id || !Array.isArray(result.items)) throw new Error('Invalid Today response');
      if (!signal.aborted && isCurrent(activeContext.organisationId)) {
        latest.set(id, {
          items: id === 'work' ? workWithDrafts(result, activeContext.organisationId) : result.items,
          updatedAt: result.updatedAt,
        });
      }
    } catch (error) {
      accessChanged = [401, 403, 404].includes(error?.status) || error?.code === 'organisation_changed';
      if (accessChanged && !signal.aborted) latest.delete(id);
      errorMessage = latest.has(id) ? 'Showing the last update.' : 'This section couldn’t load.';
    } finally {
      if (!signal.aborted) requests.delete(id);
    }
    if (signal.aborted || !target.isConnected || !isCurrent(activeContext.organisationId)) return;
    const snapshot = latest.get(id);
    const freshness = errorMessage && snapshot && dayTime(snapshot.updatedAt);
    const next = `${errorMessage ? `<p class="today-error" role="status">${errorMessage}${freshness ? ` <span>${esc(freshness)}</span>` : ''} <button type="button" class="text-button" data-today-retry>Try again</button></p>` : ''}${snapshot ? sectionRows(id, snapshot.items, activeContext) : ''}`;
    if (retry) retry.disabled = false;
    const focused = target.contains(document.activeElement);
    if (loaded.get(id) === next || (!accessChanged && focused && document.activeElement !== retry)) return;
    const restoreFocus = focused;
    target.innerHTML = next;
    target.setAttribute('aria-busy', 'false');
    loaded.set(id, next);
    target.querySelector('[data-today-retry]')?.addEventListener('click', () => { void refreshSection(id); });
    for (const button of target.querySelectorAll('[data-today-chat]')) {
      button.addEventListener('click', () => { void openWorkspace(button, { sessionId: button.dataset.todayChat }, activeContext.organisationId); });
    }
    if (restoreFocus) {
      const destination = target.querySelector('button, a') ?? target.closest('section')?.querySelector('header a');
      destination?.focus();
    }
  }

  return {
    bind(element, nextContext) {
      if (context?.organisationId !== nextContext.organisationId) reset();
      abort?.abort();
      abort = new AbortController();
      requests.clear();
      loaded.clear();
      root = element;
      context = nextContext;
      for (const id of Object.keys(sections)) void refreshSection(id);
    },
    refresh() {
      for (const id of Object.keys(sections)) void refreshSection(id);
    },
    reset,
  };
}
