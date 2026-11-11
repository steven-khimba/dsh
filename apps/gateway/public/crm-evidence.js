const ownerKinds = new Map([
  ['person', 'Person'], ['organisation', 'Organisation'], ['party_group', 'Party group'],
  ['property', 'Property'], ['instruction', 'Instruction'], ['enquiry', 'Enquiry'],
]);
const classifications = new Map([
  ['identification', 'Identification'], ['address_evidence', 'Address evidence'], ['financial_evidence', 'Financial evidence'],
  ['agreement', 'Agreement'], ['ber', 'Building energy rating'], ['planning_title_evidence', 'Planning or title evidence'],
  ['correspondence', 'Correspondence'],
]);
const fields = new Map([
  ['issuer', 'Issuer'], ['documentDate', 'Document date'], ['expiryDate', 'Expiry date'],
  ['propertyReference', 'Property reference'], ['planningReference', 'Planning reference'],
  ['berRating', 'BER rating'], ['berCertificateNumber', 'BER certificate number'],
  ['agreementSignedDate', 'Agreement signature date'], ['partyName', 'Party name'], ['address', 'Address'],
  ['evidenceSummary', 'Evidence summary'],
]);
const mimeByExtension = { pdf: 'application/pdf', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const acceptedTypes = new Set(Object.values(mimeByExtension));
const maxUploadBytes = 20 * 1024 * 1024;
const maxExtractionBytes = 12 * 1024 * 1024;
const activeTaskStatuses = new Set(['open', 'in_progress']);

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function input(type, options = {}) {
  return Object.assign(element('input'), { type, ...options });
}

function button(text, type = 'button') {
  return Object.assign(element('button', text), { type, className: 'secondary' });
}

function select(values) {
  const field = element('select');
  for (const [value, title] of values) field.append(Object.assign(element('option', title), { value }));
  return field;
}

function field(parent, title, control) {
  const label = element('label', title);
  label.append(control);
  parent.append(label);
  return control;
}

function formIn(parent) {
  const form = Object.assign(element('form'), { className: 'crm-privacy__form' });
  parent.append(form);
  return form;
}

function section(parent, title) {
  const card = Object.assign(element('section'), { className: 'crm-proposal__review' });
  card.append(element('h4', title));
  parent.append(card);
  return card;
}

function titleFor(record) {
  const data = record.data ?? {};
  return data.displayName ?? data.legalName ?? data.name ?? data.reference ?? data.subject ??
    data.address?.lines?.[0] ?? data.contactName ?? record.id;
}

function encodeBase64(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
}

export function buildEvidenceExtractionInput(document, task, selectedFields) {
  const taskData = task?.data;
  if (task?.kind !== 'task' || task.archivedAt || !activeTaskStatuses.has(taskData?.status) ||
      taskData.linkedRecordKind !== document.ownerKind || taskData.linkedRecordId !== document.ownerId) {
    throw new Error('Choose an open task linked to this document’s CRM owner.');
  }
  if (document.accessLevel === 'accounting' || !acceptedTypes.has(document.contentType) || document.bytes > maxExtractionBytes) {
    throw new Error('Choose a non-accounting PDF or supported image no larger than 12 MiB.');
  }
  if (selectedFields.length < 1 || selectedFields.length > 8 || new Set(selectedFields).size !== selectedFields.length ||
      selectedFields.some(key => !fields.has(key))) {
    throw new Error('Choose between one and eight different evidence fields.');
  }
  if (document.accessLevel === 'restricted' && selectedFields.includes('evidenceSummary')) {
    throw new Error('Choose specific facts for restricted evidence.');
  }
  return { documentId: document.id, expectedVersion: document.revision, taskId: task.id, fields: selectedFields };
}

export async function renderCrmEvidence({ root, operation, setStatus, isCurrent, confirmImpl, downloadDocument, subject }) {
  const pending = new WeakMap();
  let ownerRequest = 0;
  const ownerForm = formIn(root);
  const kind = field(ownerForm, 'Evidence owner type', select(ownerKinds));
  const ownerId = field(ownerForm, 'Evidence owner record ID', input('text', { required: true, maxLength: 100 }));
  const open = button('Open evidence', 'submit');
  const browse = button('Browse CRM owners');
  ownerForm.append(open, browse);
  const ownerResults = element('div');
  const workspace = element('div');
  root.append(ownerResults, workspace);

  function status(message) {
    if (isCurrent()) setStatus(message);
  }

  function run(control, action, event = 'click', target = control) {
    target.addEventListener(event, async signal => {
      if (event === 'submit') signal.preventDefault();
      if (!isCurrent() || control.disabled) return;
      control.disabled = true;
      try { await action(); }
      catch (error) { status(error.message); }
      finally { control.disabled = false; }
    });
  }

  async function mutate(form, name, payload) {
    const signature = JSON.stringify(payload);
    const saved = pending.get(form);
    const key = saved?.signature === signature ? saved.key : `crm-evidence:${crypto.randomUUID()}`;
    pending.set(form, { signature, key });
    const result = await operation(name, payload, key);
    pending.delete(form);
    return result;
  }

  async function openOwner(recordKind, recordId) {
    const request = ++ownerRequest;
    ownerResults.replaceChildren();
    workspace.replaceChildren();
    status('Loading evidence for this CRM record…');
    const result = await operation('record.get', { kind: recordKind, id: recordId });
    if (!isCurrent() || request !== ownerRequest) return;
    if (result.archivedAt) throw new Error('Choose an active CRM owner record.');
    kind.value = recordKind;
    ownerId.value = recordId;
    const current = () => isCurrent() && request === ownerRequest;
    workspace.replaceChildren(element('h3', `Evidence for ${titleFor(result)}`));
    const documents = section(workspace, 'Saved evidence');
    const documentRows = element('div');
    documents.append(documentRows);
    const detail = element('div');
    let activeDocument;
    let nextCursor;
    let documentRequest = 0;

    function showDocument(document) {
      activeDocument = document.id;
      detail.replaceChildren();
      const card = section(detail, document.filename);
      card.append(element('p', `${classifications.get(document.classification) ?? document.classification} · Revision ${document.revision} · ${document.accessLevel}`));
      card.append(element('p', `Document ID ${document.id} · Digest ${document.digest}`));
      if (document.source) card.append(element('p', `Source ${document.source}${document.sourceReference ? ` · ${document.sourceReference}` : ''} · ${document.verificationStatus}`));
      card.append(downloadDocument(document.id, document.filename, 'Download original evidence'));
      if (document.accessLevel === 'accounting' || !acceptedTypes.has(document.contentType) || document.bytes > maxExtractionBytes) {
        card.append(element('p', 'Selected-fact extraction accepts non-accounting PDFs and supported images up to 12 MiB.'));
        return;
      }
      const selected = () => current() && activeDocument === document.id && card.isConnected;
      const queue = formIn(card);
      const taskId = field(queue, 'Linked open task ID', input('text', { required: true, maxLength: 100 }));
      const choices = element('fieldset');
      choices.append(element('legend', 'Select one to eight fields'));
      const checkboxes = [...fields].filter(([key]) => document.accessLevel !== 'restricted' || key !== 'evidenceSummary')
        .map(([key, label]) => field(choices, label, input('checkbox', { value: key })));
      const requestExtraction = button('Queue selected-fact extraction', 'submit');
      queue.append(choices, requestExtraction);

      const taskForm = formIn(card);
      const taskTitle = field(taskForm, 'New linked task title', input('text', { required: true, maxLength: 300 }));
      const createTask = button('Create linked open task', 'submit');
      taskForm.append(createTask);
      run(createTask, async () => {
        const title = taskTitle.value.trim();
        if (!title) throw new Error('Enter a task title.');
        const task = await mutate(taskForm, 'record.create', { kind: 'task', data: {
          title, description: null, assignedTo: null, dueAt: null, status: 'open', linkedRecordKind: recordKind, linkedRecordId: recordId,
        } });
        if (!selected()) return;
        taskId.value = task.id;
        taskTitle.value = '';
        status('Linked open task created and selected.');
      }, 'submit', taskForm);

      const results = section(card, 'Recent extraction requests');
      const jobs = element('div');
      const refreshJobs = button('Refresh extraction requests');
      results.append(refreshJobs, jobs);
      let jobRequest = 0;
      async function loadJobs() {
        const request = ++jobRequest;
        const { jobs: entries } = await operation('document.extraction.list', { documentId: document.id });
        if (!selected() || request !== jobRequest) return;
        jobs.replaceChildren();
        if (!entries?.length) jobs.append(element('p', 'No extraction requests for this document.'));
        for (const job of entries ?? []) {
          const row = Object.assign(element('div'), { className: 'crm-proposal' });
          const check = button('Inspect extraction');
          const output = element('div');
          row.append(element('p', `Extraction ${job.status} · Job ${job.id} · Task ${job.taskId}`), check, output);
          jobs.append(row);
          run(check, async () => {
            const found = await operation('document.extraction.status', { jobId: job.id, taskId: job.taskId });
            if (!selected() || !row.isConnected) return;
            output.replaceChildren(element('p', `Status ${found.status} · Source revision ${found.source.version} · Digest ${found.source.digest}`));
            if (found.modelVersion) output.append(element('p', `Processor ${found.modelVersion} · Verification ${found.verificationStatus}`));
            const extracted = (found.facts ?? []).filter(fact => document.accessLevel !== 'restricted' || fact.field !== 'evidenceSummary');
            if (extracted.length) {
              const facts = element('ul');
              for (const fact of extracted) {
                facts.append(element('li', `${fields.get(fact.field) ?? fact.field} · ${fact.value ?? 'Unknown'}${fact.page ? ` · Page ${fact.page}` : ''}`));
              }
              output.append(facts, element('p', 'Compare extracted values with the original evidence.'));
            }
          });
        }
      }
      run(refreshJobs, loadJobs);
      run(requestExtraction, async () => {
        const task = await operation('record.get', { kind: 'task', id: taskId.value.trim() });
        if (!selected()) return;
        const payload = buildEvidenceExtractionInput(document, task, checkboxes.filter(box => box.checked).map(box => box.value));
        if (!confirmImpl(`Extract ${payload.fields.length} selected fields from ${document.filename} for ${task.data.title}?`)) return;
        await mutate(queue, 'document.extraction.request', payload);
        if (!selected()) return;
        status('Selected-fact extraction queued.');
        await loadJobs();
      }, 'submit', queue);
      void loadJobs().catch(error => { if (selected()) status(error.message); });
    }

    function addDocument(document, target) {
      const row = Object.assign(element('div'), { className: 'crm-proposal' });
      const inspect = button('Open evidence document');
      inspect.addEventListener('click', () => { if (current()) showDocument(document); });
      row.append(element('p', `${document.filename} · ${classifications.get(document.classification) ?? document.classification} · Revision ${document.revision}`), inspect);
      target.append(row);
    }

    const pagination = element('div');
    async function loadDocuments(cursor) {
      const request = ++documentRequest;
      const result = await operation('document.search', { ownerKind: recordKind, ownerId: recordId, limit: 30, ...(cursor ? { cursor } : {}) });
      if (!current() || request !== documentRequest) return;
      if (!cursor) documentRows.replaceChildren();
      if (!cursor && !result.documents?.length) documentRows.append(element('p', 'No evidence documents are attached.'));
      for (const document of result.documents ?? []) addDocument(document, documentRows);
      nextCursor = result.nextCursor;
      pagination.replaceChildren();
      if (nextCursor) {
        const more = button('Load more evidence documents');
        run(more, () => loadDocuments(nextCursor));
        pagination.append(more);
      }
    }
    documents.append(pagination);

    const upload = section(workspace, 'Attach restricted evidence');
    const uploadForm = formIn(upload);
    const classification = field(uploadForm, 'Evidence classification', select(classifications));
    const file = field(uploadForm, 'PDF or evidence image', input('file', { required: true, accept: [...acceptedTypes].join(',') }));
    const sourceRef = field(uploadForm, 'Source reference (optional)', input('text', { maxLength: 1000 }));
    const uploadButton = button('Save restricted evidence', 'submit');
    uploadForm.append(uploadButton);
    run(uploadButton, async () => {
      const chosen = file.files?.[0];
      const contentType = chosen?.type || mimeByExtension[chosen?.name.split('.').at(-1)?.toLowerCase()];
      if (!chosen?.size || chosen.size > maxUploadBytes || !acceptedTypes.has(contentType)) {
        throw new Error('Choose a PDF, JPEG, PNG or WebP file up to 20 MiB.');
      }
      const reference = sourceRef.value.trim();
      const metadata = { ownerKind: recordKind, ownerId: recordId, classification: classification.value, source: 'Staff evidence upload',
        ...(reference ? { sourceReference: reference } : {}), accessLevel: 'restricted', filename: chosen.name, contentType };
      const bytes = new Uint8Array(await chosen.arrayBuffer());
      const digest = await sha256(bytes);
      const key = await sha256(new TextEncoder().encode(JSON.stringify([metadata, digest])));
      if (!current()) return;
      const result = await operation('document.create', { ...metadata, contentBase64: encodeBase64(bytes) }, `crm-evidence-upload:${key}`);
      if (!current()) return;
      file.value = '';
      showDocument(result.document);
      status('Restricted evidence attached.');
      await loadDocuments();
    }, 'submit', uploadForm);
    workspace.append(detail);
    await loadDocuments();
    if (current()) status('Evidence owner opened.');
  }

  run(open, () => openOwner(kind.value, ownerId.value.trim()), 'submit', ownerForm);

  async function browseOwners(recordKind, after) {
    const request = ownerRequest;
    const result = await operation('record.list', { kind: recordKind, limit: 20, ...(after ? { after } : {}) });
    if (!isCurrent() || request !== ownerRequest || kind.value !== recordKind) return;
    ownerResults.replaceChildren();
    for (const record of result.records ?? []) {
      const choose = button(`Open ${titleFor(record)}`);
      run(choose, () => openOwner(recordKind, record.id));
      ownerResults.append(choose);
    }
    if (result.next) {
      const next = button('Browse next owners');
      run(next, () => browseOwners(recordKind, result.next));
      ownerResults.append(next);
    }
    status('Choose a CRM owner or enter its record ID.');
  }
  run(browse, () => browseOwners(kind.value));
  kind.addEventListener('change', () => ownerResults.replaceChildren());
  if (ownerKinds.has(subject?.recordKind) && subject.recordId) {
    kind.value = subject.recordKind;
    ownerId.value = subject.recordId;
    try { await openOwner(subject.recordKind, subject.recordId); }
    catch (error) { status(error.message); }
  } else status('Choose an existing CRM record to manage its evidence.');
}
