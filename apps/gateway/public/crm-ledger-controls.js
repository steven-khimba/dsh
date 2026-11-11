const journalSources = [
  ['fee', 'Fee'], ['outlay', 'Outlay'], ['refund', 'Refund'], ['disbursement', 'Disbursement'],
  ['client_to_office_transfer', 'Client-to-office transfer'], ['correction', 'Correction'],
];
const journalAccounts = ['bank_client', 'client_control', 'bank_office', 'office_income', 'office_expense', 'client_unallocated'];
const currency = new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function section(root, title, open = false) {
  const details = element('details', undefined, 'crm-proposal__review crm-proposal__details');
  details.open = open;
  details.append(element('summary', title));
  root.append(details);
  return details;
}

function field(form, label, settings = {}) {
  const wrapper = element('label', label);
  const { options, multiline, ...attributes } = settings;
  const input = element(options ? 'select' : multiline ? 'textarea' : 'input');
  if (options) for (const [value, text] of options) {
    const option = element('option', text);
    option.value = value;
    input.append(option);
  }
  Object.assign(input, attributes);
  wrapper.append(input);
  form.append(wrapper);
  return input;
}

function formIn(parent) {
  const form = element('form', undefined, 'crm-privacy__form');
  parent.append(form);
  return form;
}

function cents(input, label) {
  const value = input.value.trim();
  const amount = Number(value);
  if (!/^-?\d+$/u.test(value) || !Number.isSafeInteger(amount)) throw new Error(`${label} must be entered as whole EUR cents.`);
  return amount;
}

function listInput(input, label, min, max) {
  if (!input.value.trim() && !min) return [];
  let values;
  try { values = JSON.parse(input.value); }
  catch { throw new Error(`${label} must be a valid JSON array.`); }
  if (!Array.isArray(values) || values.length < min || values.length > max) throw new Error(`${label} must contain ${min} to ${max} entries.`);
  return values;
}

export function reconciliationConfirmation(input) {
  const count = Array.isArray(input?.timingItems) ? input.timingItems.length : 0;
  if (!count) return null;
  return `Submit this reconciliation with ${count} timing adjustment${count === 1 ? '' : 's'}? Confirm that every adjustment is supported by the referenced reviewed document.`;
}

