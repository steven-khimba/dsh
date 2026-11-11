import { setGhostIcon } from './ghost-icons.js';

function element(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function humanise(value) { return String(value ?? '').replaceAll('_', ' ').replace(/\b\w/gu, character => character.toUpperCase()); }
function dateTime(value) { const date = new Date(value); return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Dublin' }).format(date) : String(value ?? ''); }
async function sha256(value) { const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)); return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join(''); }
export function brochureActionKey(action) { return `brochure-${action}:${crypto.randomUUID()}`; }
export async function brochureConfirmKey(proposalId) { return `brochure-approve:${(await sha256(proposalId)).slice(0, 48)}`; }
export function availableBrochureArtifacts(brochure) { return (Array.isArray(brochure?.artifacts) ? brochure.artifacts : []).filter(artifact => artifact.available === true); }
export function isDefinitiveBrochureFailure(error) { return Number.isInteger(error?.status) && error.status >= 400 && error.status < 500; }

function decodeBase64(value) {
  const binary = atob(value); const output = new Uint8Array(binary.length);
  for (let offset = 0; offset < binary.length; offset += 1) output[offset] = binary.charCodeAt(offset);
  return output;
}

export function createPropertyBrochureWorkflow({ operation, createBrochure, getEstateStatus, canCreateBrochure = () => ({ allowed: true }), current, setStatus, confirmImpl = message => window.confirm(message) }) {
  let generation = 0;
  let scope, root, pendingCreate, pollTimer;
  let brochures = [], brochureNext, generating = false, loadingHistory = false, historyFailed = false, message = '', preview;
  const pendingPreviewWindows = new Set();
  const active = expected => expected === generation && root?.isConnected && current(scope);
  const pending = item => ['queued', 'rendering'].includes(item?.status);

  function invalidate() {
    generation += 1;
    clearTimeout(pollTimer);
    for (const window of pendingPreviewWindows) window.close();
    pendingPreviewWindows.clear();
    root = scope = pendingCreate = preview = undefined;
    brochures = [];
    brochureNext = undefined;
    generating = false;
    loadingHistory = false;
    historyFailed = false;
    message = '';
  }

  async function downloadArtifact(brochure, artifact, button) {
    const expected = generation; button.disabled = true; const original = button.textContent; button.textContent = 'Loading…';
    const opens = artifact.kind === 'preview' || artifact.contentType === 'application/pdf';
    const previewWindow = opens ? window.open('about:blank', '_blank') : null;
    if (previewWindow) { previewWindow.opener = null; pendingPreviewWindows.add(previewWindow); }
    try {
      const result = await operation('brochure.artifact', { brochureId: brochure.id, artifactId: artifact.id }, scope.organisationId);
      if (!active(expected)) { previewWindow?.close(); pendingPreviewWindows.delete(previewWindow); return; }
      const blob = new Blob([decodeBase64(result.contentBase64)], { type: result.contentType || 'application/octet-stream' }); const url = URL.createObjectURL(blob);
      if (opens) {
        if (previewWindow) { pendingPreviewWindows.delete(previewWindow); previewWindow.location.href = url; }
        else { const link = element('a'); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; document.body.append(link); link.click(); link.remove(); }
      }
      else { const link = element('a'); link.href = url; link.download = result.filename || artifact.filename || 'brochure-file'; document.body.append(link); link.click(); link.remove(); }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) { pendingPreviewWindows.delete(previewWindow); previewWindow?.close(); if (active(expected)) setStatus(error.message, true); }
    finally { if (active(expected)) { button.disabled = false; button.textContent = original; } }
  }

  function brandSummary(brand) {
    if (!brand || typeof brand !== 'object') return 'Brand snapshot unavailable';
    return [brand.id, brand.version != null ? `version ${brand.version}` : null, brand.revision != null ? `revision ${brand.revision}` : null, brand.status].filter(Boolean).join(' · ');
  }

  function issueList(items) {
    const issues = Array.isArray(items) ? items : []; if (!issues.length) return null;
    const list = element('ul', 'crm-brochure__issues'); issues.forEach(issue => list.append(element('li', issue?.blocking ? 'is-blocking' : '', issue?.message ?? issue?.code ?? String(issue)))); return list;
  }

  function brochureCard(brochure, primary = false) {
    const card = element('article', 'crm-brochure'); const heading = element('div', 'crm-brochure__heading');
    const copy = element('div'); copy.append(element('h4', '', `Brochure · ${humanise(brochure.status)}`), element('small', '', `Brochure revision ${brochure.revision} · property ${brochure.propertyRevision} · instruction ${brochure.instructionRevision}`)); heading.append(copy);
    if (['queued', 'rendering'].includes(brochure.status)) { const refresh = element('button', 'secondary', 'Check status'); refresh.type = 'button'; setGhostIcon(refresh, 'refresh', 'Check brochure status'); refresh.addEventListener('click', async () => { const expected = generation; refresh.disabled = true; try { const fresh = await operation('brochure.get', { id: brochure.id }, scope.organisationId); if (active(expected)) { brochures = brochures.map(item => item.id === fresh.id ? fresh : item); render(); } } catch (error) { if (active(expected)) setStatus(error.message, true); } }); heading.append(refresh); }
    card.append(heading, element('p', 'crm-brochure__brand', brandSummary(brochure.brand))); const issues = issueList(brochure.issues); if (issues) card.append(issues);
    if (brochure.error) card.append(element('p', 'crm-panel__warning', brochure.error));
    const artifacts = availableBrochureArtifacts(brochure);
    if (primary) {
      const cover = artifacts.find(item => item.kind === 'preview' && ['image/png', 'image/jpeg'].includes(item.contentType));
      if (cover) {
        const frame = element('div', 'crm-brochure__inline-preview');
        if (preview?.id === cover.id && preview.url) {
          const image = element('img');
          image.src = preview.url;
          image.alt = 'First page of the brochure';
          frame.append(image);
        } else if (preview?.id !== cover.id) {
          void loadPreview(brochure, cover);
        }
        card.append(frame);
      }
    }
    if (artifacts.length) {
      const list = element('div', 'crm-brochure__artifacts');
      for (const artifact of artifacts) {
        const text = artifact.contentType === 'application/pdf' ? 'Preview PDF'
          : artifact.kind === 'preview' ? 'Open cover image' : 'Download ' + artifact.filename;
        const button = element('button', 'secondary', text);
        button.type = 'button';
        button.addEventListener('click', () => void downloadArtifact(brochure, artifact, button));
        list.append(button);
      }
      card.append(list);
    }
    if (brochure.status === 'ready' && !scope.catalogueOnly) {
      const proposalArea = element('div', 'crm-brochure__approval'); const propose = element('button', '', 'Review approval'); propose.type = 'button';
      let pendingProposalKey;
      propose.addEventListener('click', async () => {
        const expected = generation; propose.disabled = true; propose.textContent = 'Preparing review…';
        try {
          pendingProposalKey ??= brochureActionKey('approval-propose');
          const proposal = await operation('brochure.approval.propose', { id: brochure.id, expectedRevision: brochure.revision }, scope.organisationId, pendingProposalKey);
          const inspected = await operation('proposal.inspect', { proposalId: proposal.proposalId }, scope.organisationId);
          if (!active(expected)) return;
          pendingProposalKey = undefined;
          const digests = Array.isArray(inspected?.payload?.artifactDigests) ? inspected.payload.artifactDigests : [];
          proposalArea.replaceChildren(element('p', '', `Approval is bound to brochure revision ${inspected?.payload?.revision ?? brochure.revision}, ${digests.length} rendered artefact digest${digests.length === 1 ? '' : 's'}, and expires ${dateTime(proposal.expiresAt)}.`));
          if (digests.length) { const details = element('details'); details.append(element('summary', '', 'Bound artefact digests'), element('pre', '', digests.join('\n'))); proposalArea.append(details); }
          const approve = element('button', '', 'Approve brochure'); approve.type = 'button';
          approve.addEventListener('click', async () => {
            if (!confirmImpl('Approve this exact rendered brochure and make its available artefacts downloadable?')) return;
            approve.disabled = true; approve.textContent = 'Approving…';
            try { const approved = await operation('brochure.approve', { proposalId: proposal.proposalId }, scope.organisationId, await brochureConfirmKey(proposal.proposalId)); if (active(expected)) { brochures = brochures.map(item => item.id === approved.id ? approved : item); render(); setStatus('Brochure approved.'); } }
            catch (error) { if (active(expected)) { setStatus(error.message, true); if (error?.code || error?.status) render(); else { approve.disabled = false; approve.textContent = 'Approve brochure'; } } }
          }); proposalArea.append(approve);
        } catch (error) { if (isDefinitiveBrochureFailure(error)) pendingProposalKey = undefined; if (active(expected)) { propose.disabled = false; propose.textContent = 'Review approval'; setStatus(error.message, true); } }
      }); proposalArea.append(propose); card.append(proposalArea);
    }
    return card;
  }

  async function loadPreview(brochure, artifact) {
    const expected = generation;
    preview = { id: artifact.id };
    try {
      const result = await operation('brochure.artifact', { brochureId: brochure.id, artifactId: artifact.id }, scope.organisationId);
      if (!active(expected) || preview?.id !== artifact.id || result.contentType !== artifact.contentType) return;
      preview.url = 'data:' + result.contentType + ';base64,' + result.contentBase64;
      const frame = root.querySelector('.crm-brochure__inline-preview');
      if (frame) {
        const image = element('img');
        image.src = preview.url;
        image.alt = 'First page of the brochure';
        frame.replaceChildren(image);
      }
    } catch { /* The explicit preview link stays available for retry. */ }
  }

  async function findInstruction(expected, preferredId) {
    let after, fallback;
    do {
      const options = await operation('brochure.options', { propertyId: scope.propertyId, after, limit: 50 }, scope.organisationId);
      if (!active(expected)) return null;
      if (options.propertyRevision !== scope.propertyRevision) throw new Error('The property changed. Reopen it before generating a brochure.');
      for (const instruction of options.instructions) {
        if (instruction.blockers?.length) continue;
        if (!preferredId || instruction.id === preferredId) return instruction;
        fallback ??= instruction;
      }
      after = options.next;
    } while (after);
    return fallback;
  }

  async function generate(kind) {
    if (scope.catalogueOnly || generating || pending(brochures[0])) return;
    const expected = generation;
    const readiness = canCreateBrochure(scope);
    if (!readiness.allowed) {
      message = readiness.message;
      render();
      return;
    }
    generating = true;
    message = 'Preparing the brochure…';
    render();
    try {
      const estate = await getEstateStatus(scope.organisationId);
      if (!active(expected)) return;
      if (!estate.activeBrandId) {
        message = 'Use Preview draft PDF to open a brochure with the workspace style.';
        return;
      }
      const latest = brochures[0];
      const instruction = await findInstruction(expected, latest?.instructionId ?? scope.instructionId);
      if (!active(expected)) return;
      if (!instruction) throw new Error('This property needs an approved marketing instruction before its brochure can be generated.');
      const available = new Set((instruction.assets ?? []).map(item => item.id));
      const documentIds = (latest?.snapshot?.assets ?? []).map(item => item.documentId).filter(id => available.has(id));
      const input = {
        instructionId: instruction.id,
        expectedInstructionRevision: instruction.revision,
        expectedPropertyRevision: scope.propertyRevision,
        documentIds,
        generation: kind === 'initial' ? { kind } : { kind, expectedLatestId: latest.id },
      };
      const signature = JSON.stringify(input);
      if (pendingCreate?.signature !== signature) pendingCreate = { signature, key: brochureActionKey('create') };
      const created = await createBrochure(scope.propertyId, input, scope.organisationId, pendingCreate.key);
      if (!active(expected)) return;
      pendingCreate = undefined;
      brochures = [created, ...brochures.filter(item => item.id !== created.id)];
      message = '';
    } catch (error) {
      if (!active(expected)) return;
      if (isDefinitiveBrochureFailure(error)) pendingCreate = undefined;
      message = error.message;
      if (error.status === 409) {
        try {
          const history = await operation('brochure.list', { propertyId: scope.propertyId, limit: 20 }, scope.organisationId);
          if (active(expected)) {
            brochures = history.brochures ?? [];
            brochureNext = history.next;
          }
        } catch { /* Keep the original conflict visible. */ }
      }
    } finally {
      if (active(expected)) {
        generating = false;
        render();
      }
    }
  }

  function render() {
    if (!root) return;
    clearTimeout(pollTimer);
    const latest = brochures[0];
    const body = element('div', 'crm-brochures__body');
    const header = element('div', 'crm-property-section-heading');
    header.append(element('h3', '', 'PDF brochure'));
    if (latest && !scope.catalogueOnly && !pending(latest) && !generating) {
      const regenerate = element('button', 'secondary', 'Regenerate');
      regenerate.type = 'button';
      regenerate.addEventListener('click', () => void generate('regenerate'));
      header.append(regenerate);
    }
    body.append(header);
    const defaultPdf = element('a', 'button crm-brochure__draft-link', 'Preview draft PDF');
    const query = new URLSearchParams({ workspace: scope.organisationId });
    defaultPdf.href = `/api/crm/properties/${encodeURIComponent(scope.propertyId)}/draft-pdf?${query}`;
    defaultPdf.target = '_blank';
    defaultPdf.rel = 'noopener';
    defaultPdf.addEventListener('click', event => {
      if (!active(generation)) { event.preventDefault(); return; }
      const readiness = canCreateBrochure(scope);
      if (readiness.allowed) return;
      event.preventDefault();
      message = readiness.message;
      render();
    });
    body.append(defaultPdf, element('p', 'crm-brochure-option__photo-note',
      'Drafts use the selected photos and keep their saved order within each brochure section.'));
    if (message) {
      const feedback = element('p', generating ? 'crm-properties__status' : 'crm-properties__status crm-properties__error', message);
      feedback.setAttribute('role', 'status');
      body.append(feedback);
    }
    if (latest) {
      const approved = brochures.find(item => item.status === 'approved');
      const shown = availableBrochureArtifacts(latest).length ? latest : approved ?? latest;
      if (shown !== latest) body.append(brochureCard(latest));
      body.append(brochureCard(shown, true));
      if (approved && approved !== shown) body.append(brochureCard(approved));
      const previous = brochures.filter(item => item !== latest && item !== shown && item !== approved);
      if (previous.length || brochureNext) {
        const history = element('details', 'crm-brochures__existing-title');
        history.append(element('summary', '', 'Previous brochures'));
        previous.forEach(item => history.append(brochureCard(item)));
        if (brochureNext) {
          const more = element('button', 'secondary crm-brochures__more', 'Older brochures');
          more.type = 'button';
          more.addEventListener('click', () => void loadMoreBrochures(more));
          history.append(more);
        }
        body.append(history);
      }
    } else if (!generating && !loadingHistory && !historyFailed && !scope.catalogueOnly) {
      const retry = element('button', 'secondary', message ? 'Try again' : 'Generate agency PDF');
      retry.type = 'button';
      retry.addEventListener('click', () => void generate('initial'));
      body.append(retry);
    }
    root.replaceChildren(body);
    if (pending(latest)) {
      const expected = generation;
      pollTimer = setTimeout(async () => {
        if (!active(expected)) return;
        try {
          const fresh = await operation('brochure.get', { id: latest.id }, scope.organisationId);
          if (active(expected)) {
            brochures = brochures.map(item => item.id === fresh.id ? fresh : item);
            render();
          }
        } catch (error) { if (active(expected)) setStatus(error.message, true); }
      }, 5_000);
    }
  }

  async function loadMoreBrochures(button) {
    const expected = generation;
    button.disabled = true;
    try {
      const page = await operation('brochure.list', { propertyId: scope.propertyId, before: brochureNext, limit: 20 }, scope.organisationId);
      if (active(expected)) {
        brochures = [...brochures, ...(page.brochures ?? [])];
        brochureNext = page.next;
        render();
        const history = root.querySelector('.crm-brochures__existing-title');
        if (history) history.open = true;
      }
    } catch (error) {
      if (active(expected)) {
        button.disabled = false;
        setStatus(error.message, true);
      }
    }
  }

  async function mount(target, nextScope, { startIfEmpty = false } = {}) {
    invalidate();
    const expected = generation;
    root = target;
    scope = nextScope;
    loadingHistory = true;
    render();
    try {
      const history = await operation('brochure.list', { propertyId: scope.propertyId, limit: 20 }, scope.organisationId);
      if (!active(expected)) return;
      loadingHistory = false;
      brochures = Array.isArray(history?.brochures) ? history.brochures : [];
      brochureNext = history?.next;
      if (brochures.length || scope.catalogueOnly || !startIfEmpty) render();
      else await generate('initial');
    } catch (error) {
      if (active(expected)) {
        loadingHistory = false;
        historyFailed = true;
        message = error.message;
        render();
      }
    }
  }
  return { mount, reset: invalidate };
}

