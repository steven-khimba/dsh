import { bindBrochureStyleEditor, createPropertyBrochureWorkflow } from './crm-property-brochures.js';
import { mountCrmDemoCatalogue } from './crm-demo-catalogue.js';
import { createListingEditor, listingPartLines, saleMethods, splitListingCopy } from './crm-property-editor.js';
import { createRelationshipEditor } from './crm-relationships.js';
export { propertyDescriptionSections } from './crm-property-editor.js';

const PAGE_SIZE = 24;
const DEMO_SCOPE = 'catalogue_demo';
const cataloguePropertyHash = /^#catalogue\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u;
const propertyHash = /^#properties\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u;
const propertyLink = () => propertyHash.exec(location.hash) ?? cataloguePropertyHash.exec(location.hash);
function propertyHref(organisationId, propertyId) {
  const hash = `#properties/${organisationId}/${propertyId}`;
  return propertyHash.test(hash) ? `/account${hash}` : '#properties';
}
const ROOM_MEASUREMENT = /^(.{1,70}?)\s+((?:c\.\s*)?\d+(?:[.,]\d+)?\s*(?:m\s*(?:[x×]\s*)?|[x×]\s*)\d+(?:[.,]\d+)?\s*m\b.*)$/iu;
const LIST_ITEM = /^(?:•\s*|[-*]\s+)(.+)$/u;

export function securePropertyUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch { return null; }
}
export function propertySourcePhotos(sourceMedia) {
  return (Array.isArray(sourceMedia) ? sourceMedia : []).flatMap(item => {
    const url = securePropertyUrl(item?.url ?? item?.sourceUrl);
    if (!url || item.kind === 'link') return [];
    try {
      if (!/\.(?:jpe?g|png|webp)$/iu.test(new URL(url).pathname)) return [];
      return [{
        ...item,
        url,
        includeInBrochure: item.includeInBrochure === true,
        roomLabel: typeof item.roomLabel === 'string' ? item.roomLabel : '',
        comment: typeof item.comment === 'string' ? item.comment : '',
      }];
    } catch { return []; }
  });
}
export function brochurePhotoSettingsReadiness({ dirty, saving }) {
  if (saving) return { allowed: false, message: 'Photo settings are still saving. Wait for the save to finish before creating the brochure.' };
  if (dirty) return { allowed: false, message: 'Save the photo settings before creating the brochure so it uses the selected photos in the saved order.' };
  return { allowed: true };
}

const ESTATE_TABS = new Set(['details', 'assets', 'campaign', 'history']);

export function estatePropertyHref(organisationId, property) {
  const requested = property?.workflow?.stage;
  const tab = ESTATE_TABS.has(requested) ? requested
    : ['approved', 'campaign_ready'].includes(property?.status) ? 'campaign' : 'details';
  const hash = `#properties/${organisationId}/${property?.id}/${tab}`;
  return /^#properties\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/(?:details|assets|campaign|history)$/u.test(hash)
    ? `/account${hash}` : '#properties';
}

/** Keep the two stores distinct while presenting their records in one collection. */
export function unifiedPropertyCollection({ crm, estate, crmError, estateError }) {
  const entries = [
    ...(Array.isArray(estate?.properties) ? estate.properties.map(property => ({ source: 'marketing', property })) : []),
    ...(Array.isArray(crm?.properties) ? crm.properties.map(property => ({ source: 'crm', property })) : []),
  ];
  const unavailable = [crmError ? 'CRM records' : null, estateError ? 'marketing records' : null].filter(Boolean);
  return { entries, next: crm?.next, unavailable };
}

export function loadEstatePropertyPage(getEstateProperties, query, organisationId, after) {
  return after ? Promise.resolve({ properties: [] }) : Promise.resolve().then(() => getEstateProperties(query, organisationId));
}

