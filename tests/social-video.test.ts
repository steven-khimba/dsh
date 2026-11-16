import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { EstateJob, processEstateJobs } from '../apps/gateway/src/estate-agents.js';
import { EstateContainer } from '../apps/gateway/src/estate-container.js';
import { exportManifestComplete, validGeneratedExport } from '../apps/gateway/src/estate-exports.js';
import { accountRequest, environment as baseEnvironment } from './helpers.js';
import { now, sha256Hex } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import {
  estateSocialVideoConfigSchema,
  estateSocialVideoContentSchema,
} from '../packages/estate-agents/src/contracts.js';

type CanonicalProperty = {
  id: string; organisation_id: string; category: 'residential' | null; address: string;
  marketing_type: 'sale' | 'letting'; is_auction: number; price: number | null; price_qualifier: string | null;
  bedrooms: number | null; bathrooms: number | null;
  status: string; facts_json: string; fact_suggestions_json: string; fact_suggestions_job_id: string | null;
  facts_status: string; revision: number; created_at: number; updated_at: number;
};
const crmStores = new WeakMap<object, Map<string, CanonicalProperty>>();
function propertyStore(env: object) { const store = crmStores.get(env); if (!store) throw new Error('CRM fixture is not attached'); return store; }
function seedProperty(env: object, seed: Partial<CanonicalProperty> & Pick<CanonicalProperty, 'id' | 'address'>) {
  const ts = now();
  const row: CanonicalProperty = {
    id: seed.id, organisation_id: seed.organisation_id ?? 'org-a', category: seed.category ?? null,
    address: seed.address, marketing_type: seed.marketing_type ?? 'sale', is_auction: 0,
    price: seed.price ?? null, price_qualifier: seed.price_qualifier ?? null,
    bedrooms: seed.bedrooms ?? null, bathrooms: seed.bathrooms ?? null,
    status: seed.status ?? 'facts_confirmed', facts_json: seed.facts_json ?? '{"bedrooms":{"value":3,"status":"confirmed"}}',
    fact_suggestions_json: '[]', fact_suggestions_job_id: null, facts_status: seed.facts_status ?? 'confirmed',
    revision: seed.revision ?? 1, created_at: ts, updated_at: ts,
  };
  propertyStore(env).set(row.id, row);
  return row;
}
function attachPropertyCrm(env: object) {
  const rows = new Map<string, CanonicalProperty>();
  crmStores.set(env, rows);
  (env as { CRM?: Fetcher }).CRM = {
    fetch: async (request: Request) => {
      const operation = new URL(request.url).pathname.split('/').at(-1)!;
      const body = await request.json() as { input: Record<string, unknown> };
      const organisationId = request.headers.get('x-crm-agency-id')!;
      const reply = (value: unknown, status = 200) => Response.json(status < 400 ? { result: value } : { error: value }, { status });
      const owned = (id: unknown) => { const row = rows.get(String(id)); return row?.organisation_id === organisationId ? row : undefined; };
      if (operation === 'property.marketing.list') return reply({ properties: [...rows.values()].filter(row => row.organisation_id === organisationId).slice(0, 200), next: null });
      if (operation === 'property.marketing.get') { const row = owned(body.input.id); return row ? reply(row) : reply({ message: 'Property not found' }, 404); }
      return reply({ message: 'Unsupported CRM operation' }, 404);
    },
  } as Fetcher;
}
async function environment() { const result = await baseEnvironment(); attachPropertyCrm(result.env); return result; }

async function enableDirect(db: { raw: any }, org = 'org-a', user = 'alice') {
  db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run(org, now(), user);
}
function insertBrand(db: { raw: any }, id = 'brand-1') {
  db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at) VALUES(?,?,1,'active','[]','alice',?)").run(id, 'org-a', now());
  return id;
}
function insertPhotos(db: { raw: any }, propertyId: string, count: number) {
  const ts = now(), ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const id = crypto.randomUUID();
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,?,?,'photo',?,'image/jpeg',?,?,?,?,?)")
      .run(id, 'org-a', propertyId, `photo-${String(index)}.jpg`, `key-${id}`, 2048, 'digest', 'alice', ts);
    ids.push(id);
  }
  return ids;
}

