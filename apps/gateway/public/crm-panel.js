import { setGhostIcon } from './ghost-icons.js';
import { canManageCrmConnections, createCrmConnectionsView } from './crm-connections.js';
import { renderCrmLedgerControls } from './crm-ledger-controls.js';
import { renderCrmLedgerStatements } from './crm-ledger-statements.js';
import { renderCrmCompliance } from './crm-compliance.js';
import { renderCrmEvidence } from './crm-evidence.js';

const PROPOSAL_ACTIONS = Object.freeze({
  'activity.note.save': ['activity.note.save', 'Save note'],
  'brochure.approve': ['brochure.approve', 'Approve brochure'],
  'calendar.operation': ['calendar.confirm', 'Confirm calendar change'],
  compliance_decision: ['compliance.decision.confirm', 'Confirm compliance decision'],
  'email.draft.save': ['email.draft.save', 'Save email draft'],
  'ledger.activate': ['ledger.activate', 'Activate supporting accounting'],
  'ledger.journal.post': ['ledger.journal.post', 'Post journal'],
  'ledger.journal.reverse': ['ledger.journal.reverse', 'Reverse journal'],
  'ledger.statement.correct': ['ledger.statement.correct', 'Apply statement corrections'],
  'ledger.statement.review': ['ledger.statement.review', 'Confirm statement review'],
  'person.merge.confirm': ['person.merge.confirm', 'Merge people'],
  privacy_operation: ['privacy_operation.confirm', 'Confirm privacy operation'],
  recovery_restore: ['recovery.restore.authorise', 'Authorise recovery restore'],
  'recovery.restore.start': ['recovery.restore.start', 'Start recovery restore'],
  'recovery.pitr.restore': ['recovery.pitr.restore.confirm', 'Restore recovery bookmark'],
  'recovery.pitr.undo': ['recovery.pitr.undo.confirm', 'Undo bookmark restore'],
  'recovery.pitr.takeover': ['recovery.pitr.takeover.confirm', 'Take over recovery reconciliation'],
});

const MAX_REVIEW_CHARS = 50_000;
const PRIVACY_SUBJECTS = new Set(['person', 'organisation', 'party_group', 'enquiry']);

export function proposalAction(kind) {
  const action = PROPOSAL_ACTIONS[kind];
  return action ? { operation: action[0], label: action[1] } : null;
}

export function operationDefinition(openapi, operation) {
  return Object.values(openapi?.paths ?? {}).map(path => path?.post)
    .find(post => post?.operationId === operation) ?? null;
}

export function buildConfirmationInput(openapi, operation, proposal) {
  const definition = operationDefinition(openapi, operation);
  const schema = definition?.requestBody?.content?.['application/json']?.schema?.properties?.input;
  const properties = schema?.properties;
  if (!properties || typeof properties !== 'object') return null;
  const candidate = { ...(proposal?.payload ?? {}), proposalId: proposal?.proposalId };
  const input = Object.fromEntries(Object.keys(properties)
    .filter(key => candidate[key] !== undefined).map(key => [key, candidate[key]]));
  const required = Array.isArray(schema.required) ? schema.required : [];
  return required.every(key => input[key] !== undefined) ? input : null;
}

export function proposalIdempotencyKey(proposalId) {
  return `estate-crm-confirm:${proposalId}`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function readable(value) {
  return String(value ?? '').replaceAll('_', ' ').replaceAll('.', ' · ')
    .replace(/\b\w/gu, character => character.toUpperCase());
}

function dateTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf())
    ? new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' }).format(date)
    : String(value ?? 'Unknown');
}

function storageSize(bytes) {
  if (bytes < 1_024) return `${bytes} B`;
  const [scale, unit] = bytes < 1_048_576 ? [1_024, 'KiB'] : [1_048_576, 'MiB'];
  return `${new Intl.NumberFormat('en-IE', { maximumFractionDigits: 2 }).format(bytes / scale)} ${unit}`;
}

function jsonReview(value) {
  const complete = JSON.stringify(value, null, 2);
  return { complete, visible: complete.length <= MAX_REVIEW_CHARS ? complete : `${complete.slice(0, MAX_REVIEW_CHARS)}\n\n… Review truncated …`,
    reviewable: complete.length <= MAX_REVIEW_CHARS };
}

function recordTitle(record) {
  const data = record?.data ?? {};
  return data.displayName ?? data.legalName ?? data.name ?? data.internalReference ?? data.subject ?? data.reference ?? data.summary ?? record?.id ?? 'CRM record';
}

function recordKinds(openapi) {
  const definition = operationDefinition(openapi, 'record.list');
  return definition?.requestBody?.content?.['application/json']?.schema?.properties?.input?.properties?.kind?.enum ?? [];
}

