import { setGhostIcon } from './ghost-icons.js';
import { createRelationshipEditor } from './crm-relationships.js';
import { mountPeoplePrivacy } from './crm-people-privacy.js';
import { createPeopleMergeEditor } from './crm-people-merge.js';
import { createPeopleActivityPanel } from './crm-people-activity.js';
import { archiveControl } from './crm-archive.js';

const pageSize = 24;
const channels = { '': 'No preference recorded', email: 'Email', telephone: 'Telephone', post: 'Post', none: 'None' };
const verification = { unverified: 'Unverified', extracted: 'Extracted', reviewed: 'Reviewed', confirmed: 'Confirmed', disputed: 'Disputed' };
const recordId = '[A-Za-z0-9][A-Za-z0-9._:\\-]{0,127}';
const personHash = /^#people\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/u;
const recordSections = { person: 'people', organisation: 'people', party_group: 'people', property: 'properties' };
const roleNames = { buyer: 'Buyer', landlord: 'Landlord', renter: 'Renter', seller: 'Seller' };
const directoryTypes = {
  person: { tab: 'People', singular: 'person', plural: 'people', operation: 'person.directory.list' },
  organisation: { tab: 'Organisations', singular: 'organisation', plural: 'organisations', operation: 'party.directory.list' },
  party_group: { tab: 'Groups', singular: 'group', plural: 'groups', operation: 'party.directory.list' },
};
const entityTypes = { company: 'Company', partnership: 'Partnership', trust: 'Trust', public_body: 'Public body', charity: 'Charity', other: 'Other' };
const groupPurposes = { purchasers: 'Purchasers', owners: 'Owners', applicants: 'Applicants', tenants: 'Tenants', other: 'Other' };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, run, className = 'secondary') {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', run);
  return node;
}

function field(parent, title, initial, options = {}) {
  const label = element('label', 'crm-people__field', title);
  const control = element(options.choices ? 'select' : options.multiline ? 'textarea' : 'input');
  if (options.choices) {
    for (const [value, name] of Object.entries(options.choices)) {
      const option = element('option', '', name);
      option.value = value;
      control.append(option);
    }
  } else {
    if (options.multiline) control.rows = 2;
    else control.type = options.type ?? 'text';
    if (options.max) control.maxLength = options.max;
    if (options.pattern) control.pattern = options.pattern;
    if (options.placeholder) control.placeholder = options.placeholder;
    if (options.list) control.setAttribute('list', options.list);
  }
  control.required = options.required ?? false;
  control.value = initial ?? '';
  const displayed = control.value;
  label.append(control);
  parent.append(label);
  return { control, read: () => (control.value === displayed ? initial?.trim() : control.value.trim()) || null };
}

function group(parent, heading) {
  const section = element('fieldset', 'crm-people__group');
  section.append(element('legend', '', heading));
  parent.append(section);
  return section;
}

function grid(parent) {
  const target = element('div', 'crm-people__grid');
  parent.append(target);
  return target;
}

function repeater(parent, entries, singular, max, render) {
  const rows = element('div', 'crm-people__rows');
  const readers = new Map();
  const add = button(`Add ${singular}`, () => append(null)?.querySelector('input,select,textarea')?.focus());
  function append(initial) {
    if (readers.size >= max) return;
    const row = element('div', 'crm-people__row');
    readers.set(row, render(row, initial));
    const remove = button(`Remove ${singular}`, () => {
      const neighbour = row.nextElementSibling ?? row.previousElementSibling;
      readers.delete(row);
      row.remove();
      add.disabled = false;
      (neighbour?.querySelector('input,select,textarea') ?? add).focus();
    }, 'text-button');
    setGhostIcon(remove, 'remove', `Remove ${singular}`);
    row.append(remove);
    rows.append(row);
    add.disabled = readers.size >= max;
    return row;
  }
  entries.forEach(append);
  parent.append(rows, add);
  return () => [...readers.values()].map(read => read());
}

function textItems(parent, entries, singular, maxItems, options = {}) {
  return repeater(parent, entries, singular.toLowerCase(), maxItems, (row, item) =>
    field(row, singular, item, { ...options, required: true }).read);
}

