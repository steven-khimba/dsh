import { setGhostIcon } from './ghost-icons.js';
const DESCRIPTION_HEADINGS = new Set([
  'guide price', 'type of transaction', 'accommodation', 'description', 'location',
  'ground floor', 'first floor', 'second floor', 'upstairs (first floor)',
  'garden', 'additional information', 'items included in sale', 'services', 'ber',
  'viewing', 'contact information', 'directions', 'zoning', 'yard & equine facilities',
]);
const TERM_HEADINGS = new Set(['guide price', 'type of transaction']);
const comparableCopy = text => text.trim().replace(/\r\n?/gu, '\n');
export const saleMethods = {
  private_treaty: 'Private treaty', auction_external: 'Auction', tender_external: 'Tender', not_applicable: 'Not applicable',
};

export function splitListingCopy(description) {
  const parts = [];
  let part = { heading: '', key: '', header: '', body: '', term: false };
  const push = item => {
    if (item.header || item.body) parts.push({ ...item, id: 'section-' + (parts.length + 1) });
  };
  for (const raw of (description ?? '').match(/[^\r\n]*(?:\r\n|\n|\r|$)/gu) ?? []) {
    if (!raw) continue;
    const line = raw.trim();
    const customHeading = /^##\s+(.{1,120})$/u.exec(line)?.[1];
    const heading = customHeading ?? line.replace(/:\s*$/u, '');
    const key = heading.toLowerCase();
    if (customHeading || DESCRIPTION_HEADINGS.has(key)) {
      if (key === part.key && !customHeading) {
        // Keep repeated source headings in the original text without creating empty sections.
        part.body += raw;
        continue;
      }
      push(part);
      part = { heading, key, header: raw, body: '', term: TERM_HEADINGS.has(key), custom: Boolean(customHeading) };
    } else if (/^offers in excess of\s+€[\d,.]+$/iu.test(line)) {
      push(part);
      push({ heading: 'Price', key: 'price', header: '', body: raw, term: true });
      part = { ...part, header: '', body: '' };
    } else {
      part.body += raw;
    }
  }
  push(part);
  return parts;
}

export function propertyDescriptionSections(description) {
  const sections = [], terms = [];
  for (const part of splitListingCopy(description)) {
    const lines = listingPartLines(part);
    if (lines.length) (part.term ? terms : sections).push({ heading: part.heading, key: part.key, lines });
  }
  return { sections, terms };
}

export function listingPartLines(part) {
  return part.body.split(/\r\n?|\n/u).map(line => line.trim()).filter(line =>
    line && !(DESCRIPTION_HEADINGS.has(part.key) && line.replace(/:\s*$/u, '').toLowerCase() === part.key));
}

