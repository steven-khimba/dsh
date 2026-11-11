import { setGhostIcon } from './ghost-icons.js';

const bindings = new WeakMap();
const assetPath = '/draft-material/assets';
const maximumBytes = 50 * 1024 * 1024;
const extensions = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function estateDraftMaterialPanel({ existing = false } = {}) {
  return `<section class="panel estate-voice" data-estate-draft-material aria-labelledby="estate-draft-material-title"${existing ? ' hidden' : ''}>
    <h2 id="estate-draft-material-title">${existing ? 'Private source files' : 'Photos and documents'}</h2>
    <p>${existing ? 'Add files you saved privately to this property.' : 'Add photographs and supporting documents. DSH saves them privately until you create the property.'}</p>
    <div class="estate-voice__actions"${existing ? ' hidden' : ''}>
      <label for="estate-draft-material-kind">Add documents as</label>
      <select id="estate-draft-material-kind" data-material-kind>
        <option value="particulars">Property details</option>
        <option value="floor_plan">Floor plans</option>
        <option value="ber">BER certificates</option>
        <option value="other">Other documents</option>
      </select>
      <label class="upload-label button secondary">Choose files<input type="file" data-material-file accept=".jpg,.jpeg,.png,.pdf,.docx" multiple></label>
    </div>
    <p data-material-status role="status"></p>
    <p data-material-error class="estate-voice__error" role="alert" hidden></p>
    <ul class="estate-assets" data-material-list></ul>
    <div class="estate-voice__actions">
      <button type="button" class="secondary" data-material-retry hidden>Try again</button>
      <button type="button" data-material-attach hidden>Add private files to this property</button>
    </div>
  </section>`;
}

export function snapshotEstateDraftMaterial(root) {
  return bindings.get(root)?.snapshot() ?? Promise.resolve([]);
}

export function attachEstateDraftMaterial(root, propertyId, assetIds) {
  if (!assetIds.length) return Promise.resolve({ assets: [] });
  const binding = bindings.get(root);
  if (!binding) return Promise.reject(new Error('Reopen the source files to attach them.'));
  return binding.attach(propertyId, assetIds);
}

function fileType(name) {
  const extension = name.split('.').at(-1)?.toLowerCase();
  return Object.hasOwn(extensions, extension) ? extensions[extension] : undefined;
}

function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

function button(label, handler, disabled) {
  const element = node('button', label);
  element.type = 'button';
  element.className = 'secondary';
  element.disabled = Boolean(disabled);
  element.addEventListener('click', handler);
  return element;
}

