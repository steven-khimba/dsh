import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { applyCatalogueManifest, inspectCatalogueReplacementUsage,
  parseCatalogueManifest } from '../apps/frontend/src/adapters/catalogue-admin-client.js';
import { CatalogueUsageInspection } from '../apps/frontend/src/features/properties/CatalogueAdminPanel.js';

const manifest = () => ({ version: 1, profile: 'recent_transactions_card_v1',
  source: 'https://coonan.com/recent-transactions/', snapshotSha256: 'a'.repeat(64), capturedAt: '2026-11-15T12:00:00Z',
  entries: [{ sourceId: '700001', sourceUrl: 'https://coonan.com/property/example/', property: {}, ber: null }] });
const replacement = () => ({ version: 1, source: 'https://coonan.com/property-listings/',
  snapshotSha256: 'b'.repeat(64), capturedAt: '2026-11-15T12:00:00Z',
  entries: [{ sourceId: '700002', sourceUrl: 'https://coonan.com/property/replacement/', property: {}, ber: null }],
  expectedPreviousSnapshotSha256: 'a'.repeat(64), expectedPreviousProperties: 1, maximumRemovedProperties: 0 });

describe('catalogue manifest review', () => {
  it('strictly reviews source identity and receipt', async () => {
    const review = parseCatalogueManifest(JSON.stringify(manifest()), 'recent.json');
    expect(review).toMatchObject({ action: 'sync', properties: 1, filename: 'recent.json' });
    expect(() => parseCatalogueManifest(JSON.stringify({ ...manifest(), privateEmail: 'x@example.test' }))).toThrow('valid recent-transactions');
    const request = vi.fn(async () => ({ result: { properties: 1, ber: 0, snapshotSha256: 'a'.repeat(64), reused: false } }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(applyCatalogueManifest(client, review)).resolves.toMatchObject({ properties: 1, reused: false });
    expect(request).toHaveBeenCalledWith('/api/crm/catalogue-manifests/sync', expect.objectContaining({ method: 'POST' }));
  });

  it('strictly validates the bounded read-only agency-use inspection', async () => {
    const review = parseCatalogueManifest(JSON.stringify(replacement()), 'replacement.json');
    const result = { snapshotSha256: 'b'.repeat(64), activeProperties: 1, retainedProperties: 1,
      removedProperties: 0, adoptedRecentProperties: 0,
      conflicts: [{ propertyId: 'd9428888-122b-4b0d-9d17-631c3c8e086b', sourceId: '700002',
        disposition: 'retained', reasons: ['brochure'] }] };
    const request = vi.fn(async () => ({ result }));
    const client = { request, cancelPending: vi.fn(), dispose: vi.fn() } as unknown as OfficeClient;
    await expect(inspectCatalogueReplacementUsage(client, review)).resolves.toEqual(result);
    expect(request).toHaveBeenCalledWith('/api/crm/catalogue-manifests/replace/usage', expect.objectContaining({ method: 'POST' }));
    request.mockResolvedValueOnce({
      result: { ...result, conflicts: [{ ...result.conflicts[0], filename: 'private.pdf' }] },
    } as never);
    await expect(inspectCatalogueReplacementUsage(client, review)).rejects.toThrow('invalid catalogue agency-use inspection');
  });

  it('never reassures when a recent source property would be blocked during adoption', () => {
    const inspection = { snapshotSha256: 'b'.repeat(64), activeProperties: 1, retainedProperties: 1,
      removedProperties: 0, adoptedRecentProperties: 1,
      conflicts: [{ propertyId: 'd9428888-122b-4b0d-9d17-631c3c8e086b', sourceId: '700002',
        disposition: 'adopted_recent' as const, reasons: ['linked_record' as const] }] };
    const rendered = renderToStaticMarkup(createElement(CatalogueUsageInspection, { inspection }));
    expect(rendered).toContain('recent source property being adopted');
    expect(rendered).toContain('linked CRM record');
    expect(rendered).not.toContain('No agency-use conflict was found');
  });
});
