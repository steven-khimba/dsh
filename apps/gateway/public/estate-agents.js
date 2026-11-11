import { ghostIcon } from './ghost-icons.js';
import { attachEstateDraftMaterial, bindEstateDraftMaterial, estateDraftMaterialPanel, snapshotEstateDraftMaterial } from './estate-draft-material.js';
import { bindEstateVoice, estateVoicePanel, finishEstateVoiceDraft, promoteEstateVoiceDraft } from './estate-voice.js';
import { createEstateFormDrafts } from './estate-form-drafts.js';
import { estateOperation } from './estate-operation.js';
import { archiveControl } from './crm-archive.js';
import { estatePreviewGroups, estatePropertyTabs, estateReviewGroups, estateWorkflowFilters, parseEstateLocation, renderEstateWorkflow } from './estate-workflow.js';

const DEFAULT_FACT_LABELS = {
  address: 'Address', eircode: 'Eircode', propertyType: 'Property type', bedrooms: 'Bedrooms',
  bathrooms: 'Bathrooms', floorArea: 'Floor area', price: 'Price', priceQualifier: 'Price qualifier',
  rentPeriod: 'Rent period', furnishing: 'Furnishing', availability: 'Availability', berRating: 'BER rating',
  berNumber: 'BER number', berEpi: 'Energy performance', berIssueDate: 'BER issue date'
};
const BASE_FACTS = [
  ['propertyType','Property type','text'], ['floorArea','Floor area','text'], ['berRating','BER rating','text'],
  ['berNumber','BER number','text'], ['berIssueDate','BER issue date','date'], ['berEpi','Energy performance (kWh/m²/year)','text'],
  ['berExempt','BER exempt','boolean'], ['berExemptionReason','BER exemption reason','text']
];
const LETTING_FACTS = [['rentPeriod','Rent period','text'],['furnishing','Furnishing','text'],['availability','Availability','date']];
const PROPERTY_CATEGORIES = {
  residential: 'Residential', new_homes: 'New Homes', commercial: 'Commercial',
  farm: 'Farms', stud_farm: 'Stud Farms', development_land: 'Development Land',
};
const LISTING_TYPES = { sale: 'For sale', letting: 'To let', auction: 'For auction' };
const listingType = property => property.isAuction ? 'auction' : property.marketingType;
const categoryLabel = property => PROPERTY_CATEGORIES[property.category] || 'Uncategorised';
const selectOptions = (options, selected) => Object.entries(options).map(([value, label]) =>
  `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`).join('');
const propertyListPath = ({ type, category, preparationStatus, query, workflow }) =>
  `/properties?type=${safeId(type)}&status=${safeId(preparationStatus)}&q=${safeId(query)}${category ? `&category=${safeId(category)}` : ''}${workflow ? `&workflow=${safeId(workflow)}` : ''}`;

const safeId = value => encodeURIComponent(String(value ?? ''));
export function estateCanonicalPropertyHash(organisationId, propertyId) {
  const hash = `#properties/${organisationId}/${propertyId}`;
  return /^#properties\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(hash)
    ? hash : '#properties';
}
export function estatePropertyMutationOptions(method, data, idempotencyKey) {
  return {
    method,
    headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencyKey },
    body: JSON.stringify(data),
  };
}
const asArray = value => Array.isArray(value) ? value : [];
const sameIds = (left, right) => left.length === right.length && left.every(id => right.includes(id));
const EDITABLE_BRAND_STATUSES = new Set(['draft', 'active']);
const CAMPAIGN_ASSET_LIMIT = 20 * 1024 * 1024;
const draftControls = 'form[id] input:not([type="file"]), form[id] textarea, form[id] select';

function draftKey(control) {
  return `${control.form?.id}:${control.dataset.estateDraftKey ?? control.name}`;
}

function editedControl(control) {
  if (control.type === 'checkbox') return control.checked !== control.defaultChecked;
  if (control.tagName === 'SELECT') {
    const original = [...control.options].find(option => option.defaultSelected) ?? control.options[0];
    return control.value !== original?.value;
  }
  return control.value !== control.defaultValue;
}

export function estateAssistantMessages(messages) {
  return asArray(messages).map(item => ({
    role: item?.role,
    text: item?.content ?? ''
  }));
}

export function estateAcknowledgedAssistantMessage(result, fallbackText) {
  return estateAssistantMessages(result?.message ? [result.message] : [])[0] ?? { role: 'user', text: fallbackText };
}

export function editableBrandVersion(versions, selectedId) {
  return asArray(versions).find(version => version.id === selectedId
    && version.specification
    && EDITABLE_BRAND_STATUSES.has(version.status));
}

export function reconcileEstatePhotoOrder(photos, savedOrder) {
  const available = new Set(asArray(photos).map(photo => photo.id));
  const retained = asArray(savedOrder).filter((id, index, values) => available.has(id) && values.indexOf(id) === index);
  for (const photo of asArray(photos)) if (!retained.includes(photo.id)) retained.push(photo.id);
  return retained;
}

export function estateCampaignAssetSummary(assets, selectedIds) {
  const selected = new Set(asArray(selectedIds));
  const available = asArray(assets).filter(asset => selected.has(asset.id));
  const bytes = available.reduce((total, asset) => total + (Number.isFinite(Number(asset.bytes)) ? Number(asset.bytes) : 0), 0);
  return {
    assets: available,
    bytes,
    tooMany: available.length > 100,
    tooLarge: bytes > CAMPAIGN_ASSET_LIMIT,
  };
}

export function estateCampaignPhotos(assets, selectedIds) {
  return estateCampaignAssetSummary(assets, selectedIds).assets.filter(asset => asset.kind === 'photo');
}

export function estateUploadFailureMessage(failures) {
  return asArray(failures).map(failure => `${failure.filename}: ${failure.message}`).join(' ');
}

export async function estateUploadFiles(files, { endpoint, headers = {}, organisationId, getOrganisationId, request }) {
  const uploaded = [];
  const failures = [];
  for (const file of files) {
    if (getOrganisationId() !== organisationId) throw new Error('Your organisation changed. Open the property or brand again to continue uploading.');
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error('The file is larger than 50 MB.');
      const fileHeaders = typeof headers === 'function' ? headers(file) : headers;
      const result = await request(endpoint, { organisationId, method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name), 'content-type': file.type || 'application/octet-stream', ...fileHeaders }, body: file });
      if (result.asset) uploaded.push(result.asset);
      else failures.push({ filename: file.name, message: 'The upload completed without an attached asset.' });
    } catch (error) {
      if (error?.code === 'organisation_changed' || getOrganisationId() !== organisationId) throw error;
      failures.push({ filename: file.name, message: error?.message || 'Upload failed.' });
    }
  }
  if (getOrganisationId() !== organisationId) throw new Error('Your organisation changed. Open the property or brand again to review the uploaded files.');
  return { uploaded, failures };
}

export function estateFactEvidence(items) {
  const values = asArray(items);
  const isNotice = item => ['source_evidence', 'source_validation', 'source_truncation'].includes(item?.field);
  return {
    notices: values.filter(isNotice),
    conflicts: values.filter(item => !isNotice(item)),
  };
}

export function estateCampaignApprovalState(campaign) {
  const stale = campaign?.stale === true;
  return {
    stale,
    approvalEligible: campaign?.status === 'ready' && campaign?.approvalEligible === true && !stale,
  };
}

export function estatePollDelay(failures) {
  return Math.min(30_000, 2_500 * 2 ** Math.min(Math.max(0, failures), 4));
}

export function estateJobRefreshTargets(type) {
  return {
    brand: type === 'brand_analysis',
    property: ['campaign_render', 'property_assistant', 'property_extraction'].includes(type)
  };
}

const RESTORABLE_JOB_STATUSES = new Set(['queued', 'retry', 'running', 'failed']);

function newestEstateJob(jobs, type, targetId) {
  let newest;
  let newestAt = -Infinity;
  for (const job of asArray(jobs)) {
    if (job?.type !== type || job?.targetId !== targetId || !RESTORABLE_JOB_STATUSES.has(job.status)) continue;
    const raw = job.createdAt;
    const createdAt = typeof raw === 'number' ? raw : Date.parse(raw);
    const timestamp = Number.isFinite(createdAt) ? createdAt : 0;
    if (!newest || timestamp > newestAt) { newest = job; newestAt = timestamp; }
  }
  return newest;
}

export function estatePropertyJobs(detail) {
  const propertyId = detail?.property?.id;
  const jobs = asArray(detail?.jobs);
  const campaignJobs = new Map();
  for (const campaign of asArray(detail?.campaigns)) {
    const job = newestEstateJob(jobs, 'campaign_render', campaign.id);
    if (job) campaignJobs.set(campaign.id, job);
  }
  return {
    assistantJob: newestEstateJob(jobs, 'property_assistant', propertyId),
    extractionJob: newestEstateJob(jobs, 'property_extraction', propertyId),
    campaignJobs,
  };
}

export function estateBrandJob(brand) {
  const versionIds = new Set(asArray(brand?.versions).map(version => version.id));
  const jobs = asArray(brand?.jobs).filter(job => versionIds.has(job?.targetId));
  let newest;
  for (const versionId of versionIds) {
    const candidate = newestEstateJob(jobs, 'brand_analysis', versionId);
    if (candidate && (!newest || candidate.createdAt > newest.createdAt)) newest = candidate;
  }
  return newest;
}

export function estatePropertyContextMatches(expected, current) {
  return expected?.version === current?.version && expected?.propertyId === current?.propertyId;
}

export async function estatePropertyOperation(expected, current, work) {
  if (!estatePropertyContextMatches(expected, current())) return { current: false };
  try {
    const value = await work();
    return estatePropertyContextMatches(expected, current()) ? { current: true, value } : { current: false };
  } catch (error) {
    if (!estatePropertyContextMatches(expected, current())) return { current: false };
    throw error;
  }
}

export function estateCampaignJobTarget(campaigns, result) {
  if (!result?.job || !result?.campaign?.id) return undefined;
  return asArray(campaigns).find(campaign => campaign.id === result.campaign.id);
}

export function estatePropertyListRequestMatches(expected, current) {
  return expected?.version === current?.version
    && expected?.organisationId === current?.organisationId
    && expected?.query === current?.query
    && expected?.type === current?.type
    && expected?.category === current?.category
    && expected?.preparationStatus === current?.preparationStatus
    && expected?.workflow === current?.workflow;
}

export function estateBrandUploadMetadata(filename, mime = '', selection = 'automatic') {
  const extension = String(filename || '').split('.').pop()?.toLowerCase() || '';
  const fontTypes = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' };
  const knownTypes = { ...fontTypes, svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  const automaticKind = extension in fontTypes ? 'font' : extension === 'svg' ? 'logo' : ['pdf','docx'].includes(extension) ? 'example' : 'brand';
  const kind = ['logo','font','guideline','example','brand'].includes(selection) ? selection : automaticKind;
  return { kind, contentType: mime || knownTypes[extension] || 'application/octet-stream' };
}
const safePreviewUrl = value => {
  try { const url = new URL(String(value || ''), location.origin); return url.origin === location.origin && url.pathname.startsWith('/api/estate-agents/') ? `${url.pathname}${url.search}` : ''; }
  catch { return ''; }
};
const isCampaignSource = asset => !['voice_note', 'transcript'].includes(asset.kind);
const isDocumentSource = asset => asset.kind !== 'photo' && isCampaignSource(asset);
const safeAssetUrl = asset => safePreviewUrl(asset?.downloadUrl);
const titleCase = value => String(value ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
const statusLabel = value => titleCase(value || 'draft');
const jobFinished = status => ['succeeded', 'failed', 'cancelled'].includes(status);
const safeColour = value => /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%a-z]+\))$/i.test(String(value || '')) ? String(value) : '#d7d7d2';

/**
 * Estate Agents account UI.
 *
 * The host owns authentication, notices and dialogs. Keeping those concerns in
 * the host means this module can be enabled per organisation without creating a
 * second account shell.
 */