function contactRows(parent, entries, kind, staffList) {
  return repeater(parent, entries, kind.toLowerCase(), 20, (row, item) => {
    const fields = grid(row);
    const value = field(fields, kind, item?.value, { max: 320, required: true, type: kind === 'Telephone' ? 'tel' : 'email' });
    const label = field(fields, 'Label', item?.label, { placeholder: 'Home, work or mobile' });
    const preferred = element('input');
    preferred.type = 'checkbox';
    preferred.checked = item?.preferred ?? false;
    preferred.addEventListener('change', () => {
      if (preferred.checked) for (const other of parent.querySelectorAll('input[type=checkbox]')) {
        if (other !== preferred) other.checked = false;
      }
    });
    const preference = element('label', 'crm-people__check');
    preference.append(preferred, document.createTextNode(`Preferred ${kind.toLowerCase()}`));
    row.append(preference);
    const details = element('details', 'crm-people__provenance');
    details.append(element('summary', '', 'Source and verification'));
    const sourceFields = grid(details);
    const provenance = item?.provenance;
    const source = field(sourceFields, 'Source', provenance?.source, { max: 100 });
    const sourceReference = field(sourceFields, 'Source reference', provenance?.sourceReference);
    const verificationStatus = field(sourceFields, 'Verification status', provenance?.verificationStatus ?? 'unverified', { choices: verification });
    const verifiedBy = field(sourceFields, 'Verified by (staff ID)', provenance?.verifiedBy, { pattern: recordId, list: staffList });
    const verifiedAt = field(sourceFields, 'Verified at (UTC)', provenance?.verifiedAt, { placeholder: '2026-11-10T12:30:00Z' });
    const verifySource = () => {
      source.control.required = Boolean(sourceReference.read() || verificationStatus.read() !== 'unverified' || verifiedBy.read() || verifiedAt.read());
    };
    details.addEventListener('input', verifySource);
    verifySource();
    details.open = Boolean(provenance);
    row.append(details);
    return () => ({ value: value.read(), label: label.read(), preferred: preferred.checked,
      provenance: source.read() ? { source: source.read(), sourceReference: sourceReference.read(), verificationStatus: verificationStatus.read(),
        verifiedBy: verifiedBy.read(), verifiedAt: verifiedAt.read() } : null });
  });
}

function addressRows(parent, entries) {
  return repeater(parent, entries, 'address', 20, (row, item) => {
    const lines = textItems(row, item?.lines ?? [''], 'Address line', 5, { max: 200 });
    const fields = grid(row);
    const localityOrTownland = field(fields, 'Locality or townland', item?.localityOrTownland);
    const townOrCity = field(fields, 'Town or city', item?.townOrCity);
    const countyOrRegion = field(fields, 'County or region', item?.countyOrRegion);
    const postalCode = field(fields, 'Eircode or postal code', item?.postalCode);
    const countryCode = field(fields, 'Country code', item?.countryCode ?? 'IE', { max: 2, pattern: '[A-Za-z]{2}', required: true });
    return () => {
      const addressLines = lines();
      if (!addressLines.length) throw new Error('Add at least one line to each address.');
      return { lines: addressLines, localityOrTownland: localityOrTownland.read(), townOrCity: townOrCity.read(),
        countyOrRegion: countyOrRegion.read(), postalCode: postalCode.read(), countryCode: countryCode.read().toUpperCase() };
    };
  });
}

