import { describe, expect, it, vi } from 'vitest';
import { EstateContainer } from '../apps/gateway/src/estate-container.js';
import { sha256Hex } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import type { Env } from '../apps/gateway/src/types.js';

const mp4Bytes = (): Uint8Array => {
  const bytes = new Uint8Array(48);
  bytes.set([0, 0, 0, 40, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
  return bytes;
};
const mp3Bytes = (): Uint8Array => new Uint8Array([0x49, 0x44, 0x33, 4, 5, 6, 7, 8]);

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
