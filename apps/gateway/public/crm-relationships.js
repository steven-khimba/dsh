import { setGhostIcon } from './ghost-icons.js';

const ROLES = {
  owner: 'Owner', landlord: 'Landlord', occupier: 'Occupier', tenant: 'Tenant', seller: 'Seller',
  purchaser: 'Purchaser', applicant: 'Applicant', guarantor: 'Guarantor', representative: 'Representative',
  director: 'Director', solicitor: 'Solicitor', executor: 'Executor', authorised_agent: 'Authorised agent',
};
const TARGET_ROLES = {
  party: ['representative', 'director', 'solicitor', 'executor', 'authorised_agent'],
  property: ['owner', 'landlord', 'occupier', 'tenant', 'applicant'],
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function dateToday() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}
function title(value) { return String(value ?? '').replaceAll('_', ' ').replace(/\b\w/gu, character => character.toUpperCase()); }
function ids(value) { return value.split(',').map(item => item.trim()).filter(Boolean); }

function linkedRecord(record, recordHref) {
  const href = recordHref(record);
  const link = element(href ? 'a' : 'span', 'crm-relationship__record', record.name || 'Untitled record');
  if (href) link.href = href;
  if (record.archivedAt) link.append(element('span', 'crm-relationship__archived', 'Archived'));
  return link;
}

function relationshipForm(relationship, save, cancel, targetKind) {
  const form = element('form', 'crm-relationship__form');
  const data = relationship?.data ?? {};
  const fields = element('div', 'crm-relationship__fields');
  const control = (name, label, options = {}) => {
    const field = element('label', options.wide ? 'crm-relationship__field crm-relationship__field--wide' : 'crm-relationship__field', label);
    const input = element(options.choices ? 'select' : 'input');
    input.name = name;
    if (options.choices) for (const [value, text] of Object.entries(options.choices)) {
      const option = element('option', '', text); option.value = value; input.append(option);
    }
    if (options.type) input.type = options.type;
    if (options.min !== undefined) input.min = String(options.min);
    if (options.max !== undefined) input.max = String(options.max);
    if (options.step !== undefined) input.step = String(options.step);
    input.value = options.value ?? '';
    field.append(input); fields.append(field);
    return input;
  };
  const availableRoles = [...(TARGET_ROLES[targetKind ?? data.targetKind] ?? Object.keys(ROLES))];
  if (data.role && !availableRoles.includes(data.role)) availableRoles.push(data.role);
  const choices = Object.fromEntries(availableRoles.map(value => [value, ROLES[value] ?? title(value)]));
  const role = control('role', 'Role', { choices: { '': 'Choose a role', ...choices }, value: relationship ? data.role : '' });
  role.required = true;
  const effectiveFrom = control('effectiveFrom', 'Effective from', { type: 'date', value: data.effectiveFrom });
  const effectiveTo = control('effectiveTo', 'Effective to', { type: 'date', value: data.effectiveTo });
  const ownership = control('ownership', 'Ownership share (%)', { type: 'number', min: 0, max: 100, step: 0.01,
    value: data.ownershipShareBasisPoints == null ? '' : data.ownershipShareBasisPoints / 100 });
  const capacity = control('capacity', 'Capacity or context', { value: data.capacity, wide: true });
  const evidence = control('evidence', 'Authority evidence document IDs', { value: (data.authorityEvidenceDocumentIds ?? []).join(', '), wide: true });
  const feedback = element('p', 'crm-relationship__feedback'); feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  const actions = element('div', 'crm-relationship__actions');
  const submit = element('button', '', relationship ? 'Save relationship' : 'Add relationship'); submit.type = 'submit';
  let pending;
  const close = element('button', 'secondary', 'Cancel'); close.type = 'button'; close.addEventListener('click', cancel);
  actions.append(close, submit); form.append(fields, feedback, actions);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const percent = ownership.value === '' ? null : ownership.valueAsNumber;
    if (effectiveFrom.value && effectiveTo.value && effectiveTo.value < effectiveFrom.value) {
      feedback.textContent = 'Effective end cannot be before the start date.';
      feedback.classList.add('crm-relationships__error'); effectiveTo.focus(); return;
    }
    if (role.value !== 'owner' && percent !== null) {
      feedback.textContent = 'Only an owner relationship can have an ownership share.';
      feedback.classList.add('crm-relationships__error'); ownership.focus(); return;
    }
    submit.disabled = true; close.disabled = true; feedback.classList.remove('crm-relationships__error'); feedback.textContent = 'Saving…';
    try {
      const data = {
        role: role.value,
        effectiveFrom: effectiveFrom.value || null,
        effectiveTo: effectiveTo.value || null,
        capacity: capacity.value.trim() || null,
        authorityEvidenceDocumentIds: ids(evidence.value),
        ownershipShareBasisPoints: percent === null ? null : Math.round(percent * 100),
      };
      const signature = JSON.stringify(data);
      if (pending?.signature !== signature) pending = { signature, key: `relationship:${globalThis.crypto.randomUUID()}` };
      await save(data, pending.key);
    } catch (error) {
      feedback.classList.add('crm-relationships__error'); feedback.textContent = error.message;
      submit.disabled = false; close.disabled = false;
    }
  });
  return form;
}