export function createEstateAgentsUI(host) {
  const {
    api, post, action, message, confirmDialog,
    esc, size = n => `${n} bytes`, date: formatDate = value => new Date(value).toLocaleDateString(),
    getMe, getOrganisation, isAdmin
  } = host;
  const state = {
    root: null, status: null, properties: [], property: null, brand: null,
    brandAssets: [], selectedBrandId: null, assistant: { open: false, messages: [], job: null, threadId: null }, extractionJob: null, view: 'list', loading: false, loaded: false, query: '',
    type: '', category: '', preparationStatus: '', workflow: '', previewFormat: 'brochure', previewPage: 0, photoDraft: null, upload: null, listScroll: 0, poll: null, pollFailures: 0,
    pendingRefresh: { brand: false, property: false }, campaignHistory: null,
    propertyListLoaded: false, propertyListPending: false, propertyListError: null, loadError: null, brandError: null,
    campaignSelection: { propertyId: null, campaignId: null, assetIds: [], dirty: false }
  };
  const boundRoots = new WeakSet();
  const guided = () => getMe()?.agencyExperience === true;
  const active = () => location.hash === '#agency-brand'
    || (!getMe()?.crmScope && ['properties', 'legacy-properties'].includes(location.hash.slice(1)))
    || Boolean(parseEstateLocation(location.hash));
  const orgId = () => getMe()?.organisationId;
  const date = value => formatDate(typeof value === 'number' ? value * 1000 : value);
  const identity = () => ({ organisationId: orgId(), userId: getMe()?.user?.id ?? getMe()?.userId });
  const voiceEnabled = () => guided() && getMe()?.estateAgents?.voiceEnabled === true;
  let voiceMount;
  let materialMount;
  const formDrafts = createEstateFormDrafts({ request: api, getIdentity: identity, descriptor: draftDescriptor, onRestore: restoreEditorData });
  let loadedOrg;
  let propertyContextVersion = 0;
  let selectedPropertyId = null;
  let propertyFilterRequestVersion = 0;
  let pollGeneration = 0;
  const propertyContext = () => ({ version: propertyContextVersion, propertyId: selectedPropertyId });
  const propertyListContext = () => ({ version: propertyFilterRequestVersion, organisationId: orgId(), query: state.query, type: state.type, category: state.category, preparationStatus: state.preparationStatus, workflow: state.workflow });
  const nextPropertyListRequest = () => {
    propertyFilterRequestVersion += 1;
    return propertyListContext();
  };
  const propertyContextCurrent = expected => estatePropertyContextMatches(expected, propertyContext());
  const beginPropertyContext = (propertyId = null) => {
    propertyContextVersion += 1;
    selectedPropertyId = propertyId;
    state.pendingRefresh.property = false;
    state.loading = false;
    state.campaignHistory = null;
    state.previewFormat = 'brochure'; state.previewPage = 0; state.photoDraft = null; state.upload = null;
    return propertyContext();
  };
  const propertyOperation = (context, work) => estatePropertyOperation(context, propertyContext, work);

  function applyBrandDetail(brand) {
    state.brand = brand;
    if (state.brand) state.brand.job = estateBrandJob(state.brand);
  }

  function applyPropertyDetail(detail, resetAssistant = false) {
    const jobs = estatePropertyJobs(detail);
    for (const campaign of asArray(detail?.campaigns)) {
      const job = jobs.campaignJobs.get(campaign.id);
      if (job) campaign.job = job;
      else delete campaign.job;
    }
    const messages = estateAssistantMessages(asArray(detail?.messages));
    const propertyId = detail?.property?.id || null;
    const campaignId = asArray(detail?.campaigns)[0]?.id || null;
    const availableAssetIds = asArray(detail?.assets).filter(isCampaignSource).map(asset => asset.id);
    if (state.campaignSelection.propertyId !== propertyId || state.campaignSelection.campaignId !== campaignId || !state.campaignSelection.dirty) {
      const persisted = asArray(detail?.campaigns)[0]?.assetIds;
      state.campaignSelection = {
        propertyId,
        campaignId,
        assetIds: Array.isArray(persisted) ? persisted.filter(id => availableAssetIds.includes(id)) : availableAssetIds,
        dirty: false,
      };
    } else {
      state.campaignSelection.assetIds = state.campaignSelection.assetIds.filter(id => availableAssetIds.includes(id));
    }
    state.property = detail;
    state.extractionJob = jobs.extractionJob || null;
    state.assistant = {
      open: resetAssistant ? false : state.assistant.open,
      messages,
      job: jobs.assistantJob || null,
      threadId: resetAssistant ? null : state.assistant.threadId,
    };
  }

  function deactivate() {
    formDrafts.reset();
    voiceMount?.cleanup();
    voiceMount = null;
    materialMount?.cleanup();
    materialMount = null;
    clearTimeout(state.poll);
    pollGeneration += 1;
  }

  function reset() {
    deactivate();
    clearTimeout(state.poll);
    pollGeneration += 1;
    propertyContextVersion += 1;
    propertyFilterRequestVersion += 1;
    selectedPropertyId = null;
    state.campaignHistory = null;
    Object.assign(state, { status: null, properties: [], property: null, brand: null, brandAssets: [], selectedBrandId: null, assistant: { open: false, messages: [], job: null, threadId: null }, extractionJob: null, view: 'list', loading: false, loaded: false, query: '', type: '', category: '', preparationStatus: '', workflow: '', previewFormat: 'brochure', previewPage: 0, photoDraft: null, upload: null, listScroll: 0, pollFailures: 0, pendingRefresh: { brand: false, property: false }, propertyListLoaded: false, propertyListPending: false, propertyListError: null, loadError: null, brandError: null, campaignSelection: { propertyId: null, campaignId: null, assetIds: [], dirty: false } });
    loadedOrg = undefined;
  }

  async function request(path, options) { return api(`/api/estate-agents${path}`, options); }
  async function send(path, data = {}) { return post(`/api/estate-agents${path}`, data); }

  function retryableOperation(name, content, work) {
    const owner = identity();
    const context = propertyContext();
    return estateOperation(owner, name, content, key => {
      const current = identity();
      if (owner.organisationId !== current.organisationId || owner.userId !== current.userId || !propertyContextCurrent(context)) {
        throw new Error('The property or organisation changed. Reopen it to continue.');
      }
      return work(key);
    });
  }

  function operation(name, content, work) {
    if (!guided()) return work(crypto.randomUUID());
    return retryableOperation(name, content, work);
  }

  function saveProperty(path, method, data) {
    const perform = key => request(path, estatePropertyMutationOptions(method, data, key));
    return retryableOperation(`${method}:${path}`, data, perform);
  }

  function draftDescriptor(formId) {
    if (!guided()) return null;
    const property = propertyPayload();
    const version = formId === 'estate-brand-form' ? editableBrandVersion(state.brand?.versions, state.selectedBrandId) : null;
    const campaign = formId === 'estate-campaign-form' ? latestCampaign() : null;
    const specs = {
      'estate-create-form': ['property-create', null, null],
      'estate-details-form': ['property-details', property.id, property.revision],
      'estate-facts-form': ['property-facts', property.id, property.revision],
      'estate-assistant-form': ['property-assistant', property.id, null],
      'estate-brand-form': ['brand', version?.id, version?.revision],
      'estate-campaign-form': ['marketing', campaign && property.id, campaign ? `${campaign.id}:${campaign.revision}:${property.revision}` : null, campaign?.id],
      'estate-campaign-source-form': ['marketing', property.id, property.revision, property.id ? `${property.id}:sources` : null],
    };
    const spec = specs[formId];
    if (!spec || (spec[0] !== 'property-create' && !spec[1])) return null;
    const [kind, resourceId, baseRevision, key = resourceId] = spec;
    return { id: key ? `${kind}:${key}` : kind, kind, resourceId, baseRevision: baseRevision ?? null };
  }

  const sharedCampaignLayout = JSON.stringify({ photo: null, assetIds: null });

  function campaignLayoutData() {
    return JSON.stringify({ photo: state.photoDraft, assetIds: state.campaignSelection.dirty ? state.campaignSelection.assetIds : null });
  }

  function checkpointCampaignLayout() {
    const layout = state.root?.querySelector('#estate-campaign-form [name="layout"], #estate-campaign-source-form [name="layout"]');
    if (!layout) return;
    layout.value = campaignLayoutData();
    layout.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function restoreEditorData(formId, data) {
    if (!['estate-campaign-form', 'estate-campaign-source-form'].includes(formId) || typeof data.layout !== 'string' || data.layout === campaignLayoutData()) return;
    try {
      const campaign = latestCampaign();
      const restored = JSON.parse(data.layout);
      if (!restored || typeof restored !== 'object') return;
      const allowed = new Set(asArray(state.property?.assets).filter(isCampaignSource).map(asset => asset.id));
      const assetIds = Array.isArray(restored.assetIds) ? restored.assetIds.filter(id => allowed.has(id)) : campaign ? asArray(campaign.assetIds).filter(id => allowed.has(id)) : [...allowed];
      state.campaignSelection.assetIds = assetIds;
      state.campaignSelection.dirty = !sameIds(assetIds, campaign ? asArray(campaign.assetIds) : [...allowed]);
      state.photoDraft = campaign && restored.photo?.campaignId === campaign.id ? restored.photo : null;
      const context = propertyContext();
      queueMicrotask(() => { if (propertyContextCurrent(context)) rerender(true); });
    } catch { /* An unsupported draft shape cannot be restored. */ }
  }

  async function recoverAttachedDocuments(context, assets) {
    if (!await refreshProperty(context)) return;
    const documents = asArray(assets).filter(isDocumentSource);
    if (!documents.length || (state.extractionJob && !jobFinished(state.extractionJob.status))) return;
    try {
      await startFactExtraction(documents.map(asset => asset.id), propertyPayload(), context);
    } catch (error) {
      if (propertyContextCurrent(context)) message(`Files attached. Suggestions could not start. ${error.message}`, true);
    }
  }

  function mountMaterial(root) {
    const placeholder = root.querySelector('[data-estate-draft-material]');
    if (!placeholder) {
      materialMount?.cleanup();
      materialMount = null;
      return;
    }
    const current = propertyContext();
    if (materialMount && estatePropertyContextMatches(materialMount.context, current)) {
      if (placeholder !== materialMount.element) placeholder.replaceWith(materialMount.element);
      return;
    }
    materialMount?.cleanup();
    const cleanup = bindEstateDraftMaterial(placeholder, {
      request, organisationId: orgId(), getContext: propertyContext,
      propertyId: current.propertyId,
      onChanged: result => recoverAttachedDocuments(current, result?.assets),
    });
    materialMount = { element: placeholder, context: current, cleanup };
  }

  function mountVoice(root) {
    if (!voiceEnabled()) return;
    const placeholder = root.querySelector('[data-estate-voice]');
    if (!placeholder) {
      voiceMount?.cleanup(); voiceMount = null; return;
    }
    const current = propertyContext();
    if (voiceMount && estatePropertyContextMatches(voiceMount.context, current)) {
      if (placeholder !== voiceMount.element) placeholder.replaceWith(voiceMount.element);
      return;
    }
    voiceMount?.cleanup();
    const cleanup = bindEstateVoice(placeholder, {
      request, draftRequest: api, ...identity(), propertyId: current.propertyId, getContext: propertyContext,
      getPropertyRevision: () => propertyPayload().revision,
      onChanged: () => refreshProperty(current),
      onUseTranscript(job) {
        if (!propertyContextCurrent(current)) return;
        state.extractionJob = job;
        scheduleJobPoll();
      },
    });
    voiceMount = { element: placeholder, context: current, cleanup };
  }

  function badge(value) {
    const normal = String(value || 'draft').toLowerCase().replace(/[^a-z-]/g, '');
    return `<span class="estate-badge estate-badge--${esc(normal)}">${esc(statusLabel(value))}</span>`;
  }

  function empty(title, copy, actionHtml = '') {
    return `<div class="estate-empty"><div class="estate-empty__mark" aria-hidden="true">⌂</div><h2>${esc(title)}</h2><p>${esc(copy)}</p>${actionHtml}</div>`;
  }

  function jobPanel(job, label) {
    if (!job) return '';
    const activeJob = !jobFinished(job.status);
    return `<section class="estate-job" data-job-id="${esc(job.id)}" data-job-label="${esc(label)}"><div><div class="estate-inline"><strong>${esc(label)}</strong>${badge(job.status)}</div>${job.error ? `<p class="estate-job__error">${esc(job.error)}</p>` : ''}</div><div class="estate-job__actions">${activeJob ? `<button class="text-button danger-link" data-estate-cancel-job="${esc(job.id)}">Cancel job</button>` : ''}${job.status === 'failed' ? `<button class="secondary" data-estate-retry-job="${esc(job.id)}">Retry job</button>` : ''}</div></section>`;
  }

  function updateJobPanel(job) {
    const panel = [...state.root.querySelectorAll('[data-job-id]')].find(element => element.dataset.jobId === job.id);
    if (panel) panel.outerHTML = jobPanel(job, panel.dataset.jobLabel);
  }

  function featureSetup() {
    const admin = isAdmin();
    return `<header class="page-heading"><div><p class="eyebrow">ESTATE AGENTS</p><h1>Property marketing</h1><p>Create consistent, reviewable marketing packs for sales, lettings and auctions.</p></div></header>
      <section class="panel estate-setup"><div><h2>Set up your agency workspace</h2><p>Properties, brand rules and campaign approvals are shared with active members of ${esc(getOrganisation()?.name || 'your agency')}.</p></div>
      ${admin ? '<button id="estate-enable">Enable for this agency</button>' : '<p class="estate-callout">An agency owner or administrator needs to enable this workspace.</p>'}</section>`;
  }

  function topbar() {
    if (guided()) {
      if (state.view !== 'list') return '';
      return '<header class="estate-header estate-guided-header"><div><h1>Properties</h1><p class="estate-sharing-label">Shared with your agency</p></div><button type="button" data-estate-create>Add property</button></header>';
    }
    const brandActive = Boolean(state.status?.activeBrandId);
    const section = state.view === 'brand' ? 'Agency brand' : state.view === 'create' ? 'New property' : state.view.startsWith('property:') ? 'Property details' : '';
    return `<nav class="estate-breadcrumb" aria-label="Property workspace"><span>Estate agency</span><span aria-hidden="true">/</span>${section ? `<button class="text-button" data-estate-view="list">Properties</button><span aria-hidden="true">/</span><span aria-current="page">${section}</span>` : '<span aria-current="page">Properties</span>'}</nav>
      <header class="estate-header"><div><h1>Properties</h1><p>Prepare, review and approve your property marketing.</p></div><div class="estate-header__actions">${state.view === 'brand' ? '' : `<button class="secondary" data-estate-view="brand">Agency brand ${brandActive ? '<span class="estate-dot estate-dot--ok" aria-label="Active"></span>' : ''}</button>`}${state.view === 'create' ? '' : '<button data-estate-create><span aria-hidden="true">＋</span> New property</button>'}</div></header>`;
  }

  function welcomePage() {
    if (guided()) return empty('Add your first property', 'Start with an address. Add photographs, documents or a voice note when you are ready.', '<button type="button" data-estate-create>Add property</button>');
    return `<section class="estate-welcome" aria-labelledby="estate-welcome-title">
      <div class="estate-welcome__art"><img src="/images/estate-welcome.webp" width="800" height="600" alt=""></div>
      <div class="estate-welcome__copy"><p class="eyebrow">A PLACE FOR EVERY PROPERTY</p><h2 id="estate-welcome-title">Your next listing<br>starts here.</h2><p>Add a property, confirm the details and create marketing that feels like your agency.</p><button data-estate-create>Add your first property <span aria-hidden="true">→</span></button></div>
      </section>
      <ol class="estate-steps" aria-label="From listing to marketing pack"><li><span aria-hidden="true">01</span><h3>Add the details</h3><p>Address, price and property facts.</p></li><li><span aria-hidden="true">02</span><h3>Make it yours</h3><p>Photography, tone and agency branding.</p></li><li><span aria-hidden="true">03</span><h3>Ready to share</h3><p>Review and approve your marketing pack.</p></li></ol>
      <aside class="estate-brand-prompt"><div><h2>Make every property feel like your brand</h2><p>Set your logo, colours and contact details once.</p></div><button class="text-button" data-estate-view="brand">${state.status?.activeBrandId ? 'Review agency brand' : 'Set up agency brand'} <span aria-hidden="true">→</span></button></aside>`;
  }

  function propertyFilters() {
    return `<section class="estate-filters" aria-label="Property filters">
      <label><span class="sr-only">Search properties</span><input id="estate-search" type="search" value="${esc(state.query)}" placeholder="Search by address…"></label>
      <label><span class="sr-only">Property category</span><select id="estate-category"><option value="">All categories</option>${selectOptions(PROPERTY_CATEGORIES, state.category)}</select></label>
      <label><span class="sr-only">Listing type</span><select id="estate-type"><option value="">All listing types</option>${selectOptions({ sale: 'Sales', letting: 'Lettings', auction: 'Auctions' }, state.type)}</select></label>
      ${guided() ? `<label><span class="sr-only">Preparation status</span><select id="estate-workflow-filter"><option value="">All statuses</option>${selectOptions(estateWorkflowFilters, state.workflow)}</select></label>` : `<label><span class="sr-only">Preparation status</span><select id="estate-status"><option value="">All statuses</option>${['draft','facts_confirmed','campaign_ready','approved','archived'].map(v => `<option value="${v}" ${state.preparationStatus === v ? 'selected' : ''}>${statusLabel(v)}</option>`).join('')}</select></label>`}
    </section>`;
  }

  function listPage() {
    const filtered = Boolean(state.query || state.type || state.category || state.preparationStatus || state.workflow);
    if (state.propertyListPending) {
      return `${topbar()}${propertyFilters()}<div class="estate-loading" aria-live="polite"><span></span><p>Updating properties…</p></div>`;
    }
    if (state.propertyListError) {
      return `${topbar()}${propertyFilters()}${empty('Properties could not be loaded', state.propertyListError, '<button class="secondary" data-estate-retry-list>Try again</button>')}`;
    }
    if (state.propertyListLoaded && !state.properties.length && !filtered) return `${topbar()}${welcomePage()}`;
    const rows = state.properties.map(property => {
      const updated = property.updatedAt || property.createdAt;
      const priceDisplay = property.price != null ? `€${Number(property.price).toLocaleString('en-IE')}` : 'Price not added';
      const photo = safePreviewUrl(property.coverPhotoUrl);
      const factValue = key => {
        const fact = property.facts?.[key];
        return fact && typeof fact === 'object' ? fact.value : fact;
      };
      const details = [property.bedrooms != null ? `${property.bedrooms} beds` : '', property.bathrooms != null ? `${property.bathrooms} baths` : '', factValue('floorArea') ? `${factValue('floorArea')}` : ''].filter(Boolean);
      const workflow = guided() && property.workflow;
      const nextAction = workflow?.action || (property.status === 'approved' ? 'View marketing pack' : property.status === 'campaign_ready' ? 'Review marketing' : 'Continue preparation');
      return `<button class="estate-property" data-estate-property="${esc(property.id)}" data-estate-destination="${workflow?.stage && Object.hasOwn(estatePropertyTabs, workflow.stage) ? workflow.stage : ['approved', 'campaign_ready'].includes(property.status) ? 'campaign' : 'details'}">
        <span class="estate-property__photo ${photo ? '' : 'estate-property__photo--empty'}">${photo ? `<img src="${esc(photo)}" alt="" loading="lazy" data-estate-cover><span class="estate-property__cover-fallback" hidden><span class="estate-property__placeholder" aria-hidden="true">⌂</span><span class="estate-property__photo-note">Photography unavailable</span></span>` : '<span class="estate-property__placeholder" aria-hidden="true">⌂</span><span class="estate-property__photo-note">Photography to follow</span>'}<span class="estate-property__type">${LISTING_TYPES[listingType(property)] || 'For sale'}</span></span>
        <span class="estate-property__main"><small class="estate-property__category">${categoryLabel(property)}</small><strong>${esc(property.address || 'Untitled property')}</strong><span class="estate-property__price">${esc(priceDisplay)}</span>${property.priceQualifier ? `<small>${esc(property.priceQualifier)}</small>` : ''}<span class="estate-property__facts">${details.map(detail => `<span>${esc(detail)}</span>`).join('') || 'Add the property details'}</span><span class="estate-property__status">${badge(property.status)}<small>${updated ? `Updated ${esc(date(updated))}` : ''}</small></span><span class="estate-property__action">${esc(nextAction)}<span aria-hidden="true">→</span></span></span></button>`;
    }).join('');
    return `${topbar()}${propertyFilters()}
      <div class="estate-list-heading"><p>${state.properties.length}${state.properties.length === 200 ? '+' : ''} ${state.properties.length === 1 ? 'property' : 'properties'}${filtered ? ' found' : ''}</p>${filtered ? '<button class="text-button" data-estate-clear-filters>Clear filters <span aria-hidden="true">×</span></button>' : ''}</div>
      <section class="estate-list ${rows ? '' : 'estate-list--empty'}" aria-label="Properties" aria-live="polite">${rows || empty('No matching properties', 'Try another address or clear your filters to see all properties.', '<button class="secondary" data-estate-clear-filters>Clear filters</button>')}</section>`;
  }

  function listingFields(prefix, property) {
    return `<div class="estate-field"><label for="${prefix}-category">Property category</label><select id="${prefix}-category" name="category" ${property ? '' : 'required'}><option value="">${property ? 'Uncategorised' : 'Choose a category'}</option>${selectOptions(PROPERTY_CATEGORIES, property?.category ?? (guided() && !property ? 'residential' : ''))}</select></div>
      <div class="estate-field"><label for="${prefix}-listing-type">Listing type</label><select id="${prefix}-listing-type" name="listingType">${selectOptions(LISTING_TYPES, property ? listingType(property) : 'sale')}</select></div>`;
  }

  function createPage() {
    return `${topbar()}<section class="estate-page"><button class="estate-back text-button" data-estate-view="list">← All properties</button><header>${guided() ? '<h1>Add property</h1><p>Start with the address and listing type.</p>' : '<h2>New property</h2><p>Start with the listing details. You can add source documents and photographs next.</p>'}</header><form id="estate-create-form" class="estate-form panel">
      <div class="estate-field estate-field--wide"><label for="estate-address">Property address</label><input id="estate-address" name="address" autocomplete="street-address" required></div>
      ${listingFields('estate-create', null)}
      ${guided() ? '' : `<div class="estate-field"><label for="estate-price">Asking price or rent</label><input id="estate-price" name="price" inputmode="decimal" placeholder="e.g. 450000"></div>
      <div class="estate-field"><label for="estate-qualifier">Price wording</label><input id="estate-qualifier" name="priceQualifier" placeholder="e.g. Asking price"></div>
      <div class="estate-field"><label for="estate-bedrooms">Bedrooms</label><input id="estate-bedrooms" name="bedrooms" type="number" min="0" max="50"></div>
      <div class="estate-field"><label for="estate-bathrooms">Bathrooms</label><input id="estate-bathrooms" name="bathrooms" type="number" min="0" max="50"></div>`}
      <div class="estate-form__actions"><button type="button" class="secondary" data-estate-view="list">Cancel</button><button type="submit">Create property</button></div></form>${guided() ? estateDraftMaterialPanel() : ''}${voiceEnabled() ? estateVoicePanel({ draftOnly: true }) : ''}</section>`;
  }

  const propertyPayload = () => state.property?.property ?? {};

  function factEntries() {
    const facts = propertyPayload().facts ?? {};
    const defaultStatus = propertyPayload().factsStatus === 'confirmed' ? 'confirmed' : 'proposed';
    const entries = Object.entries(facts).map(([key, raw]) => typeof raw === 'object' && raw !== null ? { status: defaultStatus, key, ...raw, raw } : { key, value: raw, status: defaultStatus });
    for (const suggestion of asArray(propertyPayload().factSuggestions)) {
      const existing = entries.find(entry => entry.key === suggestion.field);
      if (existing) { if (existing.value === '' || existing.value == null) Object.assign(existing, { ...suggestion, key: suggestion.field, status: 'proposed', raw: suggestion }); }
      else entries.push({ ...suggestion, key: suggestion.field, status: 'proposed', raw: suggestion });
    }
    const definitions = [...BASE_FACTS, ...(propertyPayload().marketingType === 'letting' ? LETTING_FACTS : [])];
    for (const [key, label, inputType] of definitions) if (!entries.some(entry => entry.key === key)) entries.push({ key, label, inputType, value: '', status: 'proposed' });
    return entries.map(entry => { const definition = definitions.find(item => item[0] === entry.key); return { label: definition?.[1], inputType: definition?.[2] || 'text', ...entry }; });
  }

  function factValueInput(fact, index) {
    if (fact.inputType === 'boolean') return `<select name="factValue_${index}" data-estate-draft-key="value:${esc(fact.key)}" aria-label="${esc(fact.label || DEFAULT_FACT_LABELS[fact.key] || titleCase(fact.key))}"><option value="" ${fact.value === '' || fact.value == null ? 'selected' : ''}>Not specified</option><option value="true" ${fact.value === true || fact.value === 'true' ? 'selected' : ''}>Yes</option><option value="false" ${fact.value === false || fact.value === 'false' ? 'selected' : ''}>No</option></select>`;
    return `<input name="factValue_${index}" data-estate-draft-key="value:${esc(fact.key)}" type="${fact.inputType === 'date' ? 'date' : 'text'}" value="${esc(fact.value ?? '')}" aria-label="${esc(fact.label || DEFAULT_FACT_LABELS[fact.key] || titleCase(fact.key))}">`;
  }

  function factSource(fact) {
    const voice = fact.voiceSource;
    if (voice && Number.isFinite(voice.start) && Number.isFinite(voice.end) && voice.start >= 0 && voice.end > voice.start) {
      const source = asArray(state.property?.assets).find(item => item.id === voice.sourceAssetId && item.kind === 'voice_note');
      if (source) {
        const start = Math.floor(voice.start);
        const elapsed = `${Math.floor(start / 60)}:${String(start % 60).padStart(2, '0')}`;
        const route = `/api/estate-agents/properties/${safeId(propertyPayload().id)}/voice-notes/${safeId(source.id)}/audio#t=${voice.start},${voice.end}`;
        return `<span class="estate-fact-source">${esc(source.filename)} at ${elapsed}${fact.sourceText ? ` · ${esc(fact.sourceText)}` : ''}<audio controls preload="none" aria-label="Play source at ${elapsed}" src="${esc(route)}"></audio></span>`;
      }
    }
    const asset = asArray(state.property?.assets).find(item => item.id === fact.sourceAssetId);
    const url = safeAssetUrl(asset);
    if (asset && url) return `Source: <a href="${esc(url)}${Number.isInteger(fact.page) && asset.contentType === 'application/pdf' ? `#page=${fact.page}` : ''}" target="_blank" rel="noopener">View ${esc(asset.filename)}</a>${fact.page ? `, page ${esc(fact.page)}` : ''}${fact.sourceText ? ` · ${esc(fact.sourceText)}` : ''}`;
    if (fact.sourceText) return `Source: ${esc(fact.sourceText)}${fact.page ? `, page ${esc(fact.page)}` : ''}`;
    return 'Entered by agency';
  }

  function factAlternatives(fact, index, conflicts) {
    if (!guided() || (!fact.conflict && !conflicts.some(item => item.field === fact.key))) return '';
    const alternatives = asArray(propertyPayload().factSuggestions)
      .map((suggestion, position) => ({ suggestion, position }))
      .filter(({ suggestion }) => suggestion.field === fact.key);
    if (!alternatives.length || (alternatives.length === 1 && alternatives[0].suggestion.value === fact.value)) return '';
    return `<ul class="estate-fact-alternatives" aria-label="Values from sources">${alternatives.map(({ suggestion, position }) => `<li>
      <strong>${esc(typeof suggestion.value === 'boolean' ? (suggestion.value ? 'Yes' : 'No') : suggestion.value)}</strong>
      <span>${factSource(suggestion)}</span>
      <button type="button" class="text-button" data-estate-fact-alternative="${position}" data-estate-fact-index="${index}">Use this value</button>
    </li>`).join('')}</ul>`;
  }

  function detailsTab(property) {
    const entries = factEntries();
    const populated = entries.filter(f => f.value !== '' && f.value != null);
    const confirmed = populated.filter(f => f.status === 'confirmed').length;
    const evidence = estateFactEvidence(property.factConflicts);
    const evidenceList = items => `<ul>${items.map(item => { const sources = asArray(item.sourceAssetIds).map(id => asArray(state.property?.assets).find(asset => asset.id === id)?.filename).filter(Boolean); return `<li>${item.field && item.field !== 'source_evidence' ? `<strong>${esc(DEFAULT_FACT_LABELS[item.field] || titleCase(item.field))}:</strong> ` : ''}${esc(item.message || 'Review the source evidence.')}${sources.length ? ` <small>Sources: ${esc(sources.join(', '))}</small>` : ''}</li>`; }).join('')}</ul>`;
    const details = `<form id="estate-details-form" class="panel estate-form">
      <div class="estate-field estate-field--wide"><label for="estate-detail-address">Address</label><input id="estate-detail-address" name="address" required value="${esc(property.address || '')}"></div>
      ${listingFields('estate-detail', property)}
      <div class="estate-field"><label for="estate-detail-price">Price or rent</label><input id="estate-detail-price" name="price" inputmode="decimal" value="${esc(property.price ?? '')}"></div>
      <div class="estate-field"><label for="estate-detail-qualifier">Price wording</label><input id="estate-detail-qualifier" name="priceQualifier" value="${esc(property.priceQualifier || '')}"></div>
      <div class="estate-field"><label for="estate-detail-beds">Bedrooms</label><input id="estate-detail-beds" name="bedrooms" type="number" min="0" value="${esc(property.bedrooms ?? '')}"></div>
      <div class="estate-field"><label for="estate-detail-baths">Bathrooms</label><input id="estate-detail-baths" name="bathrooms" type="number" min="0" value="${esc(property.bathrooms ?? '')}"></div>
      <div class="estate-form__actions"><button type="submit">Save details</button></div></form>`;
    const factRow = ({ fact, index }) => `<div class="estate-fact"><input type="checkbox" name="fact" value="${index}" data-estate-draft-key="confirm:${esc(fact.key)}" ${fact.status === 'confirmed' ? 'checked' : ''} aria-label="Confirm ${esc(fact.label || DEFAULT_FACT_LABELS[fact.key] || titleCase(fact.key))}"><span><label>${esc(fact.label || DEFAULT_FACT_LABELS[fact.key] || titleCase(fact.key))}${factValueInput(fact,index)}</label><small>${factSource(fact)}${fact.conflict ? ' · Conflict needs review' : ''}</small>${factAlternatives(fact, index, evidence.conflicts)}</span></div>`;
    const required = property.workflow?.requiredFactKeys || [];
    const groups = estateReviewGroups(entries, evidence.conflicts, required);
    const group = (label, items) => items.length ? `<section class="estate-review-group"><h3>${label}</h3><div class="estate-facts">${items.map(factRow).join('')}</div></section>` : '';
    const guidedFacts = `${group('Conflicting details', groups.conflicts)}${group('Required details', groups.missing)}${group('Suggested details', groups.proposals)}
      ${groups.additional.length ? `<details data-estate-disclosure="additional-details"><summary>Confirmed and optional details</summary><div class="estate-facts">${groups.additional.map(factRow).join('')}</div></details>` : ''}`;
    const facts = `<section class="panel" id="estate-fact-review" tabindex="-1"><div class="panel-heading"><div><h2>${guided() ? 'Check details' : 'Fact review'}</h2><p>${confirmed} of ${populated.length} supplied facts confirmed.</p></div></div>
      ${evidence.notices.length ? `<div class="estate-source-evidence"><strong>Source evidence notice</strong>${evidenceList(evidence.notices)}</div>` : ''}
      ${evidence.conflicts.length ? `<div class="estate-warning"><strong>Source conflicts need review</strong>${evidenceList(evidence.conflicts)}</div>` : ''}
      <form id="estate-facts-form">${guided() ? guidedFacts : `<div class="estate-facts">${entries.map((fact, index) => factRow({ fact, index })).join('')}</div>`}<button type="submit" class="secondary">${guided() ? 'Confirm reviewed facts' : 'Save and confirm reviewed facts'}</button></form></section>`;
    return guided()
      ? `<section class="estate-detail-grid">${facts}<details class="panel" data-estate-disclosure="listing-details" ${!populated.length ? 'open' : ''}><summary>Edit listing details</summary>${details}</details></section>`
      : `<section class="estate-detail-grid">${details}${facts}</section>`;
  }

  function uploadResults() {
    const entries = state.upload?.entries;
    if (!guided() || !entries?.length) return '';
    return `<section class="estate-upload-results" aria-label="Upload results">
      <ul aria-live="polite">${entries.map(entry => `<li><strong>${esc(entry.file.name)}</strong> · ${esc(entry.error || statusLabel(entry.status))}</li>`).join('')}</ul>
      ${entries.some(entry => entry.status === 'failed') && !entries.some(entry => entry.status === 'uploading') ? '<button type="button" class="secondary" data-estate-retry-upload>Retry failed files</button>' : ''}
      ${state.upload.extractionError ? `<p class="estate-warning">${esc(state.upload.extractionError)} Use Suggest details to try again.</p>` : ''}
    </section>`;
  }

  function assetsTab(_property) {
    const assets = asArray(state.property?.assets);
    const hasDocuments = assets.some(isDocumentSource);
    return `<section class="panel"><div class="panel-heading"><div><h2>${guided() ? 'Photos & documents' : 'Property assets'}</h2><p>Add photographs, floor plans and documents that support the property details.</p></div><label class="upload-label button secondary">Add files<input id="estate-property-upload" type="file" ${guided() && state.upload?.running ? 'disabled' : ''} multiple accept="image/jpeg,image/png,application/pdf,.docx"></label></div>
      <div class="estate-upload-kind"><label for="estate-asset-kind">Upload as</label><select id="estate-asset-kind">${guided() ? '<option value="automatic">Automatic</option>' : ''}<option value="photo">Photographs</option><option value="floor_plan">Floor plan</option><option value="particulars">Existing particulars</option><option value="ber">BER certificate</option><option value="other">Other property details</option></select></div>
      ${uploadResults()}
      ${jobPanel(state.extractionJob, guided() ? 'Suggest details' : 'Fact extraction')}${assets.length ? `<ul class="estate-assets">${assets.map(asset => { const url = safeAssetUrl(asset); const thumbnail = url && ['image/png','image/jpeg'].includes(asset.contentType) ? `<img class="estate-asset-thumb" src="${esc(url)}" alt="">` : `<span class="file-icon">${esc((asset.filename?.split('.').pop() || 'FILE').toUpperCase())}</span>`; return `<li>${thumbnail}<span><strong>${esc(asset.filename)}</strong><small>${esc(statusLabel(asset.kind))}${asset.bytes ? ` · ${esc(size(asset.bytes))}` : ''}</small></span><span class="estate-asset-actions">${url ? `<a class="icon-button" href="${esc(url)}" target="_blank" rel="noopener" aria-label="View ${esc(asset.filename)} source">${ghostIcon('external')}</a>` : ''}<button class="text-button danger-link" data-estate-delete-asset="${esc(asset.id)}" data-filename="${esc(asset.filename)}">Delete</button></span></li>`; }).join('')}</ul>${hasDocuments ? `<div class="estate-form__actions"><button class="secondary" data-estate-extract ${state.extractionJob && !jobFinished(state.extractionJob.status) ? 'disabled' : ''}>${state.extractionJob && !jobFinished(state.extractionJob.status) ? 'Extracting facts…' : guided() ? 'Suggest details' : 'Extract facts from sources'}</button></div>` : ''}` : empty('No property assets yet', 'Upload the source files that support the property facts and campaign.')}</section>${guided() ? estateDraftMaterialPanel({ existing: true }) : ''}${voiceEnabled() ? estateVoicePanel() : ''}`;
  }

  function campaignFiles(campaign) {
    const files = asArray(campaign.files).filter(file => file.kind !== 'preview');
    return files.length ? `<ul class="estate-output-list">${files.map(file => `<li><span><strong>${esc(file.filename)}</strong><small>${esc(file.filename?.split('.').pop()?.toUpperCase() || 'FILE')}${file.bytes ? ` · ${esc(size(file.bytes))}` : ''}</small></span>${campaign.status === 'approved' && file.downloadUrl ? `<a class="icon-button" href="${esc(file.downloadUrl)}" download aria-label="Download ${esc(file.filename)}">${ghostIcon('download')}</a>` : '<span class="estate-muted">Available after approval</span>'}</li>`).join('')}</ul>` : '<p class="estate-muted">Outputs will appear here when generation finishes.</p>';
  }

  function campaignAssetSelector(campaign) {
    const assets = asArray(state.property?.assets).filter(isCampaignSource);
    const selected = new Set(state.campaignSelection.assetIds);
    const summary = estateCampaignAssetSummary(assets, state.campaignSelection.assetIds);
    const invalid = summary.tooLarge || summary.tooMany;
    const limitMessage = summary.tooLarge
      ? 'Selected property assets exceed 20 MB. Remove or optimise files before generating.'
      : summary.tooMany ? 'Select no more than 100 property assets.' : '';
    return `<section class="panel estate-campaign-assets"><div class="panel-heading"><div><h2>Campaign source assets</h2><p>Choose the property files supplied to campaign generation. Required active-brand files are added automatically.</p></div><strong class="${invalid ? 'estate-selection-total--invalid' : ''}">${esc(summary.bytes ? size(summary.bytes) : '0 KB')} selected</strong></div>
      ${assets.length ? `<div class="estate-selection-actions"><button type="button" class="text-button" data-estate-assets-all>Select all</button><button type="button" class="text-button" data-estate-assets-none>Clear selection</button></div><ul class="estate-assets estate-campaign-asset-list">${assets.map(asset => `<li><label><input type="checkbox" data-estate-campaign-asset="${esc(asset.id)}" ${selected.has(asset.id) ? 'checked' : ''}><span class="file-icon">${esc((asset.filename?.split('.').pop() || 'FILE').toUpperCase())}</span><span><strong>${esc(asset.filename)}</strong><small>${esc(statusLabel(asset.kind))}${asset.bytes ? ` · ${esc(size(asset.bytes))}` : ''}</small></span></label></li>`).join('')}</ul>` : '<p class="estate-muted">No property assets are attached. You can generate from confirmed facts and the active brand only.</p>'}
      ${limitMessage ? `<p class="estate-warning">${esc(limitMessage)}</p>` : '<p class="estate-muted">The server also checks the combined size after adding required brand files.</p>'}
      ${campaign ? `<div class="estate-form__actions"><button class="secondary" ${guided() ? 'type="submit" form="estate-campaign-form"' : 'data-estate-save-assets'} ${!state.campaignSelection.dirty || invalid ? 'disabled' : ''}>Save selection and regenerate previews</button></div>` : ''}</section>`;
  }

  function campaignPreview(previews, copy) {
    const formats = estatePreviewGroups(previews);
    const options = { brochure: 'Brochure', window: 'Window card', social: 'Social formats', copy: 'Listing copy', ...(formats.other.length ? { other: 'Other previews' } : {}) };
    const format = Object.hasOwn(options, state.previewFormat) ? state.previewFormat : 'brochure';
    const files = formats[format] || [];
    const index = Math.min(state.previewPage, Math.max(0, files.length - 1));
    const preview = files[index];
    const src = safePreviewUrl(preview?.previewUrl);
    return `<section class="panel estate-marketing-panel" aria-label="Marketing preview">
      <h2>Marketing preview</h2>
      <nav class="estate-marketing-tabs" aria-label="Preview format">${Object.entries(options).map(([key, label]) => `<button type="button" class="secondary" data-estate-preview-format="${key}" aria-pressed="${format === key}">${label}</button>`).join('')}</nav>
      ${format === 'copy' ? `<h3>${esc(copy.headline || 'Listing copy')}</h3><p>${esc(copy.description || 'Listing copy will appear here when it is ready.')}</p>${asArray(copy.features).length ? `<ul>${copy.features.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}`
        : src ? `<figure class="estate-marketing-preview"><img src="${esc(src)}" alt="${esc(options[format])} preview, page ${index + 1}" data-estate-preview-image><p hidden>Preview could not be loaded.</p></figure>`
        : '<p class="estate-muted">This preview is not available yet.</p>'}
      ${files.length > 1 ? `<div class="estate-marketing-pages"><button type="button" class="icon-button" aria-label="Previous page" data-estate-preview-page="${index - 1}" ${index === 0 ? 'disabled' : ''}>${ghostIcon('previous')}</button><span aria-live="polite">${index + 1} of ${files.length}</span><button type="button" class="icon-button" aria-label="Next page" data-estate-preview-page="${index + 1}" ${index === files.length - 1 ? 'disabled' : ''}>${ghostIcon('next')}</button></div>` : ''}
    </section>`;
  }

  function campaignTab(property) {
    const campaigns = asArray(state.property?.campaigns);
    const currentIds = new Set(campaigns.map(campaign => campaign.id));
    const versions = [...campaigns, ...asArray(state.campaignHistory?.versions).filter(campaign => !currentIds.has(campaign.id))];
    const latest = campaigns[0];
    const selection = estateCampaignAssetSummary(asArray(state.property?.assets), state.campaignSelection.assetIds);
    const selectionInvalid = selection.tooLarge || selection.tooMany;
    const factsConfirmed = property.factsStatus === 'confirmed';
    if (!latest && guided()) {
      const next = !factsConfirmed ? '<button type="button" data-estate-tab="details">Check property details</button>'
        : !state.status?.activeBrandId ? '<button type="button" data-estate-view="brand">View agency brand</button>'
        : `<button type="button" data-estate-generate ${selectionInvalid ? 'disabled' : ''}>Create marketing pack</button>`;
      const description = !factsConfirmed ? 'Confirm the property details first.'
        : !state.status?.activeBrandId ? 'An administrator needs to approve the agency brand first.'
        : 'Create the brochure, window card, social images and listing copy from the confirmed details.';
      return `<section class="panel">${empty('Create a marketing pack', description, next)}</section><details class="panel" data-estate-disclosure="campaign-sources"><summary>Choose source material</summary><form id="estate-campaign-source-form"><textarea name="layout" hidden aria-label="Source selection">${esc(sharedCampaignLayout)}</textarea>${campaignAssetSelector(null)}</form></details>`;
    }
    if (!latest) return `${campaignAssetSelector(null)}<section class="panel">${empty('No campaign yet', state.status?.activeBrandId ? 'Generate a full pack from the confirmed property facts and active agency brand.' : 'An agency administrator must approve a brand specification before a campaign can be generated.', state.status?.activeBrandId ? `<button data-estate-generate ${selectionInvalid ? 'disabled' : ''}>Generate campaign pack</button>` : '<button class="secondary" data-estate-view="brand">Set up agency brand</button>')}</section>`;
    const copy = latest.content || {};
    const previews = asArray(latest.files).filter(file => file.previewUrl);
    const photoAssets = estateCampaignPhotos(state.property?.assets, state.campaignSelection.assetIds);
    const photoDraft = guided() && state.photoDraft?.campaignId === latest.id ? state.photoDraft : null;
    const photoOrder = reconcileEstatePhotoOrder(photoAssets, photoDraft?.photoOrder || latest.photoOrder);
    const crops = photoDraft?.crops || latest.crops;
    const orderIndex = new Map(photoOrder.map((id, index) => [id, index]));
    const orderedPhotos = [...photoAssets].sort((a, b) => orderIndex.get(a.id) - orderIndex.get(b.id));
    const issues = asArray(latest.issues);
    const approval = estateCampaignApprovalState({
      ...latest, stale: latest.stale || (latest.propertyRevision != null && latest.propertyRevision !== property.revision),
    });
    const header = `<section class="estate-campaign-head panel"><div><div class="estate-inline"><h2>Campaign version ${esc(latest.version)}</h2>${badge(latest.status)}</div><p>Uses property revision ${esc(latest.propertyRevision)} and brand specification ${esc(latest.brandVersionId)}.</p></div>${approval.approvalEligible ? `<button data-estate-approve ${state.campaignSelection.dirty ? 'disabled title="Save the source selection before approval"' : ''}>Approve campaign</button>` : ''}</section>`;
    const canRegenerate = factsConfirmed && Boolean(state.status?.activeBrandId) && !selectionInvalid;
    const recoveryAction = !factsConfirmed ? '<button type="button" class="secondary" data-estate-tab="details">Check property details</button>'
      : !state.status?.activeBrandId ? '<button type="button" class="secondary" data-estate-view="brand">View agency brand</button>'
      : `<button type="button" class="secondary" data-estate-regenerate ${!canRegenerate ? 'disabled' : ''}>Create a new preview</button>`;
    const missingPrerequisite = !factsConfirmed ? 'Confirm the property details first.'
      : !state.status?.activeBrandId ? 'An administrator needs to activate the agency brand first.'
      : selectionInvalid ? 'Reduce the source material below the processing limit first.'
      : 'Create a new preview using the current details and brand.';
    const stale = approval.stale ? `<section class="estate-warning"><strong>This campaign is out of date</strong><p>${missingPrerequisite}</p><div class="estate-form__actions">${recoveryAction}</div></section>` : '';
    const failedWithoutRetry = !approval.stale && latest.status === 'failed' && latest.job?.status !== 'failed';
    const recovery = failedWithoutRetry ? `<section class="estate-warning"><strong>Preview generation ended</strong><p>${missingPrerequisite}</p><div class="estate-form__actions">${recoveryAction}</div></section>` : '';
    const job = jobPanel(latest.job,'Campaign generation');
    const blockingIssues = issues.filter(issue => issue.blocking !== false);
    const issueHeading = blockingIssues.length ? `${blockingIssues.length} item${blockingIssues.length === 1 ? '' : 's'} to resolve before approval` : 'Review notes';
    const issuesPanel = issues.length ? `<section class="estate-warning"><strong>${issueHeading}</strong><ul>${issues.map(issue => `<li>${esc(issue.message)}</li>`).join('')}</ul></section>` : '';
    const draftPreviews = previews.length ? `<section class="panel"><div class="panel-heading"><div><h2>Draft previews</h2><p>Check the rendered brochure, window card and social formats before approval.</p></div></div><div class="estate-campaign-previews">${previews.map(preview => { const src = safePreviewUrl(preview.previewUrl); return `<figure>${src ? `<img src="${esc(src)}" alt="Draft preview: ${esc(preview.filename)}">` : '<div class="estate-preview-unavailable">Preview unavailable</div>'}<figcaption><strong>${esc(preview.filename)}</strong><span>Draft preview</span></figcaption></figure>`; }).join('')}</div></section>` : '';
    const copyEditor = `<form id="estate-campaign-form" class="estate-campaign-grid">${guided() ? `<textarea name="layout" hidden aria-label="Photo and source edits">${esc(sharedCampaignLayout)}</textarea>` : ''}<section class="panel"><h2>Listing copy</h2><label for="estate-headline">Headline</label><input id="estate-headline" name="headline" value="${esc(copy.headline || '')}"><label for="estate-description">Description</label><textarea id="estate-description" name="description" rows="10">${esc(copy.description || '')}</textarea><label for="estate-features">Features <small>One per line</small></label><textarea id="estate-features" name="features" rows="7">${esc(asArray(copy.features).join('\n'))}</textarea></section>
      <section class="panel"><h2>Supporting copy</h2><label for="estate-social">Social captions <small>Separate captions with a blank line</small></label><textarea id="estate-social" name="socialCaptions" rows="8">${esc(asArray(copy.socialCaptions).join('\n\n'))}</textarea><label for="estate-approval-email">Vendor or landlord approval email</label><textarea id="estate-approval-email" name="approvalEmail" rows="10">${esc(copy.approvalEmail || '')}</textarea><div class="estate-form__actions"><button type="submit" class="secondary">${guided() ? 'Save changes and update preview' : 'Save campaign copy'}</button></div></section></form>`;
    const photoEditor = `<section class="panel"><h2>Photograph order and crop</h2><p class="estate-muted">Campaign layouts use this order. Crop focus keeps the important area visible across formats.</p>${orderedPhotos.length ? `<ol class="estate-photo-order">${orderedPhotos.map((asset, index) => { const previewUrl = safeAssetUrl(asset); return `<li><span class="estate-photo-thumb">${previewUrl ? `<img src="${esc(previewUrl)}" alt="">` : '<span aria-hidden="true">IMG</span>'}</span><span><strong>${esc(asset.filename)}</strong><label>Crop focus <select data-estate-crop="${esc(asset.id)}"><option value="centre" ${(crops?.[asset.id] || 'centre') === 'centre' ? 'selected' : ''}>Centre</option><option value="top" ${crops?.[asset.id] === 'top' ? 'selected' : ''}>Top</option><option value="bottom" ${crops?.[asset.id] === 'bottom' ? 'selected' : ''}>Bottom</option><option value="left" ${crops?.[asset.id] === 'left' ? 'selected' : ''}>Left</option><option value="right" ${crops?.[asset.id] === 'right' ? 'selected' : ''}>Right</option></select></label></span><span class="estate-photo-actions"><button type="button" class="icon-button" data-estate-photo-up="${esc(asset.id)}" ${index === 0 ? 'disabled' : ''} aria-label="Move ${esc(asset.filename)} up">${ghostIcon('up')}</button><button type="button" class="icon-button" data-estate-photo-down="${esc(asset.id)}" ${index === orderedPhotos.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(asset.filename)} down">${ghostIcon('down')}</button></span></li>`; }).join('')}</ol>` : '<p class="estate-muted">Add photographs in Assets to control their order.</p>'}${guided() ? `<div class="estate-form__actions"><button type="submit" form="estate-campaign-form" ${photoDraft ? '' : 'disabled'}>Save changes and update preview</button></div>` : ''}</section>`;
    const versionHistory = `<section class="panel"><div class="panel-heading"><div><h2>Versions</h2><p>Approved exports remain tied to their original property and brand versions.</p></div>${latest.status === 'approved' ? '<button class="secondary" data-estate-generate>Create new version</button>' : ''}</div><ol class="estate-timeline">${versions.map(c => `<li><span class="estate-timeline__dot"></span><div><strong>Version ${esc(c.version)}</strong> ${badge(guided() && c.status === 'approved' && c.id !== latest.id ? 'previous approved version' : c.status)}<small>${c.approvedAt ? `Approved ${esc(date(c.approvedAt))}${c.approvedBy && c.approvedBy === identity().userId ? ' by you' : c.approvedByName ? ` by ${esc(c.approvedByName)}` : ''}` : c.createdAt ? `Created ${esc(date(c.createdAt))}` : ''}</small>${guided() && c.status === 'approved' && c.id !== latest.id ? campaignFiles(c) : ''}</div></li>`).join('')}</ol>${nextCampaignCursor() ? '<button type="button" class="secondary" data-estate-older-campaigns>Load older versions</button>' : ''}</section>`;
    if (!guided()) return `${header}${stale}${recovery}${job}${issuesPanel}${draftPreviews}${campaignAssetSelector(latest)}${copyEditor}<section class="estate-campaign-grid">${photoEditor}<section class="panel"><h2>Campaign files</h2>${campaignFiles(latest)}</section></section>${versionHistory}`;
    const canApprove = approval.approvalEligible && !state.campaignSelection.dirty && !photoDraft;
    return `${job}${stale}${recovery}${issuesPanel}${campaignPreview(previews, copy)}
      <section class="panel estate-marketing-version"><div><h2>Version ${esc(latest.version)} ${badge(approval.stale && latest.status === 'approved' ? 'previous version' : latest.status)}</h2>${latest.approvedAt ? `<p>Approved ${esc(date(latest.approvedAt))}</p>` : ''}</div>
      ${canApprove ? '<button type="button" data-estate-approve>Approve marketing pack</button>' : ''}
      ${latest.status === 'approved' ? `<div id="estate-approved-files" tabindex="-1">${campaignFiles(latest)}</div>` : ''}</section>
      <div class="estate-marketing-tools">
      <details class="panel" data-estate-disclosure="edit-copy"><summary>Edit text</summary>${copyEditor}</details>
      <details class="panel" data-estate-disclosure="edit-photos"><summary>Arrange photos</summary>${photoEditor}</details>
      <details class="panel" data-estate-disclosure="campaign-sources"><summary>Choose source material</summary>${campaignAssetSelector(latest)}</details>
      <details class="panel" data-estate-disclosure="versions"><summary>Version history</summary>${versionHistory}</details>
      </div>`;
  }

  function historyTab() {
    const events = asArray(state.property?.history);
    const fallback = asArray(state.property?.campaigns).map(c => ({ action: `Campaign version ${c.version} ${c.status}`, createdAt: c.approvedAt || c.createdAt, actorUserId: c.approvedBy }));
    const items = events.length ? events : fallback;
    const labels = {
      'property.created': 'Property created',
      'property.updated': 'Property details updated',
      'property.facts_confirmed': 'Property details confirmed',
      'asset.uploaded': 'File added',
      'asset.deleted': 'File removed',
      'campaign.revision_created': 'New marketing version created',
      'campaign.approved': 'Marketing pack approved',
    };
    const eventLabel = event => labels[event.action] || (event.action?.includes('.') ? titleCase(event.action.replaceAll('.', ' ')) : event.action) || 'Property updated';
    const actorLabel = event => event.actorUserId === identity().userId && event.actorUserId ? 'You' : event.actorName || '';
    return `<section class="panel"><h2>${guided() ? 'Property activity' : 'Property history'}</h2>${items.length ? `<ol class="estate-timeline estate-timeline--history">${items.map(event => `<li><span class="estate-timeline__dot"></span><div><strong>${esc(eventLabel(event))}</strong><small>${event.createdAt ? esc(date(event.createdAt)) : ''}${actorLabel(event) ? ` · ${esc(actorLabel(event))}` : ''}</small></div></li>`).join('')}</ol>` : '<div class="empty"><strong>No history yet.</strong></div>'}</section>`;
  }

  function propertyPage() {
    const property = propertyPayload();
    const priceDisplay = property.price != null ? `${property.priceQualifier ? `${property.priceQualifier} ` : ''}€${Number(property.price).toLocaleString()}` : '';
    const tab = state.view.startsWith('property:') ? state.view.split(':')[1] : 'details';
    const page = { details: detailsTab, assets: assetsTab, campaign: campaignTab, history: historyTab }[tab] || detailsTab;
    const listingSummary = [categoryLabel(property), LISTING_TYPES[listingType(property)], priceDisplay].filter(Boolean).join(' · ');
    if (guided()) return `<section class="estate-page estate-guided-property">
      <button type="button" class="estate-back text-button" data-estate-view="list">← All properties</button>
      <header class="estate-property-heading"><div><div class="estate-inline"><h1>${esc(property.address || 'Untitled property')}</h1>${badge(property.status)}</div><p>${esc(listingSummary)}</p><span class="estate-sharing-label">Shared with your agency</span></div>
      ${state.assistant.open ? '' : '<button type="button" class="secondary" data-estate-assistant aria-expanded="false" aria-controls="estate-property-assistant">Open property assistant</button>'}</header>
      <div data-estate-archive></div>
      ${renderEstateWorkflow(property.workflow, tab, esc)}
      ${state.assistant.open ? assistantPanel() : ''}
      <nav class="estate-tabs" aria-label="Property">${Object.entries(estatePropertyTabs).map(([key, label]) => `<button type="button" data-estate-tab="${key}"${key === tab ? ' aria-current="page"' : ''}>${label}</button>`).join('')}</nav>
      <div id="estate-step-content" tabindex="-1">${page(property)}</div>
    </section>`;
    return `${topbar()}<section class="estate-page"><button class="estate-back text-button" data-estate-view="list">← All properties</button><header class="estate-property-heading"><div><div class="estate-inline"><h2>${esc(property.address || 'Untitled property')}</h2>${badge(property.status)}</div><p>${esc(listingSummary)}</p></div>${state.assistant.open ? '' : '<button type="button" class="secondary" data-estate-assistant aria-expanded="false" aria-controls="estate-property-assistant">Open property assistant</button>'}</header><div data-estate-archive></div>${state.assistant.open ? assistantPanel() : ''}<nav class="estate-tabs" aria-label="Property"><button data-estate-tab="details" ${tab === 'details' ? 'aria-current="page"' : ''}>Details</button><button data-estate-tab="assets" ${tab === 'assets' ? 'aria-current="page"' : ''}>Assets <span>${asArray(state.property?.assets).length}</span></button><button data-estate-tab="campaign" ${tab === 'campaign' ? 'aria-current="page"' : ''}>Campaign</button><button data-estate-tab="history" ${tab === 'history' ? 'aria-current="page"' : ''}>History</button></nav>${page(property)}</section>`;
  }

  function assistantPanel() {
    const messages = state.assistant.messages;
    return `<aside id="estate-property-assistant" class="estate-assistant panel" aria-label="Property assistant"><div class="panel-heading"><div><h2>Property assistant</h2><p>${guided() ? 'Shared with your agency' : 'Grounded in this property’s confirmed facts and agency assets.'}</p></div><button type="button" class="icon-button" data-estate-assistant aria-label="Close property assistant" aria-expanded="true" aria-controls="estate-property-assistant">${ghostIcon('remove')}</button></div>${jobPanel(state.assistant.job,'Assistant request')}<div class="estate-assistant__messages" aria-live="polite">${messages.length ? messages.map(item => `<article class="estate-assistant__message estate-assistant__message--${item.role === 'user' ? 'user' : 'assistant'}"><strong>${item.role === 'user' ? 'You' : 'Assistant'}</strong><p>${esc(item.text)}</p></article>`).join('') : '<p class="estate-muted">Ask for copy changes, an asset check or help resolving a campaign issue.</p>'}</div><form id="estate-assistant-form"><label class="sr-only" for="estate-assistant-message">Message</label><textarea id="estate-assistant-message" name="message" rows="3" required placeholder="Ask about this property…"></textarea><button type="submit" ${state.assistant.job && !jobFinished(state.assistant.job.status) ? 'disabled' : ''}>Send</button></form></aside>`;
  }

  function specSummary(version) {
    const spec = version?.specification || {};
    const colours = Object.entries(spec.colours || {}).map(([name, value]) => ({ name, value }));
    const fonts = Object.entries(spec.typography || {}).map(([role, style]) => ({ role, ...(style || {}) }));
    const layouts = Object.entries(spec.layouts || {}).flatMap(([market, set]) => Object.entries(set || {}).map(([name, layout]) => `${titleCase(market)} ${titleCase(name)} ${layout.width}×${layout.height}${layout.unit}${layout.template ? ` (${layout.template})` : ''}`));
    const evidence = asArray(spec.evidence);
    return `<div class="estate-spec-grid"><section><h3>Typography</h3>${fonts.length ? fonts.map(f => `<p><strong>${esc(titleCase(f.role))}</strong><br>${esc(f.family)}${asArray(f.fallbacks).length ? `, ${esc(f.fallbacks.join(', '))}` : ''}</p>`).join('') : '<p>Typography will be proposed from your examples.</p>'}</section><section><h3>Colour palette</h3>${colours.length ? `<div class="estate-swatches">${colours.map(c => `<span title="${esc(titleCase(c.name))}" style="--swatch:${safeColour(c.value)}"><i></i><small>${esc(c.value)}</small></span>`).join('')}</div>` : '<p>Colours will be proposed from your examples.</p>'}</section><section><h3>Layouts</h3><p>${esc(layouts.join(', ') || 'A4 brochure, A3 window card and social formats')}</p></section><section><h3>Evidence and rules</h3><p>${esc(`${evidence.filter(item => item.status === 'observed').length} observed · ${evidence.filter(item => item.status === 'proposed').length} proposed`)}</p></section></div>`;
  }

  function brandEditor(version) {
    if (!isAdmin() || !version?.specification || !EDITABLE_BRAND_STATUSES.has(version.status)) return '';
    const spec = version.specification; const colours = spec.colours || {}; const typography = spec.typography || {}; const layouts = spec.layouts || {};
    const logos = spec.logos;
    const logoFields = logos?.primaryAssetId ? `
      <div class="estate-field"><label for="estate-logo-placement">Logo placement</label><select id="estate-logo-placement" name="logoPlacement">${['top-left','top-centre','top-right','bottom-left','bottom-centre','bottom-right'].map(value => `<option value="${value}" ${value === logos.placement ? 'selected' : ''}>${titleCase(value)}</option>`).join('')}</select><small>Editorial A4 requires a top placement.</small></div>
      <div class="estate-field"><label for="estate-logo-width">Minimum logo width in pixels</label><input id="estate-logo-width" name="logoMinimumWidth" type="number" min="40" max="2000" step="1" value="${esc(logos.minimumWidthPx)}" required></div>
      <div class="estate-field"><label for="estate-logo-clear-space">Logo clear-space ratio</label><input id="estate-logo-clear-space" name="logoClearSpace" type="number" min="0" max="2" step="any" value="${esc(logos.clearSpaceRatio)}" required><small>Space around the logo as a fraction of its width.</small></div>` : '';
    const colourInput = key => `<div class="estate-field"><label for="estate-colour-${key}">${titleCase(key)}</label><input id="estate-colour-${key}" name="colour_${key}" value="${esc(colours[key] || '')}" pattern="#[0-9A-Fa-f]{6}" required></div>`;
    const dimension = (market, key, label) => {
      const layout = layouts[market]?.[key];
      const editorial = layout?.template === 'editorial-a4';
      return `<fieldset><legend>${label}</legend><label>Width <input name="${market}_${key}_width" type="number" min="1" max="10000" step="0.1" value="${esc(layout?.width || '')}" ${editorial ? 'readonly' : ''} required></label><label>Height <input name="${market}_${key}_height" type="number" min="1" max="10000" step="0.1" value="${esc(layout?.height || '')}" ${editorial ? 'readonly' : ''} required></label><span>${esc(layout?.unit || 'px')}</span>${key === 'brochure' ? `<label>Brochure template <select name="${market}_${key}_template" data-estate-brochure-template><option value="" ${editorial ? '' : 'selected'}>Standard</option><option value="editorial-a4" ${editorial ? 'selected' : ''}>Editorial A4</option></select></label>` : ''}</fieldset>`;
    };
    const layoutFields = market => `<h3>${market === 'sales' ? 'Sales' : 'Lettings'}</h3>${dimension(market,'brochure','Brochure')}${dimension(market,'windowCard','Window card')}${dimension(market,'socialSquare','Social square')}${dimension(market,'socialPortrait','Social portrait')}`;
    return `<details class="estate-brand-editor"><summary>Adjust brand specification</summary><form id="estate-brand-form" class="estate-form"><div class="estate-field estate-field--wide"><label for="estate-agency-name">Agency name</label><input id="estate-agency-name" name="agencyName" value="${esc(spec.agencyName || '')}" required></div><div class="estate-field estate-field--wide"><label for="estate-human-specification">Design summary</label><textarea id="estate-human-specification" name="humanSpecification" rows="4" required>${esc(version.humanSpecification || '')}</textarea></div>${['primary','secondary','accent','background','text','muted'].map(colourInput).join('')}<div class="estate-field"><label for="estate-heading-font">Heading font</label><input id="estate-heading-font" name="headingFont" value="${esc(typography.heading?.family || '')}" required></div><div class="estate-field"><label for="estate-body-font">Body font</label><input id="estate-body-font" name="bodyFont" value="${esc(typography.body?.family || '')}" required></div>${logoFields}<div class="estate-field"><label for="estate-overlay-opacity">Social overlay opacity</label><input id="estate-overlay-opacity" name="overlayOpacity" type="number" min="0" max="0.9" step="0.05" value="${esc(spec.imagery?.overlayOpacity ?? 0)}" required><small>Increase the overlay when text needs more contrast over photographs.</small></div><div class="estate-layout-fields estate-field--wide"><h2>Output dimensions</h2>${layoutFields('sales')}${layoutFields('lettings')}</div><div class="estate-form__actions"><button type="submit" class="secondary">Save as new proposal</button></div></form></details>`;
  }

  function flattenSpecification(value, path = '', output = new Map()) {
    if (Array.isArray(value)) {
      if (!value.length) output.set(path, []);
      else value.forEach((item, index) => flattenSpecification(item, `${path}[${index}]`, output));
    } else if (value && typeof value === 'object') {
      const keys = Object.keys(value).sort();
      if (!keys.length) output.set(path, {});
      else keys.forEach(key => flattenSpecification(value[key], path ? `${path}.${key}` : key, output));
    } else output.set(path, value);
    return output;
  }

  function brandComparison(active, selected) {
    if (!active?.specification || !selected?.specification || active.id === selected.id) return '';
    const before = flattenSpecification(active.specification); const after = flattenSpecification(selected.specification);
    const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
    const changes = paths.filter(path => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path))).map(path => ({ path, before: before.has(path) ? before.get(path) : undefined, after: after.has(path) ? after.get(path) : undefined }));
    if (!changes.length) return '<details class="estate-brand-diff"><summary>Changes from active version</summary><p>No specification fields differ from the active version.</p></details>';
    const value = item => item === undefined ? 'Not set' : JSON.stringify(item);
    const visible = changes.slice(0, 100);
    return `<details class="estate-brand-diff"><summary>Changes from active version <span>${changes.length}</span></summary><div class="estate-brand-diff__table" role="region" aria-label="Brand specification changes" tabindex="0"><table><thead><tr><th>Rule</th><th>Active version</th><th>Selected version</th></tr></thead><tbody>${visible.map(change => `<tr><th>${esc(change.path)}</th><td class="${change.before === undefined ? 'estate-diff-added' : ''}">${esc(value(change.before))}</td><td class="${change.after === undefined ? 'estate-diff-removed' : ''}">${esc(value(change.after))}</td></tr>`).join('')}</tbody></table></div>${changes.length > visible.length ? `<p>Showing the first ${visible.length} of ${changes.length} changes. Read the full design specification above for the complete selected version.</p>` : ''}</details>`;
  }

  function brandPage() {
    if (state.brandError) return `${topbar()}<section class="estate-page estate-brand">${guided() ? '<a class="text-button estate-back" href="#settings">← Agency settings</a><h1>Agency brand</h1>' : ''}${empty('Agency brand could not be loaded', state.brandError, '<button type="button" class="secondary" data-estate-retry-brand>Try again</button>')}</section>`;
    const versions = asArray(state.brand?.versions);
    const defaultVersion = versions.find(v => ['draft','analysing','failed'].includes(v.status)) || versions[0];
    if (!versions.some(version => version.id === state.selectedBrandId)) state.selectedBrandId = defaultVersion?.id || null;
    const proposed = versions.find(version => version.id === state.selectedBrandId) || defaultVersion;
    const activeVersion = versions.find(version => version.id === state.brand?.activeBrandId || version.status === 'active');
    return `${topbar()}<section class="estate-page estate-brand">${guided() ? '<a class="text-button estate-back" href="#settings">← Agency settings</a>' : ''}<header class="estate-brand-heading"><div>${guided() ? '<h1>Agency brand</h1>' : '<h2>Agency brand</h2>'}<p>Add the materials your agency uses. Review the proposed rules and samples before activating them.</p></div></header>
      <section class="panel"><div class="panel-heading"><div><h2>Brand sources</h2><p>PDF, DOCX, PNG, JPEG, SVG and standard font files. Scanned examples may need manual review.</p></div><label class="upload-label button secondary">Add brand assets<input id="estate-brand-upload" type="file" multiple accept=".pdf,.docx,.png,.jpg,.jpeg,.svg,.ttf,.otf,.woff,.woff2"></label></div><div class="estate-brand-kind"><label for="estate-brand-kind">Asset type</label><select id="estate-brand-kind"><option value="automatic">Automatic</option><option value="logo">Logo</option><option value="font">Font</option><option value="guideline">Brand guideline</option><option value="example">Brochure or advert example</option></select><small>Automatic recognises font files and SVG logos; other files are classified by format.</small></div>${jobPanel(state.brand?.job,'Brand analysis')}
      ${state.brandAssets.length ? `<ul class="estate-assets estate-brand-assets">${state.brandAssets.map(asset => `<li><label><input type="checkbox" data-estate-brand-select="${esc(asset.id)}" ${asset.selected ? 'checked' : ''}><span class="file-icon">${esc((asset.filename?.split('.').pop() || 'FILE').toUpperCase())}</span><span><strong>${esc(asset.filename)}</strong><small>${asset.selected ? 'Included in next analysis' : 'Available brand source'}</small></span></label></li>`).join('')}</ul><div class="estate-form__actions"><button data-estate-analyse ${state.brandAssets.some(asset => asset.selected) ? '' : 'disabled'}>Analyse selected assets</button></div>` : '<p class="estate-muted">Use brochures and adverts that best represent the agency. Logos and fonts improve the final specification.</p>'}</section>
      ${proposed ? `<section class="panel"><div class="panel-heading"><div><div class="estate-inline"><h2>Brand specification v${esc(proposed.version)}</h2>${badge(proposed.id === state.brand?.activeBrandId ? 'active' : proposed.status)}</div><p>Review the selected design system and sample outputs.</p></div>${proposed.id !== state.brand?.activeBrandId && proposed.status === 'draft' && proposed.specification ? `<button data-estate-activate="${esc(proposed.id)}" ${isAdmin() ? '' : 'disabled'}>Activate specification</button>` : ''}</div>${specSummary(proposed)}${proposed.humanSpecification ? `<details class="estate-readable-spec"><summary>Read full design specification</summary><pre>${esc(proposed.humanSpecification)}</pre></details>` : ''}${brandComparison(activeVersion, proposed)}${asArray(proposed.conflicts).length ? `<div class="estate-warning"><strong>Needs review</strong><ul>${proposed.conflicts.map(item => `<li>${esc(item.message || item)}</li>`).join('')}</ul></div>` : ''}${asArray(proposed.previews).length ? `<div class="estate-previews">${proposed.previews.map(preview => { const src = safePreviewUrl(preview.previewUrl); return `<figure>${src ? `<img src="${esc(src)}" alt="${esc(preview.filename)}" data-estate-preview-image><p hidden>Preview could not be loaded.</p>` : '<div class="estate-preview-unavailable">Preview unavailable</div>'}<figcaption>${esc(preview.filename)}</figcaption></figure>`; }).join('')}</div>` : ''}${brandEditor(proposed)}${!isAdmin() && proposed.id !== state.brand?.activeBrandId && proposed.status === 'draft' && proposed.specification ? '<p class="estate-callout">An agency owner or administrator must approve and activate this specification.</p>' : ''}</section>` : ''}
      ${versions.length ? `<section class="panel"><h2>Specification history</h2><ol class="estate-timeline estate-brand-history">${versions.map(v => `<li class="${v.id === proposed?.id ? 'is-selected' : ''}"><span class="estate-timeline__dot"></span><button class="estate-version-button" data-estate-brand-version="${esc(v.id)}" ${v.id === proposed?.id ? 'aria-current="true"' : ''}><span><strong>Version ${esc(v.version)}</strong> ${badge(v.id === state.brand?.activeBrandId ? 'active' : v.status)}<small>${v.createdAt ? esc(date(v.createdAt)) : ''}</small></span><span aria-hidden="true">View →</span></button></li>`).join('')}</ol></section>` : ''}${isAdmin() ? '<details class="panel supporting" data-estate-disclosure="brand-access"><summary>Property marketing access</summary><p>Disable property marketing for the agency. Saved properties, brand rules and marketing files are kept.</p><button type="button" class="danger" data-estate-disable>Disable property marketing</button></details>' : ''}</section>`;
  }

  function renderBody() {
    if (!state.loaded || state.loading) return '<div class="estate-loading" aria-live="polite"><span></span><p>Loading property workspace…</p></div>';
    if (state.loadError) return empty('Property workspace could not be loaded', state.loadError, '<button type="button" class="secondary" data-estate-retry-workspace>Try again</button>');
    if (!state.status?.enabled) return featureSetup();
    if (state.view === 'brand') return brandPage();
    if (state.view === 'create') return createPage();
    if (state.property && state.view.startsWith('property:')) return propertyPage();
    return listPage();
  }

  function setEstateLocation(hash, replace = false) {
    if (hash === '#properties' && getMe()?.crmScope) {
      if (location.hash !== hash) location.hash = hash;
      return;
    }
    if (!guided() || location.hash === hash) return;
    const method = replace ? 'replaceState' : 'pushState';
    history[method](null, '', hash);
  }

  function propertyLocation(id, tab) {
    return `#properties/${safeId(orgId())}/${safeId(id)}/${tab}`;
  }

  function crmPropertyLocation(id) {
    return estateCanonicalPropertyHash(orgId(), id);
  }

  async function routeChanged() {
    if (!guided() && !parseEstateLocation(location.hash)) return;
    await ensureLoaded();
    if (!active() || !state.status?.enabled) return;
    const target = parseEstateLocation(location.hash);
    if (target?.create && guided()) {
      if (state.view !== 'create') {
        beginPropertyContext();
        state.view = 'create';
        rerender();
      }
      return;
    }
    if (target?.propertyId && target.organisationId === orgId()) {
      if (state.loading && selectedPropertyId === target.propertyId) return;
      if (selectedPropertyId !== target.propertyId || propertyPayload().id !== target.propertyId) await loadProperty(target.propertyId, target.tab);
      else if (state.view !== `property:${target.tab}`) {
        state.view = `property:${target.tab}`;
        rerender();
      }
      return;
    }
    if (location.hash === '#agency-brand') {
      if (state.view !== 'brand') beginPropertyContext();
      state.view = 'brand';
      rerender();
      return;
    }
    if (target) setEstateLocation('#properties', true);
    if (state.view !== 'list' || selectedPropertyId) await returnToPropertyList();
  }

  async function returnToPropertyList() {
    if (getMe()?.crmScope) { setEstateLocation('#properties'); return; }
    state.view = 'list';
    beginPropertyContext();
    state.property = null;
    await refreshFilteredList();
    if (guided() && state.view === 'list' && active()) window.scrollTo(0, state.listScroll);
    scheduleJobPoll();
  }

  function page() {
    if (loadedOrg !== orgId()) reset();
    if (location.hash.slice(1) === 'agency-brand') {
      if (state.view !== 'brand') beginPropertyContext();
      state.view = 'brand';
    }
    else if (state.view === 'brand') state.view = 'list';
    if (!guided() && !parseEstateLocation(location.hash)) queueMicrotask(() => { void ensureLoaded(); });
    return renderBody();
  }

  function rerender(preserveDrafts = false) {
    if (!state.root || !active()) return;
    const root = state.root;
    const disclosures = guided() ? [...root.querySelectorAll('[data-estate-disclosure]')].map(item => [item.dataset.estateDisclosure, item.open]) : [];
    const remount = () => {
      root.innerHTML = renderBody();
      mountArchive(root);
      if (!guided()) return;
      for (const [key, open] of disclosures) {
        const item = root.querySelector(`[data-estate-disclosure="${key}"]`);
        if (item) item.open = open;
      }
      mountVoice(root);
      mountMaterial(root);
    };
    if (!preserveDrafts) {
      remount();
      if (guided()) formDrafts.bind(root);
      return;
    }
    const drafts = new Map();
    let focused;
    for (const control of root.querySelectorAll(draftControls)) {
      const key = draftKey(control);
      if (editedControl(control)) drafts.set(key, { value: control.value, checked: control.checked });
      if (control === document.activeElement) {
        focused = { key, start: control.selectionStart, end: control.selectionEnd, direction: control.selectionDirection };
      }
    }
    const brandEditorOpen = root.querySelector('.estate-brand-editor')?.open;
    remount();
    const brandEditor = root.querySelector('.estate-brand-editor');
    if (brandEditor && brandEditorOpen) brandEditor.open = true;
    for (const control of root.querySelectorAll(draftControls)) {
      const key = draftKey(control);
      const draft = drafts.get(key);
      if (draft && !guided()) {
        if (control.type === 'checkbox') control.checked = draft.checked;
        else control.value = draft.value;
      }
      if (key === focused?.key) {
        control.focus({ preventScroll: true });
        if (typeof focused.start === 'number' && typeof control.selectionStart === 'number') {
          control.setSelectionRange(focused.start, focused.end, focused.direction);
        }
      }
    }
    if (guided()) formDrafts.bind(root);
  }

  async function ensureLoaded(force = false) {
    if (!active() || state.loading || (state.loaded && !force && loadedOrg === orgId())) return;
    const propertyRequest = nextPropertyListRequest();
    const requestedOrg = propertyRequest.organisationId;
    state.loading = true; state.loadError = null; rerender();
    try {
      const status = await request('/status');
      if (requestedOrg !== orgId()) return;
      state.status = status;
      if (status.enabled) {
        const [properties, brand] = await Promise.allSettled([request(propertyListPath(propertyRequest)), request('/brand')]);
        if (requestedOrg !== orgId()) return;
        if (estatePropertyListRequestMatches(propertyRequest, propertyListContext())) {
          if (properties.status === 'fulfilled') {
            state.properties = asArray(properties.value.properties);
            state.propertyListLoaded = true;
            state.propertyListPending = false;
            state.propertyListError = null;
          } else {
            state.propertyListPending = false;
            state.propertyListError = properties.reason?.message || 'The property list could not be loaded. Try again.';
          }
        }
        if (brand.status === 'fulfilled') {
          state.brandError = null;
          applyBrandDetail(brand.value);
          if (!state.brandAssets.length) state.brandAssets = asArray(brand.value.assets).filter(asset => asset.kind !== 'preview').map(asset => ({ ...asset, selected: false }));
        } else {
          state.brandError = brand.reason?.message || 'Agency brand details could not be loaded.';
          message(state.brandError, true);
        }
      }
      loadedOrg = requestedOrg; state.loaded = true;
    } catch (error) {
      if (requestedOrg !== orgId()) return;
      state.loadError = error.message || 'The property workspace is unavailable. Try again.';
      message(state.loadError, true); state.loaded = true;
    } finally {
      if (requestedOrg === orgId()) { state.loading = false; rerender(); scheduleJobPoll(); }
    }
  }

  async function loadProperty(id, tab = 'details') {
    const requestedOrg = orgId();
    const context = beginPropertyContext(id);
    state.loading = true; rerender();
    try {
      const detail = await request(`/properties/${safeId(id)}`);
      if (requestedOrg !== orgId() || !propertyContextCurrent(context)) return;
      const destination = parseEstateLocation(location.hash);
      const currentTab = destination?.propertyId === id && destination.organisationId === requestedOrg ? destination.tab : tab;
      applyPropertyDetail(detail, true); state.view = `property:${currentTab}`; scheduleJobPoll();
    } catch (error) {
      if (!propertyContextCurrent(context)) return;
      message(error.message, true); setEstateLocation('#properties', true); state.view = 'list'; state.property = null; state.loading = false; beginPropertyContext(); rerender();
    } finally {
      if (propertyContextCurrent(context)) { state.loading = false; rerender(); }
    }
  }

  async function refreshProperty(context = propertyContext()) {
    const id = context.propertyId;
    if (!id || !propertyContextCurrent(context)) return false;
    const requestedOrg = orgId();
    let detail;
    try { detail = await request(`/properties/${safeId(id)}`); }
    catch (error) { if (!propertyContextCurrent(context)) return false; throw error; }
    if (requestedOrg !== orgId() || !propertyContextCurrent(context)) return false;
    applyPropertyDetail(detail);
    rerender(); scheduleJobPoll();
    return true;
  }

  function formObject(form) {
    const values = Object.fromEntries(new FormData(form));
    if ('category' in values) values.category = values.category || null;
    if ('listingType' in values) {
      values.marketingType = values.listingType === 'letting' ? 'letting' : 'sale';
      values.isAuction = values.listingType === 'auction';
      delete values.listingType;
    }
    for (const field of ['bedrooms','bathrooms']) if (field in values) values[field] = values[field] === '' ? null : Number(values[field]);
    if ('price' in values) values.price = values.price === '' ? null : Number(values.price);
    return values;
  }

  async function uploadFiles(files, endpoint, headers = {}) {
    const organisationId = orgId();
    return estateUploadFiles(files, { endpoint, headers, organisationId, getOrganisationId: orgId, request });
  }

  async function startBrandAnalysis() {
    const assetIds = [...new Set(state.brandAssets.filter(asset => asset.selected).map(asset => asset.id))];
    if (!assetIds.length) throw new Error('Add at least one brand asset before analysis.');
    const context = propertyContext();
    const organisationId = orgId();
    const result = await operation('/brand/analyse', { assetIds }, key => send('/brand/analyse', { assetIds, idempotencyKey: key }));
    if (organisationId !== orgId() || !propertyContextCurrent(context)) return;
    const detail = await request('/brand', { organisationId });
    if (organisationId !== orgId() || !propertyContextCurrent(context)) return;
    applyBrandDetail(detail); state.brandError = null;
    state.selectedBrandId = result.version?.id || state.selectedBrandId;
    if (result.job) state.brand.job = result.job;
    rerender(); scheduleJobPoll();
  }

  async function startFactExtraction(assetIds, property = propertyPayload(), context = propertyContext()) {
    if (!assetIds.length) throw new Error('Add a source document before extracting facts.');
    const data = { revision: property.revision, assetIds };
    const path = `/properties/${safeId(property.id)}/extract`;
    const outcome = await propertyOperation(context, () => operation(path, data, key => send(path, { ...data, idempotencyKey: key })));
    if (!outcome.current) return false;
    const result = outcome.value;
    state.extractionJob = result.job; rerender(); scheduleJobPoll();
    return true;
  }

  function latestCampaign() { return asArray(state.property?.campaigns)[0]; }

  function nextCampaignCursor() {
    return state.campaignHistory ? state.campaignHistory.nextCursor : state.property?.campaignPage?.nextCursor;
  }

  function attachCampaignJob(result) {
    const campaign = estateCampaignJobTarget(state.property?.campaigns, result);
    if (campaign) campaign.job = result.job;
  }

  function replaceJob(id, job) {
    if (latestCampaign()?.job?.id === id) latestCampaign().job = job;
    if (state.brand?.job?.id === id) state.brand.job = job;
    if (state.assistant.job?.id === id) state.assistant.job = job;
    if (state.extractionJob?.id === id) state.extractionJob = job;
  }

  async function saveCampaignPatch(campaign, patch, context) {
    const path = `/campaigns/${safeId(campaign.id)}`;
    const data = { revision: campaign.revision, useActiveBrand: true, assetIds: [...state.campaignSelection.assetIds], ...patch };
    return propertyOperation(context, () => operation(`PATCH:${path}`, data, key => request(path, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...data, idempotencyKey: key }),
    })));
  }

  async function updateCampaignLayout(patch, context = propertyContext(), campaign = latestCampaign()) {
    if (!campaign) return false;
    const outcome = await saveCampaignPatch(campaign, patch, context);
    if (!outcome.current) return false;
    if (state.photoDraft?.campaignId === campaign.id && (patch.photoOrder || patch.crops)) state.photoDraft = null;
    const refreshed = await refreshProperty(context);
    if (refreshed) attachCampaignJob(outcome.value);
    rerender(); scheduleJobPoll();
    return refreshed;
  }

  function setPhotoDraft(campaign, patch) {
    const prior = state.photoDraft?.campaignId === campaign.id ? state.photoDraft : null;
    state.photoDraft = { campaignId: campaign.id, photoOrder: campaign.photoOrder || [], crops: campaign.crops || {}, ...prior, ...patch };
    checkpointCampaignLayout();
    rerender(true);
  }

  function scheduleJobPoll() {
    clearTimeout(state.poll);
    const generation = ++pollGeneration;
    const context = propertyContext();
    const propertySelected = context.propertyId && propertyPayload().id === context.propertyId;
    const tracked = [
      ...(propertySelected ? [
        ...asArray(state.property?.campaigns).map(campaign => ({ job: campaign.job, scope: 'property' })),
        { job: state.assistant.job, scope: 'property' },
        { job: state.extractionJob, scope: 'property' },
      ] : []),
      { job: state.brand?.job, scope: 'brand' },
    ].filter(item => item.job && !jobFinished(item.job.status));
    const jobs = tracked.map(item => item.job);
    if ((!jobs.length && !state.pendingRefresh.brand && !state.pendingRefresh.property) || !active()) return;
    state.poll = setTimeout(async () => {
      if (!active()) return;
      const requestedOrg = orgId();
      const results = await Promise.allSettled(jobs.map(job => request(`/jobs/${safeId(job.id)}`)));
      if (generation !== pollGeneration || requestedOrg !== orgId()) return;
      let failed = false;
      let failureMessage = '';
      let terminalBrandJob = null;
      let terminalCampaignJob = null;
      let refreshView = false;
      for (let i = 0; i < jobs.length; i += 1) {
        if (tracked[i].scope === 'property' && !propertyContextCurrent(context)) continue;
        const outcome = results[i];
        if (outcome.status === 'rejected') { failed = true; failureMessage ||= outcome.reason?.message || 'Could not refresh job progress.'; continue; }
        const result = outcome.value.job;
        const statusChanged = jobs[i].status !== result.status || jobs[i].error !== result.error;
        Object.assign(jobs[i], result);
        if (statusChanged && active()) updateJobPanel(jobs[i]);
        if (!jobFinished(result.status)) continue;
        const refresh = estateJobRefreshTargets(result.type);
        if (refresh.brand || jobs[i] === state.brand?.job) {
          state.pendingRefresh.brand = true; terminalBrandJob = jobs[i];
        }
        if (refresh.property) state.pendingRefresh.property = true;
        if (result.type === 'campaign_render' || jobs[i] === latestCampaign()?.job) {
          state.pendingRefresh.property = true; terminalCampaignJob = jobs[i];
        }
        if (result.type === 'property_assistant' || jobs[i] === state.assistant.job) {
          state.pendingRefresh.property = true;
          if (result.status === 'succeeded' && result.result?.answer) state.assistant.messages.push({ role: 'assistant', text: result.result.answer });
          if (result.status === 'succeeded' || result.status === 'cancelled') state.assistant.job = null;
        }
        if (result.type === 'property_extraction' || jobs[i] === state.extractionJob) {
          state.pendingRefresh.property = true;
          if (['succeeded','cancelled'].includes(result.status)) state.extractionJob = null;
        }
      }
      if (state.pendingRefresh.brand) {
        const brandJob = terminalBrandJob || state.brand?.job;
        try {
          const refreshed = await request('/brand');
          if (generation !== pollGeneration || requestedOrg !== orgId()) return;
          applyBrandDetail(refreshed); if (brandJob?.status === 'failed' && !state.brand.job) state.brand.job = brandJob; state.pendingRefresh.brand = false;
          refreshView ||= state.view === 'brand';
        } catch (error) { failed = true; failureMessage ||= error?.message || 'Could not refresh the brand proposal.'; }
      }
      if (state.pendingRefresh.property && propertyContextCurrent(context)) {
        const id = propertyPayload().id;
        const campaignJob = terminalCampaignJob || latestCampaign()?.job;
        try {
          if (id) {
            const property = await request(`/properties/${safeId(id)}`);
            if (generation !== pollGeneration || requestedOrg !== orgId() || !propertyContextCurrent(context)) return;
            applyPropertyDetail(property);
            refreshView ||= state.view.startsWith('property:');
            const failedCampaign = campaignJob?.status === 'failed' && asArray(state.property?.campaigns).find(campaign => campaign.id === campaignJob.targetId);
            if (failedCampaign && !failedCampaign.job) failedCampaign.job = campaignJob;
          } else {
            const propertyRequest = nextPropertyListRequest();
            const properties = await request(propertyListPath(propertyRequest));
            if (generation !== pollGeneration || !propertyContextCurrent(context) || !estatePropertyListRequestMatches(propertyRequest, propertyListContext())) return;
            state.properties = asArray(properties.properties);
            state.propertyListLoaded = true;
            state.propertyListPending = false;
            state.propertyListError = null;
            refreshView ||= state.view === 'list';
          }
          state.pendingRefresh.property = false;
        } catch (error) { failed = true; failureMessage ||= error?.message || 'Could not refresh the property.'; }
      }
      if (failed) {
        state.pollFailures += 1;
        message(`${failureMessage || 'Could not refresh job progress.'} Retrying…`, true);
      } else state.pollFailures = 0;
      if (refreshView && !state.loading) rerender(true);
      scheduleJobPoll();
    }, estatePollDelay(state.pollFailures));
  }

  async function onClick(event) {
    const button = event.target.closest('button,[data-estate-property]');
    if (!button || !state.root?.contains(button)) return;
    if (button.dataset.estateView) {
      if (button.dataset.estateView === 'list') {
        if (getMe()?.crmScope) { setEstateLocation('#properties'); return; }
        setEstateLocation('#properties');
        await returnToPropertyList();
        return;
      }
      if (button.dataset.estateView === 'brand') setEstateLocation('#agency-brand');
      state.view = button.dataset.estateView;
      beginPropertyContext();
      rerender(); scheduleJobPoll(); return;
    }
    if (button.hasAttribute('data-estate-create')) {
      if (guided()) state.listScroll = window.scrollY;
      setEstateLocation('#properties/new');
      beginPropertyContext(); state.view = 'create'; rerender(); scheduleJobPoll(); return;
    }
    if (button.hasAttribute('data-estate-retry-workspace')) {
      await ensureLoaded(true);
      if (!state.loadError) await routeChanged();
      return;
    }
    if (button.hasAttribute('data-estate-retry-brand')) await action(button, async () => {
      const organisationId = orgId();
      const detail = await request('/brand', { organisationId });
      if (organisationId !== orgId()) return;
      applyBrandDetail(detail); state.brandError = null;
      state.brandAssets = asArray(detail.assets).filter(asset => asset.kind !== 'preview').map(asset => ({ ...asset, selected: false }));
      rerender(); scheduleJobPoll();
    });
    if (button.hasAttribute('data-estate-retry-list')) { await refreshFilteredList(); return; }
    if (button.hasAttribute('data-estate-clear-filters')) { state.query = ''; state.type = ''; state.category = ''; state.preparationStatus = ''; state.workflow = ''; await refreshFilteredList(); return; }
    if (button.dataset.estateProperty) {
      const tab = Object.hasOwn(estatePropertyTabs, button.dataset.estateDestination) ? button.dataset.estateDestination : 'details';
      if (guided()) state.listScroll = window.scrollY;
      setEstateLocation(propertyLocation(button.dataset.estateProperty, tab));
      await loadProperty(button.dataset.estateProperty, tab);
      if (guided() && state.view.startsWith('property:')) state.root.querySelector('h1')?.scrollIntoView({ block: 'start' });
      return;
    }
    if (button.dataset.estateTab) {
      const tab = button.dataset.estateTab;
      if (!Object.hasOwn(estatePropertyTabs, tab)) return;
      setEstateLocation(propertyLocation(propertyPayload().id, tab));
      state.view = `property:${tab}`;
      rerender(true);
      if (guided()) state.root.querySelector(`[data-estate-tab="${tab}"][aria-current="page"]`)?.focus();
      return;
    }
    if (button.hasAttribute('data-estate-focus-step')) {
      const workflow = propertyPayload().workflow;
      const approved = workflow?.state === 'approved' ? state.root.querySelector('#estate-approved-files') : null;
      const jobId = workflow?.jobId;
      const panel = jobId ? [...state.root.querySelectorAll('[data-job-id]')].find(element => element.dataset.jobId === jobId) : null;
      const target = workflow?.state === 'brand' ? state.root.querySelector('[data-estate-view="brand"]')
        : workflow?.state === 'generate' ? state.root.querySelector('[data-estate-generate]')
        : workflow?.state === 'regenerate' ? state.root.querySelector('[data-estate-regenerate]')
        : panel?.querySelector('[data-estate-retry-job], [data-estate-cancel-job]');
      if (target && ['brand', 'generate', 'regenerate', 'marketing_failed', 'extraction_failed'].includes(workflow?.state)) {
        if (!target.disabled) target.click();
        return;
      }
      const focused = target || approved || state.root.querySelector('#estate-fact-review') || state.root.querySelector('#estate-step-content');
      focused?.scrollIntoView({ block: 'start' }); focused?.focus({ preventScroll: true }); return;
    }
    if (button.dataset.estateFactAlternative != null) {
      const suggestion = asArray(propertyPayload().factSuggestions)[Number(button.dataset.estateFactAlternative)];
      const index = Number(button.dataset.estateFactIndex);
      const fact = factEntries()[index];
      if (!suggestion || fact?.key !== suggestion.field) return;
      const input = state.root.querySelector(`#estate-facts-form [name="factValue_${index}"]`);
      if (input) {
        input.value = String(suggestion.value ?? '');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
      return;
    }
    if (button.dataset.estatePreviewFormat) {
      state.previewFormat = button.dataset.estatePreviewFormat;
      state.previewPage = 0;
      rerender(true);
      state.root.querySelector('[data-estate-preview-format][aria-pressed="true"]')?.focus();
      return;
    }
    if (button.dataset.estatePreviewPage != null) {
      state.previewPage = Number(button.dataset.estatePreviewPage);
      rerender(true);
      state.root.querySelector('[data-estate-preview-page]:not(:disabled)')?.focus();
      return;
    }
    if (button.dataset.estateBrandVersion) { state.selectedBrandId = button.dataset.estateBrandVersion; rerender(); return; }
    if (button.hasAttribute('data-estate-assets-all') || button.hasAttribute('data-estate-assets-none')) {
      state.campaignSelection.assetIds = button.hasAttribute('data-estate-assets-all') ? asArray(state.property?.assets).filter(isCampaignSource).map(asset => asset.id) : [];
      state.campaignSelection.dirty = latestCampaign() ? !sameIds(state.campaignSelection.assetIds, asArray(latestCampaign().assetIds)) : true; checkpointCampaignLayout(); rerender(true); return;
    }
    if (button.hasAttribute('data-estate-older-campaigns')) await action(button, async () => {
      const cursor = nextCampaignCursor();
      if (!cursor) return;
      const context = propertyContext();
      const outcome = await propertyOperation(context, () => request(`/properties/${safeId(context.propertyId)}?campaignBeforeVersion=${safeId(cursor)}`));
      if (!outcome.current || nextCampaignCursor() !== cursor) return;
      state.campaignHistory = {
        versions: [...(state.campaignHistory?.versions ?? asArray(state.property?.campaigns)), ...asArray(outcome.value.campaigns)],
        nextCursor: outcome.value.campaignPage?.nextCursor,
      };
      rerender(true);
    });
    if (button.id === 'estate-enable') await action(button, async () => { await send('/enable'); reset(); await ensureLoaded(); message('Property marketing enabled for this agency.'); });
    if (button.hasAttribute('data-estate-disable')) await action(button, async () => {
      if (!await confirmDialog('<h2>Disable property marketing?</h2><p>Properties, brand specifications and campaign files will be preserved. Agency members will lose access until an administrator enables it again.</p>', 'Disable property marketing')) return;
      await send('/disable'); reset(); await ensureLoaded(); message('Property marketing disabled. Saved agency data has been preserved.');
    });
    if (button.dataset.estateCancelJob) await action(button, async () => {
      const id = button.dataset.estateCancelJob; const context = propertyContext(); const propertyScoped = [latestCampaign()?.job?.id, state.assistant.job?.id, state.extractionJob?.id].includes(id);
      const operation = async () => { const result = await send(`/jobs/${safeId(id)}/cancel`); const refreshed = await request(`/jobs/${safeId(id)}`).catch(() => result); return { result, refreshed }; };
      const outcome = propertyScoped ? await propertyOperation(context, operation) : { current: true, value: await operation() };
      if (!outcome.current) return;
      const { result, refreshed } = outcome.value; const job = refreshed.job || result.job || { id, status: 'cancelled' };
      replaceJob(id, job);
      const refresh = estateJobRefreshTargets(job.type); state.pendingRefresh.brand ||= refresh.brand; state.pendingRefresh.property ||= refresh.property;
      rerender(); scheduleJobPoll(); message('Job cancelled.');
    });
    if (button.dataset.estateRetryJob) await action(button, async () => {
      const id = button.dataset.estateRetryJob; const context = propertyContext(); const propertyScoped = [latestCampaign()?.job?.id, state.assistant.job?.id, state.extractionJob?.id].includes(id);
      const outcome = propertyScoped ? await propertyOperation(context, () => send(`/jobs/${safeId(id)}/retry`)) : { current: true, value: await send(`/jobs/${safeId(id)}/retry`) };
      if (!outcome.current) return; const result = outcome.value;
      replaceJob(id, result.job); rerender(); scheduleJobPoll(); message('Job queued for another attempt.');
    });
    if (button.dataset.estateDeleteAsset) await action(button, async () => {
      const property = propertyPayload(); const context = propertyContext();
      if (!await confirmDialog(`<h2>Delete ${esc(button.dataset.filename)}?</h2><p>This removes the shared property asset. Existing approved campaign versions remain available.</p>`, 'Delete asset')) return;
      const outcome = await propertyOperation(context, () => request(`/properties/${safeId(property.id)}/assets/${safeId(button.dataset.estateDeleteAsset)}`, { method: 'DELETE' }));
      if (!outcome.current) return;
      await refreshProperty(context); if (propertyContextCurrent(context)) message('Asset deleted.');
    });
    if (button.hasAttribute('data-estate-generate')) await action(button, async () => {
      const editor = guided() ? state.root.querySelector('#estate-campaign-form') : null;
      if (editor && formDrafts.hasChanges(editor)) throw new Error('Save or discard your marketing edits before creating another version.');
      const context = propertyContext();
      const sourceForm = guided() ? state.root.querySelector('#estate-campaign-source-form') : null;
      const submission = sourceForm ? await formDrafts.submission(sourceForm) : null;
      if (!propertyContextCurrent(context)) return;
      const property = propertyPayload(); const assetIds = [...state.campaignSelection.assetIds];
      const path = `/properties/${safeId(property.id)}/campaigns`;
      const data = { revision: property.revision, assetIds };
      const outcome = await propertyOperation(context, () => operation(path, data, key => send(path, { ...data, idempotencyKey: key })));
      if (!outcome.current) return;
      await submission?.committed();
      if (!propertyContextCurrent(context)) return;
      const result = outcome.value;
      const refreshed = await refreshProperty(context); if (refreshed) attachCampaignJob(result); rerender(); scheduleJobPoll(); if (propertyContextCurrent(context)) message('Campaign generation started.');
    });
    if (button.hasAttribute('data-estate-retry-upload')) await action(button, () => sendPropertyUpload());
    if (button.hasAttribute('data-estate-extract')) await action(button, async () => {
      const property = propertyPayload(); const context = propertyContext();
      if (await startFactExtraction(asArray(state.property?.assets).filter(isDocumentSource).map(asset => asset.id), property, context)) message('Fact extraction started.');
    });
    if (button.hasAttribute('data-estate-approve')) await action(button, async () => {
      const campaign = latestCampaign(); const context = propertyContext();
      const draftForm = guided() ? state.root.querySelector('#estate-campaign-form') : null;
      if (draftForm && formDrafts.hasChanges(draftForm)) throw new Error('Save or discard your marketing text edits before approving.');
      const title = guided() ? `Approve version ${esc(campaign.version)}?` : 'Approve this campaign version?';
      const detail = guided() ? `<p>${esc(propertyPayload().address)} · ${esc(getMe()?.user?.name || getMe()?.user?.email || '')}</p>` : '';
      if (!await confirmDialog(`<h2>${title}</h2>${detail}<p>The approved files will be recorded with this property and brand version. Later edits create a new draft.</p>`, 'Approve marketing pack')) return;
      const outcome = await propertyOperation(context, () => send(`/campaigns/${safeId(campaign.id)}/approve`, { revision: campaign.revision }));
      if (!outcome.current) return;
      await refreshProperty(context); if (propertyContextCurrent(context)) message('Campaign approved and ready to export.');
    });
    if (button.dataset.estatePhotoUp || button.dataset.estatePhotoDown) await action(button, async () => {
      const campaign = latestCampaign(); const target = button.dataset.estatePhotoUp || button.dataset.estatePhotoDown;
      const photos = estateCampaignPhotos(state.property?.assets, state.campaignSelection.assetIds);
      const order = reconcileEstatePhotoOrder(photos, guided() ? state.photoDraft?.photoOrder || campaign.photoOrder : campaign.photoOrder);
      const from = order.indexOf(target); const to = button.dataset.estatePhotoUp ? from - 1 : from + 1;
      if (from < 0 || to < 0 || to >= order.length) return;
      const context = propertyContext();
      [order[from], order[to]] = [order[to], order[from]];
      if (guided()) setPhotoDraft(campaign, { photoOrder: order });
      else if (await updateCampaignLayout({ photoOrder: order }, context, campaign)) message('Photograph order saved.');
    });
    if (button.hasAttribute('data-estate-save-assets')) await action(button, async () => {
      const context = propertyContext(); const campaign = latestCampaign();
      if (await updateCampaignLayout({ assetIds: [...state.campaignSelection.assetIds] }, context, campaign)) message('Campaign sources saved. Updated previews are being generated.');
    });
    if (button.hasAttribute('data-estate-regenerate')) await action(button, async () => {
      const editor = guided() ? state.root.querySelector('#estate-campaign-form') : null;
      if (editor && formDrafts.hasChanges(editor)) throw new Error('Save or discard your marketing edits before regenerating.');
      const context = propertyContext(); const campaign = latestCampaign();
      if (await updateCampaignLayout({}, context, campaign)) message('Campaign regeneration started with the current property facts and active brand.');
    });
    if (button.hasAttribute('data-estate-analyse')) await action(button, async () => {
      await startBrandAnalysis(); message('Brand analysis started.');
    });
    if (button.dataset.estateActivate) await action(button, async () => {
      const version = asArray(state.brand?.versions).find(v => v.id === button.dataset.estateActivate); if (!version) return;
      if (!await confirmDialog('<h2>Activate this brand specification?</h2><p>New campaign packs will use these approved rules. Existing campaign versions will not change.</p>', 'Activate specification')) return;
      await send(`/brand/${safeId(version.id)}/activate`, { revision: version.revision }); applyBrandDetail(await request('/brand')); state.status = await request('/status'); rerender(); message('Brand specification activated.');
    });
    if (button.hasAttribute('data-estate-assistant')) {
      state.assistant.open = !state.assistant.open;
      rerender();
      state.root?.querySelector(state.assistant.open ? '#estate-assistant-message' : '[data-estate-assistant]')?.focus();
    }
  }

  async function onSubmit(event) {
    if (!state.root?.contains(event.target)) return;
    const form = event.target;
    if (!['estate-create-form','estate-details-form','estate-facts-form','estate-campaign-form','estate-assistant-form','estate-brand-form'].includes(form.id)) return;
    event.preventDefault();
    const submitter = event.submitter || form.querySelector('button[type="submit"]');
    const submittedContext = propertyContext();
    const submittedOrg = orgId();
    const submittedBrand = state.selectedBrandId;
    const sameEditor = () => propertyContextCurrent(submittedContext) && submittedOrg === orgId();
    await action(submitter, async () => {
      const isGuided = guided();
      if (isGuided) {
        if (form.inert) return;
        form.inert = true;
        form.querySelector('[data-estate-submit-error]')?.remove();
      }
      try {
        const submission = isGuided ? await formDrafts.submission(form) : null;
        if (!sameEditor() || !state.root?.contains(form)) return;
        if (form.id === 'estate-brand-form') {
          if (submittedBrand !== state.selectedBrandId) return;
          const current = editableBrandVersion(state.brand?.versions, submittedBrand);
          if (!current) throw new Error('There is no brand specification to edit.');
          const values = Object.fromEntries(new FormData(form)); const specification = structuredClone(current.specification);
          specification.agencyName = values.agencyName;
          for (const key of ['primary','secondary','accent','background','text','muted']) specification.colours[key] = values[`colour_${key}`];
          specification.typography.heading.family = values.headingFont; specification.typography.body.family = values.bodyFont;
          if (specification.logos?.primaryAssetId) {
            specification.logos.placement = values.logoPlacement;
            specification.logos.minimumWidthPx = Number(values.logoMinimumWidth);
            specification.logos.clearSpaceRatio = Number(values.logoClearSpace);
          }
          specification.imagery.overlayOpacity = Number(values.overlayOpacity);
          for (const market of ['sales','lettings']) for (const key of ['brochure','windowCard','socialSquare','socialPortrait']) { specification.layouts[market][key].width = Number(values[`${market}_${key}_width`]); specification.layouts[market][key].height = Number(values[`${market}_${key}_height`]); }
          for (const market of ['sales','lettings']) {
            const brochure = specification.layouts[market].brochure;
            if (values[`${market}_brochure_template`] === 'editorial-a4') Object.assign(brochure, { template: 'editorial-a4', width: 210, height: 297, unit: 'mm', orientation: 'portrait' });
            else delete brochure.template;
          }
          const path = `/brand/${safeId(current.id)}`;
          const data = { revision: current.revision, humanSpecification: values.humanSpecification, specification };
          const result = await operation(`PATCH:${path}`, data, key => request(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...data, idempotencyKey: key }) }));
          await submission?.committed();
          if (!sameEditor() || submittedBrand !== state.selectedBrandId) return;
          const refreshedBrand = await request('/brand', { organisationId: submittedOrg });
          if (!sameEditor() || submittedBrand !== state.selectedBrandId) return;
          applyBrandDetail(refreshedBrand); state.selectedBrandId = result.version.id; if (result.job) state.brand.job = result.job; rerender(); scheduleJobPoll(); message('Brand changes saved as a new proposal. Sample outputs are being regenerated.');
        } else if (form.id === 'estate-assistant-form') {
          const text = String(new FormData(form).get('message') || '').trim(); if (!text) return;
          const property = propertyPayload(); const context = propertyContext(); const threadId = state.assistant.threadId;
          const path = `/properties/${safeId(property.id)}/assistant`;
          const data = { message: text, ...(threadId ? { threadId } : {}) };
          const outcome = await propertyOperation(context, () => operation(path, data, key => send(path, { ...data, idempotencyKey: key })));
          if (!outcome.current) return;
          await submission?.committed();
          if (!sameEditor()) return;
          const result = outcome.value;
          state.assistant.messages.push(estateAcknowledgedAssistantMessage(result, text));
          state.assistant.job = result.job; rerender(); scheduleJobPoll();
          const omitted = result.sourceSelection?.omittedCount;
          if (omitted) message(`The assistant will skip ${omitted} source file${omitted === 1 ? '' : 's'} to stay within its processing limit.`);
        } else if (form.id === 'estate-create-form') {
          const context = propertyContext();
          const owner = identity();
          const material = isGuided ? state.root.querySelector('[data-estate-draft-material]') : null;
          const stagedIds = material ? await snapshotEstateDraftMaterial(material) : [];
          const recordingId = voiceEnabled() ? await finishEstateVoiceDraft(state.root.querySelector('[data-estate-voice]')) : null;
          const outcome = await propertyOperation(context, () => saveProperty('/properties', 'POST', formObject(form)));
          if (!outcome.current) return;
          await submission?.committed();
          if (!propertyContextCurrent(context)) return;
          const result = outcome.value;
          let attached = [];
          const attachmentErrors = [];
          if (stagedIds.length) {
            try { attached = asArray((await attachEstateDraftMaterial(material, result.property.id, stagedIds)).assets); }
            catch { attachmentErrors.push('Your source files are still private. You can add them from Photos & documents.'); }
          }
          if (recordingId) {
            try { await promoteEstateVoiceDraft({ ...owner, propertyId: result.property.id, draftId: recordingId, request }); }
            catch { attachmentErrors.push('Your recording is still private. Recover it under Voice notes in Photos & documents.'); }
          }
          if (!propertyContextCurrent(context)) return;
          const createdContext = beginPropertyContext(result.property.id); state.properties.unshift(result.property); state.property = { property: result.property, assets: [], campaigns: [], history: [] }; state.campaignSelection = { propertyId: result.property.id, campaignId: null, assetIds: [], dirty: false }; state.assistant = { open: false, messages: [], job: null, threadId: null };
          try { await recoverAttachedDocuments(createdContext, attached); } catch { /* The created record remains usable while its full detail is retried later. */ }
          if (propertyContextCurrent(createdContext)) {
            message(attachmentErrors.length ? `Property created. ${attachmentErrors.join(' ')}` : 'Property created. Check the property details when ready.', Boolean(attachmentErrors.length));
            location.hash = crmPropertyLocation(result.property.id);
          }
        } else if (form.id === 'estate-details-form') {
          const property = propertyPayload(); const context = propertyContext(); const outcome = await propertyOperation(context, () => saveProperty(`/properties/${safeId(property.id)}`, 'PATCH', { revision: property.revision, ...formObject(form) }));
          if (!outcome.current) return;
          await submission?.committed();
          if (!sameEditor()) return;
          const result = outcome.value;
          state.property.property = result.property;
          rerender();
          if (isGuided) {
            try { await refreshProperty(context); }
            catch { /* The acknowledged save remains available while the summary refreshes. */ }
          }
          if (propertyContextCurrent(context)) message('Property details saved.');
        } else if (form.id === 'estate-facts-form') {
          const property = propertyPayload(); const context = propertyContext(); const entries = factEntries(); const data = new FormData(form); const selected = new Set(data.getAll('fact').map(Number));
          const supplied = entries.map((fact,index) => ({ fact, index, value: data.get(`factValue_${index}`) })).filter(item => item.value !== '' && item.value != null);
          if (supplied.some(item => !selected.has(item.index))) throw new Error('Select each supplied fact to confirm that you have reviewed it.');
          const facts = Object.fromEntries(supplied.map(({ fact, value }) => {
            const parsed = fact.inputType === 'boolean' ? value === 'true' : value;
            const matchesValue = value => typeof parsed === 'boolean' ? parsed === value : String(parsed) === String(value);
            const alternatives = asArray(property.factSuggestions).filter(item => item.field === fact.key && matchesValue(item.value));
            const source = fact.raw && matchesValue(fact.value) ? fact.raw : alternatives.length === 1 ? alternatives[0] : null;
            return [fact.key, source ? { ...source, field: undefined, key: undefined, value: parsed, status: 'confirmed' } : { value: parsed, status: 'confirmed' }];
          }));
          const outcome = await propertyOperation(context, () => saveProperty(`/properties/${safeId(property.id)}/facts/confirm`, 'POST', { revision: property.revision, facts }));
          if (!outcome.current) return;
          await submission?.committed();
          if (!sameEditor()) return;
          await refreshProperty(context); if (propertyContextCurrent(context)) message('Fact review saved.');
        } else {
          const campaign = latestCampaign(); const context = propertyContext(); const assetIds = [...state.campaignSelection.assetIds]; const values = Object.fromEntries(new FormData(form)); const copy = { headline: values.headline, description: values.description, features: String(values.features).split('\n').map(v => v.trim()).filter(Boolean), socialCaptions: String(values.socialCaptions).split(/\n\s*\n/).map(v => v.trim()).filter(Boolean), approvalEmail: values.approvalEmail };
          const photos = state.photoDraft?.campaignId === campaign.id ? state.photoDraft : null;
          const photoPatch = photos ? {
            photoOrder: reconcileEstatePhotoOrder(estateCampaignPhotos(state.property?.assets, assetIds), photos.photoOrder),
            crops: Object.fromEntries(Object.entries(photos.crops || {}).filter(([id]) => assetIds.includes(id))),
          } : {};
          const outcome = await saveCampaignPatch(campaign, { content: copy, assetIds, ...photoPatch }, context);
          if (!outcome.current) return;
          await submission?.committed();
          if (!sameEditor()) return;
          const result = outcome.value;
          state.photoDraft = null;
          const refreshed = await refreshProperty(context); if (refreshed) attachCampaignJob(result); rerender(); scheduleJobPoll(); if (propertyContextCurrent(context)) message('Marketing changes saved. Updated previews are being generated.');
        }
      } catch (error) {
        if (!isGuided) throw error;
        if (!sameEditor()) return;
        const notice = document.createElement('p');
        notice.dataset.estateSubmitError = '';
        notice.className = 'estate-warning';
        notice.setAttribute('role', 'alert');
        notice.textContent = error.message;
        form.append(notice);
        if (error.status === 409 && selectedPropertyId) {
          try {
            await refreshProperty(propertyContext());
            state.root?.querySelector(`#${form.id}`)?.append(notice);
          } catch { /* Keep the original failure visible if refresh also fails. */ }
        }
      } finally {
        if (isGuided) form.inert = false;
      }
    });
  }

  async function refreshFilteredList() {
    const propertyRequest = nextPropertyListRequest();
    state.propertyListPending = true; state.propertyListError = null;
    if (state.view === 'list') rerender();
    try {
      const result = await request(propertyListPath(propertyRequest));
      if (!estatePropertyListRequestMatches(propertyRequest, propertyListContext())) return;
      state.properties = asArray(result.properties); state.propertyListLoaded = true; state.propertyListPending = false; state.propertyListError = null;
      if (state.view === 'list') rerender();
    } catch (error) {
      if (estatePropertyListRequestMatches(propertyRequest, propertyListContext())) {
        state.propertyListPending = false;
        state.propertyListError = error.message || 'The property list could not be loaded. Try again.';
        message(state.propertyListError, true);
        if (state.view === 'list') rerender();
      }
    }
  }

  async function sendPropertyUpload() {
    const upload = state.upload;
    const context = propertyContext();
    const property = propertyPayload();
    if (!upload || upload.running || !property.id) return;
    upload.running = true;
    upload.extractionError = '';
    const path = `/properties/${safeId(property.id)}/assets`;
    const uploaded = [];
    try {
      for (const entry of upload.entries) {
        if (!propertyContextCurrent(context) || state.upload !== upload) return;
        if (entry.status === 'uploaded') continue;
        entry.status = 'uploading';
        entry.error = '';
        rerender(true);
        try {
          if (entry.file.size > 50 * 1024 * 1024) throw new Error('The file is larger than 50 MB.');
          const digest = await crypto.subtle.digest('SHA-256', await entry.file.arrayBuffer());
          const bytes = Array.from(new Uint8Array(digest));
          const extension = entry.file.name.split('.').at(-1)?.toLowerCase();
          const type = entry.file.type || ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })[extension] || 'application/octet-stream';
          const data = { name: entry.file.name, bytes, kind: entry.kind, type };
          const outcome = await propertyOperation(context, () => operation(path, data, key => request(path, {
            organisationId: upload.organisationId, method: 'POST', headers: {
              'x-filename': encodeURIComponent(entry.file.name), 'content-type': type,
              'x-asset-kind': entry.kind, 'x-idempotency-key': key,
            }, body: entry.file,
          })));
          if (!outcome.current) return;
          if (!outcome.value.asset) throw new Error('Upload completed without an attached file.');
          entry.status = 'uploaded';
          uploaded.push(outcome.value.asset);
        } catch (error) {
          entry.status = 'failed';
          entry.error = error.message || 'Upload failed.';
        }
        if (propertyContextCurrent(context)) rerender(true);
      }
      if (!uploaded.length || !propertyContextCurrent(context)) return;
      try {
        if (!await refreshProperty(context)) return;
        const documents = uploaded.filter(isDocumentSource).map(asset => asset.id);
        if (documents.length && (!state.extractionJob || jobFinished(state.extractionJob.status))) await startFactExtraction(documents, propertyPayload(), context);
      } catch (error) {
        upload.extractionError = error.message || 'The file was saved, but detail suggestions could not be started.';
      }
    } finally {
      upload.running = false;
      if (propertyContextCurrent(context)) rerender(true);
    }
  }

  async function onChange(event) {
    if (!state.root?.contains(event.target)) return;
    if (event.target.hasAttribute('data-estate-brochure-template')) {
      const [width, height] = event.target.closest('fieldset').querySelectorAll('input[type="number"]');
      const editorial = event.target.value === 'editorial-a4';
      width.readOnly = editorial;
      height.readOnly = editorial;
      if (editorial) {
        width.value = '210';
        height.value = '297';
      }
    }
    if (['estate-search', 'estate-type', 'estate-category', 'estate-status', 'estate-workflow-filter'].includes(event.target.id)) {
      state.query = state.root.querySelector('#estate-search')?.value.trim() || '';
      state.type = state.root.querySelector('#estate-type')?.value || '';
      state.category = state.root.querySelector('#estate-category')?.value || '';
      state.preparationStatus = state.root.querySelector('#estate-status')?.value || '';
      state.workflow = state.root.querySelector('#estate-workflow-filter')?.value || '';
      await refreshFilteredList();
    }
    if (event.target.id === 'estate-property-upload' && event.target.files?.length) {
      const files = [...event.target.files]; event.target.value = '';
      if (guided()) {
        if (state.upload?.running) return;
        const kind = state.root.querySelector('#estate-asset-kind')?.value || 'automatic';
        state.upload = {
          organisationId: orgId(),
          entries: files.map(file => ({
            file, status: 'queued',
            kind: kind === 'automatic' ? (/^image\//u.test(file.type) || /\.(?:png|jpe?g)$/iu.test(file.name) ? 'photo' : 'particulars') : kind,
          })),
        };
        await sendPropertyUpload();
        return;
      }
      const property = propertyPayload(); const context = propertyContext(); const kind = state.root.querySelector('#estate-asset-kind')?.value || 'other'; message('Uploading property assets…');
      try {
        const { uploaded, failures } = await uploadFiles(files, `/properties/${safeId(property.id)}/assets`, { 'x-asset-kind': kind });
        if (!propertyContextCurrent(context)) return;
        if (uploaded.length) await refreshProperty(context);
        if (!propertyContextCurrent(context)) return;
        let extractionStarted = false;
        if (kind !== 'photo') {
          if (uploaded.length) extractionStarted = await startFactExtraction(uploaded.map(asset => asset.id), property, context);
        }
        if (!propertyContextCurrent(context)) return;
        if (failures.length) {
          const completed = uploaded.length ? `${uploaded.length} file${uploaded.length === 1 ? '' : 's'} uploaded${extractionStarted ? ' and fact extraction started' : ''}. ` : '';
          message(`${completed}${estateUploadFailureMessage(failures)}`, true);
        } else if (kind !== 'photo') message(extractionStarted ? 'Assets uploaded. Fact extraction started.' : 'Assets uploaded.');
        else message('Photographs uploaded.');
      } catch (error) { if (propertyContextCurrent(context)) message(error.message, true); }
    }
    if (event.target.id === 'estate-brand-upload' && event.target.files?.length) {
      const files = [...event.target.files]; event.target.value = '';
      const selection = state.root.querySelector('#estate-brand-kind')?.value || 'automatic';
      const organisationId = orgId();
      const context = propertyContext();
      message('Uploading brand assets…');
      try {
        const { uploaded, failures } = await uploadFiles(files, '/brand/assets', file => {
          const metadata = estateBrandUploadMetadata(file.name, file.type, selection);
          return { 'x-asset-kind': metadata.kind, 'content-type': metadata.contentType };
        });
        if (organisationId !== orgId() || !propertyContextCurrent(context)) return;
        if (uploaded.length) {
          const detail = await request('/brand', { organisationId });
          if (organisationId !== orgId() || !propertyContextCurrent(context)) return;
          state.brandAssets.push(...uploaded.map(asset => ({ ...asset, selected: true })));
          applyBrandDetail(detail); state.brandError = null;
          rerender(true);
          await startBrandAnalysis();
        }
        if (organisationId !== orgId() || !propertyContextCurrent(context)) return;
        if (failures.length) {
          const completed = uploaded.length ? `${uploaded.length} brand file${uploaded.length === 1 ? '' : 's'} uploaded and analysis started. ` : '';
          message(`${completed}${estateUploadFailureMessage(failures)}`, true);
        } else message('Brand assets uploaded. Analysis started.');
      } catch (error) {
        if (organisationId === orgId() && propertyContextCurrent(context)) message(error.message, true);
      }
    }
    if (event.target.dataset.estateBrandSelect) { const asset = state.brandAssets.find(item => item.id === event.target.dataset.estateBrandSelect); if (asset) asset.selected = event.target.checked; rerender(); }
    if (event.target.dataset.estateCampaignAsset) {
      const id = event.target.dataset.estateCampaignAsset; const selected = new Set(state.campaignSelection.assetIds);
      if (event.target.checked) selected.add(id); else selected.delete(id);
      state.campaignSelection.assetIds = [...selected]; state.campaignSelection.dirty = latestCampaign() ? !sameIds(state.campaignSelection.assetIds, asArray(latestCampaign().assetIds)) : true; checkpointCampaignLayout(); rerender(true);
    }
    if (event.target.dataset.estateCrop) {
      const campaign = latestCampaign(); const context = propertyContext(); const selected = new Set(state.campaignSelection.assetIds); const crops = Object.fromEntries(Object.entries((guided() && state.photoDraft?.crops) || campaign.crops || {}).filter(([id]) => selected.has(id))); crops[event.target.dataset.estateCrop] = event.target.value;
      if (guided()) { setPhotoDraft(campaign, { crops }); return; }
      try { if (await updateCampaignLayout({ crops }, context, campaign)) message('Crop focus saved.'); } catch (error) { if (propertyContextCurrent(context)) message(error.message, true); }
    }
  }

  function onImageError(event) {
    const image = event.target;
    if (image?.hasAttribute?.('data-estate-preview-image')) {
      image.hidden = true;
      if (image.nextElementSibling) image.nextElementSibling.hidden = false;
      return;
    }
    if (!image?.hasAttribute?.('data-estate-cover')) return;
    image.hidden = true;
    const fallback = image.nextElementSibling;
    if (fallback?.classList.contains('estate-property__cover-fallback')) fallback.hidden = false;
  }

  function onFactInput(event) {
    const control = event.target;
    const key = control.dataset?.estateDraftKey;
    if (!guided() || !key?.startsWith('value:') || control.form?.id !== 'estate-facts-form') return;
    for (const checkbox of control.form.querySelectorAll('input[name="fact"]')) {
      if (checkbox.dataset.estateDraftKey === `confirm:${key.slice(6)}`) {
        checkbox.checked = false;
        break;
      }
    }
  }

  function mountArchive(root) {
    const target = root.querySelector('[data-estate-archive]');
    if (!target) return;
    const property = propertyPayload();
    const organisationId = orgId();
    const context = propertyContext();
    const hash = location.hash;
    const control = archiveControl({
      kind: 'property', record: property, blockedReason: property.archiveBlockedReason, confirmDialog,
      operation: async (name, input, idempotencyKey) => {
        const body = await post(`/api/crm/operations/${name}`, { input, idempotencyKey }, organisationId);
        return body.result;
      },
      current: () => root.isConnected && orgId() === organisationId && location.hash === hash && propertyContextCurrent(context),
      report: message,
      onArchived: () => {
        message('Property archived.');
        location.hash = getMe()?.crmScope ? estateCanonicalPropertyHash(organisationId, property.id) : '#properties';
      },
    });
    if (control) target.replaceChildren(control);
    target.hidden = !control;
  }

  function bind(root) {
    state.root = root;
    mountArchive(root);
    if (!boundRoots.has(root)) {
      root.addEventListener('click', event => { void onClick(event); });
      root.addEventListener('submit', event => { void onSubmit(event); });
      root.addEventListener('input', onFactInput, true);
      root.addEventListener('change', event => { void onChange(event); });
      root.addEventListener('error', onImageError, true);
      boundRoots.add(root);
    }
    if (guided()) {
      formDrafts.bind(root);
      mountVoice(root);
      mountMaterial(root);
    }
    if (guided() || parseEstateLocation(location.hash)) void routeChanged();
    else void ensureLoaded();
    scheduleJobPoll();
  }

  return { id: 'properties', label: 'Properties', brandId: 'agency-brand', brandLabel: 'Agency brand', page, bind, reset, deactivate, routeChanged, refresh: () => ensureLoaded(true) };
}
