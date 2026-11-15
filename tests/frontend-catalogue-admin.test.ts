import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { applyCatalogueManifest, parseCatalogueManifest } from '../apps/frontend/src/adapters/catalogue-admin-client.js';

const manifest = () => ({ version: 1, profile: 'recent_transactions_card_v1',
  source: 'https://coonan.com/recent-transactions/', snapshotSha256: 'a'.repeat(64), capturedAt: '2026-11-15T12:00:00Z',
  entries: [{ sourceId: '700001', sourceUrl: 'https://coonan.com/property/example/', property: {}, ber: null }] });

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
});
