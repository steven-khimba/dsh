import { describe, expect, it } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import * as estateUi from '../apps/gateway/public/estate-agents.js';

const { editableBrandVersion, estateAcknowledgedAssistantMessage, estateAssistantMessages, estateBrandJob, estateCampaignApprovalState, estateCampaignAssetSummary, estateCampaignJobTarget, estateCampaignPhotos, estateFactEvidence, estateJobRefreshTargets, estatePollDelay, estatePropertyContextMatches, estatePropertyJobs, estatePropertyListRequestMatches, estatePropertyOperation, estateUploadFailureMessage, estateUploadFiles, reconcileEstatePhotoOrder } = estateUi;

describe('Estate Agents account UI state helpers', () => {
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