function createPersonForm(data = {}) {
  const form = element('form', 'panel crm-people__form');
  const names = grid(group(form, 'Name and assignment'));
  const displayName = field(names, 'Display name', data.displayName, { max: 300, required: true });
  const givenName = field(names, 'Given name', data.givenName);
  const familyName = field(names, 'Family name', data.familyName);
  const staffList = 'crm-people-staff';
  const staff = element('datalist');
  staff.id = staffList;
  const staffChoices = { '': 'Unassigned' };
  if (data.assignedStaffId) staffChoices[data.assignedStaffId] = `Assigned staff (${data.assignedStaffId})`;
  const assignedStaffId = field(names, 'Assigned staff', data.assignedStaffId, { choices: staffChoices });
  names.append(staff);
  const preferredChannel = field(names, 'Preferred contact channel', data.preferredChannel, { choices: channels });
  const emails = contactRows(group(form, 'Email addresses'), data.emails ?? [], 'Email', staffList);
  const telephones = contactRows(group(form, 'Telephone numbers'), data.telephones ?? [], 'Telephone', staffList);
  const addresses = addressRows(group(form, 'Postal addresses'), data.addresses ?? []);

  const additional = element('details', 'crm-people__advanced');
  additional.append(element('summary', '', 'Source, aliases and communication records'));
  form.append(additional);
  const sources = group(additional, 'Source and aliases');
  const source = field(sources, 'Source', data.source);
  const aliases = textItems(group(sources, 'Aliases'), data.aliases ?? [], 'Alias', 50, { max: 300 });
  const externalIds = repeater(group(sources, 'External source identifiers'), Object.entries(data.externalSourceIds ?? {}), 'external identifier', 100, (row, item) => {
    const fields = grid(row);
    const name = field(fields, 'Source name', item?.[0], { max: 100, required: true });
    const value = field(fields, 'External ID', item?.[1], { max: 500, required: true });
    return () => [name.read(), value.read()];
  });
  const preferences = group(additional, 'Communication records');
  const objections = textItems(group(preferences, 'Objections'), data.objections ?? [], 'Objection', 20, { max: 300, multiline: true });
  const processingPurposes = textItems(group(preferences, 'Processing purposes'), data.processingPurposes ?? [], 'Purpose', 20, { max: 200, multiline: true });
  const documentList = element('datalist');
  documentList.id = 'crm-people-documents';
  preferences.append(documentList);
  const consentEvidenceDocumentIds = textItems(group(preferences, 'Consent evidence'), data.consentEvidenceDocumentIds ?? [], 'Document ID', 50,
    { pattern: recordId, list: documentList.id });

  form.addEventListener('invalid', event => {
    for (let node = event.target.parentElement; node && node !== form; node = node.parentElement) {
      if (node.tagName === 'DETAILS') node.open = true;
    }
  }, true);
  return {
    form, focus: () => displayName.control.focus(),
    setStaff(members) {
      for (const member of members) {
        const name = member.name || member.id;
        const choice = [...assignedStaffId.control.options].find(option => option.value === member.id);
        if (choice) choice.textContent = name;
        else assignedStaffId.control.add(new Option(name, member.id));
        const suggestion = new Option(name, member.id);
        staff.append(suggestion);
      }
    },
    setDocuments(documents) {
      for (const { id, filename } of documents) documentList.append(new Option(filename, id));
    },
    read() {
      const ids = externalIds();
      if (new Set(ids.map(([name]) => name)).size !== ids.length) throw new Error('Use a different name for each external source.');
      return { displayName: displayName.read(), givenName: givenName.read(), familyName: familyName.read(),
        assignedStaffId: assignedStaffId.read(), preferredChannel: preferredChannel.read(), emails: emails(), telephones: telephones(),
        addresses: addresses(), source: source.read(), aliases: aliases(), externalSourceIds: Object.fromEntries(ids),
        objections: objections(), processingPurposes: processingPurposes(), consentEvidenceDocumentIds: consentEvidenceDocumentIds() };
    },
  };
}

function partyName(record) {
  if (record.kind === 'person') return record.data?.displayName ?? record.name;
  if (record.kind === 'organisation') return record.data?.tradingName ?? record.data?.legalName ?? record.name;
  return record.data?.name ?? record.name;
}

function partyType(record) {
  return directoryTypes[record.kind]?.singular ?? record.kind?.replaceAll('_', ' ') ?? 'party';
}

function partyPicker(parent, { initialIds = [], initialParties = [], search, excludeId, peopleOnly = false }) {
  const selected = new Map(initialIds.map(id => [id, initialParties.find(party => party.id === id) ?? { id, kind: 'person', name: id }]));
  const selectedList = element('ul', 'crm-people__selected-parties');
  const searchForm = element('div', 'crm-people__party-search');
  const label = field(searchForm, peopleOnly ? 'Find a person' : 'Find a party', '', {
    placeholder: peopleOnly ? 'Search by name, email or telephone' : 'Search for a person, organisation or group',
  });
  const searchButton = button('Search', () => void runSearch());
  setGhostIcon(searchButton, 'search', peopleOnly ? 'Search people' : 'Search parties');
  const results = element('div', 'crm-people__party-results');
  results.setAttribute('aria-live', 'polite');
  searchForm.append(searchButton, results);

  function renderSelected() {
    selectedList.replaceChildren();
    for (const party of selected.values()) {
      const item = element('li');
      const description = element('span');
      description.append(element('strong', '', partyName(party) || party.id), element('small', '', partyType(party)));
      const remove = button('Remove', () => {
        selected.delete(party.id);
        renderSelected();
        label.control.focus();
      }, 'text-button');
      setGhostIcon(remove, 'remove', `Remove ${partyName(party) || party.id}`);
      item.append(description, remove);
      selectedList.append(item);
    }
  }

  async function runSearch() {
    const query = label.read();
    if (!query || searchButton.disabled) return;
    searchButton.disabled = true;
    results.replaceChildren(element('p', '', 'Searching…'));
    try {
      const parties = await search(query);
      results.replaceChildren();
      const candidates = parties.filter(party => party.id !== excludeId && !selected.has(party.id)
        && (!peopleOnly || party.kind === 'person'));
      if (!candidates.length) {
        results.append(element('p', 'crm-properties__empty', 'No additional matches found.'));
        return;
      }
      for (const party of candidates) results.append(button(`Add ${partyName(party)} · ${partyType(party)}`, () => {
        selected.set(party.id, party);
        renderSelected();
        results.replaceChildren();
        label.control.focus();
      }, 'crm-people__party-result'));
    } catch (error) {
      results.replaceChildren(element('p', 'crm-properties__error', error.message));
    } finally {
      searchButton.disabled = false;
    }
  }
  label.control.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); void runSearch(); }
  });
  parent.append(selectedList, searchForm);
  renderSelected();
  return { read: () => [...selected.keys()], focus: () => label.control.focus() };
}