export function replaceListingCopy(parts, partId, text, heading) {
  const body = text.trim();
  if (partId === null) {
    const original = parts.map(part => part.header + part.body).join('').trimEnd();
    return [original, '## ' + heading + '\n' + body].filter(Boolean).join('\n\n');
  }
  return parts.map(part => {
    if (part.id !== partId || (comparableCopy(part.body) === comparableCopy(body) && (heading === undefined || heading === part.heading))) {
      return part.header + part.body;
    }
    if (!body) return '';
    const header = heading !== undefined ? '## ' + heading + '\n'
      : part.key === 'price' && !part.header && !/^offers in excess of\s+€[\d,.]+$/iu.test(body) ? 'Guide price:\n'
      : part.header;
    return header + body + (part.body.match(/(?:\r\n|\r|\n)[\t \r\n]*$/u)?.[0] ?? '\n\n');
  }).join('').trim() || null;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, action) {
  const node = element('button', 'secondary', text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function field(container, name, value, options = {}) {
  const label = element('label', 'crm-listing-editor__field', name);
  if (options.wide) label.classList.add('crm-listing-editor__field--wide');
  const control = element(options.choices ? 'select' : options.multiline ? 'textarea' : 'input');
  if (options.choices) {
    for (const [key, text] of Object.entries(options.choices)) {
      const option = element('option', '', text);
      option.value = key;
      control.append(option);
    }
  } else if (options.multiline) {
    control.rows = options.rows ?? 6;
  } else {
    control.type = options.type ?? 'text';
  }
  if (options.maxLength) control.maxLength = options.maxLength;
  if (options.min !== undefined) control.min = String(options.min);
  if (options.step !== undefined) control.step = String(options.step);
  if (options.required) control.required = true;
  if (options.pattern) control.pattern = options.pattern;
  control.value = value ?? '';
  label.append(control);
  container.append(label);
  return {
    control,
    value: () => control.value.trim() === '' ? null : options.type === 'number' ? control.valueAsNumber : control.value.trim(),
  };
}

function changesFor(fields, original) {
  return Object.fromEntries(Object.entries(fields).flatMap(([key, control]) => {
    const value = control.value();
    return value === (original[key] ?? null) ? [] : [[key, value]];
  }));
}

function detailsForm(fields, property) {
  const editor = property.editor;
  const controls = {
    title: field(fields, 'Listing title', property.title, { required: true, maxLength: 300, wide: true }),
    internalReference: field(fields, 'Internal reference', editor.internalReference, { required: true, maxLength: 100 }),
    subtype: field(fields, 'Property subtype', property.subtype, { maxLength: 300 }),
  };
  if (property.category === 'residential') {
    controls.bedrooms = field(fields, 'Bedrooms', property.bedrooms, { type: 'number', min: 0, step: 1 });
    controls.bathrooms = field(fields, 'Bathrooms', property.bathrooms, { type: 'number', min: 0, step: 1 });
  }
  const address = editor.address;
  const addressLines = field(fields, 'Street address (one address line per row)', address.lines.join('\n'), { multiline: true, rows: 3, wide: true, required: true });
  const addressFields = {
    localityOrTownland: field(fields, 'Locality or townland', address.localityOrTownland, { maxLength: 200 }),
    townOrCity: field(fields, 'Town or city', address.townOrCity, { maxLength: 200 }),
    countyOrRegion: field(fields, 'County or region', address.countyOrRegion, { maxLength: 200 }),
    postalCode: field(fields, 'Eircode or postcode', address.postalCode, { maxLength: 200 }),
    countryCode: field(fields, 'Country code', address.countryCode, { required: true, maxLength: 2, pattern: '[A-Za-z]{2}' }),
  };
  return () => {
    const changes = changesFor(controls, { ...property, internalReference: editor.internalReference });
    const lines = addressLines.control.value.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean);
    if (!lines.length || lines.length > 5 || lines.some(line => line.length > 200)) {
      throw new Error('Enter one to five address lines, each up to 200 characters.');
    }
    const editedAddress = changesFor(addressFields, address);
    if (editedAddress.countryCode) editedAddress.countryCode = editedAddress.countryCode.toUpperCase();
    if (Object.keys(editedAddress).length || JSON.stringify(lines) !== JSON.stringify(address.lines)) {
      changes.address = { ...address, ...editedAddress, lines };
    }
    return changes;
  };
}

function areasForm(fields, property) {
  const area = { type: 'number', min: 0.01, step: 'any' };
  const controls = {
    buildingAreaSquareMetres: field(fields, 'Building area (m²)', property.buildingAreaSquareMetres, area),
    landAreaSquareMetres: field(fields, 'Land area (m²)', property.landAreaSquareMetres, area),
  };
  return () => changesFor(controls, property);
}

function termsForm(fields, property, parts) {
  const { instruction, priceOverridden, saleMethodOverridden } = property.editor;
  const sourceMethod = listingPartLines(parts.find(part => part.key === 'type of transaction') ?? { body: '' }).join(' ').toLowerCase();
  const saleMethod = property.editor.saleMethod ?? (!saleMethodOverridden
    ? Object.keys(saleMethods).find(key => saleMethods[key].toLowerCase() === sourceMethod) ?? null : null);
  const method = field(fields, 'Sale method', saleMethod, { choices: { '': 'Unspecified', ...saleMethods }, required: Boolean(instruction && property.marketingType === 'sale') });
  if (!instruction) {
    const sourcePrice = parts.find(part => part.key === 'guide price' || part.key === 'price');
    const priceDisplay = property.priceDisplay ?? (!priceOverridden && sourcePrice ? listingPartLines(sourcePrice).join(' ') : null);
    const controls = {
      saleMethod: method,
      priceDisplay: field(fields, 'Advertised price or rent', priceDisplay, { maxLength: 300 }),
      status: field(fields, 'Listing status', property.status, { maxLength: 200 }),
      marketingType: field(fields, 'Marketing type', property.marketingType, { choices: { '': 'Unspecified', sale: 'Sale', letting: 'Letting' } }),
    };
    return () => changesFor(controls, { ...property, priceDisplay, saleMethod });
  }
  const amount = field(fields, property.marketingType === 'letting' ? 'Rent (€)' : 'Asking price (€)',
    instruction.amountCents == null ? null : instruction.amountCents / 100, { type: 'number', min: 0, step: 0.01 });
  const qualifier = field(fields, 'Price qualifier', instruction.qualifier, { maxLength: 100 });
  return () => {
    const changes = changesFor({ saleMethod: method }, { saleMethod });
    const cents = amount.value() === null ? null : Math.round(amount.value() * 100);
    if (cents !== instruction.amountCents || qualifier.value() !== instruction.qualifier) {
      if (cents === null || !Number.isSafeInteger(cents)) throw new Error('Enter a valid amount to update the instruction price.');
      if ((qualifier.value()?.length ?? 0) > 100) throw new Error('Keep the price qualifier to 100 characters or fewer.');
      changes.instructionPrice = { amountCents: cents, qualifier: qualifier.value() };
    }
    return changes;
  };
}

export function createListingEditor({ property, operation, current, canOpen, onOpen, onSaved, report }) {
  const parts = splitListingCopy(property.editor.description);
  const assistant = element('div', 'crm-listing-editor__review');
  assistant.hidden = true;
  assistant.setAttribute('aria-live', 'polite');
  let open;
  let checking = false;
  const editButtons = [];
  const version = () => ({
    id: property.id, expectedRevision: property.revision,
    ...(property.editor.instruction ? { expectedInstruction: { id: property.editor.instruction.id, revision: property.editor.instruction.revision } } : {}),
  });

  function issues(target, items, empty) {
    if (!items?.length) {
      if (empty) target.append(element('p', '', empty));
      return;
    }
    const list = element('ul', 'crm-listing-editor__issues');
    for (const issue of items) list.append(element('li', '', issue));
    target.append(list);
  }

  function copySections(active) {
    const sections = parts.map(part => ({
      id: part.id, heading: part.heading || 'At a glance',
      text: active?.part?.id === part.id ? active.copy.value() ?? '' : part.body.trim(),
    }));
    if (active?.newSection) {
      sections.push({ id: 'new-section', heading: active.sectionHeading.value() ?? 'New section', text: active.copy.value() ?? '' });
    }
    const currentSection = sections.find(section => section.id === active?.part?.id);
    if (currentSection && active.sectionHeading?.value()) currentSection.heading = active.sectionHeading.value();
    return sections.filter(section => section.text);
  }

  function checkAiInput(sections) {
    if (sections.length > 40 || sections.some(section => section.text.length > 12_000)
      || sections.reduce((total, section) => total + section.heading.length + section.text.length, 0) > 80_000) {
      throw new Error('The copy is too long for one AI review. Shorten long sections before trying again.');
    }
  }

  async function checkConsistency() {
    if (checking) return;
    const sections = copySections(open);
    assistant.hidden = false;
    if (open && !open.copy) {
      assistant.replaceChildren(element('p', '', 'Save or cancel your changes to the property facts before checking the copy.'));
      return;
    }
    assistant.replaceChildren(element('p', '', sections.length ? 'Checking the listing copy…' : 'Add some listing copy before checking consistency.'));
    if (!sections.length) return;
    checking = true;
    checkButton.disabled = true;
    const source = version();
    try {
      checkAiInput(sections);
      const result = await operation('property.catalogue.assist', { ...source, mode: 'consistency', sections });
      if (!current()) return;
      if (source.expectedRevision !== property.revision || JSON.stringify(sections) !== JSON.stringify(copySections(open))) {
        assistant.replaceChildren(element('p', '', 'The copy changed during the check. Run it again to review the latest draft.'));
        return;
      }
      assistant.replaceChildren(element('strong', '', 'Consistency review'));
      issues(assistant, result.issues, 'AI did not flag any conflicts in the copy it reviewed.');
    } catch (error) {
      if (current()) assistant.replaceChildren(element('p', 'crm-properties__error', error.message));
    } finally {
      checking = false;
      checkButton.disabled = false;
    }
  }

  const checkButton = button('Check consistency with AI', () => void checkConsistency());

  function close({ returnFocus = true } = {}) {
    if (!open) return;
    const { form, trigger } = open;
    open = undefined;
    form.remove();
    for (const edit of editButtons) edit.disabled = false;
    onOpen(false);
    if (returnFocus) trigger.focus();
  }

  function showEditor(host, trigger, title, kind, part) {
    if (open || !current() || !canOpen()) return;
    const form = element('form', 'crm-listing-editor');
    const heading = element('h5', '', title);
    heading.id = host.id + '-editor-heading';
    const fields = element('fieldset', 'crm-listing-editor__fields');
    fields.setAttribute('aria-labelledby', heading.id);
    const feedback = element('p', 'crm-listing-editor__feedback');
    feedback.setAttribute('role', 'status');
    const actions = element('div', 'crm-listing-editor__actions');
    const save = element('button', '', 'Save changes');
    save.type = 'submit';
    const cancel = button('Cancel', () => close());
    let readChanges;
    const active = { form, trigger, part };
    if (kind === 'details') readChanges = detailsForm(fields, property);
    if (kind === 'areas') readChanges = areasForm(fields, property);
    if (kind === 'terms') readChanges = termsForm(fields, property, parts);
    if (kind === 'copy') {
      active.newSection = !part;
      if (!part || part.custom) {
        active.sectionHeading = field(fields, 'Section heading', part?.heading, { wide: true, required: true, maxLength: 120 });
      }
      active.copy = field(fields, 'Section text', part?.body.trim(), { multiline: true, wide: true, rows: 8, required: !part });
      readChanges = () => {
        const sectionTitle = active.sectionHeading?.value();
        if (active.sectionHeading && !sectionTitle) throw new Error('Enter a section heading.');
        if (!part && !active.copy.value()) throw new Error('Enter text for the new section.');
        const description = replaceListingCopy(parts, part?.id ?? null, active.copy.value() ?? '', sectionTitle);
        if (description?.length > 50_000) throw new Error('Keep the total listing copy to 50,000 characters or fewer.');
        return description === property.editor.description ? {} : { description };
      };
      const preview = element('div', 'crm-listing-editor__suggestion');
      preview.hidden = true;
      preview.setAttribute('aria-live', 'polite');
      const polish = button('Polish with AI', async () => {
        const text = active.copy.value();
        if (!text) {
          feedback.textContent = 'Enter some copy to polish.';
          active.copy.control.focus();
          return;
        }
        const targetId = part?.id ?? 'new-section';
        const sections = copySections(active);
        const source = version();
        polish.disabled = true;
        preview.hidden = true;
        feedback.textContent = 'Preparing a suggestion…';
        try {
          checkAiInput(sections);
          const result = await operation('property.catalogue.assist', { ...source, mode: 'polish', sections, targetId });
          if (!current() || open !== active) return;
          if (source.expectedRevision !== property.revision || JSON.stringify(sections) !== JSON.stringify(copySections(active))) {
            feedback.textContent = 'The copy changed. Ask for a new suggestion.';
            return;
          }
          feedback.textContent = '';
          preview.hidden = false;
          preview.replaceChildren(element('strong', '', 'Suggested copy'));
          if (result.suggestion) {
            const use = button('Use suggestion', () => {
              if (active.copy.value() !== text || JSON.stringify(sections) !== JSON.stringify(copySections(active))) {
                feedback.textContent = 'The copy changed. Ask for a new suggestion.';
                preview.hidden = true;
                return;
              }
              active.copy.control.value = result.suggestion;
              preview.hidden = true;
              feedback.textContent = 'Suggestion added to your draft. Review it before saving.';
              active.copy.control.focus();
            });
            preview.append(element('p', 'crm-listing-editor__suggested-copy', result.suggestion), use);
          } else {
            preview.append(element('p', '', 'AI returned no replacement copy.'));
          }
          issues(preview, result.issues);
        } catch (error) {
          if (current() && open === active) feedback.textContent = error.message;
        } finally {
          polish.disabled = false;
        }
      });
      actions.append(polish);
      form.append(heading, fields, preview, feedback, actions);
    } else {
      form.append(heading, fields, feedback, actions);
    }
    actions.append(cancel, save);
    const expected = version();
    let pending;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.disabled || !current()) return;
      let changes;
      try { changes = readChanges(); }
      catch (error) { feedback.textContent = error.message; return; }
      if (!Object.keys(changes).length) { close(); return; }
      const signature = JSON.stringify(changes);
      if (pending?.signature !== signature) pending = { signature, key: 'property-edit:' + crypto.randomUUID() };
      fields.disabled = true;
      for (const action of actions.children) action.disabled = true;
      feedback.textContent = 'Saving changes…';
      try {
        const result = await operation('property.catalogue.edit', { ...expected, changes }, pending.key);
        if (!current()) return;
        if (!result?.property?.editor) throw new Error('The CRM did not return the updated property. Try saving again.');
        close({ returnFocus: false });
        onSaved(result.property, host.id);
      } catch (error) {
        if (current()) feedback.textContent = error.status === 409 ? error.message + ' Copy your draft and reopen the property for the latest revision.' : error.message;
      } finally {
        fields.disabled = false;
        for (const action of actions.children) action.disabled = false;
      }
    });
    open = active;
    for (const edit of editButtons) edit.disabled = true;
    onOpen(true);
    host.append(form);
    (fields.querySelector('input,textarea,select') ?? heading).focus();
    report('');
  }

  return {
    parts, assistant, checkButton,
    editButton(label, host, kind, part) {
      const trigger = button(label, () => showEditor(host, trigger, label, kind, part));
      trigger.classList.add('crm-listing-editor__trigger');
      if (['copy', 'terms', 'areas'].includes(kind) && !label.startsWith('Add ')) setGhostIcon(trigger, 'edit', label);
      editButtons.push(trigger);
      return trigger;
    },
  };
}