export function createRelationshipEditor({ operation, current = () => true, onStatus = () => {}, onChanged = () => {}, canEditTransaction = () => false, recordHref }) {
  let generation = 0;

  async function mount(target, context) {
    const version = ++generation;
    const active = () => generation === version && target.isConnected && current();
    const section = element('section', 'crm-property-detail__section crm-relationships');
    const heading = element('div', 'crm-relationship__heading');
    const copy = element('div');
    copy.append(element(context.kind === 'property' ? 'h3' : 'h2', '', context.kind === 'property' ? 'People' : 'Relationships'),
      element('p', 'crm-relationship__introduction', context.kind === 'property'
        ? 'Owners, applicants and other people connected with this property.'
        : 'Properties and parties connected with this record.'));
    const add = element('button', 'secondary', context.kind === 'property' ? 'Link a party' : 'Add relationship'); add.type = 'button'; heading.append(copy);
    if (!context.readOnly) heading.append(add);
    const body = element('div', 'crm-relationship__body'); body.setAttribute('aria-live', 'polite');
    body.append(element('p', '', 'Loading relationships…'));
    section.append(heading, body); target.append(section);

    const reportError = error => { if (active()) onStatus(error.message, true); };
    const load = async (after = undefined) => {
      const append = after !== undefined;
      const result = await operation('relationship.listFor', { kind: context.kind, id: context.id, limit: 100, ...(after ? { after } : {}) });
      if (!active()) return;
      const records = Array.isArray(result?.records) ? result.records : [];
      if (!records.length) {
        if (append) body.querySelector('.crm-relationship__more')?.remove();
        else body.replaceChildren(element('p', 'crm-relationships__empty', context.kind === 'property'
          ? 'No people are linked to this property yet.' : 'No relationships are recorded yet.'));
        return;
      }
      const list = (append ? body.querySelector('.crm-relationship__list') : null)
        ?? element('ul', 'crm-relationship__list');
      for (const item of records) {
        const relationship = item.relationship;
        const restrictedTarget = !['party', 'property'].includes(relationship.data.targetKind);
        const editable = !context.readOnly && (!restrictedTarget || canEditTransaction());
        const updateOperation = restrictedTarget ? 'relationship.update' : 'relationship.people.update';
        const counterpart = context.kind === 'property' ? item.party
          : relationship.data.fromPartyId === context.id ? item.target : item.party;
        const row = element('li', 'crm-relationship__item');
        const identity = element('div', 'crm-relationship__identity'); identity.append(linkedRecord(counterpart, recordHref));
        const details = [ROLES[relationship.data.role] ?? title(relationship.data.role)];
        if (relationship.data.capacity) details.push(relationship.data.capacity);
        if (relationship.data.effectiveFrom || relationship.data.effectiveTo) details.push(`${relationship.data.effectiveFrom ?? 'Beginning'} – ${relationship.data.effectiveTo ?? 'current'}`);
        if (relationship.data.ownershipShareBasisPoints != null) details.push(`${relationship.data.ownershipShareBasisPoints / 100}% ownership`);
        identity.append(element('span', 'crm-relationship__meta', details.join(' · ')));
        const actions = element('div', 'crm-relationship__row-actions');
        const edit = element('button', 'text-button', 'Edit'); edit.type = 'button';
        setGhostIcon(edit, 'edit', `Edit relationship with ${counterpart.name || 'untitled record'}`);
        const end = element('button', 'text-button', 'End'); end.type = 'button';
        edit.addEventListener('click', () => {
          const form = relationshipForm(relationship, async (data, key) => {
            await operation(updateOperation, { id: relationship.id, expectedRevision: relationship.revision,
              data: { ...relationship.data, ...data } }, key);
            onStatus('Relationship saved.'); onChanged(); await load();
          }, () => void load().catch(reportError));
          row.replaceChildren(form); form.querySelector('select')?.focus();
        });
        const endKey = `relationship:${globalThis.crypto.randomUUID()}`;
        const endDate = dateToday();
        end.addEventListener('click', async () => {
          end.disabled = true;
          try {
            await operation(updateOperation, { id: relationship.id, expectedRevision: relationship.revision,
              data: { ...relationship.data, effectiveTo: endDate } }, endKey);
            onStatus('Relationship ended.'); onChanged();
            await load();
          } catch (error) { onStatus(error.message, true); end.disabled = false; }
        });
        if (editable) actions.append(edit);
        if (editable && !relationship.data.effectiveTo) actions.append(end);
        row.append(identity);
        if (editable) row.append(actions);
        list.append(row);
      }
      body.querySelector('.crm-relationship__more')?.remove();
      if (result.nextCursor) {
        const more = element('button', 'secondary crm-relationship__more', 'Load more relationships');
        more.type = 'button'; more.addEventListener('click', async () => {
          more.disabled = true;
          try { await load(result.nextCursor); }
          catch (error) { more.disabled = false; reportError(error); }
        });
        body.replaceChildren(list, more);
      } else body.replaceChildren(list);
    };

    add.addEventListener('click', () => {
      const panel = element('form', 'crm-relationship__link');
      const typeField = element('label', 'crm-relationship__field', 'Link to');
      const targetKind = element('select');
      if (context.kind === 'property') {
        const option = element('option', '', 'Person, organisation or group'); option.value = 'party'; targetKind.append(option);
      } else {
        for (const [value, text] of [['property', 'Property'], ['party', 'Person, organisation or group']]) {
          const option = element('option', '', text); option.value = value; targetKind.append(option);
        }
      }
      typeField.append(targetKind);
      const queryField = element('label', 'crm-relationship__field crm-relationship__field--wide', 'Search');
      const query = element('input'); query.type = 'search'; query.maxLength = 200; query.placeholder = context.kind === 'property' ? 'Name, email, telephone or address…' : 'Name, address or reference…'; queryField.append(query);
      const search = element('button', 'secondary', 'Search'); search.type = 'submit';
      const cancel = element('button', 'text-button', 'Cancel'); cancel.type = 'button'; cancel.addEventListener('click', () => void load().catch(reportError));
      const results = element('div', 'crm-relationship__search-results');
      results.setAttribute('aria-live', 'polite');
      targetKind.addEventListener('change', () => results.replaceChildren());
      panel.append(typeField, queryField, search, cancel, results); body.replaceChildren(panel); query.focus();
      panel.addEventListener('submit', async event => {
        event.preventDefault(); const value = query.value.trim(); if (!value) return;
        const kind = targetKind.value;
        search.disabled = targetKind.disabled = true; results.replaceChildren(element('p', '', 'Searching…'));
        try {
          const response = kind === 'property'
            ? await operation('property.catalogue.list', { query: value, limit: 20 })
            : await operation('party.search', { query: value, limit: 20 });
          if (!active()) return;
          const candidates = (kind === 'property' ? (response?.properties ?? []) : response).filter(candidate => candidate.id !== context.id);
          const list = element('ul', 'crm-relationship__candidate-list');
          for (const candidate of candidates) {
            const data = candidate.data ?? candidate;
            const name = data.displayName ?? data.legalName ?? data.name ?? data.title ?? data.address ?? 'Untitled record';
            const choose = element('button', 'crm-relationship__candidate'); choose.type = 'button';
            choose.append(element('strong', '', name));
            const secondary = data.address ?? data.emails?.find(item => item.preferred)?.value ?? data.emails?.[0]?.value ?? data.telephones?.[0]?.value;
            if (secondary && secondary !== name) choose.append(element('span', '', secondary));
            choose.addEventListener('click', () => {
              const relationshipData = {
                fromPartyId: context.kind === 'property' ? candidate.id : context.id,
                targetKind: context.kind === 'property' || kind === 'property' ? 'property' : 'party',
                targetId: context.kind === 'property' ? context.id : candidate.id,
              };
              const form = relationshipForm(null, async (changes, key) => {
                await operation('relationship.people.create', { data: { ...relationshipData, ...changes } }, key);
                onStatus('Relationship added.'); onChanged(); await load();
              }, () => void load().catch(reportError), relationshipData.targetKind);
              const selected = element('p', 'crm-relationship__selected', `Linking ${name}`);
              body.replaceChildren(selected, form); form.querySelector('select')?.focus();
            });
            const item = element('li'); item.append(choose); list.append(item);
          }
          results.replaceChildren(candidates.length ? list : element('p', 'crm-relationships__empty', 'No matching records found.'));
        } catch (error) { results.replaceChildren(element('p', 'crm-relationships__error', error.message)); }
        finally { search.disabled = targetKind.disabled = false; }
      });
    });

    try { await load(); } catch (error) { if (active()) body.replaceChildren(element('p', 'crm-relationships__error', error.message)); }
    return section;
  }

  return { mount, reset: () => { generation += 1; } };
}

