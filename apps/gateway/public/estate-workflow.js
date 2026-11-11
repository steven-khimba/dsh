export const estateWorkflowFilters = {
  attention: 'Needs attention',
  preparation: 'In preparation',
  review: 'Ready to review',
  approved: 'Approved',
};

export const estatePropertyTabs = {
  details: 'Details',
  assets: 'Photos & documents',
  campaign: 'Marketing pack',
  history: 'Activity',
};

const steps = {
  materials: 'Add material',
  details: 'Check details',
  marketing: 'Review marketing',
  download: 'Download',
};

export function renderEstateWorkflow(workflow, activeTab, esc) {
  if (!workflow || !Object.hasOwn(steps, workflow.step)) return '';
  const stepIndex = Object.keys(steps).indexOf(workflow.step);
  const blockers = Array.isArray(workflow.blockers) ? workflow.blockers : [];
  const stage = Object.hasOwn(estatePropertyTabs, workflow.stage) ? workflow.stage : 'details';
  const destination = activeTab === stage ? 'data-estate-focus-step' : `data-estate-tab="${stage}"`;
  return `<section class="estate-workflow" aria-label="Property preparation">
    <ol>${Object.entries(steps).map(([key, label], index) => `<li${key === workflow.step ? ' aria-current="step"' : ''}${index < stepIndex ? ' data-complete' : ''}>${label}</li>`).join('')}</ol>
    ${workflow.action ? `<div class="estate-workflow__next"><button type="button" ${destination}>${esc(workflow.action)}</button>${blockers.length ? `<p>${esc(blockers[0])}</p>` : ''}</div>` : ''}
  </section>`;
}

export function estateReviewGroups(entries, conflicts, requiredKeys) {
  const conflictKeys = new Set(conflicts.map(conflict => conflict.field));
  const required = new Set(requiredKeys);
  const groups = { conflicts: [], missing: [], proposals: [], additional: [] };
  for (const [index, fact] of entries.entries()) {
    const item = { fact, index };
    const blank = fact.value === '' || fact.value == null;
    if (conflictKeys.has(fact.key) || fact.conflict) groups.conflicts.push(item);
    else if (required.has(fact.key) && blank) groups.missing.push(item);
    else if (!blank && fact.status !== 'confirmed') groups.proposals.push(item);
    else groups.additional.push(item);
  }
  return groups;
}

export function estatePreviewGroups(files) {
  const formats = { brochure: [], window: [], social: [], other: [] };
  for (const file of files) {
    const name = String(file.filename || '').toLowerCase();
    if (name.includes('brochure')) formats.brochure.push(file);
    else if (name.includes('window')) formats.window.push(file);
    else if (name.includes('social')) formats.social.push(file);
    else formats.other.push(file);
  }
  for (const files of Object.values(formats)) files.sort((left, right) => String(left.filename || '').localeCompare(String(right.filename || ''), 'en-IE', { numeric: true }));
  return formats;
}

export function parseEstateLocation(hash) {
  if (hash === '#properties/new') return { create: true };
  const match = /^#properties\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})(?:\/(details|assets|campaign|history))?$/u.exec(hash);
  return match ? { organisationId: match[1], propertyId: match[2], tab: match[3] || 'details' } : null;
}
