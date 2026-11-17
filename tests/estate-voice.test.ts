import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import type { CrmPropertyRow } from '../apps/gateway/src/crm-property-store.js';
import { EstateJob } from '../apps/gateway/src/estate-agents.js';
import { enrichVoiceSuggestions, estateVoiceBroker, normaliseVoiceTranscript } from '../apps/gateway/src/estate-voice.js';
import { now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

const propertyId = '01944444-0040-7444-8444-004444444444';
const base = '/api/estate-agents';
const property = `${base}/properties/${propertyId}`;
const transcript = { duration: 3, segments: [{ id: '1', start: 0.12, end: 2, text: 'The property has two bedrooms.' }] };
const checksum = (value: string) => createHash('sha256').update(value).digest('hex');

async function uploadVoiceNote(env: Awaited<ReturnType<typeof environment>>['env']) {
  const request = accountRequest(`${property}/voice-notes`, 'POST');
  request.headers.set('content-type', 'audio/wav');
  request.headers.set('x-filename', 'walkthrough.wav');
  request.headers.set('x-operation-id', crypto.randomUUID());
  return app.fetch(new Request(request, { body: 'mock-runtime' }), env);
}

async function voiceFixture() {
  const fixture = await environment();
  const { env, db } = fixture;
  const ts = now();
  db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,voice_enabled) VALUES(?,1,?,?,1)').run('org-a', ts, 'alice');
  db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,voice_enabled) VALUES(?,1,?,?,1)').run('org-b', ts, 'bob');
  const propertyState: CrmPropertyRow = {
    id: propertyId, organisation_id: 'org-a', category: 'residential', marketing_type: 'sale', is_auction: 0,
    address: 'Voice property', price: null, price_qualifier: null, bedrooms: null, bathrooms: null,
    status: 'draft', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
    facts_status: 'unconfirmed', revision: 1, created_at: ts, updated_at: ts,
  };
  const crmFetch = vi.fn(async (request: Request) => {
    const organisationId = request.headers.get('x-crm-agency-id');
    const userId = request.headers.get('x-crm-user-id');
    const operation = new URL(request.url).pathname.split('/').at(-1);
    const envelope = await request.json() as { input: { id: string; expectedRevision?: number; sourceAssetIds?: string[]; invalidateConfirmedFacts?: boolean } };
    if (organisationId !== 'org-a' || userId !== 'alice' || envelope.input.id !== propertyId) {
      return Response.json({ error: { code: 'not_found', message: 'Property not found.' } }, { status: 404 });
    }
    if (operation === 'property.marketing.get') return Response.json({ result: propertyState });
    if (operation === 'property.marketing.invalidate') {
      if (envelope.input.expectedRevision !== propertyState.revision) {
        return Response.json({ error: { code: 'conflict', message: 'The property changed after it was read.' } }, { status: 409 });
      }
      const sourceIds = new Set(envelope.input.sourceAssetIds ?? []);
      const suggestions = JSON.parse(propertyState.fact_suggestions_json) as { sourceAssetId?: string; sourceAssetIds?: string[] }[];
      const removesSuggestion = suggestions.some(suggestion => (suggestion.sourceAssetId && sourceIds.has(suggestion.sourceAssetId))
        || suggestion.sourceAssetIds?.some(sourceId => sourceIds.has(sourceId)));
      if (envelope.input.invalidateConfirmedFacts === false && !removesSuggestion) return Response.json({ result: propertyState });
      propertyState.revision += 1;
      propertyState.updated_at += 1;
      propertyState.fact_suggestions_json = '[]';
      propertyState.fact_suggestions_job_id = null;
      if (envelope.input.invalidateConfirmedFacts !== false) propertyState.facts_status = 'unconfirmed';
      return Response.json({ result: propertyState });
    }
    return Response.json({ error: { code: 'not_found', message: 'Operation not found.' } }, { status: 404 });
  });
  env.CRM = { fetch: crmFetch } as unknown as Fetcher;
  env.DEEPGRAM_API_KEY = 'fixture-deepgram-secret';
  const objects = new Map<string, Uint8Array>();
  const get = vi.fn(async (key: string, options?: { range?: { offset: number; length: number } }) => {
    const bytes = objects.get(key);
    if (!bytes) return null;
    const range = options?.range;
    const data = range ? bytes.slice(range.offset, range.offset + range.length) : bytes;
    return { size: bytes.length, body: new Response(new Uint8Array(data)).body, arrayBuffer: () => Promise.resolve(new Uint8Array(data).buffer) };
  });
  env.FILES = {
    put: vi.fn(async (key: string, bytes: Uint8Array) => { objects.set(key, new Uint8Array(bytes)); }),
    delete: vi.fn(async (keys: string | string[]) => { for (const key of [keys].flat()) objects.delete(key); }),
    get,
  } as unknown as R2Bucket;
  const enqueue = vi.fn();
  env.ESTATE_JOBS = { getByName: () => ({ enqueue }) } as unknown as typeof env.ESTATE_JOBS;
  const runtime = { run: vi.fn().mockResolvedValue({ result: transcript }), cancel: vi.fn() };
  env.ESTATE_CONTAINERS = { getByName: () => runtime } as unknown as typeof env.ESTATE_CONTAINERS;
  return { ...fixture, runtime, enqueue, objects, propertyState, crmFetch };
}