function enablePhotoDragging(list, move) {
  let drag;
  let frame;

  function findDrop(x, y) {
    const bounds = list.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const vertical = list.firstElementChild?.offsetWidth === list.clientWidth;
    let nearest = null;
    let distance = Infinity;
    for (const [index, card] of [...list.children].entries()) {
      const rect = card.getBoundingClientRect();
      const dx = Math.max(rect.left - x, x - rect.right, 0);
      const dy = Math.max(rect.top - y, y - rect.bottom, 0);
      const nextDistance = dx * dx + dy * dy;
      if (nextDistance >= distance) continue;
      distance = nextDistance;
      const after = vertical ? y > rect.top + rect.height / 2 : x > rect.left + rect.width / 2;
      nearest = { card, index, after, edge: vertical ? (after ? 'bottom' : 'top') : (after ? 'right' : 'left') };
    }
    return nearest?.index === drag.index ? null : nearest;
  }

  function updateDrop() {
    if (drag.drop) delete drag.drop.card.dataset.photoDrop;
    drag.drop = findDrop(drag.x, drag.y);
    if (drag.drop) drag.drop.card.dataset.photoDrop = drag.drop.edge;
  }

  function scrollAtEdge() {
    frame = undefined;
    if (!drag || !list.isConnected) return;
    const edge = Math.min(80, window.innerHeight / 4);
    const speed = drag.y < edge ? -Math.ceil((edge - drag.y) / 5)
      : drag.y > window.innerHeight - edge ? Math.ceil((drag.y - window.innerHeight + edge) / 5) : 0;
    if (speed) window.scrollBy(0, speed);
    updateDrop();
    if (speed) frame = requestAnimationFrame(scrollAtEdge);
  }

  function finish(event, commit = false) {
    if (event.pointerId !== drag?.id) return;
    const { card, drop, handle, index, moved } = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    frame = undefined;
    delete card.dataset.photoDragging;
    if (drop) delete drop.card.dataset.photoDrop;
    if (moved) {
      // A pointer release after dragging must not activate click-to-place.
      handle.dataset.dragCompleted = '';
      if (commit && drop) move(index, drop.index, drop.after);
    }
  }

  list.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.crm-property-media__grip');
    if (!handle || handle.matches(':disabled') || !event.isPrimary || event.button !== 0 || drag) return;
    delete handle.dataset.dragCompleted;
    const card = handle.closest('li');
    drag = { id: event.pointerId, card, handle, index: [...list.children].indexOf(card), startX: event.clientX, startY: event.clientY };
    handle.setPointerCapture(event.pointerId);
  });
  list.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 6) return;
    drag.moved = true;
    drag.card.dataset.photoDragging = '';
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (frame === undefined) frame = requestAnimationFrame(scrollAtEdge);
  });
  list.addEventListener('pointerup', event => {
    if (event.pointerId === drag?.id && drag.moved) {
      drag.x = event.clientX;
      drag.y = event.clientY;
      updateDrop();
    }
    finish(event, true);
  });
  list.addEventListener('pointercancel', event => finish(event));
  list.addEventListener('lostpointercapture', event => finish(event));
}
export function propertyFacts(property) {
  return [property.category, property.subtype, ...roomFacts(property),
    property.priceDisplay, property.marketingType].filter(Boolean).map(String);
}
function roomFacts(property) {
  return [
    property.bedrooms == null ? null : `${property.bedrooms} bed${property.bedrooms === 1 ? '' : 's'}`,
    property.bathrooms == null ? null : `${property.bathrooms} bath${property.bathrooms === 1 ? '' : 's'}`,
  ].filter(Boolean);
}
function listingHeading(property) {
  const title = property.title || property.address || 'Untitled property';
  const separator = title.indexOf(', ');
  if (separator > 0) {
    const name = title.slice(0, separator);
    const address = property.address;
    const location = address?.startsWith(name + ', ') ? address.slice(name.length + 2) : address;
    return [name, location || title.slice(separator + 2)];
  }
  return [title, property.address && property.address !== title ? property.address : ''];
}
function element(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function label(value) { return String(value ?? '').replaceAll('_', ' ').replace(/\b\w/gu, character => character.toUpperCase()); }
function displayArea(value) {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value !== 'object') return null;
  const amount = value.display ?? value.value ?? value.amount; return amount == null ? null : `${amount}${value.unit ? ` ${value.unit}` : ''}`;
}

function appendDescriptionLines(target, lines) {
  let list;
  for (const line of lines) {
    const bullet = LIST_ITEM.exec(line);
    if (bullet) {
      if (!list) {
        list = element('ul', 'crm-property-overview__bullets');
        target.append(list);
      }
      list.append(element('li', '', bullet[1]));
    } else {
      list = undefined;
      target.append(element('p', '', line));
    }
  }
}

function appendAccommodation(target, lines) {
  const introduction = [];
  const rooms = [];
  for (const line of lines) {
    const room = ROOM_MEASUREMENT.exec(line);
    if (room && !LIST_ITEM.test(line)) rooms.push({ name: room[1], measurement: room[2], lines: [] });
    else (rooms.at(-1)?.lines ?? introduction).push(line);
  }
  appendDescriptionLines(target, introduction);
  if (!rooms.length) return;
  const grid = element('ul', 'crm-property-overview__rooms');
  for (const room of rooms) {
    const item = element('li', 'crm-property-overview__room');
    item.append(element('h5', '', room.name), element('p', 'crm-property-overview__measurement', room.measurement));
    appendDescriptionLines(item, room.lines);
    grid.append(item);
  }
  target.append(grid);
}

function sectionHeading(section, tag, title, ...actions) {
  const header = element('div', 'crm-property-section-heading');
  header.append(element(tag, '', title), ...actions.filter(Boolean));
  section.append(header);
}

function renderPropertyOverview(property, editor) {
  const parts = editor?.parts ?? splitListingCopy(property.description);
  const sections = parts.filter(part => !part.term && (part.body.trim() || (editor && part.header)));
  const terms = parts.filter(part => part.term && (part.body.trim() || editor));
  const overview = element('section', 'crm-property-detail__section crm-property-overview');
  overview.id = 'crm-property-overview';
  const overviewActions = editor && element('div', 'crm-listing-editor__overview-actions');
  if (editor) overviewActions.append(editor.editButton('Add section', overview, 'copy'), editor.checkButton);
  sectionHeading(overview, 'h3', 'Property overview', overviewActions);
  if (editor) overview.append(editor.assistant);
  const lead = element('div', 'crm-property-overview__lead');
  const introduction = sections[0]?.heading === '' ? sections.shift() : undefined;
  if (introduction) {
    const highlights = element('div', 'crm-property-overview__highlights');
    highlights.id = 'crm-property-' + introduction.id;
    const lines = listingPartLines(introduction);
    if (editor || lines.some(line => LIST_ITEM.test(line))) {
      sectionHeading(highlights, 'h4', 'At a glance', editor?.editButton('Edit highlights', highlights, 'copy', introduction));
    }
    appendDescriptionLines(highlights, lines);
    lead.append(highlights);
  }
  if (terms.length || editor) {
    const summary = element('div', 'crm-property-overview__terms');
    summary.id = 'crm-property-terms';
    sectionHeading(summary, 'h4', 'Listing terms', editor?.editButton('Edit terms', summary, 'terms'));
    const facts = element('dl');
    const shown = new Set();
    for (const term of terms) {
      const isMethod = term.key === 'type of transaction';
      const key = isMethod ? 'method' : 'price';
      if (shown.has(key)) continue;
      const canonical = isMethod ? saleMethods[property.editor?.saleMethod] : property.priceDisplay;
      const overridden = isMethod ? property.editor?.saleMethodOverridden : property.editor?.priceOverridden;
      const lines = canonical ? [canonical] : overridden ? [] : listingPartLines(term);
      if (!lines.length) continue;
      const value = element('dd');
      appendDescriptionLines(value, lines);
      facts.append(element('dt', '', isMethod ? 'Sale method' : term.heading), value);
      shown.add(key);
    }
    if (!shown.has('price') && property.priceDisplay) facts.append(element('dt', '', 'Price'), element('dd', '', property.priceDisplay));
    const method = saleMethods[property.editor?.saleMethod];
    if (!shown.has('method') && method) facts.append(element('dt', '', 'Sale method'), element('dd', '', method));
    if (facts.childElementCount) summary.append(facts);
    else summary.append(element('p', '', 'No listing terms recorded.'));
    if (editor && terms.length) {
      const sourceCopy = element('details', 'crm-property-overview__term-copy');
      sourceCopy.append(element('summary', '', 'Listing terms copy'));
      for (const term of terms) {
        const wording = element('div', 'crm-property-overview__term-wording');
        wording.id = 'crm-property-' + term.id;
        sectionHeading(wording, 'h5', term.heading, editor.editButton('Edit ' + term.heading.toLowerCase() + ' wording', wording, 'copy', term));
        appendDescriptionLines(wording, listingPartLines(term));
        sourceCopy.append(wording);
      }
      summary.append(sourceCopy);
    }
    lead.append(summary);
  }
  if (lead.childElementCount) overview.append(lead);
  for (const section of sections) {
    const block = element('section', 'crm-property-overview__section');
    block.id = 'crm-property-' + section.id;
    const heading = section.heading || 'At a glance';
    sectionHeading(block, 'h4', heading, editor?.editButton('Edit ' + heading.toLowerCase(), block, 'copy', section));
    const lines = listingPartLines(section);
    if (section.key === 'accommodation' || section.key.includes('floor')) appendAccommodation(block, lines);
    else appendDescriptionLines(block, lines);
    overview.append(block);
  }
  return overview;
}

