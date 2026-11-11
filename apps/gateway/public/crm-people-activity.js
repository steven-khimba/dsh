function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const activityLabels = {
  saved_note: 'Shared note',
  call: 'Call',
  enquiry_event: 'Enquiry',
  viewing_event: 'Viewing',
  offer_event: 'Offer',
  task_event: 'Task',
  record_change: 'Record change',
};

function activityDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/**
 * Mounts shared CRM notes and activity for a person, organisation or group.
 * `operation` has the same signature as the People page operation helper.
 */
export function createPeopleActivityPanel({ operation, current = () => true, onStatus = () => {} }) {
  let generation = 0;

  function reset() { generation += 1; }

  function mount(target, record) {
    const version = ++generation;
    const active = () => generation === version && target.isConnected && current();
    const section = element('section', 'panel crm-people-activity');
    section.append(element('h2', '', 'Shared notes and activity'));
    section.append(element('p', 'crm-relationship__introduction',
      'This timeline is shared with everyone in your agency who can access this People record. Do not paste private chat content unless it is appropriate for the shared CRM record.'));
    const feedback = element('p', 'crm-relationship__feedback');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    const timeline = element('div', 'crm-people-activity__timeline');
    section.append(feedback, timeline);
    target.append(section);

    let pending;
    if (record.archivedAt) {
      timeline.append(element('p', 'crm-properties__empty', 'Shared activity is unavailable for an archived People record.'));
      return section;
    } else {
      const form = element('form', 'crm-people-activity__form');
      const label = element('label', 'crm-people__field', 'Add a note to the shared record');
      const text = element('textarea');
      text.rows = 3;
      text.maxLength = 2000;
      text.required = true;
      text.placeholder = 'Write a factual note for colleagues who use this shared record…';
      label.append(text);
      const actions = element('div', 'actions');
      const save = element('button', 'primary-action', 'Save to shared record');
      save.type = 'submit';
      actions.append(save);
      form.append(label, actions);
      section.insertBefore(form, feedback);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const note = text.value.trim();
        if (!note || !active() || save.disabled) return;
        if (pending?.note !== note) pending = { note, key: `party-note:${globalThis.crypto.randomUUID()}` };
        save.disabled = text.disabled = true;
        feedback.classList.remove('crm-relationships__error');
        feedback.textContent = 'Saving to the shared record…';
        try {
          await operation('party.note.create', {
            targetKind: record.kind,
            targetId: record.id,
            targetRevision: record.revision,
            text: note,
          }, pending.key);
          if (!active()) return;
          text.value = '';
          pending = undefined;
          feedback.textContent = 'Shared note saved.';
          onStatus('Shared note saved.');
          await load(true);
        } catch (error) {
          if (!active()) return;
          feedback.classList.add('crm-relationships__error');
          feedback.textContent = error.code === 'conflict'
            ? 'This record changed. Reopen it before saving the note.'
            : `${error.message} You can retry this exact note.`;
        } finally {
          if (active()) save.disabled = text.disabled = false;
        }
      });
    }

    let request = 0;
    async function load(replace = false, after = null) {
      const requestVersion = ++request;
      if (replace || !after) timeline.replaceChildren(element('p', '', 'Loading shared activity…'));
      try {
        const result = await operation('party.activity.list', {
          targetKind: record.kind,
          targetId: record.id,
          targetRevision: record.revision,
          ...(after ? { after } : {}),
          limit: 25,
        });
        if (!active() || requestVersion !== request) return;
        if (!after) timeline.replaceChildren();
        timeline.querySelector('.crm-people-activity__more')?.remove();
        if (!result.activities.length && !after) {
          timeline.append(element('p', 'crm-properties__empty', 'No shared notes or activity yet.'));
        } else {
          const list = element('ol', 'crm-people-activity__list');
          for (const activity of result.activities) {
            const item = element('li', 'crm-people-activity__item');
            const heading = element('div', 'crm-people-activity__heading');
            heading.append(element('strong', '', activityLabels[activity.type] ?? 'Activity'));
            const date = activityDate(activity.createdAt);
            if (date) heading.append(element('time', '', date));
            item.append(heading, element('p', '', activity.summary));
            if (activity.createdBy) item.append(element('small', '', `Recorded by ${activity.createdBy}`));
            list.append(item);
          }
          timeline.append(list);
        }
        if (result.next) {
          const more = element('button', 'secondary crm-people-activity__more', 'Load earlier activity');
          more.type = 'button';
          more.addEventListener('click', () => { more.disabled = true; void load(false, result.next); });
          timeline.append(more);
        }
      } catch (error) {
        if (!active() || requestVersion !== request) return;
        timeline.replaceChildren(element('p', 'crm-relationships__error', error.code === 'conflict'
          ? 'This record changed. Reopen it to load current activity.' : error.message));
      }
    }

    void load();
    return section;
  }

  return { mount, reset };
}