export function renderCrmLedgerControls({ root, ledger, operation, confirmImpl, setStatus, refresh, inspectProposal, downloadDocument, isCurrent = () => root.isConnected }) {
  const accounts = ledger.accounts ?? [];
  let revision = ledger.revision;
  let working = false;

  function submit(form, { name, label, input, confirmation, success, readOnly = false }) {
    const button = element('button', label, 'secondary');
    button.type = 'submit';
    form.append(button);
    let pending;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (working || !isCurrent()) return;
      try {
        const payload = input();
        const confirmationMessage = confirmation?.(payload);
        if (confirmationMessage && !confirmImpl(confirmationMessage)) return;
        const signature = JSON.stringify(payload);
        if (!readOnly && pending?.signature !== signature) pending = { signature, key: `estate-crm-ledger:${crypto.randomUUID()}` };
        working = true;
        button.disabled = true;
        const result = await operation(name, payload, pending?.key);
        pending = undefined;
        if (!isCurrent()) return;
        if (Number.isSafeInteger(result?.revision)) revision = result.revision;
        await success(result);
      } catch (error) {
        if (isCurrent()) setStatus(error.message);
      } finally {
        working = false;
        button.disabled = false;
      }
    });
    return button;
  }

  function staged(target, message) {
    return async result => {
      setStatus(message);
      await inspectProposal(result.proposalId, target);
    };
  }

  const setup = section(root, 'Supporting bank accounts', !ledger.active);
  setup.append(element('p', ledger.active ? 'Supporting accounting is active.' : 'Accounting can start from verified zero opening balances.'));
  if (accounts.length) {
    const list = element('ul');
    for (const account of accounts) {
      list.append(element('li', `${account.name} · ${account.money_kind} · opening balance ${currency.format(account.opening_balance_cents / 100)} · ID ${account.id}`));
    }
    setup.append(list);
  }

  if (!ledger.active) {
    const add = formIn(setup);
    const accountId = crypto.randomUUID();
    const name = field(add, 'Bank account name', { required: true, maxLength: 200 });
    const kind = field(add, 'Money held', { options: [['client', 'Client money'], ['office', 'Office money']] });
    const balance = field(add, 'Verified opening balance (EUR cents)', { required: true, inputMode: 'numeric', maxLength: 18 });
    submit(add, {
      name: 'ledger.bank_account.add', label: 'Add verified bank account',
      input: () => ({ expectedRevision: revision, id: accountId, name: name.value.trim(), moneyKind: kind.value, verifiedOpeningBalanceCents: cents(balance, 'Opening balance') }),
      confirmation: value => `Add ${value.name} as a ${value.moneyKind} bank account with a verified opening balance of ${currency.format(value.verifiedOpeningBalanceCents / 100)}?`,
      success: async () => { setStatus('Verified bank account added.'); await refresh(); },
    });
    if (accounts.length && accounts.every(account => Number(account.opening_balance_cents) === 0)) {
      const activate = formIn(setup);
      const review = element('div');
      submit(activate, {
        name: 'ledger.activate', label: 'Review accounting activation', input: () => ({ expectedRevision: revision }),
        success: staged(review, 'Review the bound accounting activation before confirming.'),
      });
      setup.append(review);
    }
    return;
  }

  const journals = section(root, 'Journal posting and reversals');
  const journal = formIn(journals);
  const date = field(journal, 'Journal date', { type: 'date', required: true });
  const description = field(journal, 'Description', { required: true, maxLength: 1_000 });
  const source = field(journal, 'Journal purpose', { options: journalSources });
  const sourceRef = field(journal, 'Source reference', { required: true, maxLength: 500 });
  journal.append(element('p', `Valid journal accounts are ${journalAccounts.join(', ')}. Enter amounts in EUR cents. Use bank account IDs from Supporting bank accounts and include a matter ID on client control lines.`));
  const lines = field(journal, 'Balanced journal lines (JSON array)', {
    multiline: true, required: true, rows: 5, maxLength: 40_000,
    placeholder: '[{"account":"bank_office","debitCents":100,"creditCents":0,"bankAccountId":"…"},{"account":"office_income","debitCents":0,"creditCents":100}]',
  });
  const evidence = field(journal, 'Supporting evidence (JSON array)', {
    multiline: true, required: true, rows: 3, maxLength: 100_000,
    placeholder: '[{"source":"statement","sourceRef":"…","digest":"…","verified":true}]',
  });
  const replacementFor = field(journal, 'Reversed journal ID, if replacing', { maxLength: 100 });
  const importId = field(journal, 'Statement import ID, if allocating', { maxLength: 100 });
  const rowId = field(journal, 'Statement row ID, if allocating', { maxLength: 100 });
  const journalReview = element('div');
  submit(journal, {
    name: 'ledger.journal.propose', label: 'Review journal posting',
    input: () => {
      if (Boolean(importId.value.trim()) !== Boolean(rowId.value.trim())) throw new Error('Provide both the statement import and row IDs.');
      return {
        expectedRevision: revision, date: date.value, description: description.value.trim(), source: source.value, sourceRef: sourceRef.value.trim(),
        lines: listInput(lines, 'Journal lines', 2, 100), evidence: listInput(evidence, 'Evidence', 1, 100), ruleVersion: 'office-manual-v1',
        ...(replacementFor.value.trim() ? { replacementFor: replacementFor.value.trim() } : {}),
        ...(importId.value.trim() ? { statementLink: { importId: importId.value.trim(), rowId: rowId.value.trim() } } : {}),
      };
    },
    success: staged(journalReview, 'Review the bound journal lines before confirming.'),
  });
  journals.append(journalReview);

  const reverse = formIn(journals);
  const journalId = field(reverse, 'Journal ID to reverse', { required: true, maxLength: 100 });
  const reason = field(reverse, 'Reason for reversal', { required: true, multiline: true, rows: 2, maxLength: 1_000 });
  const reversalReview = element('div');
  submit(reverse, {
    name: 'ledger.journal.reverse', label: 'Review journal reversal',
    input: () => ({ expectedRevision: revision, journalId: journalId.value.trim(), reason: reason.value.trim() }),
    success: staged(reversalReview, 'Review the bound reversal before confirming.'),
  });
  journals.append(reversalReview);

  const periods = section(root, 'Accounting period controls');
  periods.append(element('p', ledger.lockedThrough ? `Locked through ${ledger.lockedThrough}.` : 'No accounting period is locked.'));
  const lock = formIn(periods);
  const through = field(lock, 'Lock through', { type: 'date', required: true, min: ledger.lockedThrough ?? '' });
  submit(lock, {
    name: 'ledger.period.lock', label: 'Lock period', input: () => ({ expectedRevision: revision, through: through.value }),
    confirmation: value => `Lock accounting through ${value.through}?`,
    success: async () => { setStatus('Accounting period locked.'); await refresh(); },
  });
  if (ledger.lockedThrough) {
    const reopen = formIn(periods);
    const earlier = field(reopen, 'New lock date (leave blank to clear the lock)', { type: 'date', max: ledger.lockedThrough });
    const why = field(reopen, 'Reason for reopening', { required: true, multiline: true, rows: 2, maxLength: 1_000 });
    submit(reopen, {
      name: 'ledger.period.reopen', label: 'Reopen period',
      input: () => ({ expectedRevision: revision, through: earlier.value || null, reason: why.value.trim() }),
      confirmation: value => value.through ? `Reopen accounting after ${value.through}?` : 'Clear the accounting period lock?',
      success: async () => { setStatus('Accounting period reopened.'); await refresh(); },
    });
  }

  const reconciliations = section(root, 'Reconciliation and supporting exports');
  const create = formIn(reconciliations);
  const bank = field(create, 'Bank account', { options: accounts.map(account => [account.id, `${account.name} · ${account.money_kind}`]), required: true });
  const start = field(create, 'Period start', { type: 'date', required: true });
  const end = field(create, 'Period end', { type: 'date', required: true });
  const timingItems = field(create, 'Verified timing items (optional JSON array)', {
    multiline: true, rows: 3, maxLength: 100_000,
    placeholder: '[{"id":"…","description":"…","amountCents":100,"evidence":[{"documentId":"…","documentVersion":1,"source":"statement","sourceRef":"…","digest":"…","verified":true}]}]',
  });
  const existing = formIn(reconciliations);
  const reconciliationId = field(existing, 'Existing reconciliation ID', { required: true, maxLength: 100 });
  const receipt = element('div');
  reconciliations.append(receipt);

  function reconciliationSummary(result, id) {
    const details = element('div', undefined, 'crm-proposal__review');
    details.append(element('h4', result.complete ? 'Reconciliation complete' : 'Reconciliation incomplete'), element('p', `Reconciliation ID ${id}`));
    const balances = [
      ['Statement closing balance', result.statementClosingBalanceCents ?? result.statement_closing_cents],
      ['Cash book', result.cashBookBalanceCents ?? result.cash_book_cents],
      ['Client control', result.clientControlBalanceCents ?? result.client_control_cents],
      ['Timing items', result.timingItemsCents ?? result.timing_items_cents],
      ['Unexplained difference', result.unexplainedDifferenceCents ?? result.unexplained_difference_cents],
    ];
    const list = element('ul');
    for (const [label, amount] of balances) if (Number.isSafeInteger(amount)) list.append(element('li', `${label} · ${currency.format(amount / 100)}`));
    for (const blocker of result.blockers ?? []) list.append(element('li', blocker));
    details.append(list);
    const exportForm = formIn(details);
    const downloads = element('div', undefined, 'crm-privacy__form');
    submit(exportForm, {
      name: 'ledger.reconciliation.export', label: 'Prepare supporting CSV and PDF',
      input: () => ({ expectedRevision: revision, reconciliationId: id }),
      confirmation: () => 'Prepare supporting CSV and PDF files for this reconciliation?',
      success: result => {
        downloads.replaceChildren(
          element('p', `Supporting export batch ${result.batchId}`),
          downloadDocument(result.csvDocumentId, `reconciliation-${id}.csv`, 'Download supporting CSV'),
          downloadDocument(result.pdfDocumentId, `reconciliation-${id}.pdf`, 'Download reconciliation PDF'),
        );
        setStatus('Supporting reconciliation files are ready.');
      },
    });
    details.append(downloads);
    receipt.replaceChildren(details);
    setStatus('Reconciliation details are ready to review.');
  }

  submit(create, {
    name: 'ledger.reconciliation.create', label: 'Prepare reconciliation',
    input: () => ({ expectedRevision: revision, bankAccountId: bank.value, periodStart: start.value, periodEnd: end.value, timingItems: listInput(timingItems, 'Timing items', 0, 1_000) }),
    confirmation: reconciliationConfirmation,
    success: result => reconciliationSummary(result, result.reconciliationId),
  });
  submit(existing, {
    name: 'ledger.reconciliation.get', label: 'Open reconciliation', readOnly: true,
    input: () => ({ reconciliationId: reconciliationId.value.trim() }),
    success: result => reconciliationSummary(result, result.id),
  });
}