export function createCrmPropertiesUI({
  getOrganisationId,
  getCrmScope = () => null,
  canAccessPeople = () => getCrmScope() === 'full',
  getRole = () => null,
  getEstateProperties = async () => ({ properties: [] }),
  canCreateProperty = () => false,
  fetchImpl = fetch,
}) {
  const state = { root: null, organisationId: null, propertyId: null, query: '', after: undefined, cursors: [], request: 0, timer: null, photoSettingsDirty: false, photoSettingsSaving: false, listingEditOpen: false };
  function canImportDemoCatalogue() {
    return getCrmScope() === DEMO_SCOPE && ['owner', 'admin'].includes(getRole());
  }
  function page() {
    const brandLink = getCrmScope() === DEMO_SCOPE ? '' : '<a class="button secondary" href="#agency-brand">Agency brand</a>';
    const addProperty = canCreateProperty() ? '<a class="button" href="#properties/new">Add property</a>' : '';
    const actions = addProperty || brandLink ? `<div class="actions">${addProperty}${brandLink}</div>` : '';
    const brochureStyle = getRole() === 'owner'
      ? '<details id="crm-workspace-brochure-style" class="panel crm-brochure-style"><summary>Brochure style</summary></details>' : '';
    const demoImport = canImportDemoCatalogue() ? '<div id="crm-demo-catalogue"></div>' : '';
    return `<header class="page-heading crm-properties__heading"><div><h1>Properties</h1></div>${actions}</header><form id="crm-property-search" class="crm-properties__search" role="search"><label for="crm-property-query">Search properties</label><div><input id="crm-property-query" type="search" maxlength="200" autocomplete="off" placeholder="Find an address, town or reference…"><button class="secondary">Search</button></div></form>${brochureStyle}${demoImport}<p id="crm-property-status" class="crm-properties__status" role="status" aria-live="polite"></p><section id="crm-property-content" aria-live="polite"></section>`;
  }
  function current(version, organisationId, root) {
    return version === state.request && organisationId === getOrganisationId() && root === state.root && root.isConnected
      && onPropertyRoute(state.propertyId, organisationId);
  }
  function onPropertyRoute(propertyId, organisationId) {
    if (propertyId === null) return ['#catalogue', '#properties'].includes(location.hash);
    const link = propertyLink();
    return link?.[1] === organisationId && link?.[2] === propertyId;
  }
  async function accountRequest(path, organisationId, method, data) {
    const response = await fetchImpl(path, { credentials: 'same-origin', method, headers: { 'content-type': 'application/json', accept: 'application/json', 'x-office-organisation': organisationId }, body: data === undefined ? undefined : JSON.stringify(data) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = typeof body.error === 'string' ? body.error : body.error?.message;
      throw Object.assign(new Error(detail ?? `CRM request failed (${response.status}).`), {
        code: body.code ?? body.error?.code, status: response.status, details: body.error?.details,
      });
    }
    if (response.headers.get('x-office-organisation') !== organisationId) throw Object.assign(new Error('Your organisation changed. Refresh the page before using the CRM.'), { code: 'organisation_changed', status: 409 });
    return body;
  }
  async function request(path, input, organisationId, idempotencyKey) {
    const body = await accountRequest(path, organisationId, 'POST', { input, ...(idempotencyKey ? { idempotencyKey } : {}) });
    return body.result;
  }
  const operation = (name, input, organisationId, idempotencyKey) => request(`/api/crm/operations/${encodeURIComponent(name)}`, input, organisationId, idempotencyKey);
  const createBrochure = (propertyId, input, organisationId, idempotencyKey) => request(`/api/crm/properties/${encodeURIComponent(propertyId)}/brochures`, input, organisationId, idempotencyKey);
  const brochureReadiness = () => state.listingEditOpen
    ? { allowed: false, message: 'Save or cancel your property edits before generating a brochure.' }
    : brochurePhotoSettingsReadiness({ dirty: state.photoSettingsDirty, saving: state.photoSettingsSaving });
  async function getEstateStatus(organisationId) {
    const response = await fetchImpl('/api/estate-agents/status', {
      credentials: 'same-origin', headers: { accept: 'application/json', 'x-office-organisation': organisationId },
    });
    if (!response.ok) throw new Error('Could not check whether the agency brand is ready. Try again.');
    return response.json();
  }
  const brochureWorkflow = createPropertyBrochureWorkflow({ operation, createBrochure,
    getEstateStatus,
    current: scope => state.organisationId === getOrganisationId() && state.propertyId === scope.propertyId && onPropertyRoute(scope.propertyId, scope.organisationId),
    canCreateBrochure: brochureReadiness,
    setStatus: (text, error = false) => status(text, error),
  });
  const relationshipEditor = createRelationshipEditor({
    operation: (name, input, idempotencyKey) => operation(name, input, state.organisationId, idempotencyKey),
    current: () => Boolean(state.root?.isConnected && state.propertyId && canAccessPeople()
      && state.organisationId === getOrganisationId() && onPropertyRoute(state.propertyId, state.organisationId)),
    onStatus: (text, error = false) => status(text, error),
    recordHref: record => ['person', 'organisation', 'party_group'].includes(record.kind) ? `#people/${state.organisationId}/${record.id}` : null,
  });
  function status(text, error = false) { const target = state.root?.querySelector('#crm-property-status'); if (target) { target.textContent = text; target.classList.toggle('crm-properties__error', error); } }
  function brochureScope(property, organisationId) {
    return { propertyId: property.id, propertyRevision: property.revision, instructionId: property.editor?.instruction?.id,
      catalogueOnly: getCrmScope() === DEMO_SCOPE, organisationId };
  }
  function empty(text) { state.root?.querySelector('#crm-property-content')?.replaceChildren(element('div', 'crm-properties__empty', text)); }
  function propertyPhoto(value, title) {
    const frame = element('span', 'crm-property-photo');
    const fallback = element('span', 'crm-property-photo__fallback', 'Property photograph');
    fallback.setAttribute('aria-hidden', 'true'); frame.append(fallback);
    const url = securePropertyUrl(value);
    if (url) {
      const image = element('img'); image.alt = title || 'Property'; image.loading = 'lazy'; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
      image.addEventListener('error', () => image.remove(), { once: true }); image.src = url; frame.append(image);
    }
    return frame;
  }
  function renderMedia(property, target) {
    state.photoSettingsDirty = false; state.photoSettingsSaving = false;
    const media = property.sourceMedia ?? [];
    let photos = propertySourcePhotos(media);
    let archivedPhotos = propertySourcePhotos(property.archivedPhotos);
    if (!media.length && !archivedPhotos.length) return;
    const section = element('section', 'crm-property-detail__section crm-property-gallery');
    section.append(element('h3', '', 'Photos and media'));
    const photoUrls = new Set(photos.map(photo => photo.url));
    const otherMedia = media.filter(item => !photoUrls.has(securePropertyUrl(item?.url ?? item?.sourceUrl)));
    if (photos.length || archivedPhotos.length) {
      const form = element('form', 'crm-property-gallery__form');
      const list = element('ol', 'crm-property-media');
      const fields = element('fieldset', 'crm-property-gallery__fields');
      fields.setAttribute('aria-label', 'Photo settings');
      const toolbar = element('div', 'crm-property-gallery__toolbar');
      const instructions = element('p', 'crm-property-gallery__introduction', 'Drag photos to reorder. You can also select two handles or use the arrow keys.');
      instructions.id = 'crm-photo-order-help';
      const showArchived = element('button', 'secondary crm-property-gallery__archive-toggle');
      showArchived.type = 'button';
      showArchived.setAttribute('aria-expanded', 'false');
      showArchived.setAttribute('aria-controls', 'crm-archived-photos');
      toolbar.append(instructions, showArchived);
      const emptyGallery = element('p', 'crm-property-gallery__empty', 'No active photos.');
      const archive = element('section', 'crm-property-gallery__archive');
      archive.id = 'crm-archived-photos';
      archive.hidden = true;
      const archiveList = element('ul', 'crm-property-media');
      const emptyArchive = element('p', 'crm-property-gallery__empty', 'No archived photos.');
      archive.append(element('h4', '', 'Archived photos'), archiveList, emptyArchive);
      fields.append(toolbar, list, emptyGallery, archive);
      const feedback = element('p', 'crm-property-gallery__feedback'); feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
      let pendingSave;
      let pickedPhoto;
      const markDirty = message => { state.photoSettingsDirty = true; feedback.classList.remove('crm-properties__error'); feedback.textContent = message; };
      function movePhoto(from, targetIndex, after) {
        const destination = targetIndex + Number(after) - Number(from < targetIndex + Number(after));
        pickedPhoto = undefined;
        if (destination !== from) {
          const [photo] = photos.splice(from, 1);
          photos.splice(destination, 0, photo);
          markDirty(`Photo moved to position ${destination + 1}. Save photo settings to keep it.`);
        }
        renderPhotos();
        list.children[destination]?.querySelector('.crm-property-media__grip')?.focus({ preventScroll: true });
      }
      enablePhotoDragging(list, movePhoto);

      function renderCard(photo, index, archived) {
        const card = element('li', 'crm-property-media__item');
        const frame = element('div', 'crm-property-media__frame');
        const name = photo.roomLabel || photo.label || `Photo ${index + 1}`;
        const link = element('a', 'crm-property-media__photo');
        link.href = photo.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.draggable = false;
        link.setAttribute('aria-label', `Open ${name}`);
        const image = propertyPhoto(photo.url, name);
        image.querySelector('img').draggable = false;
        link.append(image);
        frame.append(link);
        if (archived) {
          frame.append(element('span', 'crm-property-media__archived', 'Archived'));
        } else {
          const grip = element('button', 'crm-property-media__grip');
          grip.type = 'button';
          grip.disabled = photos.length < 2;
          grip.setAttribute('aria-label', `Reorder photo ${index + 1}`);
          grip.setAttribute('aria-describedby', instructions.id);
          grip.setAttribute('aria-pressed', String(pickedPhoto === photo));
          const dots = element('span', 'crm-property-media__dots');
          dots.setAttribute('aria-hidden', 'true');
          grip.append(dots, element('span', '', String(index + 1)));
          grip.addEventListener('click', event => {
            if (event.detail && 'dragCompleted' in grip.dataset) return;
            if (pickedPhoto && pickedPhoto !== photo) {
              const from = photos.indexOf(pickedPhoto);
              movePhoto(from, index, index > from);
              return;
            }
            pickedPhoto = pickedPhoto ? undefined : photo;
            grip.setAttribute('aria-pressed', String(pickedPhoto === photo));
            feedback.textContent = pickedPhoto ? 'Select another handle to move this photo to that position.' : '';
          });
          grip.addEventListener('keydown', event => {
            if (event.key === 'Escape' && pickedPhoto) {
              pickedPhoto = undefined;
              feedback.textContent = '';
              renderPhotos();
              list.children[index]?.querySelector('.crm-property-media__grip')?.focus();
              return;
            }
            if (!['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            const offset = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
            const next = index + offset;
            if (next >= 0 && next < photos.length) movePhoto(index, next, offset > 0);
          });
          const includeLabel = element('label', 'crm-property-media__include');
          const include = element('input');
          include.type = 'checkbox';
          include.disabled = photo.brochureEligible === false;
          include.checked = !include.disabled && photo.includeInBrochure;
          if (include.disabled) includeLabel.title = 'This source image cannot be included in a brochure.';
          include.addEventListener('change', () => {
            photo.includeInBrochure = include.checked;
            markDirty('Selection changed. Save photo settings to keep it.');
          });
          includeLabel.append(include, element('span', '', 'Brochure'));
          frame.append(grip, includeLabel);
        }
        const controls = element('div', 'crm-property-media__controls');
        const roomLabelLabel = element('label', 'crm-property-media__room-label', 'Room label');
        const roomLabel = element('input');
        roomLabel.type = 'text';
        roomLabel.maxLength = 180;
        roomLabel.value = photo.roomLabel;
        roomLabel.placeholder = 'e.g. Entrance hall';
        roomLabel.addEventListener('input', () => {
          photo.roomLabel = roomLabel.value;
          markDirty('Room label changed. Save photo settings to keep it.');
        });
        roomLabelLabel.append(roomLabel);
        const archiveButton = element('button', 'secondary crm-property-media__archive-action', archived ? 'Restore' : 'Archive');
        archiveButton.type = 'button';
        archiveButton.addEventListener('click', () => {
          pickedPhoto = undefined;
          if (archived) {
            archivedPhotos.splice(index, 1);
            photos.push(photo);
          } else {
            photos.splice(index, 1);
            photo.includeInBrochure = false;
            archivedPhotos.push(photo);
          }
          markDirty(archived ? 'Photo restored. Save photo settings to keep it.' : 'Photo archived. Save photo settings to keep it.');
          renderPhotos();
          const next = archived ? list.lastElementChild : list.children[Math.min(index, photos.length - 1)];
          (next?.querySelector('.crm-property-media__archive-action') ?? showArchived).focus();
        });
        controls.append(roomLabelLabel, archiveButton);
        card.append(frame, controls);
        return card;
      }

      function renderPhotos() {
        list.replaceChildren(...photos.map((photo, index) => renderCard(photo, index, false)));
        emptyGallery.hidden = photos.length > 0;
        renderArchive();
      }
      function renderArchive() {
        showArchived.textContent = `${archive.hidden ? 'Show' : 'Hide'} archived photos (${archivedPhotos.length})`;
        showArchived.setAttribute('aria-expanded', String(!archive.hidden));
        archiveList.replaceChildren(...(archive.hidden ? [] : archivedPhotos.map((photo, index) => renderCard(photo, index, true))));
        emptyArchive.hidden = archivedPhotos.length > 0;
      }
      showArchived.addEventListener('click', () => { archive.hidden = !archive.hidden; renderArchive(); });
      renderPhotos();
      const actions = element('div', 'crm-property-gallery__actions'); const save = element('button', '', 'Save photo settings'); save.type = 'submit'; actions.append(save); form.append(fields, feedback, actions);
      form.addEventListener('submit', async event => {
        event.preventDefault(); if (save.disabled) return; const version = state.request, organisationId = state.organisationId, propertyId = state.propertyId, root = state.root;
        if (state.listingEditOpen) return;
        const photoInput = (photo, archived) => ({
          url: photo.url, archived, roomLabel: photo.roomLabel.trim(),
          includeInBrochure: !archived && photo.brochureEligible !== false && photo.includeInBrochure,
        });
        const input = { id: property.id, expectedRevision: property.revision, photos: [
          ...photos.map(photo => photoInput(photo, false)), ...archivedPhotos.map(photo => photoInput(photo, true)),
        ] };
        const signature = JSON.stringify(input);
        if (pendingSave?.signature !== signature) pendingSave = { signature, key: `property-photos:${crypto.randomUUID()}` };
        state.photoSettingsSaving = true; fields.disabled = true; save.disabled = true; save.textContent = 'Saving…'; feedback.classList.remove('crm-properties__error'); feedback.textContent = 'Saving photo settings…';
        try {
          const result = await operation('property.catalogue.photos.save', input, organisationId, pendingSave.key);
          if (!current(version, organisationId, root) || state.propertyId !== propertyId) return;
          if (!result?.property) throw new Error('The CRM did not return the saved photo settings. Try saving again.');
          pendingSave = undefined;
          Object.assign(property, { sourceMedia: undefined, archivedPhotos: undefined }, result.property);
          photos = propertySourcePhotos(property.sourceMedia);
          archivedPhotos = propertySourcePhotos(property.archivedPhotos);
          pickedPhoto = undefined;
          state.photoSettingsDirty = false;
          renderPhotos();
          feedback.textContent = 'Photo settings saved.';
          target.querySelector('.crm-property-detail__hero')?.replaceWith(propertyHero(property));
          const revision = target.querySelector('[data-crm-property-revision]'); if (revision) revision.textContent = String(property.revision);
          const brochures = target.querySelector('.crm-property-brochures');
          if (brochures && !brochures.hidden) {
            brochureWorkflow.reset();
            void brochureWorkflow.mount(brochures, brochureScope(property, organisationId));
          }
        } catch (error) {
          if (!current(version, organisationId, root) || state.propertyId !== propertyId) return;
          feedback.classList.add('crm-properties__error'); feedback.textContent = error.message;
        } finally {
          if (current(version, organisationId, root) && state.propertyId === propertyId) state.photoSettingsSaving = false;
          if (form.isConnected) { fields.disabled = false; save.disabled = false; save.textContent = 'Save photo settings'; }
        }
      });
      section.append(form);
    }
    if (otherMedia.length) {
      const list = element('ul', 'crm-property-media crm-property-media--other');
      otherMedia.forEach((item, index) => { const row = element('li'); const text = item?.label ?? item?.kind ?? `Media ${index + 1}`; const url = securePropertyUrl(item?.url ?? item?.sourceUrl); if (url) { const link = element('a', '', text); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; row.append(link); } else row.textContent = text; list.append(row); });
      section.append(list);
    }
    target.append(section);
  }
  function propertyHero(property) {
    const hero = propertyPhoto(property.primaryImageUrl, property.title);
    hero.classList.add('crm-property-detail__hero');
    return hero;
  }
  function renderAreas(property, target, editor) {
    const rows = []; for (const [name, value] of [['Building area', property.buildingAreaSquareMetres], ['Land area', property.landAreaSquareMetres]]) { const shown = displayArea(value); if (shown) rows.push([name, `${shown} m²`]); }
    if (!rows.length && !editor) return;
    const section = element('section', 'crm-property-detail__section');
    section.id = 'crm-property-areas';
    sectionHeading(section, 'h3', 'Areas', editor?.editButton('Edit areas', section, 'areas'));
    if (rows.length) {
      const list = element('dl', 'crm-property-detail__facts');
      rows.forEach(([name, value]) => list.append(element('dt', '', name), element('dd', '', value)));
      section.append(list);
    } else {
      section.append(element('p', 'crm-listing-editor__feedback', 'No areas recorded.'));
    }
    target.append(section);
  }
  function renderDetail(property, savedSection) {
    const content = state.root.querySelector('#crm-property-content'); const article = element('article', 'crm-property-detail'); const back = element('a', 'button text-button crm-property-detail__back', '← Back to properties'); back.href = '#properties'; article.append(back);
    const { request: version, organisationId, root } = state;
    const editor = property.editor && createListingEditor({
      property,
      operation: (name, input, key) => operation(name, input, organisationId, key),
      current: () => article.isConnected && current(version, organisationId, root) && state.propertyId === property.id,
      canOpen: () => {
        if (state.photoSettingsSaving || state.photoSettingsDirty) {
          status('Save your photo settings before editing the listing.', true);
          return false;
        }
        return true;
      },
      onOpen: open => {
        state.listingEditOpen = open;
        for (const control of article.querySelectorAll('.crm-property-gallery__fields, .crm-property-gallery__actions button')) control.disabled = open;
      },
      onSaved: (updated, sectionId) => {
        brochureWorkflow.reset();
        renderDetail(updated, sectionId || 'crm-property-overview');
        status('Property changes saved.');
      },
      report: status,
    });
    const [title, location] = listingHeading(property);
    const header = element('header', 'crm-property-detail__header');
    const identity = element('div');
    identity.append(element('p', 'crm-property-detail__status', label(property.status || property.marketingType || 'Property')),
      element('h2', '', title));
    if (location) identity.append(element('p', 'crm-property-detail__location', location));
    const price = element('div', 'crm-property-detail__price');
    price.append(element('span', 'crm-property-price-label', 'Price'), element('strong', '', property.priceDisplay || 'Price on enquiry'));
    header.append(identity, price);
    const brochures = element('section', 'crm-property-detail__section crm-property-brochures');
    brochures.id = 'crm-property-brochure';
    brochures.tabIndex = -1;
    brochures.hidden = true;
    brochures.setAttribute('aria-label', 'PDF brochure');
    const brochureButton = element('button', 'secondary crm-property-detail__brochure-action', 'PDF brochure');
    brochureButton.type = 'button';
    brochureButton.setAttribute('aria-controls', brochures.id);
    brochureButton.setAttribute('aria-expanded', 'false');
    brochureButton.addEventListener('click', () => {
      if (brochures.hidden) {
        brochures.hidden = false;
        brochureButton.setAttribute('aria-expanded', 'true');
        void brochureWorkflow.mount(brochures, brochureScope(property, organisationId), { startIfEmpty: true });
      }
      brochures.focus({ preventScroll: true });
      brochures.scrollIntoView({ block: 'start' });
    });
    price.append(brochureButton);
    const people = canAccessPeople() ? element('div') : null;
    if (people) {
      people.id = 'crm-property-people';
      people.tabIndex = -1;
      const peopleButton = element('button', 'secondary', 'People');
      peopleButton.type = 'button';
      peopleButton.setAttribute('aria-controls', people.id);
      peopleButton.addEventListener('click', () => {
        people.focus({ preventScroll: true });
        people.scrollIntoView({ block: 'start' });
      });
      price.append(peopleButton);
    }
    const summary = element('div', 'crm-property-detail__summary');
    [label(property.subtype || property.category), ...roomFacts(property)]
      .filter(Boolean).forEach(fact => summary.append(element('span', 'crm-property-fact', fact)));
    article.append(header);
    if (summary.childElementCount) article.append(summary);
    article.append(propertyHero(property));
    if (property.description?.trim() || editor) article.append(renderPropertyOverview(property, editor));
    const recordDetails = element('details', 'crm-property-record');
    recordDetails.id = 'crm-property-record';
    recordDetails.open = savedSection === recordDetails.id;
    recordDetails.append(element('summary', '', 'Property record'));
    const metadata = element('dl', 'crm-property-detail__facts');
    const fields = [
      ['Address', property.address, false], ['Internal reference', property.editor?.internalReference, false],
      ['CRM ID', property.id, false], ['Revision', property.revision, false],
      ['Category', property.category, true], ['Subtype', property.subtype, true], ['Status', property.status, true],
      ['Marketing type', property.marketingType, true],
    ];
    for (const [name, value, humanise] of fields) {
      if (value != null && value !== '') { const shown = element('dd', '', humanise ? label(value) : String(value)); if (name === 'Revision') shown.dataset.crmPropertyRevision = ''; metadata.append(element('dt', '', name), shown); }
    }
    recordDetails.append(metadata);
    if (editor) {
      const detailsEditor = element('section', 'crm-listing-editor__details');
      detailsEditor.id = 'crm-property-details';
      const edit = editor.editButton('Edit property details', detailsEditor, 'details');
      detailsEditor.append(edit);
      header.append(detailsEditor);
      recordDetails.append(editor.editButton('Edit record details', recordDetails, 'details'));
    }
    article.append(recordDetails); renderAreas(property, article, editor); renderMedia(property, article);
    if (people) {
      article.append(people);
      void relationshipEditor.mount(people, { kind: 'property', id: property.id });
    }
    const source = securePropertyUrl(property.sourceUrl);
    if (source) { const link = element('a', 'button secondary crm-property-detail__source', 'Open source listing'); link.href = source; link.target = '_blank'; link.rel = 'noopener noreferrer'; article.append(link); }
    article.append(brochures);
    content.replaceChildren(article);
    state.root.querySelector('#crm-property-search').hidden = true;
    state.root.querySelector('.crm-properties__heading').hidden = true;
    status('');
    const updatedSection = savedSection && (article.querySelector('#' + savedSection) ?? article.querySelector('#crm-property-overview'));
    if (updatedSection) {
      const parentDetails = updatedSection.closest('details');
      if (parentDetails) parentDetails.open = true;
      updatedSection.querySelector('button')?.focus({ preventScroll: true });
      updatedSection.scrollIntoView({ block: 'nearest' });
    } else back.focus();
  }
  async function loadDetail(id) {
    clearTimeout(state.timer); state.timer = null;
    const root = state.root, organisationId = state.organisationId, version = ++state.request; state.propertyId = id; state.photoSettingsDirty = false; state.photoSettingsSaving = false; state.listingEditOpen = false; brochureWorkflow.reset(); relationshipEditor.reset(); status('Loading property details…');
    try { const result = await operation('property.catalogue.get', { id, includeArchivedPhotos: true, includeEditor: true }, organisationId); if (!current(version, organisationId, root)) return; if (!result?.property) throw new Error('The CRM returned no property details.'); renderDetail(result.property); }
    catch (error) {
      if (!current(version, organisationId, root)) return;
      const unavailable = error.status === 403 || error.status === 404;
      empty(unavailable ? 'This property may have been removed, or your account may not have access.' : error.message);
      const back = element('a', 'button secondary', 'Back to properties'); back.href = '#properties';
      root.querySelector('#crm-property-content').append(back);
      status(unavailable ? 'Property unavailable.' : 'CRM property details could not be loaded.', true);
    }
  }
  function renderCrmCard(property) {
    const link = element('a', 'crm-property-card');
    link.href = propertyHref(state.organisationId, property.id);
    if (location.pathname === '/office-panel') link.target = '_top';
    const photo = propertyPhoto(property.primaryImageUrl, property.title);
    photo.append(element('span', 'crm-property-card__badge', label(property.status || property.marketingType || 'Property')));
    const copy = element('span', 'crm-property-card__copy');
    const [title, locality] = listingHeading(property);
    copy.append(element('span', 'crm-property-card__type', label(property.subtype || property.category)),
      element('strong', 'crm-property-card__title', title));
    if (locality) copy.append(element('span', 'crm-property-card__location', locality));
    const facts = element('span', 'crm-property-card__facts');
    roomFacts(property).forEach(fact => facts.append(element('span', 'crm-property-fact', fact)));
    if (facts.childElementCount) copy.append(facts);
    const footer = element('span', 'crm-property-card__footer');
    const price = element('span', 'crm-property-card__price');
    price.append(element('span', 'crm-property-price-label', 'Price'), element('span', '', property.priceDisplay || 'Price on enquiry'));
    const action = element('span', 'crm-property-card__action', 'View property');
    const arrow = element('span', 'crm-property-card__arrow', '↗');
    arrow.setAttribute('aria-hidden', 'true'); action.append(arrow);
    footer.append(price, action);
    copy.append(footer); link.append(photo, copy);
    return link;
  }
  function renderEstateCard(property) {
    const link = element('a', 'crm-property-card crm-property-card--marketing');
    link.href = estatePropertyHref(state.organisationId, property);
    if (location.pathname === '/office-panel') link.target = '_top';
    const photo = element('span', 'crm-property-photo');
    const fallback = element('span', 'crm-property-photo__fallback', 'Photography to follow');
    fallback.setAttribute('aria-hidden', 'true'); photo.append(fallback);
    if (typeof property.coverPhotoUrl === 'string' && property.coverPhotoUrl.startsWith('/api/estate-agents/properties/')) {
      const image = element('img'); image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
      image.addEventListener('error', () => image.remove(), { once: true }); image.src = property.coverPhotoUrl; photo.append(image);
    }
    const stage = property.workflow?.action || (property.status === 'approved' ? 'Marketing approved' : 'Continue preparation');
    photo.append(element('span', 'crm-property-card__badge', stage));
    const copy = element('span', 'crm-property-card__copy');
    copy.append(element('span', 'crm-property-card__type', label(property.category || property.marketingType || 'Property')),
      element('strong', 'crm-property-card__title', property.address || 'Untitled property'));
    const facts = element('span', 'crm-property-card__facts');
    roomFacts(property).forEach(fact => facts.append(element('span', 'crm-property-fact', fact)));
    if (facts.childElementCount) copy.append(facts);
    const footer = element('span', 'crm-property-card__footer');
    const price = element('span', 'crm-property-card__price');
    const priceText = property.price == null ? 'Price not added' : `${property.priceQualifier ? `${property.priceQualifier} ` : ''}€${Number(property.price).toLocaleString('en-IE')}`;
    price.append(element('span', 'crm-property-price-label', 'Price'), element('span', '', priceText));
    const action = element('span', 'crm-property-card__action', stage);
    const arrow = element('span', 'crm-property-card__arrow', '→');
    arrow.setAttribute('aria-hidden', 'true'); action.append(arrow);
    footer.append(price, action); copy.append(footer); link.append(photo, copy);
    return link;
  }
  function renderList(result) {
    const content = state.root.querySelector('#crm-property-content');
    const collection = unifiedPropertyCollection(result);
    if (!collection.entries.length) {
      const unavailable = collection.unavailable.length ? ` ${collection.unavailable.join(' and ')} could not be loaded.` : '';
      empty(state.query ? `No properties match this search.${unavailable}` : `No properties are available yet.${unavailable}`);
      status(collection.unavailable.length ? 'Properties could not be fully loaded.' : 'No properties found.', collection.unavailable.length > 0);
      return;
    }
    const list = element('div', 'crm-property-list');
    collection.entries.forEach(entry => list.append(entry.source === 'marketing' ? renderEstateCard(entry.property) : renderCrmCard(entry.property)));
    const navigation = element('div', 'crm-properties__pagination'); if (state.cursors.length) { const previous = element('button', 'secondary', 'Previous page'); previous.type = 'button'; previous.addEventListener('click', () => { state.after = state.cursors.pop(); void loadList(); }); navigation.append(previous); } if (collection.next) { const next = element('button', 'secondary', 'Next page'); next.type = 'button'; next.addEventListener('click', () => { state.cursors.push(state.after); state.after = collection.next; void loadList(); }); navigation.append(next); }
    content.replaceChildren(list, navigation);
    const partial = collection.unavailable.length ? ` ${collection.unavailable.join(' and ')} unavailable.` : '';
    status(`${collection.entries.length} propert${collection.entries.length === 1 ? 'y' : 'ies'} shown.${partial}`, collection.unavailable.length > 0);
  }
  async function loadList() {
    const root = state.root, organisationId = state.organisationId, version = ++state.request; state.propertyId = null; state.photoSettingsDirty = false; state.photoSettingsSaving = false; state.listingEditOpen = false; brochureWorkflow.reset(); relationshipEditor.reset(); state.root.querySelector('#crm-property-search').hidden = false; state.root.querySelector('.crm-properties__heading').hidden = false; status('Loading properties…');
    const input = { limit: PAGE_SIZE, ...(state.query ? { query: state.query } : {}), ...(state.after ? { after: state.after } : {}) };
    const [crm, estate] = await Promise.allSettled([
      operation('property.catalogue.list', input, organisationId),
      loadEstatePropertyPage(getEstateProperties, state.query, organisationId, state.after),
    ]);
    if (!current(version, organisationId, root)) return;
    renderList({
      crm: crm.status === 'fulfilled' ? crm.value : undefined,
      estate: estate.status === 'fulfilled' ? estate.value : undefined,
      crmError: crm.status === 'rejected' ? crm.reason : undefined,
      estateError: estate.status === 'rejected' ? estate.reason : undefined,
    });
  }
  function bind(root) {
    clearTimeout(state.timer); state.request += 1; brochureWorkflow.reset(); relationshipEditor.reset();
    const organisationId = getOrganisationId();
    if (state.organisationId !== organisationId) { state.query = ''; state.after = undefined; state.cursors = []; }
    state.root = root; state.organisationId = organisationId; state.propertyId = null; state.photoSettingsDirty = false; state.photoSettingsSaving = false; state.listingEditOpen = false;
    const form = root.querySelector('#crm-property-search'), input = root.querySelector('#crm-property-query');
    const stylePanel = root.querySelector('#crm-workspace-brochure-style');
    const link = propertyLink();
    if (link) {
      if (stylePanel) stylePanel.hidden = true;
      form.hidden = true;
      root.querySelector('.crm-properties__heading').hidden = true;
      if (link[1] === organisationId) void loadDetail(link[2]);
      return;
    }
    if (stylePanel) bindBrochureStyleEditor(stylePanel,
      (method, data) => accountRequest('/api/crm/brochure-style', organisationId, method, data),
      () => stylePanel.isConnected && current(state.request, organisationId, root) && getRole() === 'owner');
    input.value = state.query;
    function search() {
      clearTimeout(state.timer);
      state.query = input.value.trim();
      state.after = undefined;
      state.cursors = [];
      return loadList();
    }
    form?.addEventListener('submit', event => { event.preventDefault(); void search(); });
    input?.addEventListener('input', () => { clearTimeout(state.timer); state.timer = setTimeout(search, 350); });
    const demoPanel = root.querySelector('#crm-demo-catalogue');
    if (demoPanel && state.organisationId && canImportDemoCatalogue()) {
      mountCrmDemoCatalogue(demoPanel, {
        current: () => demoPanel.isConnected && canImportDemoCatalogue() && current(state.request, organisationId, root),
        importCatalogue: (catalogue, sha256) => operation('demo.catalogue.import', catalogue, organisationId, `coonan:${DEMO_SCOPE}:${sha256}`),
        reload: () => {
          input.value = '';
          return search();
        },
      });
    }
    void loadList();
  }
  return { page, bind, reset: () => { clearTimeout(state.timer); state.request += 1; brochureWorkflow.reset(); relationshipEditor.reset(); state.root = null; state.organisationId = null; state.propertyId = null; state.photoSettingsDirty = false; state.photoSettingsSaving = false; state.listingEditOpen = false; } };
}
