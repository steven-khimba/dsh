function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function preferredValue(items = []) {
  return (items.find(item => item.preferred) ?? items[0])?.value;
}

function personSecondary(record) {
  const data = record.data ?? {};
  return [preferredValue(data.emails), preferredValue(data.telephones), data.addresses?.[0]?.townOrCity]
    .filter(Boolean).join(' · ');
}

function appendFact(list, title, value) {
  if (!value) return;
  list.append(element('dt', '', title), element('dd', '', value));
}

function affectedCount(preview) {
  return ['affectedRecords', 'affectedDocuments', 'affectedComplianceRecords', 'affectedLedgerMatters', 'affectedIntegrationReviews']
    .reduce((total, name) => total + (Array.isArray(preview[name]) ? preview[name].length : 0), 0);
}

function expiryText(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return null;
  return `Preview expires ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)}.`;
}

/**
 * Mounts the explicit person-merge workflow for one unarchived survivor.
 * `operation` has the same signature as the People page operation helper.
 */
export function createPeopleMergeEditor({ operation, current = () => true, onStatus = () => {}, onMerged = () => {} }) {
  let generation = 0;

  async function mount(target, survivor) {
    const version = ++generation;
    const active = () => generation === version && target.isConnected && current();
    const section = element('details', 'panel crm-people__advanced crm-people-merge');
    const summary = element('summary', '', 'Merge a duplicate person');
    const body = element('div', 'crm-people__group');
    section.append(summary, body);
    target.append(section);

    const showSearch = () => {
      if (!active()) return;
      const explanation = element('p', '', `Keep ${survivor.data.displayName} and find the duplicate record to archive.`);
      const warning = element('p', 'crm-relationship__introduction',
        'Names alone are not evidence of a duplicate. Compare contact details before preparing the merge preview.');
      const form = element('form', 'crm-properties__search');
      form.setAttribute('role', 'search');
      const label = element('label', '', 'Search for the duplicate person');
      const input = element('input');
      input.type = 'search'; input.maxLength = 320; input.required = true;
      input.placeholder = 'Name, email, telephone or address';
      label.append(input);
      const search = element('button', 'secondary', 'Search'); search.type = 'submit';
      const results = element('div', 'crm-relationship__search-results');
      form.append(label, search);
      body.replaceChildren(explanation, warning, form, results);

      let request = 0;
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const query = input.value.trim();
        if (!query) return;
        const requestVersion = ++request;
        search.disabled = input.disabled = true;
        results.replaceChildren(element('p', '', 'Searching…'));
        try {
          const response = await operation('person.search', { query, limit: 20 });
          if (!active() || requestVersion !== request) return;
          const people = (Array.isArray(response) ? response : []).filter(person => person.id !== survivor.id && !person.archivedAt);
          if (!people.length) {
            results.replaceChildren(element('p', 'crm-relationships__empty', 'No other people match this search.'));
            return;
          }
          const list = element('ul', 'crm-relationship__candidate-list');
          for (const duplicate of people) {
            const item = element('li');
            const choose = element('button', 'crm-relationship__candidate'); choose.type = 'button';
            choose.append(element('strong', '', duplicate.data.displayName));
            const secondary = personSecondary(duplicate);
            if (secondary) choose.append(element('span', '', secondary));
            choose.addEventListener('click', () => void preparePreview(duplicate));
            item.append(choose); list.append(item);
          }
          results.replaceChildren(list);
        } catch (error) {
          if (active() && requestVersion === request) results.replaceChildren(element('p', 'crm-relationships__error', error.message));
        } finally {
          if (active() && requestVersion === request) search.disabled = input.disabled = false;
        }
      });
    };

    const preparePreview = async duplicate => {
      if (!active()) return;
      const signature = `${survivor.id}:${survivor.revision}:${duplicate.id}:${duplicate.revision}`;
      const proposeKey = `person-merge-preview:${globalThis.crypto.randomUUID()}`;
      body.replaceChildren(element('p', '', 'Preparing an exact merge preview…'));
      try {
        const proposal = await operation('person.merge.propose', {
          survivorId: survivor.id, mergedId: duplicate.id,
          survivorRevision: survivor.revision, mergedRevision: duplicate.revision,
        }, proposeKey);
        if (!active()) return;
        showPreview(duplicate, proposal, signature);
      } catch (error) {
        if (!active()) return;
        body.replaceChildren(element('p', 'crm-relationships__error', error.message));
        const retry = element('button', 'secondary', 'Back to search'); retry.type = 'button'; retry.addEventListener('click', showSearch);
        body.append(retry);
      }
    };

    const showPreview = (duplicate, proposal, signature) => {
      const preview = proposal?.preview;
      if (!preview || !proposal.proposalId) {
        body.replaceChildren(element('p', 'crm-relationships__error', 'The CRM returned an incomplete merge preview.'));
        return;
      }
      const heading = element('h3', '', 'Review the merge');
      const direction = element('p', '', `${preview.survivor.displayName} will remain. ${preview.merged.displayName} will be archived.`);
      const result = element('dl');
      appendFact(result, 'Resulting name', preview.result?.displayName);
      appendFact(result, 'Preferred email', preferredValue(preview.result?.emails));
      appendFact(result, 'Preferred telephone', preferredValue(preview.result?.telephones));
      appendFact(result, 'Aliases', preview.result?.aliases?.join(', '));
      const linked = affectedCount(preview);
      appendFact(result, 'Linked items moved', String(linked));
      const consequence = element('p', 'crm-relationship__introduction',
        'Contact details and communication records are combined. Linked records and documents move to the surviving person. This action cannot be undone here.');
      const expiry = expiryText(proposal.expiresAt);
      const approval = element('label', 'crm-people__check');
      const checkbox = element('input'); checkbox.type = 'checkbox';
      approval.append(checkbox, document.createTextNode(`I have checked both records and approve archiving ${preview.merged.displayName}.`));
      const feedback = element('p', 'crm-relationship__feedback'); feedback.setAttribute('role', 'status');
      const actions = element('div', 'actions');
      const cancel = element('button', 'secondary', 'Cancel'); cancel.type = 'button'; cancel.addEventListener('click', showSearch);
      const confirm = element('button', 'danger', 'Merge people'); confirm.type = 'button'; confirm.disabled = true;
      checkbox.addEventListener('change', () => { confirm.disabled = !checkbox.checked; });
      actions.append(cancel, confirm);
      body.replaceChildren(heading, direction, result, consequence);
      if (expiry) body.append(element('p', 'crm-relationship__meta', expiry));
      body.append(approval, feedback, actions);

      const confirmKey = `person-merge-confirm:${globalThis.crypto.randomUUID()}`;
      confirm.addEventListener('click', async () => {
        if (!checkbox.checked || !active()) return;
        confirm.disabled = cancel.disabled = checkbox.disabled = true;
        feedback.classList.remove('crm-relationships__error'); feedback.textContent = 'Merging people…';
        try {
          const merged = await operation('person.merge.confirm', { proposalId: proposal.proposalId }, confirmKey);
          if (!active()) return;
          onStatus('People merged.');
          await onMerged(merged.survivor, { archived: merged.archived, mergeId: merged.mergeId, signature });
        } catch (error) {
          if (!active()) return;
          feedback.classList.add('crm-relationships__error');
          const stale = error.code === 'conflict';
          feedback.textContent = stale
            ? 'The preview is no longer current. Prepare a new preview before merging.'
            : `${error.message} You can retry this exact approval.`;
          checkbox.disabled = false; cancel.disabled = false;
          if (stale) {
            confirm.disabled = true; checkbox.checked = false;
            const refresh = element('button', 'secondary', 'Prepare a new preview'); refresh.type = 'button';
            refresh.addEventListener('click', () => void preparePreview(duplicate));
            actions.replaceChildren(cancel, refresh);
          } else confirm.disabled = !checkbox.checked;
        }
      });
    };

    section.addEventListener('toggle', () => { if (section.open && body.childElementCount === 0) showSearch(); });
    return section;
  }

  return { mount, reset: () => { generation += 1; } };
}
