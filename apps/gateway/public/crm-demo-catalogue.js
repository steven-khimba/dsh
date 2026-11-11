const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 100;
const SOURCE = 'https://coonan.com/property-listings/residential/residential-for-sale/';
const SHA256 = /^[a-f0-9]{64}$/u;
const SOURCE_ID = /^[0-9]{1,32}$/u;
const LISTING_URL = /^https:\/\/coonan\.com\/property\/[a-zA-Z0-9%._-]+\/$/u;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCoonanListing(value) {
  return typeof value === 'string' && LISTING_URL.test(value) && new URL(value).href === value;
}

function readCatalogue(bytes) {
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!isRecord(input) || input.version !== 1 || input.source !== SOURCE
    || typeof input.snapshotSha256 !== 'string' || !SHA256.test(input.snapshotSha256)
    || typeof input.capturedAt !== 'string' || !Number.isFinite(Date.parse(input.capturedAt))
    || !Array.isArray(input.entries) || input.entries.length < 1 || input.entries.length > MAX_ENTRIES) {
    throw new Error('Choose a prepared Coonan residential sales catalogue with 1 to 100 listings.');
  }
  const ids = new Set();
  const urls = new Set();
  for (const entry of input.entries) {
    if (!isRecord(entry) || typeof entry.sourceId !== 'string' || !SOURCE_ID.test(entry.sourceId)
      || !isCoonanListing(entry.sourceUrl) || !isRecord(entry.property)
      || (entry.ber !== null && !isRecord(entry.ber))
      || ids.has(entry.sourceId) || urls.has(entry.sourceUrl)) {
      throw new Error('The catalogue contains an invalid or duplicate Coonan listing.');
    }
    ids.add(entry.sourceId);
    urls.add(entry.sourceUrl);
  }
  if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_INPUT_BYTES) {
    throw new Error('The catalogue exceeds the CRM’s 2 MiB input limit.');
  }
  return input;
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function listingCount(count) {
  return `${count} Coonan ${count === 1 ? 'listing' : 'listings'}`;
}

export function mountCrmDemoCatalogue(root, { current, importCatalogue, reload }) {
  const panel = element('details');
  panel.className = 'crm-property-detail__section';
  const form = element('form');
  const label = element('label', 'Prepared Coonan catalogue (JSON, up to 2 MiB)');
  label.htmlFor = 'crm-demo-catalogue-file';
  const file = element('input');
  file.id = label.htmlFor;
  file.type = 'file';
  file.accept = '.json,application/json';
  const submit = element('button', 'Import Coonan listings');
  submit.type = 'submit';
  submit.className = 'secondary';
  submit.disabled = true;
  const status = element('p');
  status.className = 'crm-properties__status';
  status.setAttribute('role', 'status');
  form.append(label, file, submit, status);
  panel.append(element('summary', 'Import Coonan demo catalogue'), form);
  root.replaceChildren(panel);

  const active = () => panel.isConnected && current();
  let selection = 0;
  let prepared = null;
  function setStatus(text, error = false) {
    status.textContent = text;
    status.classList.toggle('crm-properties__error', error);
  }

  file.addEventListener('change', async () => {
    const version = ++selection;
    prepared = null;
    submit.disabled = true;
    const selected = file.files?.[0];
    if (!selected) { setStatus(''); return; }
    if (selected.size > MAX_UPLOAD_BYTES) { setStatus('The prepared catalogue exceeds 2 MiB.', true); return; }
    setStatus('Checking the catalogue…');
    try {
      const bytes = await selected.arrayBuffer();
      let input;
      try {
        input = readCatalogue(bytes);
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof TypeError) {
          throw new Error('The selected file is not valid UTF-8 JSON.', { cause: error });
        }
        throw error;
      }
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      if (version !== selection || !active()) return;
      const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      prepared = { input, sha256 };
      submit.disabled = false;
      setStatus(`${listingCount(input.entries.length)} ready to import.`);
    } catch (error) {
      if (version === selection && active()) setStatus(error.message, true);
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!active() || submit.disabled || !prepared) return;
    const { input, sha256 } = prepared;
    const count = listingCount(input.entries.length);
    if (!window.confirm(`Import ${count} into this organisation’s demo catalogue?`) || !active()) return;
    file.disabled = true;
    submit.disabled = true;
    setStatus(`Importing ${count}…`);
    try {
      const result = await importCatalogue(input, sha256);
      if (!active()) return;
      prepared = null;
      file.value = '';
      setStatus(result.reused ? `${listingCount(result.properties)} already imported.` : `Imported ${listingCount(result.properties)}.`);
      await reload();
    } catch (error) {
      if (active()) setStatus(error.message, true);
    } finally {
      if (active()) {
        file.disabled = false;
        submit.disabled = !prepared;
      }
    }
  });
}
