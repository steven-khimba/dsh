import { describe, expect, it } from 'vitest';
import type { EstateCampaign, MarketingProperty } from '../apps/frontend/src/adapters/marketing-client.js';
import { booleanFactInputValue, buildFactRows, campaignEditorMatchesSaved, confirmedFacts, marketingGenerationPrerequisite, marketingPropertyId, marketingPropertyTab, propertyCreateSubmissionFingerprint, reconcilePhotoOrder } from '../apps/frontend/src/features/marketing/model.js';

const property = (overrides: Partial<MarketingProperty> = {}): MarketingProperty => ({
  id: 'property-1',
  address: '1 Main Street',
  marketingType: 'sale',
  status: 'for_sale',
  factsStatus: 'proposed',
  facts: {},
  factSuggestions: [],
  factConflicts: [],
  revision: 4,
  ...overrides,
});
const campaign: EstateCampaign = {
  id: 'campaign-1', propertyId: 'property-1', brandVersionId: 'brand-1', version: 2, revision: 4, propertyRevision: 4, status: 'ready', family: 'marketing_pack',
  content: { headline: 'A fine home', description: 'Original copy', features: ['Garden'], socialCaptions: ['For sale'], approvalEmail: 'Please review.' },
  issues: [], photoOrder: ['photo-1', 'photo-2'], crops: { 'photo-1': 'top' }, assetIds: ['photo-1', 'photo-2'], stale: false, approvalEligible: true, files: [],
};

