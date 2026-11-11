import { createDraftController } from './private-drafts.js';

const draftMessages = {
  editing: 'Saving private draft…',
  local: 'Saved on this device — waiting to sync',
  saved: 'Private draft saved',
  unavailable: 'Draft recovery is unavailable. Keep this page open until your changes are saved.',
  conflict: 'Review the draft conflict before saving.',
};

const controls = form => [...form.querySelectorAll('input[name]:not([type="file"]):not([type="hidden"]), textarea[name], select[name]')];
const field = control => control.dataset.estateDraftKey || control.name;
const value = control => control.type === 'checkbox' ? control.checked : control.value;
const fieldValues = form => Object.fromEntries(controls(form).map(control => [field(control), value(control)]));
const editedValues = (form, baseline) => Object.fromEntries(Object.entries(fieldValues(form)).filter(([name, item]) => item !== baseline[name]));
const applyValues = (form, data) => {
  for (const control of controls(form)) {
    const name = field(control);
    if (!Object.hasOwn(data, name)) continue;
    if (control.type === 'checkbox') control.checked = data[name] === true;
    else if (typeof data[name] === 'string') control.value = data[name];
  }
};

function conflictPanel(form, mine, comparison, comparisonLabel, onChoose) {
  const panel = document.createElement('section');
  panel.className = 'estate-draft-conflict';
  const title = document.createElement('h3');
  title.textContent = comparisonLabel === 'Other device' ? 'This draft was edited on another device' : 'The shared record has changed';
  const list = document.createElement('ul');
  for (const control of controls(form)) {
    const name = field(control);
    if (!Object.hasOwn(mine, name) || mine[name] === comparison[name]) continue;
    const row = document.createElement('li');
    const label = control.labels?.[0]?.textContent?.trim() || control.getAttribute('aria-label') || name;
    const display = item => name === 'layout' ? (item ? 'Photo and source edits' : 'No photo or source edits') : item === true ? 'Yes' : item === false ? 'No' : item || 'Blank';
    row.textContent = `${label}. Your draft: ${display(mine[name])}. ${comparisonLabel}: ${display(comparison[name])}.`;
    list.append(row);
  }
  panel.append(title, list);
  for (const [label, data] of [['Keep my draft', mine], [`Use ${comparisonLabel.toLowerCase()} values`, comparison]]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = label;
    button.addEventListener('click', () => onChoose(data));
    panel.append(button);
  }
  return panel;
}

