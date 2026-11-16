import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import {
  applyCatalogueManifest,
  parseCatalogueManifest,
} from '../apps/frontend/src/adapters/catalogue-admin-client.js';

const recent = () => ({
  version: 1,
  profile: 'recent_transactions_card_v1',
  source: 'https://coonan.com/recent-transactions/',
  snapshotSha256: 'a'.repeat(64),
  capturedAt: '2026-11-15T14:11:57Z',
  entries: [{ sourceId: '700001', sourceUrl: 'https://coonan.com/property/recent-card-1/', property: {}, ber: null }],
});

describe('catalogue administrator manifest review', () => {
  it('reviews recent sync and guarded replacement manifests without exposing entry data', () => {
    const sync = parseCatalogueManifest(JSON.stringify(recent()), 'recent.json');
    expect(sync).toMatchObject({ action: 'sync', filename: 'recent.json', properties: 1,
      snapshotSha256: 'a'.repeat(64) });

    const replace = parseCatalogueManifest(JSON.stringify({
      version: 1, source: 'https://coonan.com/property-listings/', snapshotSha256: 'b'.repeat(64),
      capturedAt: '2026-11-15T14:11:57Z', entries: [{ sourceId: '700002',
        sourceUrl: 'https://coonan.com/property/active-card-1/', property: {}, ber: null }],
      expectedPreviousSnapshotSha256: 'c'.repeat(64), expectedPreviousProperties: 2, maximumRemovedProperties: 1,
    }), 'replacement.json');
    expect(replace).toMatchObject({ action: 'replace', properties: 1,
      expectedPreviousProperties: 2, maximumRemovedProperties: 1 });
  });

  it('reports detailed recent coverage and source gaps before confirmation', () => {
    const manifest = recent();
    manifest.profile = 'recent_transactions_detail_v1';
    Object.assign(manifest, { detailEvidenceGaps: [{ sourceId: '700001', sourceHtmlSha256: 'd'.repeat(64),
      reason: 'Published page has no detail description.' }] });
    manifest.entries.push({ sourceId: '700002', sourceUrl: 'https://coonan.com/property/recent-card-2/',
      property: { materialClaims: { publishedDetailProjection: { value: { description: 'Published detail' } } } }, ber: null });
    expect(parseCatalogueManifest(JSON.stringify(manifest), 'details.json')).toMatchObject({
      action: 'sync', recentProfile: 'details', properties: 2, detailedProperties: 1,
    });
  });

  it('rejects unexpected fields and duplicate source identities before submission', () => {
    expect(() => parseCatalogueManifest(JSON.stringify({ ...recent(), contactEmail: 'private@example.test' })))
      .toThrow('valid recent-transactions manifest');
    const duplicate = recent();
    duplicate.entries.push({ ...duplicate.entries[0]! });
    expect(() => parseCatalogueManifest(JSON.stringify(duplicate))).toThrow('duplicate property identifier or URL');
  });

  it('submits only the reviewed input and accepts only an exact matching receipt', async () => {
    const review = parseCatalogueManifest(JSON.stringify(recent()));
    const request = vi.fn(async () => ({ result: { properties: 1, ber: 0,
      snapshotSha256: 'a'.repeat(64), reused: false } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as OfficeClient;
    await expect(applyCatalogueManifest(client, review)).resolves.toEqual({ properties: 1, ber: 0,
      snapshotSha256: 'a'.repeat(64), reused: false });
    expect(request).toHaveBeenCalledWith('/api/crm/catalogue-manifests/sync', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: review.input }),
    });
    request.mockResolvedValueOnce({ result: { properties: 1, ber: 0,
      snapshotSha256: 'b'.repeat(64), reused: false } });
    await expect(applyCatalogueManifest(client, review)).rejects.toThrow('invalid catalogue receipt');
  });
});