export function createEstateCrmPanel({ fetchImpl = fetch, confirmImpl = message => window.confirm(message) } = {}) {
  const root = element('section', 'panel crm-panel');
  root.id = 'estate-crm-panel';
  root.setAttribute('aria-labelledby', 'estate-crm-heading');
  const heading = element('div', 'panel-heading crm-panel__heading');
  const headingCopy = element('div');
  headingCopy.append(element('p', 'eyebrow', 'ESTATE CRM'), element('h2', '', 'Staff review'),
    element('p', '', 'Review bound proposals and current CRM records for this organisation.'));
  const refresh = element('button', 'secondary', 'Refresh');
  refresh.type = 'button';
  setGhostIcon(refresh, 'refresh', 'Refresh staff review');
  heading.append(headingCopy, refresh);
  headingCopy.querySelector('h2').id = 'estate-crm-heading';
  const tabs = element('div', 'crm-panel__tabs');
  tabs.setAttribute('role', 'tablist');
  const content = element('div', 'crm-panel__content');
  const status = element('p', 'crm-panel__status', 'Loading CRM…');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  root.append(heading, tabs, status, content);

  let organisationId = '';
  let openapi;
  let accountDetails;
  let currentView = 'proposals';
  let activeLedgerImport;
  let activeComplianceRecord;
  let evidenceSubject;
  let loading = false;

  async function request(path, options = {}) {
    const headers = new Headers(options.headers);
    headers.set('accept', 'application/json');
    if (organisationId) headers.set('x-office-organisation', organisationId);
    const response = await fetchImpl(path, { credentials: 'same-origin', ...options, headers });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = typeof body.error === 'string' ? body.error : body.error?.message;
      throw Object.assign(new Error(message ?? `CRM request failed (${response.status}).`), {
        status: response.status, code: body.error?.code, details: body.error?.details,
      });
    }
    if (organisationId && response.headers.get('x-office-organisation') !== organisationId) {
      throw new Error('Your organisation changed. Refresh the page before using the CRM.');
    }
    return body;
  }

  async function operation(name, input, idempotencyKey) {
    const body = { input, ...(idempotencyKey ? { idempotencyKey } : {}) };
    const result = await request(`/api/crm/operations/${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return result.result;
  }

  function errorView(error) {
    content.replaceChildren(element('div', 'crm-panel__empty crm-panel__error', error.message));
    status.textContent = 'CRM could not be loaded.';
  }

  function empty(text) {
    content.replaceChildren(element('div', 'crm-panel__empty', text));
  }

  function downloadDocument(documentId, filename, label) {
    const button = element('button', 'secondary', label);
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const result = await operation('document.content', { documentId });
        const binary = atob(result.contentBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
        const link = element('a');
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1_000);
      } catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    });
    return button;
  }

  function showPrivacyReceipt(receipt, target) {
    const details = element('div', 'crm-proposal__review crm-privacy__form');
    details.append(element('p', '', `Privacy operation ${readable(receipt.status).toLowerCase()}.`),
      element('small', '', receipt.operationId));
    if (receipt.restrictions?.length) details.append(element('pre', '', jsonReview(receipt.restrictions).visible));
    if (operationDefinition(openapi, 'document.content')) {
      for (const file of receipt.result?.exportDocuments ?? []) {
        details.append(downloadDocument(file.id, file.filename, `Download ${file.filename}`));
      }
    }
    if (receipt.status.startsWith('pending_') && operationDefinition(openapi, 'privacy_operation.status')) {
      const update = element('button', 'secondary', 'Check operation status');
      update.type = 'button';
      update.addEventListener('click', async () => {
        update.disabled = true;
        try {
          const latest = await operation('privacy_operation.status', { operationId: receipt.operationId });
          showPrivacyReceipt(latest, target);
        } catch (error) { status.textContent = error.message; }
        finally { update.disabled = false; }
      });
      details.append(update);
    }
    target.replaceChildren(details);
    status.textContent = `Privacy operation ${readable(receipt.status).toLowerCase()}.`;
  }

  async function inspectProposal(item, target, button, onConfirmed) {
    button.disabled = true;
    button.textContent = 'Opening…';
    try {
      const proposal = await operation('proposal.inspect', { proposalId: item.id });
      const action = proposalAction(proposal.kind);
      const review = jsonReview(proposal.payload);
      const details = element('div', 'crm-proposal__review');
      details.append(element('p', 'crm-proposal__expires', `Expires ${dateTime(proposal.expiresAt)}`));
      if (proposal.kind === 'calendar.operation') {
        const count = proposal.payload.attendees?.length ?? 0;
        const message = count ? `The calendar provider will notify ${count} listed attendee${count === 1 ? '' : 's'}.` : 'Staff-only calendar event.';
        details.append(element('p', 'crm-panel__warning', message));
      }
      const disclosure = element('details', 'crm-proposal__details');
      disclosure.open = true;
      disclosure.append(element('summary', '', 'Bound action details'));
      const fullSpecialistReview = Boolean(action && (proposal.kind.startsWith('ledger.') || proposal.kind === 'compliance_decision'));
      if (fullSpecialistReview && !review.reviewable) {
        const payload = element('textarea', 'crm-ledger__payload');
        payload.setAttribute('aria-label', 'Complete bound action details');
        payload.readOnly = true;
        payload.rows = 16;
        payload.wrap = 'off';
        payload.value = review.complete;
        disclosure.append(payload);
      } else disclosure.append(element('pre', '', review.visible));
      details.append(disclosure);
      if (!action) {
        details.append(element('p', 'crm-panel__warning', 'This proposal type has no supported account action. Review it in its specialist workflow.'));
      } else if (!review.reviewable && !fullSpecialistReview) {
        details.append(element('p', 'crm-panel__warning', 'This proposal is too large to review safely here. No confirmation action is available.'));
      } else if (!operationDefinition(openapi, action.operation)) {
        details.append(element('p', 'crm-panel__warning', 'The confirmation operation is not available in the current CRM contract.'));
      } else {
        const input = buildConfirmationInput(openapi, action.operation, proposal);
        if (!input) {
          details.append(element('p', 'crm-panel__warning', 'The bound proposal does not satisfy the current confirmation contract.'));
        } else {
          const confirmButton = element('button', 'crm-proposal__confirm', action.label);
          confirmButton.type = 'button';
          confirmButton.addEventListener('click', async () => {
            if (!confirmImpl(`${action.label}? Check the bound details before continuing.`)) return;
            confirmButton.disabled = true;
            confirmButton.textContent = 'Confirming…';
            try {
              const result = await operation(action.operation, input, proposalIdempotencyKey(proposal.proposalId));
              if (proposal.kind === 'privacy_operation') {
                showPrivacyReceipt(result, target);
                return;
              }
              status.textContent = `${action.label} completed.`;
              if (onConfirmed) await onConfirmed();
              else if (currentView === 'proposals') await showProposals();
            } catch (error) {
              status.textContent = error.message;
              confirmButton.disabled = false;
              confirmButton.textContent = action.label;
            }
          });
          details.append(confirmButton);
        }
      }
      target.replaceChildren(details);
      button.textContent = 'Reviewed';
    } catch (error) {
      target.replaceChildren(element('p', 'crm-panel__error', error.message));
      if (onConfirmed) target.append(button);
      button.disabled = false;
      button.textContent = 'Review';
    }
  }

  async function showLedger() {
    status.textContent = 'Loading supporting accounting…';
    const ledger = await operation('ledger.status', {});
    const view = element('div', 'crm-ledger');
    const controls = element('div', 'crm-ledger__controls');
    const statements = element('div', 'crm-ledger__statements');
    view.append(controls, statements);
    content.replaceChildren(view);
    const isCurrent = () => currentView === 'ledger' && view.isConnected;
    const setStatus = message => { if (isCurrent()) status.textContent = message; };
    const refreshLedger = async () => { if (isCurrent()) await renderView('ledger'); };
    const options = { ledger, operation, confirmImpl, setStatus, refresh: refreshLedger,
      inspectProposal: (proposalId, target) => reviewBoundProposal(proposalId, target, refreshLedger, isCurrent), downloadDocument, isCurrent };
    setStatus('Supporting accounting.');
    renderCrmLedgerControls({ root: controls, ...options });
    await renderCrmLedgerStatements({ root: statements, ...options, activeImportId: activeLedgerImport,
      onImportOpen: id => { if (isCurrent()) activeLedgerImport = id; } });
  }

  async function reviewBoundProposal(proposalId, target, onConfirmed, isCurrent) {
    if (!isCurrent()) return;
    const button = element('button', 'secondary', 'Review bound proposal');
    button.type = 'button';
    target.replaceChildren(button);
    const show = () => inspectProposal({ id: proposalId }, target, button, async () => {
      if (isCurrent()) await onConfirmed?.();
    });
    button.addEventListener('click', () => void show());
    await show();
  }

  async function showRestrictedReview(view) {
    status.textContent = view === 'compliance' ? 'Review compliance checklists and decisions.' : 'Choose a record owner to review evidence.';
    const scope = element('div', 'crm-restricted-review');
    content.replaceChildren(scope);
    const isCurrent = () => currentView === view && scope.isConnected;
    const options = { root: scope, operation, confirmImpl, downloadDocument, isCurrent,
      setStatus: message => { if (isCurrent()) status.textContent = message; } };
    if (view === 'compliance') {
      await renderCrmCompliance({ ...options,
        activeRecordId: activeComplianceRecord,
        onRecordOpen: id => { if (isCurrent()) activeComplianceRecord = id; },
        inspectProposal: (proposalId, target, onConfirmed) => reviewBoundProposal(proposalId, target, onConfirmed, isCurrent),
        showEvidence: subject => { if (isCurrent()) { evidenceSubject = subject; void renderView('evidence'); } },
      });
    } else await renderCrmEvidence({ ...options, subject: evidenceSubject });
  }

  function nextPage(target, load) {
    const next = element('button', 'secondary crm-panel__next', 'Next page');
    next.type = 'button';
    next.addEventListener('click', async () => {
      if (loading) return;
      loading = true; refresh.disabled = true; next.disabled = true;
      try { await load(); }
      catch (error) { status.textContent = error.message; next.disabled = false; }
      finally { loading = false; refresh.disabled = false; }
    });
    target.append(next);
  }

  async function showProposals(before) {
    status.textContent = 'Loading your proposals…';
    const result = await operation('proposal.list', { limit: 30, before });
    const items = result?.items ?? [];
    status.textContent = items.length ? `${items.length} proposal${items.length === 1 ? '' : 's'} awaiting review.` : 'No proposals awaiting review.';
    if (!items.length) return empty('There are no unexpired proposals assigned to you.');
    const list = element('div', 'crm-proposal-list');
    for (const item of items) {
      const card = element('article', 'crm-proposal');
      const row = element('div', 'crm-proposal__row');
      const copy = element('div');
      copy.append(element('strong', '', readable(item.kind)), element('small', '', `Created ${dateTime(item.createdAt)} · expires ${dateTime(item.expiresAt)}`));
      const reviewButton = element('button', 'secondary', 'Review');
      reviewButton.type = 'button';
      const target = element('div');
      reviewButton.addEventListener('click', () => inspectProposal(item, target, reviewButton));
      row.append(copy, reviewButton);
      card.append(row, target);
      list.append(card);
    }
    content.replaceChildren(list);
    if (result.next) nextPage(content, () => showProposals(result.next));
  }

  async function openReview(review, target) {
    const enquiry = review.enquiryId ? await operation('record.get', { kind: 'enquiry', id: review.enquiryId }) : null;
    const identity = enquiry?.data.unresolvedIdentity;
    const details = element('div', 'crm-proposal__review');
    details.append(element('p', '', review.reason));
    if (identity) details.append(element('p', '', [identity.displayName, identity.email, identity.telephone].filter(Boolean).join(' · ')));
    if (enquiry?.data.extractedRequest) details.append(element('pre', '', enquiry.data.extractedRequest));
    const originalDocumentId = review.originalDocumentId ?? enquiry?.data.originalMessageDocumentId;
    if (originalDocumentId && operationDefinition(openapi, 'document.content')) {
      details.append(downloadDocument(originalDocumentId, 'original-enquiry.json', 'Download original message'));
    }
    target.replaceChildren(details);
    if (!operationDefinition(openapi, 'integration.review.resolve')) return;

    const form = element('form', 'crm-proposal__review');
    const decisionLabel = element('label', '', 'Decision');
    const decision = element('select');
    const attachmentIssue = review.kind === 'attachment_content_omitted';
    const decisions = attachmentIssue ? [['dismiss', 'Acknowledge missing attachment content']]
      : [...(enquiry ? [['associate', 'Link to an existing party']] : []), ['leave_unresolved', 'Leave enquiry unresolved'], ['dismiss', 'Dismiss review']];
    for (const [value, label] of decisions) {
      const option = element('option', '', label); option.value = value; decision.append(option);
    }
    decisionLabel.append(decision);
    const partyControls = element('div');
    const searchLabel = element('label', '', 'Find a party by name, email or telephone');
    const query = element('input'); query.type = 'search'; query.maxLength = 320;
    searchLabel.append(query);
    const search = element('button', 'secondary', 'Search'); search.type = 'button';
    const partyLabel = element('label', '', 'Party to link');
    const parties = element('select');
    const placeholder = element('option', '', 'Select a party'); placeholder.value = '';
    parties.append(placeholder); partyLabel.append(parties);
    partyControls.append(searchLabel, search, partyLabel);
    const reasonLabel = element('label', '', 'Reason for decision');
    const reason = element('input'); reason.required = true; reason.maxLength = 1_000;
    reasonLabel.append(reason);
    const feedback = element('p', 'crm-panel__status'); feedback.setAttribute('role', 'status');
    const submit = element('button', '', 'Apply decision'); submit.type = 'submit';
    form.append(decisionLabel, partyControls, reasonLabel, feedback, submit);
    details.append(form);

    const addParty = party => {
      if (party.archivedAt || [...parties.options].some(option => option.value === party.id)) return;
      const option = element('option', '', `${recordTitle(party)} · ${readable(party.kind)} · ${party.id}`);
      option.value = party.id; parties.append(option);
    };
    if (enquiry && !attachmentIssue) {
      const candidates = await Promise.allSettled((review.candidatePartyIds ?? []).slice(0, 20)
        .map(id => operation('record.get', { kind: 'person', id })));
      for (const result of candidates) if (result.status === 'fulfilled') addParty(result.value);
    }
    function updateDecision() {
      const associate = decision.value === 'associate';
      partyControls.hidden = !associate;
      parties.required = associate;
    }
    decision.addEventListener('change', updateDecision); updateDecision();
    search.addEventListener('click', async () => {
      if (!query.value.trim()) { feedback.textContent = 'Enter a name or contact detail to search.'; return; }
      search.disabled = true;
      try {
        const results = await operation('party.search', { query: query.value.trim(), limit: 20 });
        results.forEach(addParty);
        feedback.textContent = results.length ? `${results.length} search result${results.length === 1 ? '' : 's'}. Choose a party from the list.` : 'No active parties matched the search.';
      } catch (error) { feedback.textContent = error.message; }
      finally { search.disabled = false; }
    });
    let lastSubmission;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const action = decision.value;
      const explanation = reason.value.trim();
      if (!explanation) { feedback.textContent = 'Enter a reason for the decision.'; return; }
      const partyId = parties.value;
      if (action === 'associate' && (!partyId || !enquiry)) return;
      const question = action === 'associate' ? `Link this enquiry to ${parties.selectedOptions[0].textContent}?` : `${decision.selectedOptions[0].textContent}?`;
      if (!confirmImpl(question)) return;
      const input = { reviewId: review.id, decision: action, reason: explanation,
        ...(action === 'associate' ? { partyId, expectedEnquiryRevision: enquiry.revision } : {}) };
      const payload = JSON.stringify(input);
      if (lastSubmission?.payload !== payload) lastSubmission = { payload, key: `estate-crm-intake-review:${crypto.randomUUID()}` };
      submit.disabled = true;
      try {
        await operation('integration.review.resolve', input, lastSubmission.key);
        if (currentView === 'reviews') await showReviews();
      } catch (error) { feedback.textContent = error.message; submit.disabled = false; }
    });
  }

  async function showReviews(cursor) {
    status.textContent = 'Loading integration reviews…';
    if (!operationDefinition(openapi, 'integration.review.list')) return empty('Integration reviews are not available in this CRM contract.');
    const result = await operation('integration.review.list', { status: 'open', limit: 30, cursor });
    const reviews = result?.reviews ?? [];
    status.textContent = reviews.length ? `${reviews.length} integration review${reviews.length === 1 ? '' : 's'} open.` : 'No integration reviews are open.';
    if (!reviews.length) return empty('There are no unresolved integration items.');
    const list = element('div', 'crm-record-list');
    reviews.forEach(review => {
      const item = element('details', 'crm-record');
      const summary = element('summary');
      const copy = element('span');
      copy.append(element('strong', '', readable(review.kind)), element('small', '', `${review.source} · ${dateTime(review.createdAt)}`));
      summary.append(copy);
      const target = element('div');
      item.append(summary, target);
      let opened = false;
      item.addEventListener('toggle', async () => {
        if (!item.open || opened) return;
        opened = true;
        target.textContent = 'Loading enquiry review…';
        try {
          const detail = await operation('integration.review.get', { reviewId: review.id });
          await openReview(detail, target);
        } catch (error) { target.textContent = error.message; opened = false; }
      });
      list.append(item);
    });
    content.replaceChildren(list);
    if (result.next) nextPage(content, () => showReviews(result.next));
  }

  function addPrivacyActions(record, item) {
    if (!canManageCrmConnections(accountDetails) || !PRIVACY_SUBJECTS.has(record.kind)
      || !operationDefinition(openapi, 'privacy_operation.propose')) return;
    const details = element('details', 'crm-proposal__review');
    details.append(element('summary', '', 'Privacy operations'));
    const form = element('form', 'crm-privacy__form');
    const actionLabel = element('label', '', 'Operation');
    const action = element('select');
    for (const name of ['export', 'rectify', 'anonymise', 'delete']) {
      const option = element('option', '', readable(name));
      option.value = name;
      action.append(option);
    }
    actionLabel.append(action);
    const reasonLabel = element('label', '', 'Reason');
    const reason = element('input');
    reason.required = true;
    reason.maxLength = 500;
    reasonLabel.append(reason);
    const replacementLabel = element('label', '', 'Replacement record data (JSON)');
    const replacement = element('textarea');
    replacement.rows = 8;
    replacementLabel.append(replacement);
    replacementLabel.hidden = true;
    action.addEventListener('change', () => {
      replacementLabel.hidden = action.value !== 'rectify';
      replacement.required = action.value === 'rectify';
      if (replacement.required && !replacement.value) replacement.value = jsonReview(record.data).complete;
    });
    const stage = element('button', 'secondary', 'Review privacy operation');
    stage.type = 'submit';
    form.append(actionLabel, reasonLabel, replacementLabel, stage);
    let stagedInput;
    let stageKey;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (loading) return;
      stage.disabled = true;
      try {
        const input = { operation: action.value, subjectKind: record.kind, subjectId: record.id, reason: reason.value.trim() };
        if (action.value === 'rectify') {
          const parsed = JSON.parse(replacement.value);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Enter a JSON object for replacement record data.');
          input.replacement = parsed;
        }
        const serialised = JSON.stringify(input);
        if (serialised !== stagedInput) {
          stagedInput = serialised;
          stageKey = `estate-crm-privacy:${crypto.randomUUID()}`;
        }
        await operation('privacy_operation.propose', input, stageKey);
        if (currentView === 'records') await renderView('proposals');
      } catch (error) { status.textContent = error.message; }
      finally { stage.disabled = false; }
    });
    details.append(form);
    if (operationDefinition(openapi, 'document.search') && operationDefinition(openapi, 'document.content')) {
      const exports = element('div', 'crm-privacy__form');
      async function loadExports(cursor) {
        const result = await operation('document.search', {
          ownerKind: record.kind, ownerId: record.id, classification: 'generated_report', limit: 30, cursor,
        });
        const files = result.documents.filter(file => file.source === 'privacy subject export');
        exports.replaceChildren(...files.map(file => downloadDocument(file.id, file.filename, `Download ${file.filename}`)));
        if (!files.length) exports.append(element('p', '', 'No privacy exports on this page.'));
        if (result.nextCursor) nextPage(exports, () => loadExports(result.nextCursor));
      }
      const load = element('button', 'secondary', 'Find previous privacy exports');
      load.type = 'button';
      load.addEventListener('click', async () => {
        load.disabled = true;
        try { await loadExports(); }
        catch (error) { status.textContent = error.message; }
        finally { load.disabled = false; }
      });
      exports.append(load);
      details.append(exports);
    }
    if (['retention_hold.create', 'retention_hold.list', 'retention_hold.release'].every(name => operationDefinition(openapi, name))) {
      details.append(retentionActions(record));
    }
    item.append(details);
  }

  function retentionActions(record) {
    const target = { recordKind: record.kind, recordId: record.id };
    const section = element('details', 'crm-proposal__review');
    section.append(element('summary', '', 'Retention holds'));
    const form = element('form', 'crm-privacy__form');
    const label = element('label', '', 'Hold reason');
    const reason = element('input');
    reason.required = true;
    reason.maxLength = 500;
    label.append(reason);
    const add = element('button', 'secondary', 'Create retention hold');
    add.type = 'submit';
    form.append(label, add);
    const list = element('div', 'crm-privacy__form');
    const load = element('button', 'secondary', 'Show active retention holds');
    load.type = 'button';
    list.append(load);
    async function loadHolds(after) {
      const result = await operation('retention_hold.list', { ...target, after });
      list.replaceChildren();
      for (const hold of result.holds) {
        const summary = element('p', '', `${hold.reason} · ${dateTime(hold.createdAt)}`);
        const release = element('button', 'secondary', 'Release this hold');
        release.type = 'button';
        release.setAttribute('aria-label', `Release hold: ${hold.reason}`);
        release.addEventListener('click', async () => {
          if (!confirmImpl('Release this retention hold?')) return;
          release.disabled = true;
          try {
            await operation('retention_hold.release', { holdId: hold.id }, `estate-crm-release-hold:${hold.id}`);
            await loadHolds();
            status.textContent = 'Retention hold released.';
          } catch (error) { status.textContent = error.message; }
          finally { release.disabled = false; }
        });
        list.append(summary, release);
      }
      if (!result.holds.length) list.append(element('p', '', 'No active retention holds.'));
      if (result.next) nextPage(list, () => loadHolds(result.next));
    }
    load.addEventListener('click', async () => {
      load.disabled = true;
      try { await loadHolds(); }
      catch (error) { status.textContent = error.message; }
      finally { load.disabled = false; }
    });
    let previousReason;
    let holdKey;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const requestedReason = reason.value.trim();
      if (!requestedReason || !confirmImpl('Create this retention hold?')) return;
      add.disabled = true;
      try {
        if (requestedReason !== previousReason) {
          previousReason = requestedReason;
          holdKey = `estate-crm-create-hold:${crypto.randomUUID()}`;
        }
        await operation('retention_hold.create', { ...target, reason: requestedReason }, holdKey);
        reason.value = '';
        previousReason = undefined;
        await loadHolds();
        status.textContent = 'Retention hold created.';
      } catch (error) { status.textContent = error.message; }
      finally { add.disabled = false; }
    });
    section.append(form, list);
    return section;
  }

  async function showRecords(kind, after) {
    const kinds = recordKinds(openapi);
    if (!kinds.length) return empty('Record browsing is not available in this CRM contract.');
    const controls = element('form', 'crm-record-controls');
    const label = element('label', '', 'Record type');
    const select = element('select');
    kinds.forEach(value => {
      const option = element('option', '', readable(value)); option.value = value; select.append(option);
    });
    select.value = kinds.includes(kind) ? kind : kinds[0];
    const load = element('button', 'secondary', 'Load records'); load.type = 'submit';
    label.append(select); controls.append(label, load);
    const list = element('div', 'crm-record-list');
    content.replaceChildren(controls, list);
    controls.addEventListener('submit', event => {
      event.preventDefault();
      if (!loading) void renderView('records', select.value);
    });
    status.textContent = `Loading ${readable(select.value).toLowerCase()} records…`;
    const selectedKind = select.value;
    const result = await operation('record.list', { kind: selectedKind, limit: 20, includeArchived: false, after });
    const records = result?.records ?? [];
    status.textContent = `${records.length} ${readable(selectedKind).toLowerCase()} record${records.length === 1 ? '' : 's'} shown.`;
    if (!records.length) list.append(element('div', 'crm-panel__empty', 'No matching active records.'));
    records.forEach(record => {
      const item = element('details', 'crm-record');
      const summary = element('summary');
      const copy = element('span');
      copy.append(element('strong', '', recordTitle(record)), element('small', '', `${record.id} · revision ${record.revision}`));
      summary.append(copy);
      item.append(summary, element('pre', '', jsonReview(record).visible));
      addPrivacyActions(record, item);
      list.append(item);
    });
    if (result.next) nextPage(content, () => showRecords(selectedKind, result.next));
  }

  async function showHealth() {
    status.textContent = 'Loading CRM health…';
    const health = await operation('monitoring.status', {});
    const checked = value => value ? dateTime(value) : health.activeMailboxes ? 'Awaiting first check' : 'No designated mailboxes';
    const groups = [
      ['Intake and calendars', [
        ['Designated mailboxes', health.activeMailboxes], ['Mailboxes awaiting a check', health.uncheckedMailboxes],
        ['Oldest mailbox check', checked(health.oldestMailboxCheckAt)], ['Oldest mailbox scan position', checked(health.oldestMailboxWatermarkAt)],
        ['Open intake reviews', health.openIntakeReviews], ['Inactive connections', health.inactiveProviderConnections],
        ['Connections with paused authorisation', health.connectionsWithPausedAuthority], ['Provider jobs with issues', health.integrationJobIssues],
      ]],
      ['Processing and accounting', [
        ['Evidence jobs with issues', health.evidenceJobIssues], ['Statement jobs with issues', health.statementJobIssues],
        ['Posting operation failures today', health.postingFailuresToday], ['Reconciliations with differences', health.reconciliationDifferences],
        ['Failed brochures', health.failedBrochures], ['Matches ranked by model', health.rankedMatchRuns],
        ['Ranking runs with an unavailable model', health.unavailableMatchRuns],
      ]],
      ['Storage and recovery', [
        ['Database', storageSize(health.databaseBytes)], ['Active documents', storageSize(health.activeDocumentBytes)],
        ['Latest complete recovery export', health.latestRecoveryExportAt ? dateTime(health.latestRecoveryExportAt) : 'Awaiting first export'],
        ['Failed recovery exports', health.failedRecoveryExports],
      ]],
    ];
    const overview = element('div', 'crm-health');
    for (const [title, metrics] of groups) {
      const section = element('section', 'crm-proposal__review');
      const stats = element('dl');
      for (const [label, value] of metrics) stats.append(element('dt', '', label), element('dd', '', value));
      section.append(element('h3', '', title), stats);
      overview.append(section);
    }
    const details = element('details', 'crm-proposal__review');
    details.append(element('summary', '', 'Daily storage samples'));
    const samples = element('ul');
    for (const sample of health.storageSamples) samples.append(element('li', '', `${sample.day} UTC · ${storageSize(sample.databaseBytes)} database · ${storageSize(sample.documentBytes)} documents`));
    details.append(health.storageSamples.length ? samples : element('p', '', 'Awaiting the first daily sample.'));
    const failures = element('details', 'crm-proposal__review');
    failures.append(element('summary', '', 'Operation failures today'));
    const errors = element('ul');
    for (const entry of health.failuresToday) errors.append(element('li', '', `${readable(entry.operation)} · ${readable(entry.code)} · ${entry.total}`));
    failures.append(health.failuresToday.length ? errors : element('p', '', 'No operation failures recorded today.'));
    content.replaceChildren(overview, details, failures);
    status.textContent = `Health checked ${dateTime(health.at)}.`;
  }

  async function renderView(view = currentView, kind) {
    if (loading) return;
    if (view !== 'ledger') activeLedgerImport = undefined;
    if (view !== 'compliance' && view !== 'evidence') activeComplianceRecord = undefined;
    if (view !== 'evidence') evidenceSubject = undefined;
    loading = true; currentView = view; refresh.disabled = true;
    tabs.querySelectorAll('button').forEach(button => button.setAttribute('aria-selected', String(button.dataset.view === view)));
    try {
      if (view === 'proposals') await showProposals();
      else if (view === 'reviews') await showReviews();
      else if (view === 'health') await showHealth();
      else if (view === 'ledger') await showLedger();
      else if (view === 'compliance' || view === 'evidence') await showRestrictedReview(view);
      else if (view === 'connections') {
        status.textContent = 'Manage CRM provider access.';
        const connections = createCrmConnectionsView({
          account: accountDetails, operation, request,
          hasOperation: name => Boolean(operationDefinition(openapi, name)),
          setStatus: message => { status.textContent = message; }, confirmImpl,
        });
        content.replaceChildren(connections);
        await connections.reload?.();
      }
      else await showRecords(kind);
    } catch (error) { errorView(error); }
    finally { loading = false; refresh.disabled = false; }
  }

  function addTab(view, label) {
    if (tabs.querySelector(`[data-view="${view}"]`)) return;
    const button = element('button', '', label);
    button.type = 'button'; button.dataset.view = view; button.setAttribute('role', 'tab');
    button.addEventListener('click', () => void renderView(view));
    tabs.append(button);
  }
  for (const [view, label] of [['proposals', 'Proposals'], ['reviews', 'Review queue'], ['records', 'Records']]) addTab(view, label);
  refresh.addEventListener('click', () => void (openapi ? renderView() : root.initialise()));

  root.initialise = async () => {
    try {
      const response = await fetchImpl('/api/me', { credentials: 'same-origin', headers: { accept: 'application/json' } });
      const account = await response.json();
      if (!response.ok || !account.authenticated || !account.organisationId) throw new Error('Choose an organisation before opening the CRM.');
      if (account.crmScope === null || account.crmScope === 'catalogue_demo') {
        root.hidden = true;
        return;
      }
      accountDetails = account;
      organisationId = account.organisationId;
      openapi = await request('/api/crm/openapi.json');
      if (canManageCrmConnections(accountDetails)) {
        addTab('connections', 'Connections');
        if (operationDefinition(openapi, 'ledger.status')?.['x-crm-admin']) addTab('ledger', 'Accounting');
        if (operationDefinition(openapi, 'compliance.list')?.['x-crm-human']) addTab('compliance', 'Compliance');
        if (operationDefinition(openapi, 'document.extraction.list')?.['x-crm-human']) addTab('evidence', 'Evidence');
        if (operationDefinition(openapi, 'monitoring.status')?.['x-crm-human']) addTab('health', 'Health');
      }
      await renderView('proposals');
    } catch (error) {
      if (error.status === 403) root.hidden = true;
      else errorView(error);
    }
  };
  return root;
}

function mount() {
  const main = document.querySelector('#main');
  if (!main?.querySelector('.work-hero') || main.querySelector('#estate-crm-panel')) return;
  const panel = createEstateCrmPanel();
  main.append(panel);
  void panel.initialise();
}

if (typeof document !== 'undefined') {
  new MutationObserver(mount).observe(document.querySelector('#main') ?? document.documentElement, { childList: true, subtree: true });
  mount();
}