describe('estate voice notes', () => {
  it('reserves capacity for existing recording drafts and rejects new drafts before storing chunks', async () => {
    const { env, db } = await voiceFixture();
    const create = db.raw.prepare(`INSERT INTO estate_voice_drafts(id,organisation_id,user_id,filename,content_type,updated_at)
      VALUES(?,'org-a','alice','voice.webm','audio/webm',?)`);
    const existing = Array.from({ length: 5 }, () => crypto.randomUUID());
    for (const id of existing) create.run(id, now());
    const put = (id: string) => {
      const request = accountRequest(`${base}/voice-drafts/${id}/chunks/0`, 'PUT');
      request.headers.set('content-type', 'audio/webm');
      request.headers.set('x-filename', 'voice.webm');
      request.headers.set('x-chunk-sha256', checksum('first'));
      return app.fetch(new Request(request, { body: 'first' }), env);
    };
    expect((await put(crypto.randomUUID())).status).toBe(429);
    expect(env.FILES.put).not.toHaveBeenCalled();
    expect((await put(existing[0]!)).status).toBe(200);
    expect(env.FILES.put).toHaveBeenCalledOnce();
  });

  it('bounds and validates voice control JSON without rejecting a normal update', async () => {
    const { env, db } = await voiceFixture();
    const command = accountRequest(`${base}/voice-status`, 'PUT');
    const oversized = new Request(command, { body: JSON.stringify({ enabled: false, padding: 'x'.repeat(16 * 1024) }) });
    expect((await app.fetch(oversized, env)).status).toBe(413);
    expect((await app.fetch(new Request(command, { body: '{"enabled":' }), env)).status).toBe(400);
    expect(db.raw.prepare("SELECT voice_enabled FROM estate_settings WHERE organisation_id='org-a'").get()).toEqual({ voice_enabled: 1 });
    const normal = await app.fetch(accountRequest(`${base}/voice-status`, 'PUT', { enabled: false }), env);
    expect(normal.status).toBe(200);expect(await normal.json()).toEqual({ enabled: false });
    expect(db.raw.prepare("SELECT voice_enabled FROM estate_settings WHERE organisation_id='org-a'").get()).toEqual({ voice_enabled: 0 });
  });

  it('keeps recording chunks private and attaches once even when the response is lost', async () => {
    const { env, db, enqueue } = await voiceFixture();
    const draftId = crypto.randomUUID(), operation = crypto.randomUUID(), path = `${base}/voice-drafts/${draftId}`;
    const put = (index: number, bytes: string) => {
      const req = accountRequest(`${path}/chunks/${index}`, 'PUT');
      req.headers.set('content-type', 'audio/webm');
      req.headers.set('x-filename', 'voice.webm');
      req.headers.set('x-chunk-sha256', checksum(bytes));
      req.headers.set('x-voice-property-id', propertyId);
      req.headers.set('x-voice-expected-chunks', '2');
      return app.fetch(new Request(req, { body: bytes }), env);
    };
    const attach = (chunkCount: number) => app.fetch(accountRequest(`${property}/voice-notes`, 'POST', { draftId, chunkCount, idempotencyKey: operation }), env);
    expect((await put(0, 'first')).status).toBe(200);
    expect((await put(0, 'first')).status).toBe(200);
    expect((await put(0, 'different')).status).toBe(409);
    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(accountRequest(`${path}/chunks/0`, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect(await (await app.fetch(accountRequest(`${path}/chunks/0`), env)).text()).toBe('first');
    expect((await attach(1)).status).toBe(409);
    expect((await put(1, 'second')).status).toBe(200);
    const first = await attach(2);
    expect(first.status).toBe(202);
    const body = await first.json() as { asset: { id: string; audioUrl: string }; job: { id: string } };
    const getObject = vi.mocked(env.FILES.get);
    getObject.mockClear();
    const replay = await attach(2);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(body);
    expect(getObject).not.toHaveBeenCalled();
    expect((await attach(1)).status).toBe(409);
    expect(db.raw.prepare("SELECT COUNT(*) count FROM estate_jobs WHERE type='property_transcription'").get()?.count).toBe(1);
    expect(enqueue).toHaveBeenCalledWith(body.job.id);
    expect((await app.fetch(accountRequest(path), env)).status).toBe(404);
    const range = accountRequest(body.asset.audioUrl);
    range.headers.set('range', 'bytes=3-6');
    const audio = await app.fetch(range, env);
    expect(audio.status).toBe(206);
    expect(audio.headers.get('content-range')).toBe('bytes 3-6/11');
    expect(await audio.text()).toBe('stse');
    expect((await app.fetch(accountRequest(body.asset.audioUrl, 'GET', undefined, 'bob'), env)).status).toBe(404);
  });

  it('publishes durable, timestamped evidence and keeps corrections revisioned', async () => {
    const { env, db, runtime, propertyState, crmFetch } = await voiceFixture();
    const response = await uploadVoiceNote(env);
    expect(response.status).toBe(202);
    const body = await response.json() as { asset: { id: string }; job: { id: string } };
    const context = { storage: { get: vi.fn().mockResolvedValue(body.job.id) } };
    await new EstateJob(context as unknown as DurableObjectState, env).alarm();
    expect(runtime.run).toHaveBeenCalledWith(body.job.id, expect.objectContaining({ type: 'property-transcription', assets: [] }));
    const note = `${property}/voice-notes/${body.asset.id}`;
    const detail = await app.fetch(accountRequest(note), env);
    const data = await detail.json() as { transcript: { id: string; documentAssetId: string; revision: number; segments: typeof transcript.segments } };
    expect(data.transcript).toMatchObject({ revision: 1, segments: transcript.segments });
    const enriched = await enrichVoiceSuggestions(env, 'org-a', propertyId, [{
      sourceAssetId: data.transcript.documentAssetId, sourceText: 'property has two bedrooms',
    }]);
    expect(enriched[0]).toMatchObject({ voiceSource: { sourceAssetId: body.asset.id, start: 0.12, end: 2, transcriptRevision: 1 } });
    propertyState.fact_suggestions_json = JSON.stringify(enriched);
    propertyState.facts_status = 'confirmed';
    propertyState.facts_json = JSON.stringify({ bedrooms: { value: 2, status: 'confirmed' } });
    const correction = { revision: 1, segments: [{ id: '1', text: 'The property has three bedrooms.' }] };
    const batch = vi.spyOn(env.DB, 'batch').mockRejectedValueOnce(new Error('Synthetic local transcript failure'));
    expect((await app.fetch(accountRequest(`${note}/transcript`, 'PATCH', correction), env)).status).toBe(500);
    expect(propertyState).toMatchObject({ facts_status: 'confirmed', fact_suggestions_json: '[]', revision: 2 });
    expect(db.raw.prepare('SELECT revision FROM estate_transcripts ORDER BY revision').all()).toEqual([{ revision: 1 }]);
    const corrected = await app.fetch(accountRequest(`${note}/transcript`, 'PATCH', correction), env);
    expect(corrected.status).toBe(200);
    expect(await corrected.json()).toMatchObject({ transcript: { revision: 2, segments: [{ start: 0.12, end: 2, text: correction.segments[0]!.text }] } });
    expect((await app.fetch(accountRequest(`${note}/transcript`, 'PATCH', correction), env)).status).toBe(200);
    expect((await app.fetch(accountRequest(`${note}/extract`, 'POST', { revision: 1, transcriptRevision: 1, idempotencyKey: crypto.randomUUID() }), env)).status).toBe(409);
    expect(propertyState).toMatchObject({ facts_status: 'confirmed', fact_suggestions_json: '[]',
      facts_json: '{"bedrooms":{"value":2,"status":"confirmed"}}', revision: 2 });
    expect(batch).toHaveBeenCalledTimes(2);
    batch.mockRestore();
    expect(crmFetch).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }));
    expect(db.raw.prepare('SELECT revision FROM estate_transcripts ORDER BY revision').all()).toEqual([{ revision: 1 }, { revision: 2 }]);
    const deletion = await app.fetch(accountRequest(`${property}/assets/${body.asset.id}`, 'DELETE'), env);
    expect(deletion.status).toBe(200);
    expect((await app.fetch(accountRequest(note), env)).status).toBe(404);
    expect(db.raw.prepare('SELECT segments_json FROM estate_transcripts ORDER BY revision').all())
      .toEqual([{ segments_json: '[]' }, { segments_json: '[]' }]);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_assets WHERE kind='transcript' AND delete_requested_at IS NOT NULL").get()?.count).toBe(2);
    expect(propertyState.facts_status).toBe('confirmed');
  });

  it('reserves transcription time once and reuses a successful provider result', async () => {
    const { env, db } = await voiceFixture();
    env.ESTATE_VOICE_DAILY_MINUTES = '1';
    const prepareJob = async () => {
      const response = await uploadVoiceNote(env);
      expect(response.status).toBe(202);
      const body = await response.json() as { job: { id: string } };
      db.raw.prepare("UPDATE estate_jobs SET status='running',attempts=1 WHERE id=?").run(body.job.id);
      return body.job.id;
    };
    vi.stubGlobal('FixedLengthStream', class extends TransformStream {
      constructor(_length: number) { super(); }
    });
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(await new Response(init.body).text()).toBe('FLAC fixture');
      return Response.json({ results: { channels: [{ alternatives: [{ words: [{ word: 'Bedroom.', start: 1, end: 2 }] }] }] } });
    });
    vi.stubGlobal('fetch', send);
    const run = (jobId: string) => estateVoiceBroker(new Request('https://office.internal/voice/transcribe', {
      method: 'POST',
      headers: { 'x-audio-duration': '60', 'content-type': 'audio/flac', 'content-length': '12' },
      body: 'FLAC fixture',
    }), env, jobId, new AbortController().signal, () => Promise.resolve(true));
    const first = await prepareJob();
    expect((await run(first)).status).toBe(200);
    expect((await run(first)).status).toBe(200);
    expect((await run(await prepareJob())).status).toBe(422);
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.raw.prepare('SELECT seconds FROM estate_voice_quota').all()).toEqual([{ seconds: 60 }]);
  });

  it('retains provider word timing and recognises a response with no speech', () => {
    const raw = (words: unknown[]) => ({ results: { channels: [{ alternatives: [{ words }] }] } });
    expect(normaliseVoiceTranscript(raw([
      { word: 'ber', punctuated_word: 'BER', start: 0.2, end: 0.5 },
      { word: 'b2', punctuated_word: 'B2.', start: 0.5, end: 0.9 },
      { word: 'next', punctuated_word: 'Next.', start: 2, end: 2.5 },
    ]), 3)).toEqual({ duration: 3, segments: [
      { id: '1', text: 'BER B2.', start: 0.2, end: 0.9 },
      { id: '2', text: 'Next.', start: 2, end: 2.5 },
    ] });
    expect(normaliseVoiceTranscript(raw([]), 3)).toBeNull();
  });
});