export function createEstateFormDrafts({ request, getIdentity, descriptor, onRestore = () => {} }) {
  const editors = new Map();

  function showConflict(editor) {
    const { form, snapshot, remote, revision, conflict, sharedValues } = editor;
    if (!form || !snapshot || !conflict) return;
    form.querySelector('.estate-draft-conflict')?.remove();
    const mine = snapshot.data;
    const theirs = remote ? { ...sharedValues, ...remote.data } : sharedValues;
    const label = remote ? 'Other device' : 'Shared record';
    const panel = conflictPanel(form, mine, theirs, label, chosen => {
      editor.conflict = false;
      editor.remote = null;
      const edits = Object.fromEntries(Object.entries(chosen).filter(([name, item]) => item !== sharedValues[name]));
      if (conflict === 'remote') editor.controller.resolveConflict(remote, edits, remote?.baseRevision ?? revision);
      else editor.controller.change(edits, revision);
      if (conflict === 'remote' && remote && remote.baseRevision !== revision) {
        editor.snapshot = { data: edits, baseRevision: remote.baseRevision };
        editor.conflict = 'shared';
        showConflict(editor);
        return;
      }
      editor.snapshot = { data: edits, baseRevision: revision };
      const restored = { ...sharedValues, ...chosen };
      applyValues(form, restored);
      onRestore(form.id, restored);
      panel.remove();
    });
    form.prepend(panel);
  }

  function reconcile(editor, snapshot) {
    if (!snapshot || !editor.form) return;
    editor.snapshot = snapshot;
    const discard = editor.form.querySelector('[data-estate-discard-draft]');
    if (discard) discard.hidden = false;
    if (editor.conflict) showConflict(editor);
    else if (snapshot.baseRevision !== editor.revision) {
      editor.conflict = 'shared';
      showConflict(editor);
    } else {
      applyValues(editor.form, snapshot.data);
      onRestore(editor.form.id, snapshot.data);
    }
  }

  function remove(key, editor) {
    editors.delete(key);
    editor.form = null;
    void editor.controller.flush().finally(() => editor.controller.dispose());
  }

  function bind(root) {
    const identity = getIdentity();
    if (!identity?.userId || !identity?.organisationId) return;
    const attached = new Set();
    for (const form of root.querySelectorAll('form[id]')) {
      const context = descriptor(form.id);
      if (!context) continue;
      const key = `${identity.organisationId}:${identity.userId}:${context.id}`;
      attached.add(key);
      let editor = editors.get(key);
      if (editor?.form === form) continue;
      if (!editor) {
        editor = { form, revision: context.baseRevision, state: '', sharedValues: fieldValues(form), snapshot: null };
        const record = editor;
        editor.controller = createDraftController({ request, identity, ...context, onStatus(update) {
          record.state = update.state;
          const element = record.form?.querySelector('.estate-draft-status');
          if (element) element.textContent = draftMessages[update.state] || '';
          if (update.state === 'conflict') {
            record.conflict = 'remote';
            record.remote = update.current;
            showConflict(record);
          }
        } });
        editors.set(key, editor);
        void editor.controller.restore().then(snapshot => reconcile(record, snapshot));
      } else {
        const changedRevision = editor.revision !== context.baseRevision;
        editor.form = form;
        editor.revision = context.baseRevision;
        if (changedRevision) editor.sharedValues = fieldValues(form);
        reconcile(editor, editor.snapshot);
      }
      const current = editor;
      const status = document.createElement('p');
      status.className = 'estate-draft-status';
      status.setAttribute('role', 'status');
      status.textContent = draftMessages[editor.state] || '';
      form.append(status);
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.className = 'text-button';
      discard.textContent = 'Discard private edits';
      discard.hidden = !editor.snapshot;
      discard.dataset.estateDiscardDraft = '';
      discard.addEventListener('click', () => {
        void current.controller.discard().then(() => {
          if (current.conflict || current.form !== form) return;
          current.snapshot = null;
          applyValues(form, current.sharedValues);
          onRestore(form.id, current.sharedValues);
          discard.hidden = true;
        });
      });
      form.append(discard);
      const changed = () => {
        if (current.conflict) return;
        const data = editedValues(form, current.sharedValues);
        current.snapshot = { data, baseRevision: current.revision };
        discard.hidden = false;
        current.controller.change(data, current.revision);
      };
      form.addEventListener('input', changed);
      form.addEventListener('change', changed);
    }
    for (const [key, editor] of editors) if (!attached.has(key)) remove(key, editor);
  }

  async function submission(form) {
    const editor = [...editors.values()].find(item => item.form === form);
    if (!editor) return null;
    if (editor.conflict) throw new Error('Review the private draft conflict before saving.');
    const draft = await editor.controller.flush();
    if (editor.conflict) throw new Error('Review the private draft conflict before saving.');
    return { draft, async committed() {
      if (JSON.stringify(editedValues(form, editor.sharedValues)) === JSON.stringify(draft?.data)) editor.snapshot = null;
      await editor.controller.committed(draft);
    } };
  }

  function reset() {
    for (const [key, editor] of editors) remove(key, editor);
  }

  function hasChanges(form) {
    const editor = [...editors.values()].find(item => item.form === form);
    return Boolean(editor?.conflict || (editor && Object.keys(editedValues(form, editor.sharedValues)).length));
  }

  return { bind, submission, reset, hasChanges };
}
