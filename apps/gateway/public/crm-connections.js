const capabilityScopes = {
  google: { 'mail.read': ['gmail.readonly'], 'calendar.read': ['calendar.events.readonly', 'calendar.events'], 'calendar.write': ['calendar.events'] },
  microsoft: { 'mail.read': ['mail.read'], 'calendar.read': ['calendars.read', 'calendars.readwrite', 'calendars.read.shared', 'calendars.readwrite.shared'], 'calendar.write': ['calendars.readwrite', 'calendars.readwrite.shared'] },
};

export function parseConnectionIds(value) {
  return [...new Set(String(value ?? '').split(/[,\n]/u).map(item => item.trim()).filter(Boolean))];
}

export function grantCapabilities(grant) {
  const scopes = (grant?.scopes ?? []).map(scope => String(scope).toLowerCase());
  const provider = capabilityScopes[grant?.provider] ?? {};
  return Object.fromEntries(Object.entries(provider).map(([capability, suffixes]) => [capability,
    scopes.some(scope => suffixes.some(suffix => scope === suffix || scope.endsWith(`/${suffix}`)))]));
}

export function canManageCrmConnections(account) {
  const current = account?.organisations?.find(item => item.id === account.organisationId);
  return ['owner', 'admin'].includes(current?.role);
}

export function buildConnectionInput(grant, values) {
  const calendarIds = parseConnectionIds(values.calendarIds);
  const sharedCalendarIds = parseConnectionIds(values.sharedCalendarIds);
  if (sharedCalendarIds.some(id => !calendarIds.includes(id))) throw new Error('Every shared calendar must also appear in allowed calendar IDs.');
  const capabilities = ['mail.read', 'calendar.read', 'calendar.write'].filter(name => values[name]);
  if (!capabilities.length) throw new Error('Choose at least one CRM capability.');
  if (values['calendar.write'] && !values['calendar.read']) throw new Error('Calendar write access also requires calendar read access.');
  const supported = grantCapabilities(grant);
  if (capabilities.some(name => !supported[name])) throw new Error('The DSH provider grant does not include every selected capability. Reconnect it with the required consent.');
  if (values.labelOrFolderId && !values['mail.read']) throw new Error('Mailbox intake requires mail read consent.');
  if (calendarIds.length && !capabilities.some(name => name.startsWith('calendar.'))) throw new Error('Allowed calendars require calendar consent.');
  if (!grant.designatedOwnerId || !Number.isInteger(grant.generation) || grant.generation < 1) throw new Error('This provider grant is missing its owner or generation. Reconnect it in DSH.');
  return {
    connectionId: grant.id, provider: grant.provider, generation: grant.generation, designatedOwnerId: grant.designatedOwnerId,
    capabilities, ...(values.labelOrFolderId ? { mailbox: { labelOrFolderId: values.labelOrFolderId.trim() } } : {}), calendarIds, sharedCalendarIds,
  };
}

function element(tag, className, text) {
  const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node;
}
function field(labelText, input, help) {
  const label = element('label', 'crm-connection__field'); label.append(element('span', '', labelText), input); if (help) label.append(element('small', '', help)); return label;
}
function checkbox(name, text, checked, disabled) {
  const label = element('label', 'crm-connection__check'); const input = element('input'); input.type = 'checkbox'; input.name = name; input.checked = checked; input.disabled = disabled;
  label.append(input, element('span', '', text)); return { label, input };
}
function idempotency(action) { return `estate-crm-ui:${action}:${crypto.randomUUID()}`; }

