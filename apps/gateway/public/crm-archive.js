/** Build an archive action from CRM's eligibility for the open revision. */
export function archiveControl({ kind, record, blockedReason, operation, confirmDialog, current, report, onArchived, ready = () => true }) {
  if (blockedReason === undefined || record.archivedAt || !confirmDialog) return null;
  const control = document.createElement('div');
  control.className = 'crm-archive-control';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.textContent = `Archive ${kind}`;
  control.append(button);
  if (blockedReason) {
    button.disabled = true;
    const explanation = document.createElement('p');
    explanation.id = `archive-${kind}-reason`;
    explanation.className = 'small';
    explanation.textContent = blockedReason;
    button.setAttribute('aria-describedby', explanation.id);
    control.append(explanation);
    return control;
  }

  let pending;
  button.addEventListener('click', async () => {
    const isCurrent = () => control.isConnected && current();
    if (!isCurrent() || !ready()) return;
    const revision = record.revision;
    button.disabled = true;
    try {
      if (!await confirmDialog(`<h2>Archive this ${kind}?</h2><p>The record moves to the archive and its history stays in CRM.</p>`, button.textContent)) return;
      if (!isCurrent() || !ready()) return;
      if (record.revision !== revision) throw new Error('The record changed. Review the latest details before archiving.');
      if (pending?.revision !== revision) pending = { revision, key: crypto.randomUUID() };
      const archived = await operation(`${kind}.archive`, { id: record.id, expectedRevision: revision }, pending.key);
      if (current()) onArchived(archived);
    } catch (error) {
      if (isCurrent()) report(error.message, true);
    } finally {
      if (isCurrent()) button.disabled = false;
    }
  });
  return control;
}
