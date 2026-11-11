const sourceTypes = Object.freeze({ 'application/pdf': 'pdf', 'image/png': 'screenshot', 'image/jpeg': 'screenshot', 'image/webp': 'screenshot' });
const sourceExtensions = Object.freeze({ pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' });
const sourceLimit = 20 * 1024 * 1024;
const rowPageSize = 25;
const money = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' });

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(form, text, control) {
  const label = element('label', text);
  label.append(control);
  form.append(label);
  return control;
}

function button(text, type = 'button') {
  const control = element('button', text);
  control.className = 'secondary';
  control.type = type;
  return control;
}

function section(parent, title) {
  const node = element('section');
  node.className = 'crm-proposal__review';
  node.append(element('h4', title));
  parent.append(node);
  return node;
}

function option(value, label) {
  const node = element('option', label);
  node.value = value;
  return node;
}

function input(type, value = '') {
  const node = element('input');
  node.type = type;
  node.value = value;
  return node;
}

function formIn(parent) {
  const form = element('form');
  form.className = 'crm-privacy__form';
  parent.append(form);
  return form;
}

function encode(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

async function digest(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function statementCorrectionRows(rows) {
  return rows.map(row => {
    const sourceTransactionId = (row.correction?.corrected ?? row.original)?.sourceTransactionId;
    return {
      rowId: row.id, sourceOrdinal: row.source_ordinal, transactionDate: row.transaction_date, description: row.description,
      ...(row.debit_cents > 0 ? { debitCents: row.debit_cents } : { creditCents: row.credit_cents }),
      ...(row.running_balance_cents == null ? {} : { runningBalanceCents: row.running_balance_cents }),
      ...(sourceTransactionId === undefined ? {} : { sourceTransactionId }),
    };
  });
}

function formatted(cents) {
  if (cents == null) return '—';
  const amount = BigInt(cents);
  const absolute = amount < 0n ? -amount : amount;
  const units = absolute / 100n;
  const whole = amount < 0n ? (units ? -units : -0) : units;
  const fraction = String(absolute % 100n).padStart(2, '0');
  return money.formatToParts(whole).map(part => part.type === 'fraction' ? fraction : part.value).join('');
}

function readCents(control) {
  if (!control.value.trim()) return undefined;
  const cents = Number(control.value);
  if (!/^-?\d+$/u.test(control.value) || !Number.isSafeInteger(cents)) throw new Error('Enter balances in whole euro cents.');
  return cents;
}

function makeReadOnlyList(parent, title, values) {
  if (!values.length) return;
  const details = element('details');
  details.append(element('summary', `${title} (${values.length})`));
  details.addEventListener('toggle', () => {
    if (!details.open || details.children.length > 1) return;
    const area = element('textarea');
    area.readOnly = true;
    area.rows = 8;
    area.setAttribute('aria-label', title);
    area.value = values.join('\n');
    const label = element('label');
    label.append(area);
    details.append(label);
  });
  parent.append(details);
}

export async function renderCrmLedgerStatements({ root, ledger, operation, confirmImpl, setStatus, refresh, inspectProposal, downloadDocument,
  isCurrent = () => true, activeImportId, onImportOpen = () => {} }) {
  const pendingKeys = new WeakMap();
  let revision = ledger.revision;
  const accounts = (ledger.accounts ?? []).filter(account => account.active);
  const documents = new Map();
  const jobs = new Map((ledger.extractionJobs ?? []).map(job => [job.id, job]));
  let cursor;
  let importLoad = 0;
  const container = element('div');
  container.className = 'crm-ledger-statements';
  root.append(container);

  function status(message) {
    if (isCurrent()) setStatus(message);
  }

  function submit(form, submitButton, run) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!isCurrent() || submitButton.disabled) return;
      submitButton.disabled = true;
      try { await run(); }
      catch (error) { status(error.message); }
      finally { submitButton.disabled = false; }
    });
  }

  async function mutate(form, name, payload) {
    const signature = JSON.stringify(payload);
    let pending = pendingKeys.get(form);
    if (pending?.signature !== signature) {
      pending = { signature, key: `crm-statement:${crypto.randomUUID()}` };
      pendingKeys.set(form, pending);
    }
    const result = await operation(name, payload, pending.key);
    pendingKeys.delete(form);
    if (Number.isInteger(result?.revision)) revision = Math.max(revision, result.revision);
    return result;
  }

  async function prepare(form, name, payload, target) {
    const result = await mutate(form, name, payload);
    if (isCurrent()) await inspectProposal(result.proposalId, target);
  }

  async function loadSources() {
    const result = await operation('document.search', { classification: 'statement', limit: 50, ...(cursor ? { cursor } : {}) });
    for (const doc of result.documents) {
      if (doc.accessLevel === 'accounting' && Object.hasOwn(sourceTypes, doc.contentType)) documents.set(doc.id, doc);
    }
    cursor = result.nextCursor;
  }

  const importDetail = element('div');
  async function openImport(importId) {
    const request = ++importLoad;
    status('Loading the statement and extracted rows…');
    const current = await operation('ledger.status', {});
    const result = await operation('ledger.statement.review_queue', { importId });
    if (request !== importLoad || !isCurrent()) return;
    const item = result.imports?.[0];
    if (!item) throw new Error('No statement was found for that import ID.');
    revision = Math.max(revision, current.revision);
    renderImport(item, current.revision);
    onImportOpen(item.id);
    status('Statement loaded. Compare the extracted rows with the source evidence.');
  }

  function openImportButton(id, label = 'Open statement') {
    const open = button(label);
    open.addEventListener('click', async () => {
      open.disabled = true;
      try { await openImport(id); }
      catch (error) { status(error.message); }
      finally { open.disabled = false; }
    });
    return open;
  }

  const jobsView = element('div');
  function showJobs() {
    jobsView.replaceChildren();
    if (!jobs.size) jobsView.append(element('p', 'No extraction jobs.'));
    for (const job of jobs.values()) {
      const line = element('div');
      line.className = 'crm-proposal';
      const name = documents.get(job.document_id)?.filename ?? job.document_id ?? job.id;
      line.append(element('p', `${name} · ${job.status}${job.error ? ` · ${job.error}` : ''}`));
      if (job.import_id) line.append(openImportButton(job.import_id, 'Review extracted statement'));
      const check = button('Check extraction status');
      check.addEventListener('click', async () => {
        check.disabled = true;
        try {
          const result = await operation('ledger.statement.extraction_status', { jobId: job.id });
          if (!isCurrent()) return;
          jobs.set(job.id, { ...job, ...result.job });
          showJobs();
          status(`Extraction ${result.job.status}.`);
        } catch (error) { status(error.message); }
        finally { check.disabled = false; }
      });
      line.append(check);
      jobsView.append(line);
    }
  }

  function extractionForm(parent) {
    const upload = formIn(parent);
    const account = field(upload, 'Bank account', element('select'));
    for (const item of accounts) account.append(option(item.id, `${item.name} (${item.money_kind})`));
    const file = field(upload, 'Upload a statement PDF or screenshot', input('file'));
    file.accept = Object.keys(sourceTypes).join(',');
    file.required = true;
    const uploadButton = button('Save accounting evidence', 'submit');
    upload.append(uploadButton);

    const extraction = formIn(parent);
    const doc = field(extraction, 'Saved statement evidence', element('select'));
    doc.required = true;
    const sourceRef = field(extraction, 'Bank reference (optional)', input('text'));
    sourceRef.maxLength = 500;
    const more = button('Load more saved evidence');
    more.hidden = !cursor;
    const queue = button('Queue extraction', 'submit');
    extraction.append(more, queue);

    const selectDocument = selected => {
      const wanted = selected ?? doc.value;
      doc.replaceChildren(option('', 'Choose saved evidence'));
      for (const item of documents.values()) {
        if (item.ownerKind !== 'bank_account' || item.ownerId === account.value) doc.append(option(item.id, item.filename));
      }
      doc.value = [...doc.options].some(item => item.value === wanted) ? wanted : '';
      queue.disabled = !doc.value;
      more.hidden = !cursor;
    };
    account.addEventListener('change', () => selectDocument());
    doc.addEventListener('change', () => { queue.disabled = !doc.value; });
    more.addEventListener('click', async () => {
      more.disabled = true;
      try { await loadSources(); if (isCurrent()) selectDocument(); }
      catch (error) { status(error.message); }
      finally { more.disabled = false; }
    });

    submit(upload, uploadButton, async () => {
      const selectedFile = file.files?.[0];
      const accountId = account.value;
      const contentType = selectedFile?.type || sourceExtensions[selectedFile?.name.split('.').at(-1)?.toLowerCase()];
      if (!selectedFile || !Object.hasOwn(sourceTypes, contentType) || !selectedFile.size || selectedFile.size > sourceLimit) {
        throw new Error('Choose a PDF, PNG, JPEG or WebP file up to 20 MB.');
      }
      const filename = selectedFile.name;
      const bytes = new Uint8Array(await selectedFile.arrayBuffer());
      const sourceDigest = await digest(bytes);
      const key = `crm-statement-upload:${await digest(new TextEncoder().encode(JSON.stringify([accountId, filename, contentType, sourceDigest])))}`;
      if (!isCurrent()) return;
      const result = await operation('document.create', {
        ownerKind: 'bank_account', ownerId: accountId, classification: 'statement', source: 'Staff statement upload',
        accessLevel: 'accounting', filename, contentType, contentBase64: encode(bytes),
      }, key);
      if (!isCurrent()) return;
      documents.set(result.document.id, result.document);
      file.value = '';
      selectDocument(result.document.id);
      status('Statement evidence saved. Choose it to queue extraction.');
    });

    submit(extraction, queue, async () => {
      const source = documents.get(doc.value);
      const bankAccountId = account.value;
      if (!source || (source.ownerKind === 'bank_account' && source.ownerId !== bankAccountId)) throw new Error('Choose saved evidence for this account.');
      if (!confirmImpl(`Extract rows from ${source.filename}? Staff must review the evidence before any posting.`)) return;
      const result = await mutate(extraction, 'ledger.statement.extract', {
        expectedRevision: revision, bankAccountId, documentId: source.id, kind: sourceTypes[source.contentType],
        sourceRef: sourceRef.value.trim() || source.filename, digest: source.digest,
      });
      if (!isCurrent()) return;
      jobs.set(result.jobId, { id: result.jobId, document_id: source.id, status: result.status, import_id: result.importId });
      showJobs();
      status(`Extraction ${result.status}.`);
    });
    selectDocument();
  }

  function renderImport(item, expectedRevision) {
    importDetail.replaceChildren();
    const review = section(importDetail, `Statement ${item.source_ref}`);
    const account = accounts.find(entry => entry.id === item.bank_account_id);
    review.append(element('p', `${account?.name ?? item.bank_account_id} · ${item.review_status} · import ${item.id}`));
    const evidence = documents.get(item.document_id);
    review.append(downloadDocument(item.document_id, evidence?.filename ?? `statement-${item.id}.${item.kind === 'pdf' ? 'pdf' : 'image'}`, 'Download original evidence'));
    const metadata = element('ul');
    for (const detail of [
      item.period_start && item.period_end ? `${item.period_start} to ${item.period_end}` : 'Statement period unavailable',
      `Opening ${formatted(item.opening_balance_cents)} · closing ${formatted(item.closing_balance_cents)}`,
      item.attested_at ? (item.complete_statement ? 'Complete PDF statement attested' : 'Partial evidence attested') : 'Awaiting staff attestation',
    ]) metadata.append(element('li', detail));
    review.append(metadata);
    if (item.attested_at && !item.sourceOrderVerified) review.append(element('p', 'Re-attest the source order before approving any row.'));
    makeReadOnlyList(review, 'Extraction warnings', item.extractionWarnings ?? []);
    makeReadOnlyList(review, 'Unparsed evidence', (item.unparsedRows ?? []).map(line => `Line ${line.lineNumber} · ${line.reason}\n${line.text}`));

    const rows = item.rows ?? [];
    const rowDecisions = new Map();
    const unallocated = element('div');
    let page = 0;
    const table = element('table');
    table.append(element('caption', 'Extracted transactions'));
    const columns = element('tr');
    for (const text of ['Date', 'Description', 'Debit', 'Credit', 'Balance', 'Review']) columns.append(element('th', text));
    const head = element('thead');
    head.append(columns);
    const body = element('tbody');
    table.append(head, body);
    const scroll = element('div');
    scroll.className = 'crm-ledger-statement-table';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Statement transactions');
    scroll.append(table);
    const previous = button('Previous rows');
    const next = button('Next rows');
    const pageInfo = element('p');
    pageInfo.setAttribute('aria-live', 'polite');

    function markUnallocated(row) {
      unallocated.replaceChildren();
      const form = formIn(unallocated);
      const reason = field(form, `Reason for leaving ${row.description} unallocated`, input('text'));
      reason.maxLength = 1_000;
      reason.required = true;
      const mark = button('Mark unallocated', 'submit');
      form.append(mark);
      reason.focus();
      submit(form, mark, async () => {
        if (!confirmImpl('Record this approved row as unallocated?')) return;
        await mutate(form, 'ledger.statement.mark_unallocated', { expectedRevision, importId: item.id, rowId: row.id, reason: reason.value.trim() });
        if (isCurrent()) {
          await openImport(item.id);
          status('Approved row marked as unallocated.');
        }
      });
    }

    function displayPage() {
      const start = page * rowPageSize;
      body.replaceChildren();
      for (const row of rows.slice(start, start + rowPageSize)) {
        const line = element('tr');
        const debit = row.debit_cents > 0 ? row.debit_cents : null;
        const credit = row.credit_cents > 0 ? row.credit_cents : null;
        for (const value of [row.transaction_date, row.description, formatted(debit), formatted(credit), formatted(row.running_balance_cents)]) {
          line.append(element('td', value));
        }
        const cell = element('td');
        if (item.review_status === 'pending') {
          const decision = element('select');
          decision.append(option('', 'Choose'), option('approved', 'Approve'), option('rejected', 'Reject'));
          decision.value = rowDecisions.get(row.id) ?? '';
          decision.setAttribute('aria-label', `Review row ${start + body.children.length + 1}`);
          decision.addEventListener('change', () => rowDecisions.set(row.id, decision.value));
          cell.append(decision);
        } else if (row.review_status === 'approved' && !row.posted_journal_id && !row.unallocated_reason) {
          const mark = button('Record as unallocated');
          mark.addEventListener('click', () => markUnallocated(row));
          cell.append(mark);
        } else {
          cell.textContent = row.posted_journal_id ? `Posted · ${row.posted_journal_id}` : row.unallocated_reason ? `Unallocated · ${row.unallocated_reason}` : row.review_status;
        }
        line.append(cell);
        body.append(line);
      }
      previous.disabled = page === 0;
      next.disabled = start + rowPageSize >= rows.length;
      pageInfo.textContent = rows.length ? `Rows ${start + 1} to ${Math.min(start + rowPageSize, rows.length)} of ${rows.length}` : 'No rows.';
    }
    previous.addEventListener('click', () => { page -= 1; displayPage(); });
    next.addEventListener('click', () => { page += 1; displayPage(); });
    displayPage();
    review.append(scroll, pageInfo, previous, next, unallocated);
    if (item.review_status !== 'pending') return;

    const correction = element('details');
    correction.append(element('summary', 'Correct and attest the statement'));
    correction.addEventListener('toggle', () => {
      if (!correction.open || correction.children.length > 1) return;
      const form = formIn(correction);
      const start = field(form, 'Verified period start', input('date', item.period_start ?? ''));
      const end = field(form, 'Verified period end', input('date', item.period_end ?? ''));
      const opening = field(form, 'Opening balance in euro cents', input('number', item.opening_balance_cents ?? ''));
      const closing = field(form, 'Closing balance in euro cents', input('number', item.closing_balance_cents ?? ''));
      const complete = field(form, 'I have verified that the PDF covers the full statement period', input('checkbox'));
      complete.disabled = item.kind !== 'pdf';
      const explanation = field(form, 'Reason for corrections or attestation', element('textarea'));
      explanation.required = true;
      explanation.maxLength = 1_000;
      const data = field(form, 'Rows in source order (JSON, amounts in euro cents)', element('textarea'));
      data.value = JSON.stringify(statementCorrectionRows(rows), null, 2);
      data.rows = 10;
      data.maxLength = 26_000_000;
      form.append(element('p', 'Keep every existing row ID once. Enter an exact zero-based source order and omit rowId for a newly recovered line. Compare each line with the original evidence.'));
      const action = button('Prepare correction and attestation', 'submit');
      const proposal = element('div');
      form.append(action, proposal);
      submit(form, action, async () => {
        if (data.value.length > data.maxLength) throw new Error('The edited statement is too large.');
        let corrected;
        try { corrected = JSON.parse(data.value); }
        catch { throw new Error('The corrected rows must be valid JSON.'); }
        if (!Array.isArray(corrected) || !corrected.length || corrected.length > 20_000) throw new Error('Provide between 1 and 20,000 statement rows.');
        await prepare(form, 'ledger.statement.correct', {
          expectedRevision, importId: item.id, periodStart: start.value || undefined, periodEnd: end.value || undefined,
          openingBalanceCents: readCents(opening), closingBalanceCents: readCents(closing), completeStatement: complete.checked,
          rows: corrected, reason: explanation.value.trim(),
        }, proposal);
      });
    });
    review.append(correction);

    const approval = formIn(review);
    const mode = field(approval, 'Statement review decision', element('select'));
    mode.append(option('', 'Choose how to review'), option('individual', 'Use individual row decisions'), option('approved', 'Approve all rows'), option('rejected', 'Reject all rows'));
    mode.required = true;
    approval.append(element('p', 'Approval may post a uniquely matched receipt automatically. A statement must be attested before approving any row.'));
    const stage = button('Prepare row review', 'submit');
    const proposal = element('div');
    approval.append(stage, proposal);
    submit(approval, stage, async () => {
      const selection = mode.value;
      const decisions = selection === 'individual' ? rows.map(row => ({ rowId: row.id, decision: rowDecisions.get(row.id) })) : undefined;
      if (decisions?.some(row => !row.decision)) throw new Error('Choose approve or reject for every row across all pages.');
      if ((selection === 'approved' || decisions?.some(row => row.decision === 'approved')) && (!item.attested_at || !item.sourceOrderVerified)) {
        throw new Error('Correct and attest the statement source order before approving rows.');
      }
      await prepare(approval, 'ledger.statement.review', { expectedRevision, importId: item.id,
        ...(decisions ? { rowDecisions: decisions } : { decision: selection }),
      }, proposal);
    });
  }

  const sources = section(container, 'Statement extraction');
  const extractionJobs = section(container, 'Extraction jobs');
  extractionJobs.append(jobsView);
  const statements = section(container, 'Statement review');
  const queueView = element('div');
  statements.append(queueView);
  const lookup = formIn(statements);
  const importId = field(lookup, 'Statement import ID', input('text'));
  importId.required = true;
  importId.maxLength = 100;
  const open = button('Open by import ID', 'submit');
  lookup.append(open);
  submit(lookup, open, () => openImport(importId.value.trim()));
  statements.append(importDetail);
  const reload = button('Refresh statement lists');
  reload.addEventListener('click', async () => {
    try { await refresh(); }
    catch (error) { status(error.message); }
  });
  statements.append(reload);

  const [loaded, listed] = await Promise.allSettled([
    accounts.length ? loadSources() : Promise.resolve(),
    operation('ledger.statement.review_queue', { summaryOnly: true, includeReviewed: true }),
  ]);
  if (!isCurrent()) return;
  if (!accounts.length) sources.append(element('p', 'Activate a verified bank account to upload evidence or queue extraction.'));
  else {
    if (loaded.status === 'rejected') sources.append(element('p', loaded.reason.message));
    extractionForm(sources);
  }
  showJobs();
  if (listed.status === 'rejected') queueView.append(element('p', listed.reason.message));
  else if (!listed.value.imports?.length) queueView.append(element('p', 'No statements have been imported.'));
  else {
    for (const item of listed.value.imports) {
      const row = element('div');
      row.className = 'crm-proposal';
      row.append(element('p', `${item.source_ref} · ${item.review_status}`), openImportButton(item.id));
      queueView.append(row);
    }
  }
  if (activeImportId) {
    try { await openImport(activeImportId); }
    catch (error) { status(error.message); }
  }
}