export function bindBrochureStyleEditor(panel, request, current) {
  const content = element('div');
  panel.append(content);
  panel.addEventListener('toggle', async () => {
    if (!panel.open) return;
    const feedback = element('p', '', 'Loading brochure style…');
    feedback.setAttribute('role', 'status');
    content.replaceChildren(feedback);
    try {
      let saved = await request('GET');
      if (!current() || !panel.open || !feedback.isConnected) return;
      feedback.textContent = '';
      const form = element('form');
      const fields = element('fieldset');
      const name = element('input');
      name.maxLength = 80;
      name.value = saved.style.name;
      const colour = element('input');
      colour.type = 'color';
      colour.value = saved.style.colour;
      const priceColour = element('input');
      priceColour.type = 'color';
      priceColour.value = saved.style.priceColour ?? '#006385';
      const textColour = element('input');
      textColour.type = 'color';
      textColour.value = saved.style.textColour ?? '#363b38';
      const logo = element('input');
      logo.type = 'file';
      logo.accept = 'image/png,image/jpeg';
      const logoPreview = element('img');
      logoPreview.alt = 'Current brochure logo';
      const remove = element('button', 'secondary', 'Remove logo');
      remove.type = 'button';
      setGhostIcon(remove, 'remove', 'Remove brochure logo');
      let currentLogo = saved.style.logo;
      function updateLogo() {
        remove.hidden = logoPreview.hidden = !currentLogo;
        if (currentLogo) logoPreview.src = currentLogo;
        else logoPreview.removeAttribute('src');
      }
      updateLogo();
      remove.addEventListener('click', () => {
        currentLogo = null;
        logo.value = '';
        updateLogo();
      });
      const save = element('button', '', 'Save brochure style');
      const logoRow = element('div', 'crm-brochure-style__logo');
      logoRow.append(logoPreview, remove);
      const actions = element('div', 'crm-brochure-style__actions');
      actions.append(save);
      for (const [label, input] of [['Brand name', name], ['Brand colour', colour], ['Price panel colour', priceColour], ['Text colour', textColour], ['Replace logo', logo]]) {
        const field = element('label', '', label);
        field.append(input);
        fields.append(field);
      }
      fields.append(logoRow, actions);
      form.append(fields, feedback);
      content.replaceChildren(element('p', '', 'This style applies to every property brochure preview in this workspace.'), form);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!current()) return;
        fields.disabled = true;
        feedback.textContent = 'Saving brochure style…';
        try {
          const file = logo.files?.[0];
          let nextLogo = currentLogo;
          if (file) {
            if (file.size > 144_000 || !['image/png', 'image/jpeg'].includes(file.type)) {
              throw new Error('Choose a PNG or JPEG logo up to 144 KB.');
            }
            const bytes = new Uint8Array(await file.arrayBuffer());
            nextLogo = `data:${file.type};base64,${btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))}`;
          }
          if (!current() || !form.isConnected) return;
          saved = await request('PUT', { revision: saved.revision, style: { name: name.value, colour: colour.value, priceColour: priceColour.value, textColour: textColour.value, logo: nextLogo } });
          if (!current() || !form.isConnected) return;
          name.value = saved.style.name;
          currentLogo = saved.style.logo;
          logo.value = '';
          updateLogo();
          feedback.textContent = 'Brochure style saved.';
        } catch (error) {
          feedback.textContent = error.message;
        } finally {
          fields.disabled = false;
        }
      });
    } catch (error) {
      if (current()) feedback.textContent = error.message;
    }
  });
}