interface VideoFileFixture { filename: string; kind: string; contentType: string; bytes: Uint8Array }
const mp4Bytes = (): Uint8Array => { const bytes = new Uint8Array(48); bytes.set([0, 0, 0, 40, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0); return bytes; };
const jpegBytes = (): Uint8Array => { const bytes = new Uint8Array(16); bytes.set([0xff, 0xd8, 0xff, 0xe0], 0); bytes.set([0xff, 0xd9], bytes.length - 2); return bytes; };
const mp3Bytes = (): Uint8Array => new Uint8Array([0x49, 0x44, 0x33, 4, 5, 6, 7, 8]);
function videoOutputFiles(durations: readonly (30 | 60)[]): VideoFileFixture[] {
  return durations.flatMap(duration => [
    { filename: `social-video-${String(duration)}.mp4`, kind: 'video', contentType: 'video/mp4', bytes: mp4Bytes() },
    { filename: `social-video-${String(duration)}-cover.jpg`, kind: 'video-cover', contentType: 'image/jpeg', bytes: jpegBytes() },
  ]);
}
function insertCampaignFiles(db: { raw: any }, campaignId: string, files: readonly VideoFileFixture[]) {
  const ts = now();
  for (const [index, file] of files.entries()) {
    db.raw.prepare('INSERT INTO estate_campaign_files(id,organisation_id,campaign_id,kind,filename,content_type,storage_key,bytes,digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`file-${campaignId}-${String(index)}`, 'org-a', campaignId, file.kind, file.filename, file.contentType, `key-${campaignId}-${String(index)}`, file.bytes.length, '0'.repeat(64), ts);
  }
}
function videoContent(durations: readonly (30 | 60)[], photoIds: readonly string[]) {
  return {
    kind: 'social_video', schemaVersion: 1, templateVersion: 1, durations,
    music: { id: 'calm-01', catalogueVersion: 1 },
    narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' },
    videos: Object.fromEntries(durations.map(duration => [String(duration), {
      scenes: [0, 1, 2].map(index => ({
        assetId: photoIds[index] ?? photoIds[0]!, framing: 'fill' as const,
        focus: { x: 0.5, y: 0.5 }, caption: { lines: [`Scene ${String(index)}`] },
      })),
      script: [{ text: 'A bright three bedroom home.', factKeys: ['bedrooms'] }],
    }])),
    previousCampaignId: null,
  };
}
function insertCampaign(db: { raw: any }, id: string, propertyId: string, brandId: string, version: number, content: unknown, status = 'ready', assetIds: readonly string[] = []) {
  const ts = now();
  db.raw.prepare('INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?)')
    .run(id, 'org-a', propertyId, brandId, version, status, JSON.stringify(content), JSON.stringify(assetIds), 'alice', ts, 'alice', ts);
  return id;
}
function insertPackFiles(db: { raw: any }, campaignId: string) {
  insertCampaignFiles(db, campaignId, [
    { filename: 'property-brochure.pdf', kind: 'brochure', contentType: 'application/pdf', bytes: new Uint8Array(Buffer.from('%PDF-1.7 fixture')) },
    { filename: 'property-brochure.docx', kind: 'brochure', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: new Uint8Array([0x50, 0x4b]) },
    { filename: 'window-card.pdf', kind: 'window-card', contentType: 'application/pdf', bytes: new Uint8Array(Buffer.from('%PDF-1.7 fixture')) },
    { filename: 'social-square.png', kind: 'social', contentType: 'image/png', bytes: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')) },
    { filename: 'social-portrait.png', kind: 'social', contentType: 'image/png', bytes: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')) },
    { filename: 'listing-copy.json', kind: 'listing-copy', contentType: 'application/json', bytes: new TextEncoder().encode('{}') },
    { filename: 'social-captions.txt', kind: 'social-copy', contentType: 'text/plain', bytes: new TextEncoder().encode('caption\n') },
    { filename: 'approval-email.txt', kind: 'approval-email', contentType: 'text/plain', bytes: new TextEncoder().encode('email\n') },
  ]);
}
function coordinatorStub(admit: () => Promise<{ ok: true } | { ok: false; reason: 'lease-busy' | 'daily-limit' }> = async () => ({ ok: true })) {
  const coordinator = { svAdmit: vi.fn(admit), svRelease: vi.fn(async () => undefined), svAbortAdmission: vi.fn(async () => true) };
  return { coordinator, namespace: { getByName: vi.fn((name: string) => name.startsWith('social-video-org:') ? coordinator : { enqueue: vi.fn(async () => undefined) }) } };
}
function filesBucket(files: Map<string, Uint8Array>) {
  return {
    get: vi.fn(async (key: string, options?: { range?: { offset: number; length: number } }) => {
      const bytes = files.get(key);
      if (!bytes) return null;
      if (options?.range) {
        const slice = bytes.subarray(options.range.offset, options.range.offset + options.range.length);
        return { body: new Response(slice).body, size: bytes.length, arrayBuffer: async () => slice.slice().buffer };
      }
      return { body: new Response(bytes).body, size: bytes.length, arrayBuffer: async () => bytes.slice().buffer };
    }),
    put: vi.fn(async (key: string) => key),
    delete: vi.fn(async () => undefined),
  };
}
async function catalogueEnv() {
  const trackBytes = new Uint8Array(2048).fill(7);
  return { schemaVersion: 1, tracks: [{ id: 'calm-01', name: 'Calm Fixture', mood: 'calm', durationSeconds: 95, bytes: trackBytes.length, sha256: await sha256Hex(trackBytes), storageKey: 'estate/social-video/music/calm-01.mp3', excerpts: { '30': { offsetSeconds: 0 }, '60': { offsetSeconds: 0 } }, licence: { reference: 'fixture' } }] };
}
function videoGenerationEnv(env: Record<string, unknown>) {
  env.ESTATE_SOCIAL_VIDEO_ORGS = 'org-a';
  env.ESTATE_SOCIAL_VIDEO_MUSIC = JSON.stringify({ schemaVersion: 1, tracks: [] });
  env.ELEVENLABS_API_KEY = 'test-key';
}

describe('social video contracts', () => {
  const photoIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  it('accepts an initial configuration and a complete content with one plan per duration', () => {
    const config = { kind: 'social_video', schemaVersion: 1, templateVersion: 1, durations: [30, 60], music: { id: 'calm-01', catalogueVersion: 1 }, narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' } };
    expect(estateSocialVideoConfigSchema.safeParse(config).success).toBe(true);
    const content = estateSocialVideoContentSchema.parse(videoContent([30, 60], photoIds));
    expect(Object.keys(content.videos).sort()).toEqual(['30', '60']);
  });
  it('rejects missing plans, mismatched durations and narration without a script', () => {
    expect(estateSocialVideoContentSchema.safeParse({ ...videoContent([30, 60], photoIds), videos: { ...videoContent([30], photoIds).videos } }).success).toBe(false);
    expect(estateSocialVideoContentSchema.safeParse({ ...videoContent([30], photoIds), videos: { ...videoContent([30, 60], photoIds).videos } }).success).toBe(false);
    const emptyScript = videoContent([30], photoIds);
    emptyScript.videos['30']!.script = [];
    expect(estateSocialVideoContentSchema.safeParse(emptyScript).success).toBe(false);
    expect(estateSocialVideoContentSchema.safeParse(videoContent([30], photoIds)).success).toBe(true);
  });
});

describe('social video export manifest', () => {
  it('requires exactly the requested variants and validates media signatures', async () => {
    const files = videoOutputFiles([30, 60]).map(file => ({ filename: file.filename, kind: file.kind, contentType: file.contentType }));
    expect(exportManifestComplete(files, 'social_video', [30, 60])).toBe(true);
    expect(exportManifestComplete(files, 'social_video', [30])).toBe(false);
    expect(exportManifestComplete(files.filter(file => !file.filename.includes('60')), 'social_video', [30])).toBe(true);
    expect(exportManifestComplete([...files, { filename: 'social-video-90.mp4', kind: 'video', contentType: 'video/mp4' }], 'social_video', [30, 60])).toBe(false);
    for (const file of videoOutputFiles([30, 60])) {
      expect(await validGeneratedExport({ filename: file.filename, kind: file.kind, contentType: file.contentType }, file.bytes, 'social_video')).toBe(true);
    }
    expect(await validGeneratedExport({ filename: 'social-video-30.mp4', kind: 'video', contentType: 'video/mp4' }, new Uint8Array([1, 2, 3]), 'social_video')).toBe(false);
    expect(await validGeneratedExport({ filename: 'social-video-30-cover.jpg', kind: 'video-cover', contentType: 'image/jpeg' }, mp4Bytes(), 'social_video')).toBe(false);
    expect(await validGeneratedExport({ filename: 'social-video-30-narration.mp3', kind: 'video-narration', contentType: 'audio/mpeg' }, mp3Bytes(), 'social_video')).toBe(true);
    expect(await validGeneratedExport({ filename: 'social-video-30-timing.json', kind: 'video-narration-timing', contentType: 'application/json' }, new TextEncoder().encode('{"sentences":[]}'), 'social_video')).toBe(true);
    expect(await validGeneratedExport({ filename: 'social-video-30-timing.json', kind: 'video-narration-timing', contentType: 'application/json' }, new TextEncoder().encode('not json'), 'social_video')).toBe(false);
    expect(exportManifestComplete([{ filename: 'social-video-30.mp4', kind: 'brochure', contentType: 'video/mp4' }], 'social_video', [30])).toBe(false);
  });
});

describe('social video campaign compatibility', () => {
  it('approves a synthetic video campaign without requiring brochure files and keeps families independent', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Video home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 3);
    const videoOld = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, videoContent([30, 60], photoIds));
    const pack = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 2, {});
    const videoNew = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 3, videoContent([30], photoIds));
    insertCampaignFiles(db, videoOld, videoOutputFiles([30, 60]));
    insertCampaignFiles(db, videoNew, videoOutputFiles([30]));
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = { getByName: vi.fn(() => ({ svJobProgress: async () => null })) };

    // A newer video campaign supersedes an older one for new approvals...
    const staleVideo = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${videoOld}/approve`, 'POST', { revision: 1 }), env);
    expect(staleVideo.status).toBe(409);
    // ...and the pack lacks its files until they are inserted.
    expect((await app.fetch(accountRequest(`/api/estate-agents/campaigns/${pack}/approve`, 'POST', { revision: 1 }), env)).status).toBe(409);
    insertPackFiles(db, pack);
    // The newer video must not block the ordinary marketing pack.
    const packApproved = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${pack}/approve`, 'POST', { revision: 1 }), env);
    expect(packApproved.status).toBe(200);
    const videoApproved = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${videoNew}/approve`, 'POST', { revision: 1 }), env);
    expect(videoApproved.status).toBe(200);
    expect((await videoApproved.json() as any).campaign.status).toBe('approved');
  });

  it('rejects unknown campaign kinds with a controlled error', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Unknown kind home' });
    insertBrand(db);
    const id = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, { kind: 'storyboard', scenes: [] });
    const response = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${id}/approve`, 'POST', { revision: 1 }), env);
    expect(response.status).toBe(422);
    expect((await response.json() as any).error).toContain('unsupported content type');
  });

  it('filters campaign history by family before pagination', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Paged home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 3);
    const videoId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 26, videoContent([30], photoIds));
    for (let version = 1; version <= 25; version += 1) insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', version, {});
    const videos = await (await app.fetch(accountRequest('/api/estate-agents/properties/p1?campaignFamily=social_video&campaignLimit=5'), env)).json() as any;
    expect(videos.campaigns.map((campaign: any) => campaign.id)).toEqual([videoId]);
    expect(videos.campaigns[0].family).toBe('social_video');
    expect(videos.campaignPage.hasMore).toBe(false);
    const packs = await (await app.fetch(accountRequest('/api/estate-agents/properties/p1?campaignFamily=marketing_pack&campaignLimit=5'), env)).json() as any;
    expect(packs.campaigns).toHaveLength(5);
    expect(packs.campaigns.every((campaign: any) => campaign.family === 'marketing_pack')).toBe(true);
    expect(packs.campaignPage.hasMore).toBe(true);
    const mixed = await (await app.fetch(accountRequest('/api/estate-agents/properties/p1?campaignLimit=50'), env)).json() as any;
    expect(mixed.campaigns).toHaveLength(26);
  });

  it('never exposes internal video artefacts through file views or public routes', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Artefact home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 3);
    const campaignId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, videoContent([30], photoIds));
    insertCampaignFiles(db, campaignId, [...videoOutputFiles([30]), { filename: 'social-video-30-narration.mp3', kind: 'video-narration', contentType: 'audio/mpeg', bytes: mp3Bytes() }, { filename: 'social-video-30-timing.json', kind: 'video-narration-timing', contentType: 'application/json', bytes: new TextEncoder().encode('{}') }]);
    const detail = await (await app.fetch(accountRequest(`/api/estate-agents/campaigns/${campaignId}`), env)).json() as any;
    const byKind = new Map(detail.campaign.files.map((file: any) => [file.kind, file]));
    expect(byKind.get('video-narration')).not.toHaveProperty('downloadUrl');
    expect(byKind.get('video-narration')).not.toHaveProperty('previewUrl');
    expect(byKind.get('video-narration-timing')).not.toHaveProperty('downloadUrl');
    expect(byKind.get('video')).toHaveProperty('previewUrl');
    expect(byKind.get('video')).toHaveProperty('downloadUrl');
    expect(byKind.get('video-cover')).toHaveProperty('previewUrl');
  });

  it('serves video previews with single-range support and never buffers whole files', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Range home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 3);
    const campaignId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, videoContent([30], photoIds));
    insertCampaignFiles(db, campaignId, videoOutputFiles([30]));
    const detail = await (await app.fetch(accountRequest(`/api/estate-agents/campaigns/${campaignId}`), env)).json() as any;
    const videoFile = detail.campaign.files.find((file: any) => file.kind === 'video');
    const rows = db.raw.prepare('SELECT id,storage_key,bytes FROM estate_campaign_files WHERE kind=?').all('video') as Array<{ id: string; storage_key: string; bytes: number }>;
    const videoRow = rows[0];
    if (!videoRow) throw new Error('video file row missing');
    const files = new Map<string, Uint8Array>(rows.map(row => [row.storage_key, mp4Bytes()]));
    (env as unknown as { FILES?: unknown }).FILES = filesBucket(files);
    const previewPath = `/api/estate-agents/campaigns/${campaignId}/preview/${videoFile.id}`;
    const sessionHeaders = { cookie: '__Host-office_session=alice' };
    const full = await app.fetch(accountRequest(previewPath), env);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(Number(full.headers.get('content-length'))).toBe(mp4Bytes().length);
    const partial = await app.fetch(new Request(`https://office.example.com${previewPath}`, { headers: { ...sessionHeaders, range: 'bytes=0-7' } }), env);
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-7/${String(mp4Bytes().length)}`);
    expect((await partial.arrayBuffer()).byteLength).toBe(8);
    const suffix = await app.fetch(new Request(`https://office.example.com${previewPath}`, { headers: { ...sessionHeaders, range: 'bytes=8-' } }), env);
    expect(suffix.status).toBe(206);
    expect((await suffix.arrayBuffer()).byteLength).toBe(mp4Bytes().length - 8);
    const unsatisfiable = await app.fetch(new Request(`https://office.example.com${previewPath}`, { headers: { ...sessionHeaders, range: `bytes=${String(mp4Bytes().length + 10)}-` } }), env);
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe(`bytes */${String(mp4Bytes().length)}`);
    const reversed = await app.fetch(new Request(`https://office.example.com${previewPath}`, { headers: { ...sessionHeaders, range: 'bytes=7-3' } }), env);
    expect(reversed.status).toBe(416);
    expect(reversed.headers.get('content-range')).toBe(`bytes */${String(mp4Bytes().length)}`);
    const multi = await app.fetch(new Request(`https://office.example.com${previewPath}`, { headers: { ...sessionHeaders, range: 'bytes=0-1,4-5' } }), env);
    expect(multi.status).toBe(200);
    expect((await multi.arrayBuffer()).byteLength).toBe(mp4Bytes().length);
    expect((env.FILES as any).get).toHaveBeenNthCalledWith(1, videoRow.storage_key);
    expect((env.FILES as any).get).toHaveBeenNthCalledWith(2, videoRow.storage_key, { range: { offset: 0, length: 8 } });
    expect((env.FILES as any).get).toHaveBeenNthCalledWith(3, videoRow.storage_key, { range: { offset: 8, length: mp4Bytes().length - 8 } });
  });

  it('rejects internal artefact downloads even for approved campaigns', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Internal artefact home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 3);
    const campaignId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, videoContent([30], photoIds), 'approved');
    insertCampaignFiles(db, campaignId, [...videoOutputFiles([30]), { filename: 'social-video-30-narration.mp3', kind: 'video-narration', contentType: 'audio/mpeg', bytes: mp3Bytes() }]);
    const detail = await (await app.fetch(accountRequest(`/api/estate-agents/campaigns/${campaignId}`), env)).json() as any;
    const internal = detail.campaign.files.find((file: any) => file.kind === 'video-narration');
    const download = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${campaignId}/download/${internal.id}`), env);
    expect(download.status).toBe(404);
  });
});

describe('social video options and generation requests', () => {
  it('reports disabled options without the allowlist and serves the catalogue when enabled', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    const disabled = await (await app.fetch(accountRequest('/api/estate-agents/social-video/options'), env)).json() as any;
    expect(disabled).toEqual({ enabled: false });
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_ORGS = 'org-a';
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_MUSIC = JSON.stringify(await catalogueEnv());
    const enabled = await (await app.fetch(accountRequest('/api/estate-agents/social-video/options'), env)).json() as any;
    expect(enabled.enabled).toBe(true);
    expect(enabled.music).toEqual([expect.objectContaining({ id: 'calm-01', mood: 'calm' })]);
    expect(enabled.voices.length).toBeGreaterThan(0);
    expect(enabled.narrationConfigured).toBe(false);
  });

  it('creates a video campaign with an immutable discriminator and job snapshot', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Generation home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 4);
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_ORGS = 'org-a';
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_MUSIC = JSON.stringify(await catalogueEnv());
    (env as unknown as Record<string, unknown>).ELEVENLABS_API_KEY = 'test-key';
    const { namespace, coordinator } = coordinatorStub();
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = namespace;
    const body = { revision: 1, durations: [30, 60], musicId: 'calm-01', narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' }, idempotencyKey: 'social-video-create-1' };
    const created = await app.fetch(accountRequest('/api/estate-agents/properties/p1/social-videos', 'POST', body), env);
    expect(created.status).toBe(202);
    const { campaign, job } = await created.json() as any;
    expect(campaign.family).toBe('social_video');
    expect(campaign.status).toBe('generating');
    expect(campaign.content).toMatchObject({ kind: 'social_video', durations: [30, 60], music: { id: 'calm-01' }, narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' } });
    expect(campaign.content).not.toHaveProperty('videos');
    expect(job.status).toBe('queued');
    const snapshotRow = db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(job.id) as { snapshot_json: string } | undefined;
    if (!snapshotRow) throw new Error('job row missing');
    const snapshot = JSON.parse(snapshotRow.snapshot_json);
    expect(snapshot.mode).toBe('social_video');
    expect(snapshot.socialVideo.durations).toEqual([30, 60]);
    expect([...snapshot.assetIds].sort()).toEqual([...photoIds].sort());
    expect(coordinator.svAdmit).toHaveBeenCalledTimes(1);
    const replay = await app.fetch(accountRequest('/api/estate-agents/properties/p1/social-videos', 'POST', body), env);
    expect(replay.status).toBe(202);
    expect((await replay.json() as any).campaign.id).toBe(campaign.id);
    expect(coordinator.svAdmit).toHaveBeenCalledTimes(1);
    const conflict = await app.fetch(accountRequest('/api/estate-agents/properties/p1/social-videos', 'POST', { ...body, durations: [30] }), env);
    expect(conflict.status).toBe(409);
  });

  it('rejects invalid generation requests before any write', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Validation home' });
    insertBrand(db);
    insertPhotos(db, 'p1', 4);
    videoGenerationEnv(env as unknown as Record<string, unknown>);
    delete (env as unknown as Record<string, unknown>).ELEVENLABS_API_KEY;
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_MUSIC = JSON.stringify(await catalogueEnv());
    const { namespace, coordinator } = coordinatorStub();
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = namespace;
    const request = (overrides: Record<string, unknown>) => app.fetch(accountRequest('/api/estate-agents/properties/p1/social-videos', 'POST', {
      revision: 1, durations: [30], musicId: 'calm-01', narration: { enabled: false }, ...overrides,
    }), env);
    expect((await request({ musicId: 'unknown-track' })).status).toBe(400);
    expect((await request({ narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' } })).status).toBe(409);
    (env as unknown as Record<string, unknown>).ELEVENLABS_API_KEY = 'test-key';
    expect((await request({ narration: { enabled: true, voiceId: 'unapprovedvoice12' } })).status).toBe(400);
    expect((await request({ durations: [90] })).status).toBe(400);
    expect((await request({ assetIds: [crypto.randomUUID(), crypto.randomUUID()] })).status).toBe(400);
    expect(coordinator.svAdmit).not.toHaveBeenCalled();
    const busy = coordinatorStub(async () => ({ ok: false, reason: 'lease-busy' }));
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = busy.namespace;
    expect((await request({})).status).toBe(409);
    expect((await request({})).status).toBe(409);
    const limited = coordinatorStub(async () => ({ ok: false, reason: 'daily-limit' }));
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = limited.namespace;
    expect((await request({})).status).toBe(409);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_campaigns').get()).toEqual({ count: 0 });
  });

  it('edits a video campaign through the PATCH variant and rejects crossed family fields', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Edit home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 4);
    videoGenerationEnv(env as unknown as Record<string, unknown>);
    (env as unknown as Record<string, unknown>).ESTATE_SOCIAL_VIDEO_MUSIC = JSON.stringify(await catalogueEnv());
    const { namespace } = coordinatorStub();
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = namespace;
    const sourceId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 1, videoContent([30, 60], photoIds), 'ready', photoIds);
    const edited = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${sourceId}`, 'PATCH', {
      revision: 1, useActiveBrand: true, video: { musicId: 'calm-01' }, idempotencyKey: 'video-edit-1',
    }), env);
    expect(edited.status).toBe(202);
    const { campaign } = await edited.json() as any;
    expect(campaign.version).toBe(2);
    expect(campaign.family).toBe('social_video');
    expect(campaign.content.videos['30'].scenes).toHaveLength(3);
    expect(campaign.content.previousCampaignId).toBe(sourceId);
    const snapshotRow = db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE target_id=?').get(campaign.id) as { snapshot_json: string } | undefined;
    if (!snapshotRow) throw new Error('job row missing');
    const snapshot = JSON.parse(snapshotRow.snapshot_json);
    expect(snapshot.mode).toBe('social_video');
    expect(snapshot.socialVideo.config.music.id).toBe('calm-01');
    const crossed = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${sourceId}`, 'PATCH', { revision: 1, content: { headline: 'x', description: 'y', features: [], socialCaptions: ['z'], approvalEmail: 'e' } }), env);
    expect(crossed.status).toBe(400);
    const packId = insertCampaign(db, crypto.randomUUID(), 'p1', 'brand-1', 3, {});
    const packCrossed = await app.fetch(accountRequest(`/api/estate-agents/campaigns/${packId}`, 'PATCH', { revision: 1, video: { musicId: 'calm-01' } }), env);
    expect(packCrossed.status).toBe(400);
  });
});

describe('social video organisation coordinator', () => {
  function coordinatorInstance(env: object, name = 'social-video-org:org-a') {
    const values = new Map<string, unknown>();
    const deleteValue = vi.fn(async (key: string) => { values.delete(key); });
    const setAlarm=vi.fn(async(_at:number|Date)=>undefined);
    let transactionTail=Promise.resolve();
    const transaction=vi.fn(async<T>(closure:(txn:DurableObjectTransaction)=>Promise<T>):Promise<T>=>{
      const previous=transactionTail;let release!:()=>void;
      transactionTail=new Promise<void>(resolve=>{release=resolve;});
      await previous;
      const staged=new Map(values);let alarm:number|Date|undefined;
      const txn={
        get:async(key:string)=>staged.get(key),
        put:async(key:string,value:unknown)=>{staged.set(key,value);},
        delete:async(key:string|string[])=>{const keys=Array.isArray(key)?key:[key];let deleted=0;for(const item of keys)if(staged.delete(item))deleted+=1;return Array.isArray(key)?deleted:deleted>0;},
        setAlarm:async(at:number|Date)=>{alarm=at;},
      } as unknown as DurableObjectTransaction;
      try{
        const result=await closure(txn);
        if(alarm!==undefined)await setAlarm(alarm);
        values.clear();for(const [key,value] of staged)values.set(key,value);
        return result;
      }finally{release();}
    });
    const storage = {
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => { values.set(key, value); },
      delete: deleteValue,
      setAlarm,
      transaction,
    };
    const id={name,toString:()=>name,equals:(other:{name?:string})=>other.name===name};
    const instance = new EstateJob({ id,storage } as any, env as any);
    return { instance, values, storage };
  }
  it('separates coordinator and job roles by namespaced identity', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    const coordinator = coordinatorInstance(env);
    await expect(coordinator.instance.enqueue('job-a')).rejects.toThrow('Coordinator objects never execute job work');
    const job = coordinatorInstance(env, 'job-1234567890abcdef');
    await expect(job.instance.svAdmit({ organisationId: 'org-a', jobId: 'job-a', dailyGenerationLimit: 10 })).rejects.toThrow('Job objects never accept coordinator operations');
  });
  it('admits one lease, enforces the daily count and replaces stale leases', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    const { instance } = coordinatorInstance(env);
    expect(await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-a', dailyGenerationLimit: 2 })).toEqual({ ok: true });
    expect(await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-b', dailyGenerationLimit: 2 })).toEqual({ ok: false, reason: 'lease-busy' });
    expect(await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-a', dailyGenerationLimit: 2 })).toEqual({ ok: true });
    await instance.svRelease({ jobId: 'job-a' });
    expect(await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-b', dailyGenerationLimit: 2 })).toEqual({ ok: true });
    await instance.svRelease({ jobId: 'job-b' });
    // The rolling daily count already holds two admissions.
    expect(await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-c', dailyGenerationLimit: 2 })).toEqual({ ok: false, reason: 'daily-limit' });
    const fresh = coordinatorInstance(env);
    // A lease whose job is no longer active is stale and may be replaced.
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-held','org-a','alice','campaign_render','target-1','running','{\"assetIds\":[]}',1,1)").run();
    expect(await fresh.instance.svAdmit({ organisationId: 'org-a', jobId: 'job-held', dailyGenerationLimit: 10 })).toEqual({ ok: true });
    db.raw.prepare("UPDATE estate_jobs SET status='succeeded' WHERE id='job-held'").run();
    expect(await fresh.instance.svAdmit({ organisationId: 'org-a', jobId: 'job-next', dailyGenerationLimit: 10 })).toEqual({ ok: true });
  });
  it('rolls back an uncommitted admission without consuming quota',async()=>{
    const {env}=await environment();
    const {instance,values,storage}=coordinatorInstance(env);
    expect(await instance.svAdmit({organisationId:'org-a',jobId:'job-aborted',dailyGenerationLimit:1})).toEqual({ok:true});
    storage.transaction.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(instance.svAbortAdmission({jobId:'job-aborted'})).rejects.toThrow('storage unavailable');
    expect(values.has('sv:reservation:job-aborted')).toBe(true);
    expect(values.has('sv:lease')).toBe(true);
    expect(values.get('sv:generations')).toEqual([{jobId:'job-aborted',at:expect.any(Number)}]);
    expect((await instance.svAdmit({organisationId:'org-a',jobId:'job-blocked',dailyGenerationLimit:2}))).toEqual({ok:false,reason:'lease-busy'});
    expect(await instance.svAbortAdmission({jobId:'job-aborted'})).toBe(true);
    expect(values.has('sv:reservation:job-aborted')).toBe(false);
    expect(values.has('sv:lease')).toBe(false);
    expect(values.get('sv:generations')).toEqual([]);
    expect(await instance.svAdmit({organisationId:'org-a',jobId:'job-next',dailyGenerationLimit:1})).toEqual({ok:true});
  });
  it('serialises concurrent admissions and start-versus-abort decisions',async()=>{
    const base=await environment();
    const concurrent=coordinatorInstance(base.env);
    const admissions=await Promise.all([
      concurrent.instance.svAdmit({organisationId:'org-a',jobId:'job-race-a',dailyGenerationLimit:10}),
      concurrent.instance.svAdmit({organisationId:'org-a',jobId:'job-race-b',dailyGenerationLimit:10}),
    ]);
    expect(admissions.filter(result=>result.ok)).toHaveLength(1);

    let releaseQuery!:()=>void,signalQuery!:()=>void;
    const queryStarted=new Promise<void>(resolve=>{signalQuery=resolve;}),queryReleased=new Promise<void>(resolve=>{releaseQuery=resolve;});
    const env={DB:{prepare:()=>({bind:()=>({first:async()=>{signalQuery();await queryReleased;return undefined;}})})}};
    const {instance,values}=coordinatorInstance(env);
    const admitted='job-start-wins';
    await instance.svAdmit({organisationId:'org-a',jobId:admitted,dailyGenerationLimit:10});
    const aborting=instance.svAbortAdmission({jobId:admitted});
    await queryStarted;
    expect(await instance.svCanStart({jobId:admitted})).toBe(true);
    releaseQuery();
    expect(await aborting).toBe(false);
    expect(values.get(`sv:admission:${admitted}`)).toMatchObject({phase:'started'});
    expect(values.has(`sv:reservation:${admitted}`)).toBe(true);

    const second=coordinatorInstance({DB:{prepare:()=>({bind:()=>({first:async()=>undefined})})}});
    await second.instance.svAdmit({organisationId:'org-a',jobId:'job-abort-wins',dailyGenerationLimit:10});
    expect(await second.instance.svAbortAdmission({jobId:'job-abort-wins'})).toBe(true);
    expect(await second.instance.svCanStart({jobId:'job-abort-wins'})).toBe(false);
  });
  it('does not roll back an admission once a concurrent job write is visible',async()=>{
    const {env,db}=await environment();
    await enableDirect(db);
    const {instance,values}=coordinatorInstance(env);
    expect(await instance.svAdmit({organisationId:'org-a',jobId:'job-committed',dailyGenerationLimit:2})).toEqual({ok:true});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-committed','org-a','alice','campaign_render','target-1','queued','{\"assetIds\":[]}',1,1)").run();
    expect(await instance.svAbortAdmission({jobId:'job-committed'})).toBe(false);
    expect(values.has('sv:reservation:job-committed')).toBe(true);
    expect(await instance.svAdmit({organisationId:'org-a',jobId:'job-next',dailyGenerationLimit:2})).toEqual({ok:false,reason:'lease-busy'});
  });
  it('never lets an old finaliser delete a replacement lease',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const {instance,values}=coordinatorInstance(env);
    await instance.svAdmit({organisationId:'org-a',jobId:'job-old',dailyGenerationLimit:10});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-old','org-a','alice','campaign_render','target-1','succeeded','{\"assetIds\":[]}',1,1)").run();
    const [released,admitted]=await Promise.all([
      instance.svRelease({jobId:'job-old'}),
      instance.svAdmit({organisationId:'org-a',jobId:'job-replacement',dailyGenerationLimit:10}),
    ]);
    void released;
    expect(admitted).toEqual({ok:true});
    expect(values.get('sv:lease')).toMatchObject({jobId:'job-replacement'});
    expect(values.has('sv:reservation:job-replacement')).toBe(true);
  });
  it('durably reconciles an orphaned admission after its D1 deadline',async()=>{
    vi.useFakeTimers();vi.setSystemTime(1_000_000);
    try{
      const {env}=await environment();
      const {instance,values,storage}=coordinatorInstance(env);
      await instance.svAdmit({organisationId:'org-a',jobId:'job-orphan',dailyGenerationLimit:2});
      expect(storage.setAlarm).toHaveBeenCalledWith(1_120_000);
      expect(values.has('sv:pending-admission')).toBe(true);
      await vi.advanceTimersByTimeAsync(120_001);
      await instance.alarm();
      expect(values.has('sv:pending-admission')).toBe(false);
      expect(values.has('sv:lease')).toBe(false);
      expect(values.has('sv:reservation:job-orphan')).toBe(false);
      expect(values.get('sv:generations')).toEqual([]);
    }finally{vi.useRealTimers();}
  });
  it('keeps an admitted job when D1 resolves the ambiguous write',async()=>{
    vi.useFakeTimers();vi.setSystemTime(1_000_000);
    try{
      const {env,db}=await environment();await enableDirect(db);
      const {instance,values}=coordinatorInstance(env);
      await instance.svAdmit({organisationId:'org-a',jobId:'job-visible',dailyGenerationLimit:2});
      db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-visible','org-a','alice','campaign_render','target-1','queued','{\"assetIds\":[]}',1,1)").run();
      await vi.advanceTimersByTimeAsync(120_001);
      await instance.alarm();
      expect(values.has('sv:pending-admission')).toBe(false);
      expect(values.get('sv:lease')).toMatchObject({jobId:'job-visible'});
      expect(values.has('sv:reservation:job-visible')).toBe(true);
    }finally{vi.useRealTimers();}
  });
  it('reserves narration characters within a rolling window', async () => {
    const { env } = await environment();
    const { instance } = coordinatorInstance(env);
    expect(await instance.svReserveNarration({ organisationId: 'org-a', characters: 40, limit: 50 })).toEqual({ ok: true, used: 40 });
    expect(await instance.svReserveNarration({ organisationId: 'org-a', characters: 5, limit: 50 })).toEqual({ ok: true, used: 45 });
    expect(await instance.svReserveNarration({ organisationId: 'org-a', characters: 6, limit: 50 })).toEqual({ ok: false, used: 45 });
  });
  it('persists only validated progress for the running attempt', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Progress home' });
    insertBrand(db);
    const campaignId = crypto.randomUUID();
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,1,1,'generating',?,?,'alice',1,'alice',1)").run(campaignId, 'org-a', 'p1', 'brand-1', JSON.stringify({ kind: 'social_video', durations: [30] }), '[]');
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,updated_at) VALUES('job-p','org-a','alice','campaign_render',?,'running',1,'{\"assetIds\":[]}',1,1)").run(campaignId);
    const { instance } = coordinatorInstance(env);
    await instance.svProgress({ organisationId: 'org-a', jobId: 'job-p', attempt: 1, stage: 'rendering', duration: 30 });
    expect(await instance.svJobProgress({ jobId: 'job-p' })).toMatchObject({ stage: 'rendering', duration: 30, attempt: 1 });
    await instance.svProgress({ organisationId: 'org-a', jobId: 'job-p', attempt: 2, stage: 'uploading' });
    expect(await instance.svJobProgress({ jobId: 'job-p' })).toMatchObject({ attempt: 1, stage: 'rendering' });
    await expect(instance.svProgress({ organisationId: 'org-a', jobId: 'job-p', attempt: 1, stage: 'finished' })).rejects.toThrow('Unsupported progress stage');
    expect(await instance.svJobProgress({ jobId: 'job-p' })).toMatchObject({ stage: 'rendering' });
  });
  it('removes retry metadata only when terminal coordination is finalised', async () => {
    const { env } = await environment();
    const { instance, values, storage } = coordinatorInstance(env);
    await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-success', dailyGenerationLimit: 10 });
    values.set('sv:progress:job-success', { stage: 'rendering' });
    values.set('sv:checkpoints:job-success', [{ key: 'checkpoint' }]);
    storage.transaction.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(instance.svCommit({ jobId: 'job-success', artefactBytes: 123 })).rejects.toThrow('storage unavailable');
    expect(values.has('sv:reservation:job-success')).toBe(true);
    expect(values.has('sv:lease')).toBe(true);
    await instance.svCommit({ jobId: 'job-success', artefactBytes: 123 });
    expect(values.has('sv:progress:job-success')).toBe(false);
    expect(values.has('sv:checkpoints:job-success')).toBe(false);
    expect(values.has('sv:admission:job-success')).toBe(false);
    expect(values.has('sv:reservation:job-success')).toBe(false);

    await instance.svAdmit({ organisationId: 'org-a', jobId: 'job-failed', dailyGenerationLimit: 10 });
    values.set('sv:progress:job-failed', { stage: 'uploading' });
    values.set('sv:checkpoints:job-failed', [{ key: 'checkpoint' }]);
    storage.transaction.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(instance.svConfirmCleanup({ jobId: 'job-failed' })).rejects.toThrow('storage unavailable');
    expect(values.has('sv:reservation:job-failed')).toBe(true);
    expect(values.has('sv:lease')).toBe(true);
    await instance.svConfirmCleanup({ jobId: 'job-failed' });
    expect(values.has('sv:progress:job-failed')).toBe(false);
    expect(values.has('sv:checkpoints:job-failed')).toBe(false);
    expect(values.has('sv:admission:job-failed')).toBe(false);
    expect(values.has('sv:reservation:job-failed')).toBe(false);
  });
});

describe('social video generation job', () => {
  async function videoJobEnvironment() {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Job home' });
    insertBrand(db);
    const photoIds = insertPhotos(db, 'p1', 4);
    const campaignId = crypto.randomUUID(), jobId = crypto.randomUUID();
    const photoMeta = db.raw.prepare('SELECT id,filename,content_type,bytes,digest FROM estate_assets WHERE property_id=? AND kind=?').all('p1', 'photo');
    const snapshot = {
      mode: 'social_video', fingerprint: 'video-job-fingerprint',
      property: { id: 'p1', revision: 1 }, brand: { id: 'brand-1', version: 1, revision: 1 },
      assetIds: photoIds,
      socialVideo: {
        durations: [30] as const,
        music: { id: 'calm-01', catalogueVersion: 1, excerptOffsetSeconds: { '30': 0, '60': 0 }, sha256: 'a'.repeat(64), bytes: 10 },
        narration: { enabled: false, voiceId: null },
        templateVersion: 1,
        sources: photoMeta.map((meta: any) => ({ id: meta.id, filename: meta.filename, kind: 'photo', contentType: meta.content_type, bytes: meta.bytes, digest: meta.digest })),
      },
    };
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,1,1,'generating',?,?,'alice',1,'alice',1)").run(campaignId, 'org-a', 'p1', 'brand-1', JSON.stringify({ kind: 'social_video', schemaVersion: 1, templateVersion: 1, durations: [30], music: { id: 'calm-01', catalogueVersion: 1 }, narration: { enabled: false, voiceId: null } }), JSON.stringify(photoIds));
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,updated_at) VALUES(?,?,'alice','campaign_render',?,'queued',0,?,1,1)").run(jobId, 'org-a', campaignId, JSON.stringify(snapshot));
    const coordinator = { svAdmit: vi.fn(async () => ({ ok: true })), svRelease: vi.fn(async () => undefined), svAbortAdmission:vi.fn(async()=>true), svCanStart:vi.fn(async()=>true), svCommit: vi.fn(async () => undefined), svNeedsCleanup:vi.fn(async()=>true), svConfirmCleanup: vi.fn(async () => undefined), svCheckpoints: vi.fn(async () => []), svProgress: vi.fn(async () => undefined) };
    const containerRun = vi.fn();
    const containerCancel = vi.fn(async () => undefined);
    const svCleanupReceipts = vi.fn(async () => undefined);
    const svCommitReceipts = vi.fn(async () => undefined);
    (env as unknown as { ESTATE_JOBS?: unknown }).ESTATE_JOBS = { getByName: vi.fn((name: string) => name.startsWith('social-video-org:') ? coordinator : { enqueue: vi.fn(async () => undefined) }) };
    (env as unknown as { ESTATE_CONTAINERS?: unknown }).ESTATE_CONTAINERS = { getByName: vi.fn(() => ({ run: containerRun, cancel: containerCancel, svCleanupReceipts, svCommitReceipts })) };
    return { env, db, photoIds, campaignId, jobId, coordinator, containerRun, containerCancel, svCleanupReceipts, svCommitReceipts, photoMeta };
  }
  async function receiptFor(filename: string, bytes: Uint8Array, key: string) {
    const kind = filename.endsWith('.mp4') ? 'video' : 'video-cover';
    const contentType = filename.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg';
    return { id: crypto.randomUUID(), key, filename, kind, contentType, bytes: bytes.length, digest: await sha256Hex(bytes) };
  }

  it('publishes verified broker uploads without buffering base64 assets', async () => {
    const { env, db, photoIds, campaignId, jobId, coordinator, containerRun, svCleanupReceipts, svCommitReceipts } = await videoJobEnvironment();
    const mp4 = mp4Bytes(), cover = jpegBytes();
    const receipts = [await receiptFor('social-video-30.mp4', mp4, 'receipt-key-video'), await receiptFor('social-video-30-cover.jpg', cover, 'receipt-key-cover')];
    containerRun.mockResolvedValue({ result: { content: videoContent([30], photoIds), issues: [] }, files: [], uploads: receipts });
    const files = new Map<string, Uint8Array>([['receipt-key-video', mp4], ['receipt-key-cover', cover]]);
    (env as unknown as { FILES?: unknown }).FILES = filesBucket(files);
    const values = new Map<string, unknown>();
    const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, setAlarm: vi.fn() };
    const job = new EstateJob({ storage } as any, env);
    await job.enqueue(jobId);
    await job.alarm();
    const runCall = containerRun.mock.calls[0] as unknown as [string, { assets: unknown[]; payload: { mode: string } }, number | undefined];
    expect(runCall[1].assets).toEqual([]);
    expect(runCall[1].payload.mode).toBe('social_video');
    expect(runCall[2]).toBe(720);
    const jobRow = db.raw.prepare('SELECT status,result_json,error FROM estate_jobs WHERE id=?').get(jobId) as any;
    expect(jobRow.status).toBe('succeeded');
    const campaignRow = db.raw.prepare('SELECT status,content_json FROM estate_campaigns WHERE id=?').get(campaignId) as any;
    expect(campaignRow.status).toBe('ready');
    expect(JSON.parse(campaignRow.content_json).videos['30'].scenes).toHaveLength(3);
    const fileRows = db.raw.prepare('SELECT kind,filename FROM estate_campaign_files WHERE campaign_id=? ORDER BY filename').all(campaignId);
    expect(fileRows.map((row: any) => row.filename)).toEqual(['social-video-30-cover.jpg', 'social-video-30.mp4']);
    expect(coordinator.svCommit).toHaveBeenCalledWith({ jobId, artefactBytes: mp4.length + cover.length });
    expect(svCommitReceipts).toHaveBeenCalledWith(jobId);
    expect(svCleanupReceipts).not.toHaveBeenCalled();
  });

  it('cancels a late D1 job whose coordinator admission was reconciled',async()=>{
    const {env,db,campaignId,jobId,coordinator,containerRun,svCleanupReceipts}=await videoJobEnvironment();
    coordinator.svCanStart.mockResolvedValue(false);
    const values=new Map<string,unknown>();
    const storage={get:async(key:string)=>values.get(key),put:async(key:string,value:unknown)=>{values.set(key,value);},delete:async(key:string)=>{values.delete(key);},setAlarm:vi.fn()};
    const job=new EstateJob({storage} as any,env);
    await job.enqueue(jobId);
    await job.alarm();
    expect(containerRun).not.toHaveBeenCalled();
    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('cancelled');
    expect((db.raw.prepare('SELECT status FROM estate_campaigns WHERE id=?').get(campaignId) as any).status).toBe('failed');
    expect(svCleanupReceipts).toHaveBeenCalledOnce();
  });

  it('recovers interrupted successful finalisation without deleting published files', async () => {
    const { env, db, photoIds, jobId, coordinator, containerRun, svCleanupReceipts, svCommitReceipts } = await videoJobEnvironment();
    const mp4 = mp4Bytes(), cover = jpegBytes();
    const receipts = [await receiptFor('social-video-30.mp4', mp4, 'receipt-key-video'), await receiptFor('social-video-30-cover.jpg', cover, 'receipt-key-cover')];
    containerRun.mockResolvedValue({ result: { content: videoContent([30], photoIds), issues: [] }, files: [], uploads: receipts });
    (env as unknown as { FILES?: unknown }).FILES = filesBucket(new Map([['receipt-key-video', mp4], ['receipt-key-cover', cover]]));
    coordinator.svCommit.mockRejectedValueOnce(new Error('Coordinator storage unavailable'));
    const values = new Map<string, unknown>();
    const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, setAlarm: vi.fn() };
    const job = new EstateJob({ storage } as any, env);
    await job.enqueue(jobId);
    await job.alarm();

    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('succeeded');
    expect(svCommitReceipts).toHaveBeenCalledOnce();
    expect(coordinator.svCommit).toHaveBeenCalledOnce();
    expect(svCleanupReceipts).not.toHaveBeenCalled();

    await processEstateJobs(env);
    expect(svCommitReceipts).toHaveBeenCalledTimes(2);
    expect(svCommitReceipts).toHaveBeenLastCalledWith(jobId);
    expect(coordinator.svCommit).toHaveBeenCalledTimes(2);
    expect(coordinator.svCommit).toHaveBeenLastCalledWith({ jobId, artefactBytes: mp4.length + cover.length });
    expect(svCleanupReceipts).not.toHaveBeenCalled();
  });

  it('offers verified narration from the source campaign to an edited version', async () => {
    const { env, db, campaignId, jobId, containerRun } = await videoJobEnvironment();
    const sourceCampaignId=crypto.randomUUID(),audioId=crypto.randomUUID(),timingId=crypto.randomUUID();
    const audio=new TextEncoder().encode('retained narration audio');
    const cacheKey='b'.repeat(64);
    const timing=new TextEncoder().encode(JSON.stringify({cacheKey,modelId:'eleven_multilingual_v2',voiceId:'21m00Tcm4TlvDq8ikWAM',totalSeconds:2,sentences:[{text:'Welcome home.',factKeys:[],start:0,end:2}]}));
    db.raw.prepare("UPDATE estate_campaigns SET version=2 WHERE id=?").run(campaignId);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,1,1,'ready',?,?,'alice',1,'alice',1)")
      .run(sourceCampaignId,'org-a','p1','brand-1',JSON.stringify({kind:'social_video'}),'[]');
    db.raw.prepare('INSERT INTO estate_campaign_files(id,organisation_id,campaign_id,kind,filename,content_type,storage_key,bytes,digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,1)')
      .run(audioId,'org-a',sourceCampaignId,'video-narration','social-video-30-narration.mp3','audio/mpeg','source-audio',audio.length,await sha256Hex(audio));
    db.raw.prepare('INSERT INTO estate_campaign_files(id,organisation_id,campaign_id,kind,filename,content_type,storage_key,bytes,digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,1)')
      .run(timingId,'org-a',sourceCampaignId,'video-narration-timing','social-video-30-timing.json','application/json','source-timing',timing.length,await sha256Hex(timing));
    const snapshot=JSON.parse((db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(jobId) as any).snapshot_json);
    snapshot.sourceCampaignId=sourceCampaignId;
    db.raw.prepare('UPDATE estate_jobs SET snapshot_json=? WHERE id=?').run(JSON.stringify(snapshot),jobId);
    (env as unknown as {FILES?:unknown}).FILES=filesBucket(new Map([['source-timing',timing],['source-audio',audio]]));
    containerRun.mockRejectedValue(new Error('stop after inspecting input'));
    const values=new Map<string,unknown>();
    const storage={get:async(key:string)=>values.get(key),put:async(key:string,value:unknown)=>{values.set(key,value);},delete:async(key:string)=>{values.delete(key);},setAlarm:vi.fn()};
    const job=new EstateJob({storage} as any,env);
    await job.enqueue(jobId);
    await job.alarm();
    const runCall=containerRun.mock.calls[0] as unknown as [string,{payload:{socialVideo:{checkpoints:Array<{key:string;audioReceiptId:string;timing:string}>}}}];
    expect(runCall[1].payload.socialVideo.checkpoints).toEqual([{key:cacheKey,audioReceiptId:audioId,timing:new TextDecoder().decode(timing)}]);
  });

  it('keeps provisional uploads for a retryable attempt and cleans them up after exhaustion', async () => {
    const { env, db, campaignId, jobId, coordinator, containerRun, svCleanupReceipts } = await videoJobEnvironment();
    containerRun.mockRejectedValue(new Error('Container burst'));
    (env as unknown as { FILES?: unknown }).FILES = { get: vi.fn(), put: vi.fn(), delete: vi.fn() };
    const first = await (async () => {
      const values = new Map<string, unknown>();
      const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, setAlarm: vi.fn() };
      const job = new EstateJob({ storage } as any, env);
      await job.enqueue(jobId);
      await job.alarm();
    })();
    void first;
    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('retry');
    expect((db.raw.prepare('SELECT status FROM estate_campaigns WHERE id=?').get(campaignId) as any).status).toBe('generating');
    expect(svCleanupReceipts).not.toHaveBeenCalled();
    // The final exhausted attempt must reclaim the provisional objects.
    db.raw.prepare("UPDATE estate_jobs SET status='queued',attempts=2 WHERE id=?").run(jobId);
    const values = new Map<string, unknown>();
    const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, setAlarm: vi.fn() };
    const job = new EstateJob({ storage } as any, env);
    await job.enqueue(jobId);
    await job.alarm();
    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('failed');
    expect((db.raw.prepare('SELECT status FROM estate_campaigns WHERE id=?').get(campaignId) as any).status).toBe('failed');
    expect(svCleanupReceipts).toHaveBeenCalled();
    expect(coordinator.svConfirmCleanup).toHaveBeenCalledWith({ jobId });
  });

  it('keeps the reservation when cleanup fails and retries it during maintenance',async()=>{
    const {env,db,jobId,coordinator,containerRun,svCleanupReceipts}=await videoJobEnvironment();
    containerRun.mockRejectedValue(new Error('Container burst'));
    svCleanupReceipts.mockRejectedValueOnce(new Error('R2 and cleanup queue unavailable'));
    db.raw.prepare("UPDATE estate_jobs SET attempts=2 WHERE id=?").run(jobId);
    const values=new Map<string,unknown>();
    const storage={get:async(key:string)=>values.get(key),put:async(key:string,value:unknown)=>{values.set(key,value);},delete:async(key:string)=>{values.delete(key);},setAlarm:vi.fn()};
    const job=new EstateJob({storage} as any,env);
    await job.enqueue(jobId);
    await job.alarm();

    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('failed');
    expect(svCleanupReceipts).toHaveBeenCalledOnce();
    expect(coordinator.svConfirmCleanup).not.toHaveBeenCalled();

    svCleanupReceipts.mockResolvedValue(undefined);
    await processEstateJobs(env);
    expect(svCleanupReceipts).toHaveBeenCalledTimes(2);
    expect(coordinator.svConfirmCleanup).toHaveBeenCalledWith({jobId});
  });

  it('fails permanently when a broker receipt cannot be verified in storage', async () => {
    const { env, db, photoIds, campaignId, jobId, containerRun, svCleanupReceipts } = await videoJobEnvironment();
    const mp4 = mp4Bytes(), cover = jpegBytes();
    const receipts = [await receiptFor('social-video-30.mp4', mp4, 'receipt-key-video'), await receiptFor('social-video-30-cover.jpg', cover, 'receipt-key-missing')];
    containerRun.mockResolvedValue({ result: { content: videoContent([30], photoIds), issues: [] }, files: [], uploads: receipts });
    const files = new Map<string, Uint8Array>([['receipt-key-video', mp4]]);
    (env as unknown as { FILES?: unknown }).FILES = filesBucket(files);
    const values = new Map<string, unknown>();
    const storage = { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, setAlarm: vi.fn() };
    const job = new EstateJob({ storage } as any, env);
    await job.enqueue(jobId);
    await job.alarm();
    // A missing storage object is a permanent failure: nothing is published and
    // the uncommitted objects are reclaimed through the deletion path.
    expect((db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(jobId) as any).status).toBe('failed');
    expect((db.raw.prepare('SELECT status FROM estate_campaigns WHERE id=?').get(campaignId) as any).status).toBe('failed');
    expect((db.raw.prepare('SELECT COUNT(*) AS count FROM estate_campaign_files WHERE campaign_id=?').get(campaignId) as any).count).toBe(0);
    expect((env.FILES as any).delete).toHaveBeenCalledWith('receipt-key-video');
    expect(svCleanupReceipts).toHaveBeenCalled();
  });

  it('cleans up provisional uploads when a video job is cancelled', async () => {
    const { env, db, campaignId, jobId, coordinator, svCleanupReceipts } = await videoJobEnvironment();
    (env as unknown as { FILES?: unknown }).FILES = { get: vi.fn(), put: vi.fn(), delete: vi.fn() };
    const response = await app.fetch(accountRequest(`/api/estate-agents/jobs/${jobId}/cancel`, 'POST'), env);
    expect(response.status).toBe(200);
    expect((await response.json() as any).cancelled).toBe(true);
    expect((db.raw.prepare('SELECT status FROM estate_campaigns WHERE id=?').get(campaignId) as any).status).toBe('failed');
    expect(svCleanupReceipts).toHaveBeenCalled();
    expect(coordinator.svConfirmCleanup).toHaveBeenCalledWith({ jobId });
  });
});

describe('social video estate broker', () => {
  async function brokerSetup(jobOverrides: Record<string, unknown> = {}, coordinator: Record<string, unknown> = {}) {
    const values = new Map<string, unknown>([['jobId', 'job-a'], ['epoch', 'epoch-a']]);
    const photoBytes = new Uint8Array(2048).fill(9);
    const files = new Map<string, Uint8Array>([['photo-key', photoBytes], ['music-key', new Uint8Array(512).fill(3)]]);
    const photoDigest = await sha256Hex(photoBytes);
    const musicDigest = await sha256Hex(files.get('music-key')!);
    const r2 = filesBucket(files);
    const jobRow = { status: 'running', attempts: 1, target_id: 'campaign-a', organisation_id: 'org-a', snapshot_json: JSON.stringify({
      mode: 'social_video',
      socialVideo: {
        durations: [30],
        music: { id: 'calm-01', sha256: musicDigest, bytes: 512, excerptOffsetSeconds: { '30': 0, '60': 0 } },
        narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' },
        templateVersion: 1,
        sources: [{ id: 'photo-1', filename: 'photo.jpg', kind: 'photo', contentType: 'image/jpeg', bytes: photoBytes.length, digest: photoDigest }],
      },
    }), ...jobOverrides };
    const prepare = vi.fn((sql: string) => ({ bind: () => ({ first: async () => {
      if (sql.includes('FROM estate_assets')) return { storage_key: files.get('photo-key') !== undefined ? 'photo-key' : null };
      return jobRow;
    }, all: async () => ({ results: [] }), run: async () => ({ success: true }) }) }));
    const env = {
      DB: { prepare },
      FILES: r2,
      ELEVENLABS_API_KEY: 'eleven-test',
      ESTATE_SOCIAL_VIDEO_MUSIC: JSON.stringify({ schemaVersion: 1, tracks: [{ id: 'calm-01', name: 'Calm', mood: 'calm', durationSeconds: 95, bytes: 512, sha256: musicDigest, storageKey: 'music-key', excerpts: { '30': { offsetSeconds: 0 }, '60': { offsetSeconds: 0 } }, licence: { reference: 'fixture' } }] }),
      ESTATE_JOBS: { getByName: vi.fn(() => coordinator) },
    } as unknown as Env;
    const ctx = { storage: { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => { values.delete(key); }, list: vi.fn(async ({prefix}:{prefix:string}) => new Map([...values].filter(([key])=>key.startsWith(prefix)))), deleteAll: vi.fn(async () => {values.clear();}) } } as unknown as DurableObjectState<object>;
    const container = new EstateContainer(ctx, env);
    return { container, env, r2, values, jobRow, files };
  }
  const brokerRequest = (path: string, init: RequestInit = {}) => new Request(`http://office.internal${path}`, init);

  it('rejects stale epochs outright', async () => {
    const { container } = await brokerSetup();
    expect((await container.estateBroker(brokerRequest('/estate/source/photo-1'), 'job-a', 'old-epoch')).status).toBe(403);
  });
  it('streams a snapshotted source only after integrity validation', async () => {
    const { container } = await brokerSetup();
    const good = await container.estateBroker(brokerRequest('/estate/source/photo-1'), 'job-a', 'epoch-a');
    expect(good.status).toBe(200);
    expect(new Uint8Array(await good.arrayBuffer())).toHaveLength(2048);
    expect((await container.estateBroker(brokerRequest('/estate/source/unknown'), 'job-a', 'epoch-a')).status).toBe(403);
  });
  it('streams inherited narration only through the explicit source campaign boundary', async () => {
    const {container,env,jobRow,files}=await brokerSetup();
    const sourceCampaignId=crypto.randomUUID(),audioId=crypto.randomUUID(),audio=new TextEncoder().encode('inherited audio');
    jobRow.snapshot_json=JSON.stringify({...JSON.parse(jobRow.snapshot_json),sourceCampaignId});
    files.set('inherited-audio-key',audio);
    const digest=await sha256Hex(audio);
    (env as any).DB={prepare:vi.fn((sql:string)=>({bind:(...values:unknown[])=>({first:async()=>{
      if(sql.includes('FROM estate_campaign_files'))return values[1]===audioId&&values[3]===sourceCampaignId?{storage_key:'inherited-audio-key',bytes:audio.length,digest,content_type:'audio/mpeg'}:null;
      return jobRow;
    },all:async()=>({results:[]}),run:async()=>({success:true})})}))};
    const response=await container.estateBroker(brokerRequest(`/estate/artifact/${audioId}`),'job-a','epoch-a');
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(audio);
    expect((await container.estateBroker(brokerRequest(`/estate/artifact/${crypto.randomUUID()}`),'job-a','epoch-a')).status).toBe(404);
    jobRow.snapshot_json=JSON.stringify({...JSON.parse(jobRow.snapshot_json),sourceCampaignId:crypto.randomUUID()});
    expect((await container.estateBroker(brokerRequest(`/estate/artifact/${audioId}`),'job-a','epoch-a')).status).toBe(404);
    expect((env.DB.prepare as any).mock.calls.some(([sql]:[string])=>sql.includes('target.property_id=source.property_id'))).toBe(true);
  });
  it('revalidates retained narration receipts before retry reuse',async()=>{
    const {container,values,files}=await brokerSetup();
    const audioId=crypto.randomUUID(),audio=mp3Bytes(),key='retry-audio-key',digest=await sha256Hex(audio);
    values.set(`sv:receipt:${audioId}`,{id:audioId,key,filename:'social-video-30-narration.mp3',kind:'video-narration',contentType:'audio/mpeg',bytes:audio.length,digest,epoch:'epoch-a',verified:true});
    files.set(key,audio);
    const good=await container.estateBroker(brokerRequest(`/estate/artifact/${audioId}`),'job-a','epoch-a');
    expect(good.status).toBe(200);
    expect(new Uint8Array(await good.arrayBuffer())).toEqual(audio);

    files.set(key,new Uint8Array([...audio,0]));
    expect((await container.estateBroker(brokerRequest(`/estate/artifact/${audioId}`),'job-a','epoch-a')).status).toBe(503);
    const corrupt=audio.slice();corrupt[corrupt.length-1]=(corrupt.at(-1)??0)^1;files.set(key,corrupt);
    expect((await container.estateBroker(brokerRequest(`/estate/artifact/${audioId}`),'job-a','epoch-a')).status).toBe(503);
  });
  it('reserves narration quota before dispatching to the provider and never refunds failures', async () => {
    const reserve = vi.fn(async () => ({ ok: false, used: 50_000 }));
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);
    const { container } = await brokerSetup({}, { svReserveNarration: reserve });
    const denied = await container.estateBroker(brokerRequest('/estate/narration', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hello world.', voiceId: '21m00Tcm4TlvDq8ikWAM', modelId: 'eleven_multilingual_v2' }) }), 'job-a', 'epoch-a');
    expect(denied.status).toBe(429);
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ characters: 12 }));
    expect(provider).not.toHaveBeenCalled();
    const allowed = vi.fn(async () => ({ ok: true, used: 12 }));
    const { container: container2 } = await brokerSetup({}, { svReserveNarration: allowed });
    const providerResponse = vi.fn(async () => Response.json({ audio_base64: Buffer.from('synthesised-audio-bytes').toString('base64'), alignment: { characters: ['H'], character_start_times_seconds: [0], character_end_times_seconds: [1] } }));
    vi.stubGlobal('fetch', providerResponse);
    const synthesised = await container2.estateBroker(brokerRequest('/estate/narration', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hello world.', voiceId: '21m00Tcm4TlvDq8ikWAM', modelId: 'eleven_multilingual_v2' }) }), 'job-a', 'epoch-a');
    expect(synthesised.status).toBe(200);
    const value = await synthesised.json() as any;
    expect(value.alignment.starts).toEqual([0]);
    const [url, options] = providerResponse.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/with-timestamps');
    expect((options.headers as Record<string, string>)['xi-api-key']).toBe('eleven-test');
    vi.unstubAllGlobals();
  });
  it('accepts uploads once, replays identical uploads and rejects conflicting identities', async () => {
    const { container, r2, values } = await brokerSetup();
    const bytes = mp4Bytes();
    const digest = await sha256Hex(bytes);
    const upload = () => container.estateBroker(brokerRequest('/estate/upload', { method: 'POST', headers: { 'x-filename': 'social-video-30.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(bytes.length), 'x-digest': digest }, body: new Uint8Array(bytes) }), 'job-a', 'epoch-a');
    const first = await upload();
    expect(first.status).toBe(200);
    const receipt = await first.json() as any;
    expect(receipt.digest).toBe(digest);
    expect(receipt.key).toContain('campaign-a');
    expect(r2.put).toHaveBeenCalledTimes(1);
    const replay = await upload();
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).id).toBe(receipt.id);
    expect(r2.put).toHaveBeenCalledTimes(1);
    const conflicting = await container.estateBroker(brokerRequest('/estate/upload', { method: 'POST', headers: { 'x-filename': 'social-video-30.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(bytes.length + 1), 'x-digest': digest }, body: new Uint8Array(bytes) }), 'job-a', 'epoch-a');
    expect(conflicting.status).toBe(409);
    const badDigest = await container.estateBroker(brokerRequest('/estate/upload', { method: 'POST', headers: { 'x-filename': 'social-video-60.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(bytes.length), 'x-digest': digest }, body: new Uint8Array(bytes) }), 'job-a', 'epoch-a');
    expect(badDigest.status).toBe(422); // unrequested duration
    expect(values.size).toBe(4); // jobId + epoch + receipt + identity, with no orphaned intent
  });
  it('completes a persisted upload intent when object storage was interrupted', async () => {
    const { container, r2, values } = await brokerSetup();
    const bytes = mp4Bytes();
    const digest = await sha256Hex(bytes);
    const upload = () => container.estateBroker(brokerRequest('/estate/upload', { method: 'POST', headers: { 'x-filename': 'social-video-30.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(bytes.length), 'x-digest': digest }, body: new Uint8Array(bytes) }), 'job-a', 'epoch-a');
    r2.put.mockRejectedValueOnce(new Error('interrupted before object storage completed'));

    await expect(upload()).rejects.toThrow('interrupted before object storage completed');
    const receiptId = values.get(`sv:identity:${digest}:social-video-30.mp4`);
    expect(receiptId).toEqual(expect.any(String));
    expect(values.get(`sv:receipt:${String(receiptId)}`)).toMatchObject({ verified: false });

    const retry = await upload();
    expect(retry.status).toBe(200);
    const receipt = await retry.json() as any;
    expect(receipt.id).toBe(receiptId);
    expect(values.get(`sv:receipt:${String(receiptId)}`)).toMatchObject({ verified: true });
    expect(r2.put).toHaveBeenCalledTimes(2);
    expect(r2.put).toHaveBeenLastCalledWith(receipt.key, expect.any(Uint8Array), { httpMetadata: { contentType: 'video/mp4' } });
  });
  it('drains an in-flight upload before cleanup enumerates receipts',async()=>{
    const {container,r2}=await brokerSetup();
    Object.defineProperty(container,'destroy',{value:vi.fn(async()=>undefined)});
    const bytes=mp4Bytes(),digest=await sha256Hex(bytes);
    let releasePut!:()=>void;
    const putStarted=new Promise<void>(resolve=>{
      r2.put.mockImplementationOnce(async(key:string)=>{
        resolve();
        await new Promise<void>(done=>{releasePut=done;});
        return key;
      });
    });
    const request=brokerRequest('/estate/upload',{method:'POST',headers:{'x-filename':'social-video-30.mp4','x-kind':'video','x-content-type':'video/mp4','x-bytes':String(bytes.length),'x-digest':digest},body:new Uint8Array(bytes)});
    const upload=container.model(request,'job-a','epoch-a');
    await putStarted;
    let cancelled=false;
    const cancel=container.cancel().then(()=>{cancelled=true;});
    await Promise.resolve();
    expect(cancelled).toBe(false);

    releasePut();
    expect((await upload).status).toBe(200);
    await cancel;
    await container.svCleanupReceipts();
    expect(r2.delete).toHaveBeenCalledWith(expect.stringContaining('/job-a/epoch-a/'));
  });
  it('forwards validated progress with the running attempt', async () => {
    const progress = vi.fn(async () => undefined);
    const { container } = await brokerSetup({}, { svProgress: progress });
    const response = await container.estateBroker(brokerRequest('/estate/progress', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stage: 'rendering', duration: 30 }) }), 'job-a', 'epoch-a');
    expect(response.status).toBe(200);
    expect(progress).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, stage: 'rendering', duration: 30 }));
    const invalid = await container.estateBroker(brokerRequest('/estate/progress', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stage: 'finished' }) }), 'job-a', 'epoch-a');
    expect(invalid.status).toBe(422);
  });
});
