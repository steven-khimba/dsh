import { setGhostIcon } from './ghost-icons.js';

const actions = {
  export: 'Export personal data',
  anonymise: 'Anonymise record',
  delete: 'Delete record',
};

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick) {
  const node = element('button', text);
  node.type = 'button';
  node.className = 'secondary';
  node.addEventListener('click', onClick);
  return node;
}

function downloadExport({ document: file, contentBase64 }) {
  const bytes = Uint8Array.from(atob(contentBase64), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.contentType }));
  const link = element('a');
  link.href = url;
  link.download = file.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function mountPeoplePrivacy(target, { record, operation, current, onRedacted }) {
  const active = () => current() && target.isConnected;
  const panel = element('details');
  panel.className = 'panel crm-people__privacy';
  panel.append(element('summary', 'Privacy operations'));
  const form = element('form');
  form.className = 'crm-people__grid';
  const actionLabel = element('label', 'Operation');
  const reasonLabel = element('label', 'Reason for the audit record');
  actionLabel.className = reasonLabel.className = 'crm-people__field';
  const action = element('select');
  for (const [value, label] of Object.entries(actions)) {
    const option = element('option', label);
    option.value = value;
    action.append(option);
  }
  const reason = element('input');
  reason.required = true;
  reason.maxLength = 500;
  actionLabel.append(action);
  reasonLabel.append(reason);
  const stage = element('button', 'Review privacy operation');
  stage.className = 'secondary';
  stage.type = 'submit';
  const review = element('div');
  const status = element('p');
  status.setAttribute('role', 'status');
  form.append(actionLabel, reasonLabel, stage);
  panel.append(form, review, status);
  target.replaceChildren(panel);

  let staged;
  function showReceipt(receipt, operationName) {
    if (!active()) return;
    status.textContent = '';
    const state = receipt.status.replaceAll('_', ' ');
    review.replaceChildren(element('p', `Privacy operation ${state}.`));
    for (const restriction of receipt.restrictions ?? []) review.append(element('p', restriction.reason));
    for (const file of receipt.result?.exportDocuments ?? []) {
      const download = button(`Download ${file.filename}`, async () => {
        download.disabled = true;
        try {
          const result = await operation('document.content', { documentId: file.id });
          if (active()) downloadExport(result);
        } catch (error) { if (active()) status.textContent = error.message; }
        finally { download.disabled = false; }
      });
      review.append(download);
    }
    if (receipt.status.startsWith('pending_')) {
      const refresh = button('Check operation status', async () => {
        refresh.disabled = true;
        try {
          showReceipt(await operation('privacy_operation.status', { operationId: receipt.operationId }), operationName);
        } catch (error) { if (active()) status.textContent = error.message; }
        finally { refresh.disabled = false; }
      });
      setGhostIcon(refresh, 'refresh', 'Check privacy-operation status');
      review.append(refresh);
    }
    if (operationName !== 'export' && ['pending_purge', 'completed'].includes(receipt.status)) {
      form.remove();
      onRedacted();
    }
  }

  form.addEventListener('input', () => { review.replaceChildren(); status.textContent = ''; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = { operation: action.value, subjectKind: record.kind, subjectId: record.id, reason: reason.value.trim() };
    if (!input.reason || !active()) return;
    stage.disabled = true;
    review.replaceChildren();
    status.textContent = 'Preparing review…';
    const signature = JSON.stringify(input);
    if (staged?.signature !== signature) staged = { signature, key: crypto.randomUUID() };
    try {
      const proposal = await operation('privacy_operation.propose', input, staged.key);
      if (!active() || action.value !== input.operation || reason.value.trim() !== input.reason) return;
      staged = undefined;
      status.textContent = '';
      const title = actions[input.operation];
      const confirmKey = crypto.randomUUID();
      const confirm = button(`Confirm ${title.toLowerCase()}`, async () => {
        confirm.disabled = true;
        cancel.disabled = true;
        action.disabled = reason.disabled = stage.disabled = true;
        status.textContent = 'Applying privacy operation…';
        try {
          showReceipt(await operation('privacy_operation.confirm', { proposalId: proposal.proposalId }, confirmKey), input.operation);
        } catch (error) {
          if (active()) status.textContent = error.message;
          confirm.disabled = cancel.disabled = false;
        } finally {
          action.disabled = reason.disabled = stage.disabled = false;
        }
      });
      const cancel = button('Cancel', () => review.replaceChildren());
      review.replaceChildren(element('h3', title), element('p', input.reason), confirm, cancel);
      confirm.focus();
    } catch (error) { if (active()) status.textContent = error.message; }
    finally { stage.disabled = false; }
  });
}