describe('frontend marketing model', () => {
  it('reads the property id only from a property-scoped route', () => {
    expect(marketingPropertyId('#properties/agency-1/property%3Aone/marketing')).toBe('property:one');
    expect(marketingPropertyId('#properties/agency-1/property%2Fone/marketing')).toBeUndefined();
    expect(marketingPropertyId('#properties/agency%2F1/property-one/marketing')).toBeUndefined();
    expect(marketingPropertyId('#properties/agency-1/property-one/instructions/instruction%2Fone/marketing')).toBeUndefined();
    expect(marketingPropertyId('#properties/agency-1/property-1')).toBe('property-1');
    expect(marketingPropertyId('#marketing/property-1')).toBeUndefined();
    expect(marketingPropertyId('#properties/agency-1/%E0%A4%A/marketing')).toBeUndefined();
  });

  it('maps canonical property stages onto the exposed marketing panels', () => {
    expect(marketingPropertyTab('#properties/agency-1/property-1')).toBe('sources');
    expect(marketingPropertyTab('#properties/agency-1/property-1/documents')).toBe('sources');
    expect(marketingPropertyTab('#properties/agency-1/property-1/overview')).toBe('facts');
    expect(marketingPropertyTab('#properties/agency-1/property-1/marketing/sources')).toBe('sources');
    expect(marketingPropertyTab('#properties/agency-1/property-1/marketing/campaign')).toBe('campaign');
    for (const stage of ['marketing', 'activity']) expect(marketingPropertyTab(`#properties/agency-1/property-1/${stage}`)).toBe('campaign');
    expect(marketingPropertyTab('#properties/agency-1/property-1/instructions/instruction-1/documents')).toBe('sources');
    expect(marketingPropertyTab('#properties/agency-1/property-1/instructions/instruction-1/overview')).toBe('facts');
    expect(marketingPropertyTab('#properties/agency-1/property-1/instructions/instruction-1/marketing')).toBe('campaign');
    expect(marketingPropertyTab('#properties/agency-1/property-1/instructions/instruction-1/activity')).toBe('campaign');
    for (const stage of ['details', 'assets', 'campaign', 'history']) {
      expect(marketingPropertyId(`#properties/agency-1/property-1/${stage}`)).toBeUndefined();
    }
  });

  it('prioritises fact review over brand activation for generation prerequisites', () => {
    expect(marketingGenerationPrerequisite('proposed', false)).toBe('facts');
    expect(marketingGenerationPrerequisite('proposed', true)).toBe('facts');
    expect(marketingGenerationPrerequisite('confirmed', false)).toBe('brand');
    expect(marketingGenerationPrerequisite('confirmed', true)).toBeUndefined();
  });

  it('normalises boolean fact controls without treating display labels as option values', () => {
    expect(booleanFactInputValue(true)).toBe('true');
    expect(booleanFactInputValue(' TRUE ')).toBe('true');
    expect(booleanFactInputValue(false)).toBe('false');
    expect(booleanFactInputValue('False')).toBe('false');
    expect(booleanFactInputValue('')).toBe('');
    expect(booleanFactInputValue('yes')).toBe('');
    expect(booleanFactInputValue(undefined)).toBe('');
    const rows = buildFactRows(property({ facts: { berExempt: { value: ' TRUE ', status: 'proposed' } } }));
    expect(confirmedFacts(rows, { berExempt: ' TRUE ' }, new Set(['berExempt']))).toEqual({ berExempt: { value: true, status: 'confirmed' } });
    expect(confirmedFacts(rows, { berExempt: ' false ' }, new Set(['berExempt']))).toEqual({ berExempt: { value: false, status: 'confirmed' } });
    expect(confirmedFacts(rows, { berExempt: 'yes' }, new Set(['berExempt']))).toEqual({});
  });

  it('keeps extracted facts as proposals until every supplied value is reviewed', () => {
    const rows = buildFactRows(property({
      factSuggestions: [{ field: 'bedrooms', value: 3, sourceAssetId: 'asset-1', sourceText: 'Three bedrooms', page: 2 }],
    }));
    const values = Object.fromEntries(rows.map(row => [row.key, row.value]));

    expect(() => confirmedFacts(rows, values, new Set())).toThrow('Review and confirm every supplied detail');
    expect(confirmedFacts(rows, values, new Set(['bedrooms']))).toEqual({
      bedrooms: {
        value: 3,
        status: 'confirmed',
        sourceAssetId: 'asset-1',
        sourceText: 'Three bedrooms',
        page: 2,
      },
    });
  });

  it('preserves the provenance of a selected alternative', () => {
    const rows = buildFactRows(property({
      facts: { floorArea: { value: '120 m²', status: 'proposed', sourceAssetId: 'asset-1' } },
      factSuggestions: [{ field: 'floorArea', value: '118 m²', sourceAssetId: 'asset-2', sourceText: 'BER floor area' }],
    }));

    expect(confirmedFacts(rows, { floorArea: '118 m²' }, new Set(['floorArea']))).toEqual({
      floorArea: { value: '118 m²', status: 'confirmed', sourceAssetId: 'asset-2', sourceText: 'BER floor area' },
    });
  });

  it('retains valid saved photograph order, removes duplicates and appends new photographs', () => {
    expect(reconcilePhotoOrder(['a', 'b', 'c'], ['b', 'missing', 'b', 'a'])).toEqual(['b', 'a', 'c']);
  });

  it('blocks approval for every unsaved campaign editor surface', () => {
    const saved = { assetIds: new Set(campaign.assetIds), content: campaign.content, photoOrder: campaign.photoOrder, crops: campaign.crops };
    expect(campaignEditorMatchesSaved(campaign, saved)).toBe(true);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, content: { ...campaign.content, headline: 'Changed' } })).toBe(false);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, content: { ...campaign.content, features: ['Garden', 'Garage'] } })).toBe(false);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, photoOrder: ['photo-2', 'photo-1'] })).toBe(false);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, crops: { ...campaign.crops, 'photo-2': 'left' } })).toBe(false);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, assetIds: new Set(['photo-1']) })).toBe(false);
    expect(campaignEditorMatchesSaved(campaign, { ...saved, crops: { ...campaign.crops, 'photo-2': 'centre' } })).toBe(true);
  });

  it('binds create-operation identity to the complete submitted property payload', () => {
    const input = { address: '1 Main Street', category: 'residential', marketingType: 'sale' as const, isAuction: false };
    const initial = propertyCreateSubmissionFingerprint(input, ['asset-b', 'asset-a'], 'voice-1');
    expect(propertyCreateSubmissionFingerprint(input, ['asset-a', 'asset-b'], 'voice-1')).toBe(initial);
    expect(propertyCreateSubmissionFingerprint({ ...input, address: '2 Main Street' }, ['asset-a', 'asset-b'], 'voice-1')).not.toBe(initial);
    expect(propertyCreateSubmissionFingerprint(input, ['asset-a'], 'voice-1')).not.toBe(initial);
    expect(propertyCreateSubmissionFingerprint(input, ['asset-a', 'asset-b'], 'voice-2')).not.toBe(initial);
  });
});