export function bindEstateDraftMaterial(root, { request, organisationId, getContext, propertyId, onChanged }) {
  const context = getContext?.();
  const controls = Object.fromEntries(['kind', 'file', 'status', 'error', 'list', 'retry', 'attach'].map(name =>
    [name, root.querySelector(`[data-material-${name}]`)]));
  const assets = new Map();
  const uploads = new Map();
  let disposed = false;
  let loadFailed = false;
  let attaching = false;
  let busy = '';
  let pending = Promise.resolve();

  const active = () => {
    const current = getContext?.();
    return !disposed && (!context || (current?.version === context.version && current?.propertyId === context.propertyId));
  };

  const api = (path, options) => {
    if (!active()) return Promise.reject(new Error('The property changed. Reopen the source files to continue.'));
    return request(path, { ...options, organisationId });
  };

  function showError(message) {
    if (!active()) return;
    controls.error.textContent = message;
    controls.error.hidden = !message;
  }

  function enqueue(action, label = 'Saving private files…') {
    pending = pending.then(async () => {
      if (!active()) return;
      busy = label;
      render();
      try { await action(); }
      catch (error) { showError(error instanceof Error ? error.message : 'Private source files could not be saved.'); }
      finally {
        busy = '';
        render();
      }
    });
    return pending;
  }

  function render() {
    if (!active()) return;
    const items = [];
    for (const asset of assets.values()) {
      const item = node('li');
      const description = node('span');
      description.append(node('strong', asset.filename), node('small', 'Private file saved'));
      item.append(description);
      if (!propertyId) item.append(button('Remove', () => {
        void enqueue(async () => {
          await api(`${assetPath}/${encodeURIComponent(asset.id)}`, { method: 'DELETE' });
          assets.delete(asset.id);
          showError('');
        });
      }, busy || attaching));
      items.push(item);
    }
    for (const upload of uploads.values()) {
      const item = node('li');
      const description = node('span');
      description.append(node('strong', upload.file.name), node('small', upload.error || 'Saving private file…'));
      item.append(description);
      if (upload.error) {
        const actions = node('span');
        actions.className = 'estate-voice__actions';
        if (upload.type && upload.file.size && upload.file.size <= maximumBytes) {
          const retry = button('Retry upload', () => { void enqueue(() => uploadOne(upload)); }, busy || attaching);
          actions.append(setGhostIcon(retry, 'retry', `Retry ${upload.file.name} upload`));
        }
        const remove = button('Remove', () => { uploads.delete(upload.id); render(); }, busy || attaching);
        actions.append(setGhostIcon(remove, 'remove', `Remove ${upload.file.name}`));
        item.append(actions);
      }
      items.push(item);
    }
    controls.list.replaceChildren(...items);
    controls.retry.hidden = !loadFailed;
    controls.retry.disabled = Boolean(busy);
    controls.file.disabled = attaching;
    controls.kind.disabled = attaching;
    controls.attach.hidden = !propertyId || !assets.size;
    controls.attach.disabled = Boolean(busy) || attaching;
    controls.status.textContent = busy || (assets.size
      ? `${assets.size} private file${assets.size === 1 ? '' : 's'} saved.`
      : '');
    if (propertyId) root.hidden = !items.length && !loadFailed;
  }

  async function refresh() {
    try {
      const result = await api(assetPath);
      if (!active()) return;
      if (!Array.isArray(result.assets) || result.assets.some(asset => !asset?.id)) throw new Error('Private file list unavailable.');
      assets.clear();
      for (const asset of result.assets) assets.set(asset.id, asset);
      loadFailed = false;
      showError('');
    } catch {
      loadFailed = true;
      showError('Private files could not be loaded. Try again.');
    }
  }

  async function uploadOne(upload) {
    if (!uploads.has(upload.id)) return;
    upload.error = '';
    render();
    try {
      if (!upload.type) throw new Error('Choose a JPG, PNG, PDF or Word document.');
      if (!upload.file.size) throw new Error('This file is empty.');
      if (upload.file.size > maximumBytes) throw new Error('Choose a file up to 50 MiB.');
      const { asset } = await api(assetPath, {
        method: 'POST',
        headers: {
          'content-type': upload.type,
          'x-filename': encodeURIComponent(upload.file.name),
          'x-asset-kind': upload.kind,
          'x-idempotency-key': upload.id,
        },
        body: upload.file,
      });
      if (!asset?.id) throw new Error('The upload did not return a saved file. Try again.');
      uploads.delete(upload.id);
      assets.set(asset.id, asset);
    } catch (error) {
      upload.error = error instanceof Error ? error.message : 'Upload failed.';
    }
    render();
  }

  async function attach(id, assetIds) {
    if (!assetIds.length) return { assets: [] };
    attaching = true;
    render();
    try {
      const result = await api(`/properties/${encodeURIComponent(id)}/draft-material`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assetIds }),
      });
      const attached = new Set(Array.isArray(result.assets) ? result.assets.map(asset => asset?.id) : []);
      if (assetIds.some(assetId => !attached.has(assetId))) {
        throw new Error('Some files could not be confirmed. Try attaching them again.');
      }
      for (const assetId of assetIds) assets.delete(assetId);
      return result;
    } finally {
      attaching = false;
      render();
    }
  }

  function change() {
    const files = [...controls.file.files];
    controls.file.value = '';
    const classification = controls.kind.value;
    const additions = files.map(file => {
      const type = fileType(file.name);
      return { file, type, kind: type?.startsWith('image/') ? 'photo' : classification, id: crypto.randomUUID(), error: '' };
    });
    for (const upload of additions) uploads.set(upload.id, upload);
    render();
    void enqueue(async () => {
      for (const upload of additions) await uploadOne(upload);
    });
  }

  const retry = () => { void enqueue(refresh, 'Loading private files…'); };
  const add = () => {
    if (attaching || !assets.size || !propertyId) return;
    void enqueue(async () => {
      const result = await attach(propertyId, [...assets.keys()]);
      showError('');
      if (active()) await onChanged?.(result);
    }, 'Adding private files…');
  };
  controls.file.addEventListener('change', change);
  controls.retry.addEventListener('click', retry);
  controls.attach.addEventListener('click', add);

  bindings.set(root, {
    async snapshot() {
      // A selected file can finish while the property form is being submitted.
      let awaited;
      do { awaited = pending; await awaited; } while (awaited !== pending);
      if (!active()) throw new Error('Reopen the property before attaching private files.');
      if (uploads.size) throw new Error('Retry or remove failed file uploads before creating the property.');
      return [...assets.keys()];
    },
    attach,
  });
  void enqueue(refresh, 'Loading private files…');
  return () => {
    disposed = true;
    bindings.delete(root);
    controls.file.removeEventListener('change', change);
    controls.retry.removeEventListener('click', retry);
    controls.attach.removeEventListener('click', add);
  };
}
