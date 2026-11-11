import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import * as estateUi from '../apps/gateway/public/estate-agents.js';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { estateOperation } from '../apps/gateway/public/estate-operation.js';

const { editableBrandVersion, estateAcknowledgedAssistantMessage, estateAssistantMessages, estateBrandJob, estateCampaignApprovalState, estateCampaignAssetSummary, estateCampaignJobTarget, estateCampaignPhotos, estateCanonicalPropertyHash, estateFactEvidence, estateJobRefreshTargets, estatePollDelay, estatePropertyContextMatches, estatePropertyJobs, estatePropertyListRequestMatches, estatePropertyOperation, estateUploadFailureMessage, estateUploadFiles, reconcileEstatePhotoOrder } = estateUi;

describe('Estate Agents account UI state helpers', () => {
  it('reuses an idempotency key after a lost response and rotates it after success', async () => {
    const keys: string[] = [];
    const receipts = new Map<string, { property: { id: string } }>();
    let creates = 0;
    let loseResponse = true;
    const identity = { organisationId: 'org-a', userId: 'member-a' };
    const content = { address: '1 Main Street', marketingType: 'sale' };
    const create = (key: string) => {
      keys.push(key);
      let result = receipts.get(key);
      if (!result) {
        creates += 1;
        result = { property: { id: `property-${creates}` } };
        receipts.set(key, result);
      }
      if (loseResponse) { loseResponse = false; throw new Error('Response lost'); }
      return result;
    };
    await expect(estateOperation(identity, 'POST:/properties', content, create)).rejects.toThrow('Response lost');
    await expect(estateOperation(identity, 'POST:/properties', content, create))
      .resolves.toEqual({ property: { id: 'property-1' } });
    await expect(estateOperation(identity, 'POST:/properties', content, create))
      .resolves.toEqual({ property: { id: 'property-2' } });
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(creates).toBe(2);
  });

  it('returns a newly created property to its canonical CRM record', () => {
    expect(estateCanonicalPropertyHash('org-a', 'property-1')).toBe('#properties/org-a/property-1');
    expect(estateCanonicalPropertyHash('org-a', '../settings')).toBe('#properties');
  });

  it('edits only the brand version selected in the rendered form', () => {
    const versions = [
      { id: 'new-draft', status: 'draft', specification: { agencyName: 'New' } },
      { id: 'active', status: 'active', specification: { agencyName: 'Active' } },
      { id: 'old', status: 'superseded', specification: { agencyName: 'Old' } },
      { id: 'old-ready-alias', status: 'ready', specification: { agencyName: 'Old ready' } },
      { id: 'old-proposed-alias', status: 'proposed', specification: { agencyName: 'Old proposed' } },
    ];
    expect(editableBrandVersion(versions, 'active')).toBe(versions[1]);
    expect(editableBrandVersion(versions, 'old')).toBeUndefined();
    expect(editableBrandVersion(versions, 'old-ready-alias')).toBeUndefined();
    expect(editableBrandVersion(versions, 'old-proposed-alias')).toBeUndefined();
    expect(editableBrandVersion(versions, 'missing')).toBeUndefined();
  });

  it('restores persisted assistant message content', () => {
    expect(estateAssistantMessages([
      { role: 'user', content: 'Please revise the headline' },
      { role: 'assistant', content: 'Here is a revision' },
    ])).toEqual([
      { role: 'user', text: 'Please revise the headline' },
      { role: 'assistant', text: 'Here is a revision' },
    ]);
  });

  it('does not reinterpret removed assistant message aliases', () => {
    expect(estateAssistantMessages([{ role: 'assistant', text: 'old text', message: 'old message' }]))
      .toEqual([{ role: 'assistant', text: '' }]);
  });

  it('publishes the server-acknowledged assistant message after submission', () => {
    expect(estateAcknowledgedAssistantMessage(
      { message: { role: 'user', content: 'Canonical saved message' } },
      'Unsaved local draft',
    )).toEqual({ role: 'user', text: 'Canonical saved message' });
  });

  it('appends newly uploaded photos to a complete movable order', () => {
    const photos = [{ id: 'new-photo' }, { id: 'first' }, { id: 'second' }];
    expect(reconcileEstatePhotoOrder(photos, ['first', 'removed', 'second', 'first']))
      .toEqual(['first', 'second', 'new-photo']);
  });

  it('orders only photos selected for the campaign', () => {
    const assets = [
      { id: 'selected-a', kind: 'photo' },
      { id: 'hidden-b', kind: 'photo' },
      { id: 'selected-c', kind: 'photo' },
      { id: 'particulars', kind: 'particulars' },
    ];
    const photos = estateCampaignPhotos(assets, ['selected-a', 'selected-c', 'particulars']);
    expect(reconcileEstatePhotoOrder(photos, ['selected-a', 'hidden-b', 'selected-c']))
      .toEqual(['selected-a', 'selected-c']);
  });

  it('reports every failed filename after a partially successful batch upload', () => {
    expect(estateUploadFailureMessage([
      { filename: 'large.pdf', message: 'The file is larger than 50 MB.' },
      { filename: 'wrong.exe', message: 'Unknown binary files are not supported' },
    ])).toBe('large.pdf: The file is larger than 50 MB. wrong.exe: Unknown binary files are not supported');
  });

  it('retains successful batch uploads when another file fails', async () => {
    const files = [
      { name: 'first.pdf', type: 'application/pdf', size: 10 },
      { name: 'broken.pdf', type: 'application/pdf', size: 10 },
      { name: 'last.pdf', type: 'application/pdf', size: 10 },
    ];
    const result = await estateUploadFiles(files, {
      endpoint: '/properties/property/assets', organisationId: 'org-a', getOrganisationId: () => 'org-a',
      request: async (_endpoint: string, options: { body: { name: string } }) => {
        if (options.body.name === 'broken.pdf') throw new Error('File contents do not match');
        return { asset: { id: options.body.name, filename: options.body.name } };
      },
    });
    expect(result.uploaded.map((asset: { id: string }) => asset.id)).toEqual(['first.pdf', 'last.pdf']);
    expect(result.failures).toEqual([{ filename: 'broken.pdf', message: 'File contents do not match' }]);
  });

  it('totals only selected live campaign assets and enforces the client-side bounds', () => {
    const assets = [
      { id: 'photo', bytes: 12 * 1024 * 1024 },
      { id: 'brochure', bytes: 9 * 1024 * 1024 },
      { id: 'unused', bytes: 30 * 1024 * 1024 },
    ];
    expect(estateCampaignAssetSummary(assets, ['photo'])).toMatchObject({
      assets: [assets[0]], bytes: 12 * 1024 * 1024, tooLarge: false, tooMany: false,
    });
    expect(estateCampaignAssetSummary(assets, ['photo', 'brochure', 'missing'])).toMatchObject({
      assets: [assets[0], assets[1]], bytes: 21 * 1024 * 1024, tooLarge: true, tooMany: false,
    });
    expect(estateCampaignAssetSummary(
      Array.from({ length: 101 }, (_, index) => ({ id: `asset-${index}`, bytes: 1 })),
      Array.from({ length: 101 }, (_, index) => `asset-${index}`),
    ).tooMany).toBe(true);
  });

  it('keeps extraction disclosure separate from fact conflicts', () => {
    const disclosure = { field: 'source_evidence', message: 'Scanned text was shortened.', sourceAssetIds: ['scan'] };
    const conflict = { field: 'berRating', message: 'Two ratings were supplied.', sourceAssetIds: ['scan', 'ber'] };
    expect(estateFactEvidence([disclosure, conflict])).toEqual({ notices: [disclosure], conflicts: [conflict] });
  });

  it('offers approval only for a current ready campaign', () => {
    expect(estateCampaignApprovalState({ status: 'draft', stale: false, approvalEligible: true }))
      .toEqual({ stale: false, approvalEligible: false });
    expect(estateCampaignApprovalState({ status: 'ready', stale: true, approvalEligible: false }))
      .toEqual({ stale: true, approvalEligible: false });
    expect(estateCampaignApprovalState({ status: 'ready', stale: false, approvalEligible: true }))
      .toEqual({ stale: false, approvalEligible: true });
  });

  it('attaches a returned job only to the campaign created by that request', () => {
    const campaigns = [{ id: 'newer' }, { id: 'requested' }];
    expect(estateCampaignJobTarget(campaigns, { campaign: { id: 'requested' }, job: { id: 'job-1' } }))
      .toBe(campaigns[1]);
    expect(estateCampaignJobTarget(campaigns, { campaign: { id: 'removed' }, job: { id: 'job-1' } }))
      .toBeUndefined();
  });

  it('backs off failed job polling without exceeding thirty seconds', () => {
    expect([0, 1, 2, 3, 4, 8].map(estatePollDelay))
      .toEqual([2_500, 5_000, 10_000, 20_000, 30_000, 30_000]);
  });

  it('refreshes the resource owned by a completed job, independent of the open view', () => {
    expect(estateJobRefreshTargets('brand_analysis')).toEqual({ brand: true, property: false });
    for (const type of ['campaign_render', 'property_assistant', 'property_extraction']) {
      expect(estateJobRefreshTargets(type)).toEqual({ brand: false, property: true });
    }
  });

  it('rehydrates active and failed property jobs after navigation without restoring completed work', () => {
    const detail = {
      property: { id: 'property-1' },
      campaigns: [{ id: 'campaign-1' }, { id: 'campaign-2' }],
      jobs: [
        { id: 'old-assistant', type: 'property_assistant', targetId: 'property-1', status: 'failed', createdAt: 10 },
        { id: 'assistant', type: 'property_assistant', targetId: 'property-1', status: 'running', createdAt: 20 },
        { id: 'extraction', type: 'property_extraction', targetId: 'property-1', status: 'failed', createdAt: 30 },
        { id: 'campaign', type: 'campaign_render', targetId: 'campaign-1', status: 'retry', createdAt: 40 },
        { id: 'completed', type: 'campaign_render', targetId: 'campaign-2', status: 'succeeded', createdAt: 50 },
        { id: 'other-property', type: 'property_assistant', targetId: 'property-2', status: 'running', createdAt: 60 },
      ],
    };
    const jobs = estatePropertyJobs(detail);
    expect(jobs.assistantJob?.id).toBe('assistant');
    expect(jobs.extractionJob?.id).toBe('extraction');
    expect(jobs.campaignJobs.get('campaign-1')?.id).toBe('campaign');
    expect(jobs.campaignJobs.has('campaign-2')).toBe(false);
    expect(estatePropertyJobs({ id: 'property-1', jobs: detail.jobs }).assistantJob).toBeUndefined();
  });

  it('rehydrates only a current brand version job', () => {
    expect(estateBrandJob({
      versions: [{ id: 'brand-1' }, { id: 'brand-2' }],
      jobs: [
        { id: 'older', type: 'brand_analysis', targetId: 'brand-1', status: 'failed', createdAt: 10 },
        { id: 'current', type: 'brand_analysis', targetId: 'brand-2', status: 'queued', createdAt: 20 },
        { id: 'completed', type: 'brand_analysis', targetId: 'brand-2', status: 'succeeded', createdAt: 30 },
        { id: 'removed-version', type: 'brand_analysis', targetId: 'brand-3', status: 'running', createdAt: 40 },
      ],
    })?.id).toBe('current');
  });

  it('rejects an old property context after same-organisation navigation', () => {
    const original = { version: 4, propertyId: 'property-a' };
    expect(estatePropertyContextMatches(original, { version: 4, propertyId: 'property-a' })).toBe(true);
    expect(estatePropertyContextMatches(original, { version: 5, propertyId: 'property-b' })).toBe(false);
    expect(estatePropertyContextMatches(original, { version: 5, propertyId: 'property-a' })).toBe(false);
  });

  it('does not start or publish a property operation after navigation', async () => {
    const expected = { version: 4, propertyId: 'property-a' };
    let current = { ...expected };
    let calls = 0;
    let release!: (value: string) => void;
    const work = () => { calls += 1; return new Promise<string>(resolve => { release = resolve; }); };
    const pending = estatePropertyOperation(expected, () => current, work);
    current = { version: 5, propertyId: 'property-b' };
    release('old property result');
    await expect(pending).resolves.toEqual({ current: false });
    await expect(estatePropertyOperation(expected, () => current, work)).resolves.toEqual({ current: false });
    expect(calls).toBe(1);
  });

  it('rejects property-list responses superseded by a filter or organisation change', () => {
    const original = { version: 4, organisationId: 'org-a', query: 'Main', type: 'sale', preparationStatus: 'ready' };
    expect(estatePropertyListRequestMatches(original, { ...original })).toBe(true);
    expect(estatePropertyListRequestMatches(original, { ...original, version: 5 })).toBe(false);
    expect(estatePropertyListRequestMatches(original, { ...original, query: 'Park' })).toBe(false);
    expect(estatePropertyListRequestMatches(original, { ...original, organisationId: 'org-b' })).toBe(false);
  });
});

