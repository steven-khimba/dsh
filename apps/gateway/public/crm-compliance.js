const templates = [
  ['psra_individual', 'Individual client'], ['psra_corporate', 'Corporate client'],
  ['psra_partnership', 'Partnership'], ['psra_trust', 'Trust'],
];
const decisions = [
  ['', 'Choose a decision'], ['approved', 'Approve'], ['rejected', 'Reject'],
  ['needs_information', 'Needs information'], ['pending', 'Return to pending'],
];
const dateOnly = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit' });
const dateTime = new Intl.DateTimeFormat('en-IE', { timeZone: 'Europe/Dublin', dateStyle: 'medium', timeStyle: 'short' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, type = 'button') {
  const control = element('button', label, 'secondary');
  control.type = type;
  return control;
}

function field(form, label, { options, multiline, ...properties } = {}) {
  const wrapper = element('label', label);
  const input = element(options ? 'select' : multiline ? 'textarea' : 'input');
  if (options) {
    for (const [value, text] of options) {
      const choice = element('option', text);
      choice.value = value;
      input.append(choice);
    }
  }
  Object.assign(input, properties);
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function formIn(parent) {
  const form = element('form', undefined, 'crm-privacy__form');
  parent.append(form);
  return form;
}

function readable(value) {
  return value.replaceAll('_', ' ').replace(/^./u, initial => initial.toUpperCase());
}

function lines(value) {
  return value.split('\n').map(line => line.trim()).filter(Boolean);
}

function displayDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  const parts = Object.fromEntries(dateOnly.formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function reviewTimestamp(value, original) {
  if (!value) return null;
  return value === displayDate(original) ? original : `${value}T00:00:00.000Z`;
}

function labelParty(party) {
  return party.data?.displayName || party.data?.tradingName || party.data?.legalName || party.id;
}

function templateFor(party) {
  if (party.kind === 'person') return 'psra_individual';
  if (party.data?.entityType === 'partnership') return 'psra_partnership';
  if (party.data?.entityType === 'trust') return 'psra_trust';
  return 'psra_corporate';
}

function blockersFor(record) {
  if (Array.isArray(record.approvalBlockers)) return record.approvalBlockers;
  const items = new Map(record.checklist.map(item => [item.key, item]));
  const blockers = [];
  for (const definition of record.template.items) {
    const item = items.get(definition.key);
    if (!item || item.status === 'pending') blockers.push(`${definition.label} is pending.`);
    else if (item.status === 'not_applicable' && (definition.mandatory || !definition.notApplicableAllowed || !item.note?.trim())) {
      blockers.push(`${definition.label} requires an applicable outcome or documented reason.`);
    } else if (item.status === 'complete' && definition.evidenceRequired && !item.evidenceDocumentIds?.length) {
      blockers.push(`${definition.label} requires evidence.`);
    }
  }
  if (!record.riskAssessment?.trim()) blockers.push('Record the risk assessment rationale.');
  if (record.outstandingIssues.length) blockers.push('Resolve outstanding issues.');
  return blockers;
}

export async function renderCrmCompliance({ root, operation, setStatus, isCurrent = () => true, inspectProposal, downloadDocument, showEvidence, activeRecordId, onRecordOpen }) {
  const pendingKeys = new WeakMap();
  const partyLabels = new Map();
  let opening = 0;
  let listing = 0;
  const summary = element('section', undefined, 'crm-proposal__review');
  summary.append(element('h3', 'Compliance records'));
  const create = element('section', undefined, 'crm-proposal__review');
  create.append(element('h3', 'Start a fixed compliance checklist'));
  const detail = element('div');
  root.replaceChildren(summary, detail, create);

  function report(error) {
    if (isCurrent()) setStatus(error.message);
  }

  function action(control, target, eventName, run) {
    target.addEventListener(eventName, async event => {
      event.preventDefault();
      if (!isCurrent() || control.disabled) return;
      control.disabled = true;
      try { await run(); }
      catch (error) { report(error); }
      finally { control.disabled = false; }
    });
  }

  async function mutate(form, name, payload) {
    const signature = JSON.stringify([name, payload]);
    let pending = pendingKeys.get(form);
    if (pending?.signature !== signature) {
      pending = { signature, key: `crm-compliance:${crypto.randomUUID()}` };
      pendingKeys.set(form, pending);
    }
    try {
      const result = await operation(name, payload, pending.key);
      pendingKeys.delete(form);
      return result;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) pendingKeys.delete(form);
      throw error;
    }
  }

  const filter = formIn(summary);
  const partyFilter = field(filter, 'Filter by party ID', { maxLength: 36 });
  const instructionFilter = field(filter, 'Filter by instruction ID', { maxLength: 36 });
  const filterButton = button('List compliance records', 'submit');
  filter.append(filterButton);
  const rows = element('div');
  summary.append(rows);
  const lookup = formIn(summary);
  const recordId = field(lookup, 'Compliance record ID', { required: true, maxLength: 36 });
  const lookupButton = button('Open compliance record', 'submit');
  lookup.append(lookupButton);

  async function loadList() {
    const request = ++listing;
    const partyId = partyFilter.value.trim();
    const instructionId = instructionFilter.value.trim();
    const result = await operation('compliance.list', { ...(partyId ? { partyId } : {}), ...(instructionId ? { instructionId } : {}), limit: 50 });
    if (request !== listing || !isCurrent()) return;
    rows.replaceChildren();
    if (!result.complianceRecords.length) rows.append(element('p', 'No matching compliance records.'));
    for (const record of result.complianceRecords) {
      const row = element('div', undefined, 'crm-proposal');
      const party = partyLabels.get(record.partyId) ?? record.partyLabel ?? record.partyId;
      row.append(element('p', `${record.template.title} · ${party} · ${readable(record.decision)}`));
      const open = button('Open checklist');
      open.setAttribute('aria-label', `Open ${record.template.title} for ${party}`);
      row.append(open);
      action(open, open, 'click', () => openRecord(record.id));
      rows.append(row);
    }
    if (result.complianceRecords.length === 50) rows.append(element('p', 'Showing the 50 most recently updated matches. Filter by party or instruction, or open a record by ID.'));
  }
  action(filterButton, filter, 'submit', loadList);
  action(lookupButton, lookup, 'submit', () => openRecord(recordId.value.trim()));

  const searchForm = formIn(create);
  const query = field(searchForm, 'Search for a person or organisation', { type: 'search', required: true, maxLength: 320 });
  const search = button('Find party', 'submit');
  searchForm.append(search);
  const newRecord = formIn(create);
  const choices = field(newRecord, 'Matching parties', { options: [['', 'Search to find a party']] });
  const partyId = field(newRecord, 'Party ID', { required: true, maxLength: 36 });
  const template = field(newRecord, 'Checklist template', { options: templates });
  const instruction = field(newRecord, 'Linked instruction ID (optional)', { maxLength: 36 });
  const reference = field(newRecord, 'Provider reference (optional)', { maxLength: 500 });
  const date = field(newRecord, 'Review date (optional)', { type: 'date' });
  const createButton = button('Create compliance record', 'submit');
  const matches = new Map();
  newRecord.append(createButton);
  action(search, searchForm, 'submit', async () => {
    if (!query.value.trim()) throw new Error('Enter a name, address, email or telephone number.');
    const result = await operation('party.search', { query: query.value.trim(), limit: 30 });
    if (!isCurrent()) return;
    matches.clear();
    const parties = result.filter(party => party.kind === 'person' || party.kind === 'organisation');
    const placeholder = element('option', parties.length ? 'Select a matching party' : 'No matching people or organisations');
    placeholder.value = '';
    choices.replaceChildren(placeholder);
    partyId.value = '';
    for (const party of parties) {
      const choice = element('option', `${labelParty(party)} · ${party.id}`);
      choice.value = party.id;
      choices.append(choice);
      matches.set(party.id, party);
      partyLabels.set(party.id, labelParty(party));
    }
    choices.value = '';
  });
  function selectParty() {
    const selected = matches.get(choices.value);
    if (!selected) return;
    partyId.value = selected.id;
    template.value = templateFor(selected);
  }
  choices.addEventListener('change', selectParty);
  action(createButton, newRecord, 'submit', async () => {
    const instructionId = instruction.value.trim();
    const providerReference = reference.value.trim();
    const reviewAt = reviewTimestamp(date.value);
    const result = await mutate(newRecord, 'compliance.create', {
      partyId: partyId.value.trim(), templateId: template.value,
      ...(instructionId ? { instructionId } : {}), ...(providerReference ? { providerReference } : {}), ...(reviewAt ? { reviewAt } : {}),
    });
    if (!isCurrent()) return;
    choices.value = partyId.value = instruction.value = reference.value = date.value = '';
    await openRecord(result.complianceRecord.id);
    await loadList();
    if (isCurrent()) setStatus('Compliance record created.');
  });

  async function openRecord(id) {
    const request = ++opening;
    const current = () => request === opening && isCurrent();
    detail.replaceChildren(element('p', 'Loading compliance checklist…'));
    try {
      const { complianceRecord: record } = await operation('compliance.get', { recordId: id });
      if (!current()) return;
      const target = { recordKind: record.partyKind, recordId: record.partyId };
      const evidenceTargets = [target];
      if (record.instructionId) evidenceTargets.push({ recordKind: 'instruction', recordId: record.instructionId });
      const [party, ...evidence] = await Promise.allSettled([
        operation('record.get', { kind: record.partyKind, id: record.partyId }),
        ...evidenceTargets.map(owner => operation('document.search', { ownerKind: owner.recordKind, ownerId: owner.recordId, limit: 50 })),
      ]);
      if (!current()) return;
      if (party.status === 'fulfilled') partyLabels.set(record.partyId, labelParty(party.value));
      recordId.value = record.id;
      onRecordOpen?.(record.id);
      renderDetail(record, evidenceTargets, evidence, current);
    } catch (error) {
      if (current()) detail.replaceChildren(element('p', error.message, 'crm-panel__error'));
      throw error;
    }
  }

  function renderDetail(record, targets, evidence, current) {
    const panel = element('section', undefined, 'crm-proposal__review');
    const party = partyLabels.get(record.partyId) ?? record.partyLabel ?? record.partyId;
    panel.tabIndex = -1;
    panel.append(element('h3', record.template.title), element('p', `${party} · ${readable(record.decision)} · revision ${record.revision} · template v${record.template.version}`));
    if (record.reviewerId && record.decisionAt) panel.append(element('p', `Reviewer ${record.reviewerId} · ${dateTime.format(new Date(record.decisionAt))}`));
    if (record.providerReference) panel.append(element('p', `Provider reference ${record.providerReference}`));
    if (record.instructionId) panel.append(element('p', `Linked instruction ${record.instructionId}`));
    const reload = button('Reload saved checklist');
    panel.append(reload);
    action(reload, reload, 'click', () => openRecord(record.id));
    const available = element('details');
    available.append(element('summary', 'Evidence linked to this party or instruction'));
    const eligibleEvidence = new Map();
    for (const [index, target] of targets.entries()) {
      const heading = target.recordKind === 'instruction' ? 'Instruction evidence' : 'Party evidence';
      available.append(element('h4', heading));
      const response = evidence[index];
      if (response.status === 'fulfilled') {
        const documents = response.value.documents.filter(document => document.accessLevel === 'restricted');
        if (!documents.length) available.append(element('p', 'No restricted evidence found.'));
        for (const document of documents) {
          eligibleEvidence.set(document.id, document.filename);
          const line = element('p', `${document.filename} · ${document.id} `);
          line.append(downloadDocument(document.id, document.filename, 'Download evidence'));
          available.append(line);
        }
        if (response.value.nextCursor) available.append(element('p', 'Open the evidence workspace to browse more documents.'));
      } else available.append(element('p', 'Evidence metadata could not be loaded.'));
      const open = button(`Open ${heading.toLowerCase()}`);
      available.append(open);
      action(open, open, 'click', () => {
        if (isDirty()) throw new Error('Save or reload the checklist before opening the evidence workspace.');
        showEvidence(target);
      });
    }
    panel.append(available);

    const edit = formIn(panel);
    const checklist = new Map(record.checklist.map(item => [item.key, item]));
    const attach = element('div', undefined, 'crm-compliance__item');
    if (eligibleEvidence.size) edit.append(attach);
    const controls = record.template.items.map(definition => {
      const item = checklist.get(definition.key);
      const group = element('fieldset', undefined, 'crm-compliance__item');
      group.append(element('legend', definition.label));
      const options = [['pending', 'Pending'], ['complete', 'Complete']];
      if (definition.notApplicableAllowed && !definition.mandatory) options.push(['not_applicable', 'Not applicable']);
      const status = field(group, 'Outcome', { options, value: item?.status ?? 'pending' });
      const ids = field(group, definition.evidenceRequired ? 'Evidence IDs required when complete (one per line)' : 'Evidence IDs (one per line)',
        { multiline: true, rows: 2, maxLength: 3_700, value: item?.evidenceDocumentIds.join('\n') ?? '' });
      const note = field(group, 'Checklist note', { multiline: true, rows: 2, maxLength: 4_000, value: item?.note ?? '' });
      edit.append(group);
      return { key: definition.key, status, ids, note };
    });
    if (eligibleEvidence.size) {
      const selected = field(attach, 'Restricted evidence to link', { options: [['', 'Choose an evidence document'], ...eligibleEvidence] });
      const item = field(attach, 'Checklist item to link', { options: record.template.items.map(definition => [definition.key, definition.label]) });
      const link = button('Link evidence to checklist');
      attach.append(link);
      action(link, link, 'click', () => {
        if (!current()) return;
        const row = controls.find(control => control.key === item.value);
        if (!row || !eligibleEvidence.has(selected.value)) throw new Error('Choose a restricted evidence document and checklist item.');
        const ids = lines(row.ids.value);
        if (ids.includes(selected.value)) throw new Error('This evidence is already linked to the checklist item.');
        if (ids.length === 100) throw new Error('This checklist item already has 100 linked documents.');
        row.ids.value = [...ids, selected.value].join('\n');
        setStatus('Evidence selected. Save the checklist to record the link.');
      });
    }
    const risk = field(edit, 'Risk assessment and rationale', { multiline: true, rows: 3, maxLength: 20_000, value: record.riskAssessment ?? '' });
    const reasons = field(edit, 'Review notes', { multiline: true, rows: 3, maxLength: 20_000, value: record.reasons ?? '' });
    const outstanding = field(edit, 'Outstanding issues (one per line)', { multiline: true, rows: 3, value: record.outstandingIssues.join('\n') });
    const reviewDate = field(edit, 'Review date', { type: 'date', value: displayDate(record.reviewAt) });
    const save = button('Save checklist', 'submit');
    edit.append(save);
    function edits() {
      return {
        recordId: record.id, expectedRevision: record.revision,
        checklist: controls.map(({ key, status, ids, note }) => ({ key, status: status.value, evidenceDocumentIds: lines(ids.value), note: note.value.trim() || null })),
        riskAssessment: risk.value.trim() || null, reasons: reasons.value.trim() || null,
        outstandingIssues: lines(outstanding.value), reviewAt: reviewTimestamp(reviewDate.value, record.reviewAt),
      };
    }
    const saved = JSON.stringify(edits());
    const isDirty = () => JSON.stringify(edits()) !== saved;
    action(save, edit, 'submit', async () => {
      if (!current()) return;
      if (!isDirty()) throw new Error('Change a checklist field before saving.');
      await mutate(edit, 'compliance.update', edits());
      if (!current()) return;
      await openRecord(record.id);
      await loadList();
      if (isCurrent()) setStatus('Compliance checklist saved.');
    });

    const decision = formIn(panel);
    const outcome = field(decision, 'Compliance decision', { options: decisions, required: true });
    const decisionReasons = field(decision, 'Decision reasons', { multiline: true, rows: 3, required: true, maxLength: 500 });
    const preview = button('Review proposed decision', 'submit');
    decision.append(preview);
    const warnings = element('ul');
    decision.append(warnings);
    const proposal = element('div');
    panel.append(proposal);
    function showBlockers(blockers) {
      warnings.replaceChildren(...blockers.map(text => element('li', text)));
    }
    showBlockers(blockersFor(record));
    action(preview, decision, 'submit', async () => {
      if (!current()) return;
      if (isDirty()) throw new Error('Save the checklist before proposing a decision.');
      proposal.replaceChildren();
      let result;
      try {
        result = await mutate(decision, 'compliance.decision.propose', {
          recordId: record.id, expectedRevision: record.revision, decision: outcome.value, reasons: decisionReasons.value.trim(),
        });
      } catch (error) {
        if (current() && Array.isArray(error.details?.blockers)) showBlockers(error.details.blockers);
        throw error;
      }
      if (!current()) return;
      await inspectProposal(result.proposalId, proposal, async () => {
        if (!current()) return;
        await openRecord(record.id);
        await loadList();
      });
    });
    detail.replaceChildren(panel);
    panel.focus?.();
  }

  try { await loadList(); }
  catch (error) { report(error); }
  if (activeRecordId && isCurrent()) {
    try { await openRecord(activeRecordId); }
    catch (error) { report(error); }
  }
}