function createOrganisationForm(data = {}, linkedParties, search) {
  const form = element('form', 'panel crm-people__form');
  const identity = grid(group(form, 'Organisation'));
  const legalName = field(identity, 'Legal name', data.legalName, { max: 300, required: true });
  const tradingName = field(identity, 'Trading name', data.tradingName, { max: 300 });
  const entityType = field(identity, 'Entity type', data.entityType ?? 'company', { choices: entityTypes, required: true });
  const registration = grid(group(form, 'Registration'));
  const registrationJurisdiction = field(registration, 'Jurisdiction', data.registrationJurisdiction, { placeholder: 'Ireland' });
  const registrationNumber = field(registration, 'Registration number', data.registrationNumber);
  const emails = contactRows(group(form, 'Email addresses'), data.emails ?? [], 'Email', 'crm-people-staff');
  const telephones = contactRows(group(form, 'Telephone numbers'), data.telephones ?? [], 'Telephone', 'crm-people-staff');
  const addresses = addressRows(group(form, 'Postal addresses'), data.addresses ?? []);
  const associates = group(form, 'Associated people');
  associates.append(element('p', 'crm-people__hint', 'Connect directors, contacts or other people represented by this organisation.'));
  const associatedPeople = partyPicker(associates, { initialIds: data.associatedPersonIds ?? [], initialParties: linkedParties, search, peopleOnly: true });
  return {
    form, focus: () => legalName.control.focus(),
    read: () => ({ legalName: legalName.read(), tradingName: tradingName.read(), entityType: entityType.read(),
      registrationJurisdiction: registrationJurisdiction.read(), registrationNumber: registrationNumber.read(),
      addresses: addresses(), emails: emails(), telephones: telephones(), associatedPersonIds: associatedPeople.read() }),
  };
}

function createGroupForm(data = {}, linkedParties, search, excludeId) {
  const form = element('form', 'panel crm-people__form');
  const identity = grid(group(form, 'Group'));
  const name = field(identity, 'Group name', data.name, { max: 300, required: true, placeholder: 'Byrne purchasers' });
  const purpose = field(identity, 'Purpose', data.purpose ?? 'purchasers', { choices: groupPurposes, required: true });
  const members = group(form, 'Members');
  members.append(element('p', 'crm-people__hint', 'A group represents parties acting together. Add at least one person, organisation or group.'));
  const memberParties = partyPicker(members, { initialIds: data.memberPartyIds ?? [], initialParties: linkedParties, search, excludeId });
  return {
    form, focus: () => name.control.focus(),
    read() {
      const memberPartyIds = memberParties.read();
      if (!memberPartyIds.length) throw new Error('Add at least one group member.');
      return { name: name.read(), purpose: purpose.read(), memberPartyIds };
    },
  };
}

function preferredValue(contacts = []) {
  return (contacts.find(contact => contact.preferred) ?? contacts[0])?.value;
}

function addressText(address) {
  return [...address.lines, address.localityOrTownland, address.townOrCity, address.countyOrRegion, address.postalCode, address.countryCode].filter(Boolean).join(', ');
}

const recordHref = (section, organisationId, id) => `#${section}/${organisationId}/${id}`;
function dateToday() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

function showSummary(record, organisationId) {
  const { data } = record;
  const panel = element('section', 'panel crm-people__summary');
  panel.append(element('h2', '', 'Contact details'));
  const badges = element('div', 'crm-people__badges');
  badges.setAttribute('aria-label', 'Current roles');
  panel.append(badges);
  const facts = element('dl');
  const values = [
    ['Name', [data.givenName, data.familyName].filter(Boolean).join(' ') || data.displayName],
    ['Email', (data.emails ?? []).map(contact => contact.value + (contact.preferred ? ' (preferred)' : '')).join(', ')],
    ['Telephone', (data.telephones ?? []).map(contact => contact.value + (contact.preferred ? ' (preferred)' : '')).join(', ')],
    ['Postal address', (data.addresses ?? []).map(addressText).join('\n')],
    ['Preferred channel', data.preferredChannel && channels[data.preferredChannel]], ['Source', data.source],
  ];
  for (const [title, value] of values) if (value) facts.append(element('dt', '', title), element('dd', '', value));
  panel.append(facts);
  const direct = element('a', 'crm-people__direct-link', 'Open or copy this person link ↗');
  direct.href = `/account${recordHref('people', organisationId, record.id)}`;
  direct.target = '_blank';
  direct.rel = 'noopener';
  panel.append(direct);
  return { panel, badges };
}