export function createCrmConnectionsView({ account, operation, request, hasOperation, setStatus, confirmImpl }) {
  const root = element('div', 'crm-connections');
  if (!canManageCrmConnections(account)) {
    root.append(element('div', 'crm-panel__empty', 'Only an organisation owner or administrator can manage CRM provider access.')); return root;
  }

  function connectionCard(grant, configured) {
    const card = element('article', 'crm-connection'); const header = element('div', 'crm-connection__header'); const title = element('div');
    const owner = grant.ownerName ? `${grant.ownerName} (${grant.ownerRole})` : grant.ownerRole;
    title.append(element('h3', '', `${grant.provider === 'google' ? 'Google Workspace' : 'Microsoft 365'} · ${grant.email}`),
      element('p', '', `${owner} · ${configured ? `CRM status: ${configured.status}` : 'not designated for CRM'}`)); header.append(title);
    const scopes = grantCapabilities(grant); const form = element('form', 'crm-connection__form'); const capabilities = element('fieldset', 'crm-connection__capabilities');
    capabilities.append(element('legend', '', 'Provider consent used by CRM'));
    const mailboxOwnerAllowed = ['owner', 'admin'].includes(grant.ownerRole);
    const mail = checkbox('mail.read', 'Read selected mailbox messages', mailboxOwnerAllowed && configured?.capabilities?.includes('mail.read'), !scopes['mail.read'] || !mailboxOwnerAllowed);
    const calendarRead = checkbox('calendar.read', 'Read allowed calendars', configured?.capabilities?.includes('calendar.read'), !scopes['calendar.read']);
    const providerName = grant.provider === 'google' ? 'Google Calendar' : 'Microsoft Calendar';
    const calendarWrite = checkbox('calendar.write', `${providerName} write consent (also uses calendar read)`, configured?.capabilities?.includes('calendar.write'), !scopes['calendar.write']);
    calendarWrite.input.addEventListener('change', () => { if (calendarWrite.input.checked) calendarRead.input.checked = true; });
    capabilities.append(mail.label, calendarRead.label, calendarWrite.label);
    const folder = element('input'); folder.name = 'labelOrFolderId'; folder.maxLength = 500; folder.value = configured?.mailbox?.labelOrFolderId ?? '';
    folder.placeholder = grant.provider === 'google' ? 'Gmail label ID' : 'Outlook folder ID';
    folder.disabled = !mailboxOwnerAllowed;
    const calendars = element('textarea'); calendars.name = 'calendarIds'; calendars.rows = 3; calendars.value = (configured?.calendarIds ?? []).join('\n');
    const shared = element('textarea'); shared.name = 'sharedCalendarIds'; shared.rows = 3; shared.value = (configured?.sharedCalendarIds ?? []).join('\n');
    const acknowledgement = checkbox('shared-records', 'I understand selected messages become shared agency CRM records.', false, false);
    acknowledgement.label.classList.add('crm-connection__acknowledgement');
    const submit = element('button', '', configured ? 'Update CRM designation' : 'Designate for CRM'); submit.type = 'submit';
    const actions = element('div', 'actions crm-connection__actions'); actions.append(submit);
    if (configured && configured.configuredStatus !== 'disconnected') {
      const disconnect = element('button', 'secondary danger-link', 'Disconnect from CRM'); disconnect.type = 'button';
      disconnect.addEventListener('click', async () => {
        if (!confirmImpl('Disconnect this provider grant from CRM? Mailbox polling and CRM calendar access will stop.')) return;
        disconnect.disabled = true;
        try { await operation('integration.connection.disconnect', { connectionId: grant.id, generation: grant.generation }, idempotency('disconnect')); setStatus('CRM provider access disconnected.'); await load(); }
        catch (error) { setStatus(error.message); disconnect.disabled = false; }
      }); actions.append(disconnect);
    }
    form.append(capabilities,
      field('Mailbox label or folder ID', folder, mailboxOwnerAllowed ? 'Only messages in this label or folder are selected for CRM intake.' : 'Agency mailbox intake must use a grant owned by an owner or administrator.'), acknowledgement.label,
      field('Allowed calendar IDs', calendars, 'One exact provider calendar ID per line.'),
      field('Explicitly shared calendar IDs', shared, 'These must also be allowed. Authorised agency staff may use them.'), actions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      try {
        const values = { 'mail.read': mail.input.checked, 'calendar.read': calendarRead.input.checked, 'calendar.write': calendarWrite.input.checked,
          labelOrFolderId: folder.value.trim(), calendarIds: calendars.value, sharedCalendarIds: shared.value };
        if (values.labelOrFolderId && !acknowledgement.input.checked) throw new Error('Confirm that selected messages become shared agency CRM records.');
        const input = buildConnectionInput(grant, values);
        if (!confirmImpl('Submit this provider grant and exact mailbox/calendar designation to CRM?')) return;
        submit.disabled = true; submit.textContent = 'Saving…';
        await operation('integration.connection.configure', input, idempotency('configure')); setStatus('CRM provider designation saved.'); await load();
      } catch (error) { setStatus(error.message); submit.disabled = false; submit.textContent = configured ? 'Update CRM designation' : 'Designate for CRM'; }
    }); card.append(header, form);
    if (configured?.mailbox && configured.configuredStatus !== 'disconnected') {
      const backfill = element('form', 'crm-connection__backfill'); const from = element('input'); from.type = 'datetime-local'; from.required = true;
      const run = element('button', 'secondary', 'Request historical backfill'); run.type = 'submit';
      backfill.append(field('Import messages from', from, 'Must precede mailbox activation. Existing receipts remain deduplicated.'), run);
      backfill.addEventListener('submit', async event => {
        event.preventDefault(); const instant = new Date(from.value);
        if (!Number.isFinite(instant.valueOf())) return setStatus('Choose a valid historical start date and time.');
        if (!confirmImpl('Queue historical mailbox import? Selected messages can create shared agency records and review items.')) return;
        run.disabled = true;
        try { await operation('integration.mail.backfill', { connectionId: grant.id, from: instant.toISOString() }, idempotency('backfill')); setStatus('Historical mailbox backfill queued.'); await load(); }
        catch (error) { setStatus(error.message); run.disabled = false; }
      }); card.append(backfill);
    }
    return card;
  }

  function unavailableCard(configured) {
    const card = element('article', 'crm-connection');
    card.append(element('h3', '', `${configured.provider === 'google' ? 'Google Workspace' : 'Microsoft 365'} · unavailable DSH grant`),
      element('p', 'crm-panel__warning', 'This CRM designation no longer has a connected DSH grant. Disconnect it from CRM before reconnecting or replacing the provider account.'));
    const disconnect = element('button', 'secondary danger-link', 'Disconnect from CRM'); disconnect.type = 'button';
    disconnect.addEventListener('click', async () => {
      if (!confirmImpl('Disconnect this unavailable provider grant from CRM?')) return;
      disconnect.disabled = true;
      try { await operation('integration.connection.disconnect', { connectionId: configured.id, generation: configured.generation }, idempotency('disconnect')); setStatus('CRM provider access disconnected.'); await load(); }
      catch (error) { setStatus(error.message); disconnect.disabled = false; }
    });
    card.append(disconnect); return card;
  }

  async function load() {
    root.replaceChildren(element('p', 'crm-panel__status', 'Loading provider grants…'));
    if (!['integration.connection.configure', 'integration.connection.disconnect', 'integration.connection.status', 'integration.mail.backfill'].every(hasOperation)) {
      root.replaceChildren(element('div', 'crm-panel__empty', 'Connection administration is not available in the current CRM contract.')); return;
    }
    const [dsh, crm] = await Promise.all([request('/api/crm/provider-connections'), operation('integration.connection.status', {})]);
    const grants = (dsh.connections ?? []).filter(item => item.status === 'connected' && ['google', 'microsoft'].includes(item.provider));
    const configured = new Map((crm?.connections ?? []).map(item => [item.id, item]));
    if (!grants.length && ![...configured.values()].some(item => item.configuredStatus !== 'disconnected')) {
      const empty = element('div', 'crm-panel__empty'); empty.append(element('p', '', 'Connect Google Workspace or Microsoft 365 in DSH Settings before designating it for CRM.'), element('a', '', 'Open DSH Settings'));
      empty.querySelector('a').href = '#settings'; root.replaceChildren(empty); return;
    }
    const intro = element('div', 'crm-connection__notice', 'Only the exact mailbox and calendars submitted below are used by CRM. OAuth consent remains managed by DSH.');
    const grantIds = new Set(grants.map(grant => grant.id));
    const unavailable = [...configured.values()].filter(item => item.configuredStatus !== 'disconnected' && !grantIds.has(item.id));
    root.replaceChildren(intro, ...grants.map(grant => connectionCard(grant, configured.get(grant.id))), ...unavailable.map(unavailableCard));
  }
  root.reload = load; return root;
}