describe('Estate Agents background rendering', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function accountUI(api: (path: string, options?: RequestInit) => unknown, { guided = false, hash = '#properties', date = (value: string | number) => new Date(value).toISOString().slice(0, 10) } = {}) {
    vi.useFakeTimers();
    const location = new URL(`https://office.example/${hash}`);
    vi.stubGlobal('location', location);
    vi.stubGlobal('window', { scrollY: 0, scrollTo() {} });
    const changeLocation = (_state: unknown, _title: string, value: string) => { location.hash = value; };
    vi.stubGlobal('history', { pushState: changeLocation, replaceState: changeLocation });
    vi.stubGlobal('document', { activeElement: null });
    const events = new Map<string, (event: unknown) => void>();
    const filters = { query: '', type: '', category: '', status: '', workflow: '' };
    const root = {
      html: '',
      control: null as null | { form: { id: string }; name: string; type: string; tagName: string; dataset: Record<string, string>; value: string; defaultValue: string },
      writes: 0,
      set innerHTML(html: string) {
        this.html = html;
        this.writes += 1;
        this.control = html.includes('id="estate-assistant-form"')
          ? { form: { id: 'estate-assistant-form' }, name: 'message', type: 'textarea', tagName: 'TEXTAREA', dataset: {}, value: '', defaultValue: '' }
          : null;
      },
      querySelectorAll(selector: string) { return selector === '[data-job-id]' || !this.control ? [] : [this.control]; },
      querySelector(selector: string) {
        if (selector === '#estate-search') return { value: filters.query };
        if (selector === '#estate-type') return { value: filters.type };
        if (selector === '#estate-category') return { value: filters.category };
        if (selector === '#estate-status') return { value: filters.status };
        if (selector === '#estate-workflow-filter') return { value: filters.workflow };
        return null;
      },
      contains() { return true; },
      addEventListener(name: string, fn: (event: unknown) => void) { events.set(name, fn); },
    };
    const message = vi.fn();
    const ui = estateUi.createEstateAgentsUI({
      api,
      post: (path: string, data: unknown) => api(path, { method: 'POST', body: JSON.stringify(data) }),
      action: (_button: unknown, work: () => Promise<unknown>) => work(),
      getMe: () => ({ organisationId: 'org', agencyExperience: guided }),
      getOrganisation: () => ({ name: 'Agency' }),
      isAdmin: () => true,
      esc: (value: unknown) => String(value ?? ''),
      date, message,
    });
    ui.bind(root);
    const click = (name: string, dataset: Record<string, string> = {}) => {
      const button = { dataset, hasAttribute: (attribute: string) => attribute === name };
      events.get('click')?.({ target: { closest: () => button } });
    };
    return { root, click, message, events, ui, location, setFilters: (next: Partial<typeof filters>) => Object.assign(filters, next) };
  }

  it('shows a retryable workspace failure instead of an enable screen when status loading fails', async () => {
    let failed = true;
    const { root, click } = accountUI(path => {
      if (path.endsWith('/status')) {
        if (failed) throw new Error('Workspace status unavailable');
        return { enabled: true };
      }
      if (path.endsWith('/brand')) return { versions: [] };
      return { properties: [] };
    }, { guided: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Property workspace could not be loaded');
    expect(root.html).not.toContain('Enable for this agency');
    failed = false;
    click('data-estate-retry-workspace');
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Add your first property');
  });

  it('shows a brand load failure with a retry instead of an empty brand editor', async () => {
    let failed = true;
    const { root, click } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) {
        if (failed) throw new Error('Brand data unavailable');
        return { versions: [] };
      }
      return { properties: [] };
    }, { guided: true, hash: '#agency-brand' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Agency brand could not be loaded');
    expect(root.html).not.toContain('id="estate-brand-upload"');
    failed = false;
    click('data-estate-retry-brand');
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('<h1>Agency brand</h1>');
    expect(root.html).toContain('id="estate-brand-upload"');
  });

  it('formats the property list, approval and activity timestamps from server seconds', async () => {
    const seconds = Date.parse('2026-11-10T12:30:00Z') / 1000;
    const property = { id: 'p1', address: '1 Main Street', revision: 1, updatedAt: seconds };
    const { root, click } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, history: [{ action: 'Property updated', createdAt: seconds }],
        campaigns: [{ id: 'v1', version: 1, status: 'approved', approvedAt: seconds }] };
      return { properties: [property] };
    }, { guided: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Updated 2026-11-10');
    click('', { estateProperty: 'p1', estateDestination: 'campaign' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Approved 2026-11-10');
    click('', { estateTab: 'history' });
    expect(root.html).toContain('2026-11-10');
    expect(root.html).not.toContain('1970-');
  });

  it('opens the current tab when the destination changes during a property request', async () => {
    let complete!: (value: unknown) => void;
    const { root, location, ui } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return new Promise(resolve => { complete = resolve; });
      return { properties: [] };
    }, { guided: true, hash: '#properties/org/p1/details' });
    await vi.advanceTimersByTimeAsync(0);
    location.hash = '#properties/org/p1/history';
    await ui.routeChanged();
    complete({ property: { id: 'p1', address: '1 Main Street' }, history: [{ action: 'Address changed' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('data-estate-tab="history" aria-current="page"');
    expect(root.html).toContain('Address changed');
  });

  it('provides a new preview action after generation was cancelled', async () => {
    const property = { id: 'p1', address: '1 Main Street', revision: 1, factsStatus: 'confirmed',
      workflow: { state: 'regenerate', step: 'marketing', stage: 'campaign', action: 'Create a new preview', blockers: [] },
    };
    const { root } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true, activeBrandId: 'brand-1' };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, campaigns: [{
        id: 'c1', revision: 1, version: 1, status: 'failed', propertyRevision: 1,
      }] };
      return { properties: [property] };
    }, { guided: true, hash: '#properties/org/p1/campaign' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Preview generation ended');
    expect(root.html).toContain('data-estate-regenerate >Create a new preview');
    expect(root.html).not.toContain('data-estate-approve');
  });

  it('opens a guided marketing deep link with the brochure first and protected approval', async () => {
    const property = { id: 'p1', address: '1 Main Street', revision: 1, factsStatus: 'confirmed',
      workflow: { step: 'marketing', stage: 'campaign', action: 'Review marketing', blockers: [] },
    };
    const previewUrl = '/api/estate-agents/campaigns/c1/preview/brochure';
    const { root } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, campaigns: [{
        id: 'c1', revision: 1, version: 1, status: 'ready', propertyRevision: 1, approvalEligible: true,
        files: [{ kind: 'preview', filename: 'brochure-preview-page-1.png', previewUrl }],
      }] };
      return { properties: [property] };
    }, { guided: true, hash: '#properties/org/p1/campaign' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Shared with your agency');
    expect(root.html).toContain('aria-current="step">Review marketing');
    expect(root.html).toContain(previewUrl);
    expect(root.html.indexOf('Marketing preview')).toBeLessThan(root.html.indexOf('Edit text'));
    expect(root.html).toContain('Approve marketing pack');
    expect(root.html).not.toContain('download>Download');
  });

  it('shows conflicting source values and links transcript evidence to the original audio', async () => {
    const transcriptSource = { sourceAssetId: 'voice-1', transcriptRevision: 2, start: 68.2, end: 72 };
    const property = {
      id: 'p1', address: '1 Main Street', revision: 1,
      workflow: { step: 'details', stage: 'details', action: 'Resolve conflicting details', blockers: [] },
      factConflicts: [{ field: 'floorArea', message: 'Sources disagree.' }],
      factSuggestions: [
        { field: 'floorArea', value: '80 m²', sourceAssetId: 'document-1', sourceText: 'Floor area 80 m²' },
        { field: 'floorArea', value: '85 m²', sourceAssetId: 'transcript-1', voiceSource: transcriptSource, sourceText: 'The floor area is 85 square metres' },
      ],
    };
    const { root } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, assets: [{ id: 'voice-1', kind: 'voice_note', filename: 'Walkthrough.m4a' }] };
      return { properties: [property] };
    }, { guided: true, hash: '#properties/org/p1/details' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Values from sources');
    expect(root.html).toContain('80 m²');
    expect(root.html).toContain('85 m²');
    expect(root.html).toContain('Play source at 1:08');
    expect(root.html).toContain('/properties/p1/voice-notes/voice-1/audio#t=68.2,72');
  });

  it('opens the simplified create form and preserves workflow filters when returning', async () => {
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      return { properties: [] };
    });
    const { root, click, events, setFilters } = accountUI(api, { guided: true, hash: '#properties/new' });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('value="residential" selected');
    expect(root.html).not.toContain('name="price"');
    click('', { estateView: 'list' });
    await vi.advanceTimersByTimeAsync(0);
    setFilters({ workflow: 'review' });
    events.get('change')?.({ target: { id: 'estate-workflow-filter', dataset: {}, hasAttribute: () => false } });
    await vi.advanceTimersByTimeAsync(0);
    click('data-estate-create');
    click('', { estateView: 'list' });
    await vi.advanceTimersByTimeAsync(0);
    expect(api).toHaveBeenLastCalledWith(expect.stringContaining('workflow=review'), undefined);
    expect(root.html).toContain('value="review" selected');
  });

  it('opens the canonical CRM record after creating a property', async () => {
    vi.stubGlobal('FormData', class {
      *[Symbol.iterator]() {
        yield ['address', '1 Main Street'];
        yield ['listingType', 'sale'];
        yield ['category', 'residential'];
      }
    });
    let createOptions: RequestInit | undefined;
    const api = vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties') && options?.method === 'POST') {
        createOptions = options;
        return { property: { id: 'crm-property-1', address: '1 Main Street', revision: 1 } };
      }
      return { properties: [] };
    });
    const { click, events, location } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    click('data-estate-create');
    events.get('submit')?.({
      target: { id: 'estate-create-form', querySelector: () => null },
      submitter: {},
      preventDefault() {},
    });
    await vi.waitFor(() => expect(location.hash).toBe('#properties/org/crm-property-1'));
    expect(new Headers(createOptions?.headers).get('x-idempotency-key')).toBeTruthy();
  });

  it('lets an administrator approve compatible logo settings in an Editorial A4 proposal', async () => {
    const print = { width: 210, height: 297, unit: 'mm', orientation: 'portrait', heroRatio: .48 };
    const layoutSet = {
      brochure: print,
      windowCard: { ...print, width: 420, orientation: 'landscape' },
      socialSquare: { ...print, width: 1080, height: 1080, unit: 'px', orientation: 'square' },
      socialPortrait: { ...print, width: 1080, height: 1350, unit: 'px' },
    };
    const layouts = { sales: structuredClone(layoutSet), lettings: structuredClone(layoutSet) };
    const version = { id: 'brand-1', status: 'active', revision: 1, specification: {
      agencyName: 'Agency', layouts, colours: {}, typography: { heading: {}, body: {} }, imagery: {},
      logos: { primaryAssetId: 'logo-1', placement: 'bottom-left', minimumWidthPx: 220, clearSpaceRatio: .2 },
    } };
    const api = vi.fn((path: string, options?: RequestInit) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [version] };
      if (options?.method === 'PATCH') return { version: { id: 'new-proposal' } };
      return { properties: [] };
    });
    const { root, click, events } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateView: 'brand' });
    expect(root.html).toContain('value="bottom-left" selected');
    expect(root.html).toContain('name="logoMinimumWidth"');
    const values = {
      ...Object.fromEntries(Object.entries(layouts).flatMap(([market, set]) => Object.entries(set).flatMap(([key, layout]) => [
        [`${market}_${key}_width`, String(layout.width)], [`${market}_${key}_height`, String(layout.height)],
      ]))),
      logoPlacement: 'top-left', logoMinimumWidth: '220', logoClearSpace: '0.15', sales_brochure_template: 'editorial-a4',
    };
    vi.stubGlobal('FormData', class {
      [Symbol.iterator]() { return Object.entries(values)[Symbol.iterator](); }
    });
    events.get('submit')?.({ target: { id: 'estate-brand-form' }, submitter: {}, preventDefault() {} });
    await vi.advanceTimersByTimeAsync(0);
    const patch = api.mock.calls.find(([, options]) => options?.method === 'PATCH')?.[1];
    expect(JSON.parse(String(patch?.body)).specification).toMatchObject({
      logos: { primaryAssetId: 'logo-1', placement: 'top-left', minimumWidthPx: 220, clearSpaceRatio: .15 },
      layouts: { sales: { ...layoutSet, brochure: { ...print, template: 'editorial-a4' } }, lettings: layoutSet },
    });
  });

  it('keeps a populated property list when brand loading fails', async () => {
    const property = { id: 'p1', address: '1 Main Street' };
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) throw new Error('Temporary brand failure');
      return { properties: [property] };
    });
    const { root, message } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain(property.address);
    expect(root.html).not.toContain('Add your first property');
    expect(message).toHaveBeenCalledWith('Temporary brand failure', true);
  });

  it('shows a retryable error until the initial property list loads successfully', async () => {
    const property = { id: 'p1', address: 'Recovered property' };
    let attempts = 0;
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      attempts += 1;
      if (attempts === 1) throw new Error('Temporary property failure');
      return { properties: [property] };
    });
    const { root, click } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Properties could not be loaded');
    expect(root.html).toContain('data-estate-retry-list');
    expect(root.html).not.toContain('Add your first property');
    click('data-estate-retry-list');
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain(property.address);
    expect(root.html).not.toContain('Properties could not be loaded');
  });

  it('hides stale rows and retries the active filters after a filtered request fails', async () => {
    const oldProperty = { id: 'old', address: 'Old result' };
    const filteredProperty = { id: 'filtered', address: 'Park Avenue', category: 'commercial', marketingType: 'letting' };
    let filterFails = true;
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.includes('q=Park') && path.includes('category=commercial') && path.includes('type=letting')) {
        if (filterFails) throw new Error('Filtered properties are unavailable');
        return { properties: [filteredProperty] };
      }
      return { properties: [oldProperty] };
    });
    const { root, click, events, setFilters } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain(oldProperty.address);
    setFilters({ query: 'Park', category: 'commercial', type: 'letting' });
    events.get('change')?.({ target: { id: 'estate-category', dataset: {}, hasAttribute: () => false } });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Filtered properties are unavailable');
    expect(root.html).toContain('value="Park"');
    expect(root.html).toContain('data-estate-retry-list');
    expect(root.html).not.toContain(oldProperty.address);
    filterFails = false;
    click('data-estate-retry-list');
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain(filteredProperty.address);
    expect(root.html).toContain('estate-property__category">Commercial');
    expect(root.html).toContain('estate-property__type">To let');
    expect(root.html).not.toContain(oldProperty.address);
    expect(api).toHaveBeenLastCalledWith(expect.stringContaining('q=Park'), undefined);
  });

  it('ignores a superseded filter response while the current filter is pending', async () => {
    const initial = { id: 'initial', address: 'Initial result' };
    const first = { id: 'first', address: 'First result' };
    let resolveFirst!: (value: { properties: Array<typeof first> }) => void;
    let rejectSecond!: (error: Error) => void;
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.includes('q=First')) return new Promise(resolve => { resolveFirst = resolve; });
      if (path.includes('q=Second')) return new Promise((_resolve, reject) => { rejectSecond = reject; });
      return { properties: [initial] };
    });
    const { root, events, setFilters } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    setFilters({ query: 'First' });
    events.get('change')?.({ target: { id: 'estate-search', dataset: {}, hasAttribute: () => false } });
    setFilters({ query: 'Second' });
    events.get('change')?.({ target: { id: 'estate-search', dataset: {}, hasAttribute: () => false } });
    resolveFirst({ properties: [first] });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Updating properties');
    expect(root.html).toContain('value="Second"');
    expect(root.html).not.toContain(first.address);
    rejectSecond(new Error('Second filter failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Second filter failed');
    expect(root.html).toContain('value="Second"');
    expect(root.html).not.toContain(first.address);
  });

  it('replaces confirmed empty onboarding with a retry when a later list refresh fails', async () => {
    let attempts = 0;
    const { root, ui } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      attempts += 1;
      if (attempts > 1) throw new Error('The refreshed list is unavailable');
      return { properties: [] };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Add your first property');
    await ui.refresh();
    expect(root.html).toContain('Properties could not be loaded');
    expect(root.html).toContain('data-estate-retry-list');
    expect(root.html).not.toContain('Add your first property');
  });

  it('refreshes property cards when returning from a property detail', async () => {
    const property = { id: 'p1', address: '1 Main Street' };
    const coverPhotoUrl = '/api/estate-agents/properties/p1/assets/photo-a';
    let listRequests = 0;
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, assets: [] };
      listRequests += 1;
      return { properties: [{ ...property, ...(listRequests > 1 ? { coverPhotoUrl } : {}) }] };
    });
    const { root, click } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('Photography to follow');
    click('', { estateProperty: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateView: 'list' });
    await vi.advanceTimersByTimeAsync(0);
    expect(listRequests).toBe(2);
    expect(root.html).toContain(coverPhotoUrl);
    expect(root.html).not.toContain('Photography to follow');
  });

  it('does not remount a form opened while the returning list refresh is in flight', async () => {
    const property = { id: 'p1', address: '1 Main Street' };
    let listRequests = 0;
    let resolveRefresh!: (value: { properties: Array<typeof property> }) => void;
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) return { property, assets: [] };
      listRequests += 1;
      if (listRequests === 1) return { properties: [property] };
      return new Promise(resolve => { resolveRefresh = resolve; });
    });
    const { root, click } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateProperty: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateView: 'list' });
    click('data-estate-create');
    expect(root.html).toContain('id="estate-create-form"');
    const writes = root.writes;
    resolveRefresh({ properties: [{ ...property, address: 'Updated address' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.writes).toBe(writes);
    expect(root.html).toContain('id="estate-create-form"');
  });

  it('reveals the card fallback when a cover thumbnail cannot load', async () => {
    const property = { id: 'p1', address: '1 Main Street', coverPhotoUrl: '/api/estate-agents/properties/p1/assets/photo-a' };
    const { root, events } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      return { properties: [property] };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('data-estate-cover');
    expect(root.html).toContain('Photography unavailable');
    const fallback = { hidden: true, classList: { contains: (value: string) => value === 'estate-property__cover-fallback' } };
    const image = { hidden: false, hasAttribute: (value: string) => value === 'data-estate-cover', nextElementSibling: fallback };
    events.get('error')?.({ target: image });
    expect(image.hidden).toBe(true);
    expect(fallback.hidden).toBe(false);
  });

  it('leaves the New Property form mounted when an unrelated brand job polls', async () => {
    const job = { id: 'brand-job', type: 'brand_analysis', targetId: 'brand', status: 'running' };
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [{ id: 'brand', status: 'analysing' }], jobs: [{ ...job }] };
      if (path.endsWith('/jobs/brand-job')) return { job };
      return { properties: [] };
    });
    const { root, click } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    click('data-estate-create');
    expect(root.html).toContain('id="estate-create-form"');
    const writes = root.writes;
    await vi.advanceTimersByTimeAsync(2500);
    expect(api).toHaveBeenCalledWith('/api/estate-agents/jobs/brand-job', undefined);
    expect(root.writes).toBe(writes);
  });

  it('keeps the next assistant draft when a completed job refreshes the property', async () => {
    const job = { id: 'assistant-job', type: 'property_assistant', targetId: 'p1', status: 'running' };
    const property = { id: 'p1', address: '1 Main Street' };
    let finished = false;
    const { root, click } = accountUI(path => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/jobs/assistant-job')) {
        finished = true;
        return { job: { ...job, status: 'succeeded', result: { answer: 'First answer' } } };
      }
      if (path.endsWith('/properties/p1')) {
        return { property, jobs: finished ? [] : [{ ...job }], messages: finished ? [{ role: 'assistant', content: 'First answer' }] : [] };
      }
      return { properties: [property] };
    });
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateProperty: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    click('data-estate-assistant');
    expect(root.control).toBeTruthy();
    root.control!.value = 'Draft follow-up question';
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.html).toContain('First answer');
    expect(root.control?.value).toBe('Draft follow-up question');
  });

  it('loads older campaign versions without changing the current campaign', async () => {
    const property = { id: 'p1', address: '1 Main Street' };
    const api = vi.fn((path: string) => {
      if (path.endsWith('/status')) return { enabled: true };
      if (path.endsWith('/brand')) return { versions: [] };
      if (path.endsWith('/properties/p1')) {
        return { property, campaigns: [{ id: 'c2', version: 2 }], campaignPage: { nextCursor: 2 } };
      }
      if (path.endsWith('/properties/p1?campaignBeforeVersion=2')) {
        return { property, campaigns: [{ id: 'c1', version: 1 }], campaignPage: { nextCursor: null } };
      }
      return { properties: [property] };
    });
    const { root, click } = accountUI(api);
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateProperty: 'p1' });
    await vi.advanceTimersByTimeAsync(0);
    click('', { estateTab: 'campaign' });
    expect(root.html).toContain('Load older versions');
    click('data-estate-older-campaigns');
    await vi.advanceTimersByTimeAsync(0);
    expect(root.html).toContain('<h2>Campaign version 2</h2>');
    expect(root.html).toContain('<strong>Version 1</strong>');
    expect(root.html).not.toContain('Load older versions');
  });
});