export function createCrmPeopleUI({ getOrganisationId, getCrmScope, canAccessPeople = () => getCrmScope() === 'full', getRole = () => null, confirmDialog, fetchImpl = fetch }) {
  let session;
  let directoryKind = 'person';
  let showArchivedPeople = false;
  const queries = { person: '', organisation: '', party_group: '' };
  const live = view => session === view && view.root.isConnected && getOrganisationId() === view.organisationId
    && canAccessPeople() && location.hash === view.hash;

  async function request(view, path, options = {}) {
    if (!live(view)) throw new Error('This People view has closed.');
    const response = await fetchImpl(path, { credentials: 'same-origin', signal: view.abort.signal, ...options,
      headers: { accept: 'application/json', 'x-office-organisation': view.organisationId, ...options.headers } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = body.error;
      throw Object.assign(new Error((typeof error === 'string' ? error : error?.message) ?? `CRM request failed (${response.status}).`),
        { status: response.status, code: error?.code, details: error?.details });
    }
    if (response.headers.get('x-office-organisation') !== view.organisationId) throw new Error('Your organisation changed. Reopen People to continue.');
    return body;
  }

  async function operation(view, name, input, idempotencyKey) {
    const body = await request(view, `/api/crm/operations/${encodeURIComponent(name)}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input, ...(idempotencyKey ? { idempotencyKey } : {}) }) });
    return body.result;
  }

  function setStatus(view, text, isError = false) {
    view.status.textContent = text;
    view.status.classList.toggle('crm-properties__error', isError);
  }

  function reset(clearQuery = true) {
    if (session) {
      session.abort.abort();
      clearTimeout(session.timer);
      session.links.reset();
      session.merge?.reset();
      session.activity?.reset();
    }
    session = undefined;
    if (clearQuery) {
      directoryKind = 'person';
      showArchivedPeople = false;
      for (const kind of Object.keys(queries)) queries[kind] = '';
    }
  }

  function page() {
    if (!canAccessPeople()) return '<section class="panel"><h1>People</h1><p>People is not enabled for this agency.</p><a href="#properties">Back to Properties</a></section>';
    return '<header class="page-heading crm-people__heading"><div><p class="eyebrow">ESTATE CRM</p><h1 id="crm-people-title">People</h1></div><div id="crm-people-actions" class="actions"></div></header><p id="crm-people-status" class="crm-properties__status" role="status" aria-live="polite"></p><section id="crm-people-content" aria-labelledby="crm-people-title"></section>';
  }

  function recordTitle(record) {
    return partyName(record) || 'Unnamed party';
  }

  function showDirectory(view, kind = directoryKind) {
    clearTimeout(view.timer);
    directoryKind = kind;
    const type = directoryTypes[kind];
    view.currentRecord = null;
    view.merge?.reset();
    view.activity?.reset();
    view.links?.reset();
    view.title.textContent = type.tab;
    view.actions.replaceChildren(button(`Add ${type.singular}`, () => showEditor(view, kind), 'primary-action'));
    const tabs = element('nav', 'crm-people__tabs');
    tabs.setAttribute('aria-label', 'People record types');
    for (const [tabKind, tabType] of Object.entries(directoryTypes)) {
      const tab = button(tabType.tab, () => showDirectory(view, tabKind), 'crm-people__tab');
      if (tabKind === kind) { tab.classList.add('crm-people__tab--active'); tab.setAttribute('aria-current', 'page'); }
      tabs.append(tab);
    }
    const search = element('form', 'crm-properties__search');
    search.setAttribute('role', 'search');
    const searchLabel = element('label', '', `Search ${type.plural}`);
    searchLabel.htmlFor = 'crm-people-query';
    const controls = element('div');
    const input = element('input');
    input.id = 'crm-people-query';
    input.type = 'search';
    input.maxLength = 320;
    input.autocomplete = 'off';
    input.placeholder = kind === 'party_group' ? 'Group name' : 'Name, email, telephone or address';
    input.value = queries[kind];
    const searchButton = element('button', 'secondary', 'Search');
    searchButton.type = 'submit';
    setGhostIcon(searchButton, 'search', `Search ${type.plural}`);
    controls.append(input, searchButton);
    search.append(searchLabel, controls);
    const archived = kind === 'person' && showArchivedPeople;
    if (kind === 'person') {
      const toggle = button(archived ? 'Show current people' : 'Show archived people', () => {
        showArchivedPeople = !showArchivedPeople;
        showDirectory(view, kind);
      });
      toggle.setAttribute('aria-pressed', String(archived));
      search.append(toggle);
    }
    const results = element('div', 'crm-people__results');
    results.setAttribute('aria-live', 'polite');
    view.content.replaceChildren(tabs, search, results);
    let requestId = 0;
    async function list(after) {
      const active = ++requestId;
      const current = () => live(view) && results.isConnected && active === requestId;
      const q = queries[kind];
      if (!after) results.replaceChildren();
      setStatus(view, q ? `Searching ${type.plural}…` : `Loading ${type.plural}…`);
      try {
        const result = await operation(view, type.operation, { ...(kind === 'person' ? {} : { kind }), ...(archived ? { archivedOnly: true } : {}), ...(q ? { query: q } : {}), ...(after ? { after } : {}), limit: pageSize });
        if (!current()) return;
        const items = element('ul', 'crm-people__list');
        for (const record of result.records) {
          const { data } = record;
          const item = element('li');
          const link = element('a', 'crm-people__person');
          link.href = recordHref('people', view.organisationId, record.id);
          link.append(element('strong', '', recordTitle(record)));
          const secondary = kind === 'party_group'
            ? [groupPurposes[data.purpose], `${data.memberPartyIds?.length ?? 0} ${(data.memberPartyIds?.length ?? 0) === 1 ? 'member' : 'members'}`]
            : [kind === 'organisation' ? entityTypes[data.entityType] : null, preferredValue(data.emails), preferredValue(data.telephones), data.addresses?.[0]?.townOrCity].filter(Boolean);
          if (secondary.length) link.append(element('small', '', secondary.join(' · ')));
          link.append(element('span', 'crm-people__arrow', '→'));
          link.lastElementChild.setAttribute('aria-hidden', 'true');
          item.append(link);
          items.append(item);
        }
        results.querySelector('.crm-people__more')?.remove();
        if (!after && !items.children.length) results.append(element('p', 'crm-properties__empty', archived ? 'No archived people found.' : q ? `No ${type.plural} match this search.` : `There are no ${type.plural} in this agency yet.`));
        if (items.children.length) results.append(items);
        if (result.nextCursor) {
          const more = button('Load more', event => {
            event.currentTarget.disabled = true;
            void list(result.nextCursor);
          });
          more.classList.add('crm-people__more');
          results.append(more);
        }
        const shown = results.querySelectorAll('.crm-people__person').length;
        setStatus(view, q ? `${shown} ${shown === 1 ? type.singular : type.plural} shown.` : '');
      } catch (error) {
        if (!current()) return;
        const more = results.querySelector('.crm-people__more');
        if (more) more.disabled = false;
        setStatus(view, error.message, true);
      }
    }
    const schedule = (delay) => {
      clearTimeout(view.timer);
      queries[kind] = input.value.trim();
      requestId++;
      results.replaceChildren();
      view.timer = setTimeout(() => { if (live(view) && results.isConnected) void list(); }, delay);
    };
    input.addEventListener('input', () => schedule(250));
    search.addEventListener('submit', event => { event.preventDefault(); schedule(0); });
    void list();
  }

  function backLink() {
    const link = element('a', 'text-button', `← All ${directoryTypes[directoryKind].plural}`);
    link.href = '#people';
    return link;
  }

  function partySummary(record, linkedParties, organisationId) {
    if (record.kind === 'person') return showSummary(record, organisationId);
    const { data } = record;
    const panel = element('section', 'panel crm-people__summary');
    panel.append(element('h2', '', record.kind === 'organisation' ? 'Organisation details' : 'Group details'));
    const facts = element('dl');
    const values = record.kind === 'organisation' ? [
      ['Legal name', data.legalName], ['Trading name', data.tradingName], ['Entity type', entityTypes[data.entityType]],
      ['Registration', [data.registrationJurisdiction, data.registrationNumber].filter(Boolean).join(' · ')],
      ['Email', (data.emails ?? []).map(contact => contact.value + (contact.preferred ? ' (preferred)' : '')).join(', ')],
      ['Telephone', (data.telephones ?? []).map(contact => contact.value + (contact.preferred ? ' (preferred)' : '')).join(', ')],
      ['Postal address', (data.addresses ?? []).map(addressText).join('\n')],
    ] : [['Purpose', groupPurposes[data.purpose]]];
    for (const [title, value] of values) if (value) facts.append(element('dt', '', title), element('dd', '', value));
    panel.append(facts);
    if (linkedParties.length) {
      const heading = record.kind === 'organisation' ? 'Associated people' : 'Members';
      panel.append(element('h3', 'crm-people__linked-heading', heading));
      const list = element('ul', 'crm-people__linked-parties');
      for (const party of linkedParties) {
        const item = element('li');
        const link = element('a', '', party.name);
        link.href = recordHref('people', organisationId, party.id);
        item.append(link, element('small', '', partyType(party)));
        list.append(item);
      }
      panel.append(list);
    }
    const direct = element('a', 'crm-people__direct-link', `Open or copy this ${directoryTypes[record.kind].singular} link ↗`);
    direct.href = `/account${recordHref('people', organisationId, record.id)}`;
    direct.target = '_blank'; direct.rel = 'noopener'; panel.append(direct);
    return { panel, badges: element('div') };
  }

  function showRecord(view, detail, notice = '') {
    const { record, linkedParties = [] } = detail;
    directoryKind = record.kind;
    view.currentRecord = record;
    view.title.textContent = recordTitle(record);
    view.actions.replaceChildren(backLink());
    if (!record.archivedAt) view.actions.append(button(`Edit ${directoryTypes[record.kind].singular}`, () => showEditor(view, record.kind, detail)));
    const summary = partySummary(record, linkedParties, view.organisationId);
    if (record.kind === 'person') {
      const archive = archiveControl({
        kind: 'person', record, blockedReason: detail.archiveBlockedReason, confirmDialog,
        operation: (name, input, key) => operation(view, name, input, key),
        current: () => live(view) && view.currentRecord === record,
        report: (text, error) => setStatus(view, text, error),
        onArchived: saved => showRecord(view, { ...detail, record: saved }),
      });
      if (archive) summary.panel.append(archive);
    }
    const links = element('div');
    const activityTarget = element('div', 'crm-people__activity');
    const mergeTarget = element('div', 'crm-people__merge');
    view.content.replaceChildren(summary.panel, links, activityTarget, mergeTarget);
    setStatus(view, record.archivedAt ? `This ${directoryTypes[record.kind].singular} is archived.` : notice);
    view.links.mount(links, { kind: record.kind, id: record.id, readOnly: Boolean(record.archivedAt) });
    view.activity.mount(activityTarget, record);
    if (record.kind === 'person' && !record.archivedAt) view.merge.mount(mergeTarget, record);
    else view.merge.reset();
    if (['owner', 'admin'].includes(getRole())) {
      const privacyTarget = element('div');
      view.content.append(privacyTarget);
      mountPeoplePrivacy(privacyTarget, { record,
        operation: (name, input, key) => operation(view, name, input, key), current: () => live(view),
        onRedacted() {
          view.title.textContent = 'Privacy operation';
          view.actions.replaceChildren(backLink());
          view.content.replaceChildren(privacyTarget);
          view.links.reset();
          view.activity.reset();
          view.merge.reset();
        },
      });
    }
    if (record.kind !== 'person') return;
    const refreshBadges = () => operation(view, 'role.badges', { partyId: record.id, onDate: dateToday() }).then(roles => {
      if (!live(view) || !summary.panel.isConnected) return;
      summary.badges.replaceChildren(...roles.map(role => element('span', 'crm-people__badge', roleNames[role] ?? role)));
    }).catch(() => { /* Relationship details remain available if derived roles cannot be loaded. */ });
    view.refreshBadges = refreshBadges;
    void refreshBadges();
  }

  function showEditor(view, kind, detail) {
    const record = detail?.record;
    const linkedParties = detail?.linkedParties ?? [];
    view.currentRecord = null;
    view.links.reset();
    view.merge.reset();
    view.activity.reset();
    const type = directoryTypes[kind];
    view.title.textContent = record ? `Edit ${recordTitle(record)}` : `Add ${type.singular}`;
    view.actions.replaceChildren();
    setStatus(view, '');
    const searchParties = term => operation(view, kind === 'organisation' ? 'person.search' : 'party.search', { query: term, limit: 12 });
    const editor = kind === 'person' ? createPersonForm(record?.data)
      : kind === 'organisation' ? createOrganisationForm(record?.data, linkedParties, searchParties)
        : createGroupForm(record?.data, linkedParties, searchParties, record?.id);
    const actions = element('div', 'actions crm-people__form-actions');
    const save = element('button', '', record ? 'Save changes' : `Create ${type.singular}`);
    let changed = false;
    const cancel = button('Cancel', () => {
      if (changed) void loadParty(view, record.id);
      else if (record) showRecord(view, detail);
      else showDirectory(view, kind);
    });
    actions.append(save, cancel);
    editor.form.append(actions);
    view.content.replaceChildren(editor.form);
    editor.focus();
    if (kind === 'person') void request(view, '/api/crm/staff').then(result => {
      if (live(view) && editor.form.isConnected) editor.setStaff(result.staff);
    }).catch(() => {
      if (live(view) && editor.form.isConnected && !save.disabled) setStatus(view, 'The staff list could not be loaded. Reopen the editor to retry.', true);
    });
    if (kind === 'person' && record) void operation(view, 'person.consentEvidence.list', { id: record.id, limit: 100 }).then(result => {
      if (live(view) && editor.form.isConnected) editor.setDocuments(result.documents);
    }).catch(() => { /* Document IDs remain editable when suggestions are unavailable. */ });

    let pending;
    editor.form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled || !live(view)) return;
      try {
        const data = editor.read();
        const payload = JSON.stringify(data);
        if (pending?.payload !== payload) pending = { payload, key: crypto.randomUUID() };
        save.disabled = cancel.disabled = true;
        setStatus(view, 'Saving…');
        const saved = await operation(view, `${kind}.${record ? 'update' : 'create'}`, {
          ...(record ? { id: record.id, expectedRevision: record.revision } : {}), data,
        }, pending.key);
        if (!live(view) || !editor.form.isConnected) return;
        if (!record) {
          view.hash = recordHref('people', view.organisationId, saved.id);
          history.replaceState(history.state, '', view.hash);
        }
        await loadParty(view, saved.id, `${type.singular[0].toUpperCase()}${type.singular.slice(1)} saved.`);
      } catch (error) {
        if (!live(view) || !editor.form.isConnected) return;
        const issue = Array.isArray(error.details) ? error.details[0] : null;
        changed = record && error.code === 'conflict';
        if (changed) cancel.textContent = 'Discard and reload';
        setStatus(view, changed ? 'This record changed while you were editing. Reload to work from the latest version.'
          : issue?.path?.length ? `${error.message} Check ${issue.path.join(' → ')}.` : error.message, true);
      } finally {
        save.disabled = Boolean(changed);
        cancel.disabled = false;
      }
    });
  }

  async function loadParty(view, id, notice = '') {
    view.actions.replaceChildren(backLink());
    view.content.replaceChildren();
    setStatus(view, 'Loading record…');
    try {
      const detail = await operation(view, 'party.detail.get', { id });
      if (live(view)) showRecord(view, detail, notice);
    } catch (error) {
      if (live(view)) setStatus(view, error.message, true);
    }
  }

  function bind(root) {
    const organisationId = getOrganisationId();
    if (!organisationId || !canAccessPeople()) return;
    reset(Boolean(session && session.organisationId !== organisationId));
    const view = { root, organisationId, hash: location.hash, abort: new AbortController(), title: root.querySelector('#crm-people-title'),
      actions: root.querySelector('#crm-people-actions'), status: root.querySelector('#crm-people-status'), content: root.querySelector('#crm-people-content') };
    session = view;
    view.links = createRelationshipEditor({ operation: (name, input, key) => operation(view, name, input, key), current: () => live(view),
      canEditTransaction: () => getCrmScope() === 'full',
      onStatus: (notice, error) => { if (live(view)) setStatus(view, notice, error); },
      onChanged: () => { if (live(view) && view.currentRecord?.kind === 'person') void loadParty(view, view.currentRecord.id); },
      recordHref: record => recordSections[record.kind] && !(record.kind === 'property' && record.archivedAt)
        ? recordHref(recordSections[record.kind], organisationId, record.id) : null });
    view.merge = createPeopleMergeEditor({ operation: (name, input, key) => operation(view, name, input, key), current: () => live(view),
      onStatus: (notice, error) => { if (live(view)) setStatus(view, notice, error); },
      onMerged: survivor => void loadParty(view, survivor.id, 'People merged.') });
    view.activity = createPeopleActivityPanel({ operation: (name, input, key) => operation(view, name, input, key), current: () => live(view),
      onStatus: (notice, error) => { if (live(view)) setStatus(view, notice, error); } });
    const link = personHash.exec(view.hash);
    if (!link) { showDirectory(view); return; }
    if (link[1] === organisationId) { void loadParty(view, link[2]); return; }
    view.actions.replaceChildren(backLink());
    setStatus(view, 'This People link belongs to a different organisation.', true);
  }

  return { page, bind, reset };
}

