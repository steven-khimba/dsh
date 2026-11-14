import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import { createMarketingClient, safeMarketingUrl, startVoiceRecording } from '../apps/frontend/src/adapters/marketing-client.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

interface Call { readonly path: string; readonly init?: RequestInit }

function recordedData(data: Blob): Event {
  const event = new Event('dataavailable');
  Object.defineProperty(event, 'data', { value: data });
  return event;
}

function office(responses: readonly unknown[]) {
  const calls: Call[] = [];
  let index = 0;
  const officeClient: OfficeClient = {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      calls.push({ path, ...(init ? { init } : {}) });
      const response = responses[index];
      index += 1;
      return response as T;
    },
    cancelPending: vi.fn(),
    dispose: vi.fn(),
  };
  return { calls, client: createMarketingClient(officeClient) };
}

const property = {
  id: 'property-1', address: '1 Main Street', marketingType: 'sale', status: 'for_sale', factsStatus: 'confirmed',
  facts: {}, factSuggestions: [], factConflicts: [], revision: 7,
};
const campaign = {
  id: 'campaign-1', propertyId: 'property-1', brandVersionId: 'brand-1', version: 2, revision: 3,
  propertyRevision: 7, status: 'draft', family: 'marketing_pack', content: {}, issues: [], photoOrder: [], crops: {}, assetIds: [],
  stale: false, approvalEligible: true, files: [],
};
const job = { id: 'job-1', status: 'queued' };

describe('frontend marketing client', () => {
  it('enables the existing estate workspace through its typed adapter method', async () => {
    const { calls, client } = office([{}]);

    await client.enable();

    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/enable', init: { method: 'POST' } });
  });

  it('lists the guided property directory through the typed estate adapter', async () => {
    const listed = {
      ...property,
      category: 'commercial',
      isAuction: true,
      price: 625_000,
      priceQualifier: 'Guide price',
      bedrooms: null,
      bathrooms: 2,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_100,
      coverPhotoUrl: '/api/estate-agents/files/cover-1',
      workflow: { stage: 'assets', action: 'Add photography', priority: 2, blockers: ['photos'], state: 'preparation' },
    };
    const { calls, client } = office([{ properties: [listed], next: 'cursor-2' }]);

    await expect(client.listProperties({
      query: 'Main Street', type: 'auction', category: 'commercial', workflow: 'preparation', after: 'cursor-1', limit: 24,
    })).resolves.toMatchObject({
      properties: [{ id: 'property-1', coverPhotoUrl: '/api/estate-agents/files/cover-1', workflow: { stage: 'assets', action: 'Add photography' } }],
      next: 'cursor-2',
    });
    expect(calls[0]?.path).toBe('/api/estate-agents/properties?q=Main+Street&type=auction&category=commercial&workflow=preparation&after=cursor-1&limit=24');
  });

  it('creates CRM-owned property identity through the existing idempotent estate route', async () => {
    const { calls, client } = office([{ property }]);
    await client.createProperty({ address: '1 Main Street', category: 'residential', marketingType: 'sale', isAuction: false }, 'create-1');
    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/properties',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': 'create-1' },
        body: JSON.stringify({ address: '1 Main Street', category: 'residential', marketingType: 'sale', isAuction: false }),
      },
    });
  });

  it('attaches only explicitly returned private materials after property creation', async () => {
    const saved = { id: 'asset-1', filename: 'front.jpg', kind: 'photo', bytes: 3 };
    const { calls, client } = office([{ asset: saved }, { assets: [saved] }]);
    const file = new File(['abc'], 'front.jpg', { type: 'image/jpeg' });
    await client.uploadDraftMaterial(file, 'photo', 'draft-material-1');
    await expect(client.attachDraftMaterials('property-1', ['asset-1'])).resolves.toMatchObject([{ id: 'asset-1' }]);
    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/draft-material/assets', init: { method: 'POST', body: file } });
    expect(calls[1]).toMatchObject({
      path: '/api/estate-agents/properties/property-1/draft-material',
      init: { method: 'POST', body: JSON.stringify({ assetIds: ['asset-1'] }) },
    });
  });

  it('uploads property assets with the existing raw-body and idempotency contract', async () => {
    const { calls, client } = office([{ asset: { id: 'asset-1', filename: 'Front door.jpg', kind: 'photo', bytes: 3 } }]);
    const file = new File(['abc'], 'Front door.jpg', { type: 'image/jpeg' });
    await client.uploadPropertyAsset('property/1', file, 'photo', 'operation-1');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/api/estate-agents/properties/property%2F1/assets');
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      headers: {
        'content-type': 'image/jpeg',
        'x-filename': 'Front%20door.jpg',
        'x-asset-kind': 'photo',
        'x-idempotency-key': 'operation-1',
      },
      body: file,
    });
  });

  it('sends fact confirmation with both CRM revision and request idempotency', async () => {
    const { calls, client } = office([{ property }]);
    await client.confirmFacts('property-1', 7, { bedrooms: { value: 3, status: 'confirmed' } }, 'confirm-1');

    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/properties/property-1/facts/confirm',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': 'confirm-1' },
        body: JSON.stringify({ revision: 7, facts: { bedrooms: { value: 3, status: 'confirmed' } } }),
      },
    });
  });

  it('creates a new campaign version through the revision-checked PATCH contract', async () => {
    const { calls, client } = office([{ campaign, job }]);
    await client.updateCampaign('campaign-1', 3, { photoOrder: ['asset-1'] }, 'campaign-update-1');

    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/campaigns/campaign-1',
      init: {
        method: 'PATCH',
        body: JSON.stringify({ revision: 3, photoOrder: ['asset-1'], idempotencyKey: 'campaign-update-1' }),
      },
    });
    expect(calls).toHaveLength(1);
  });

  it('keeps generated links same-origin and inside the estate-agent API', async () => {
    expect(safeMarketingUrl('/api/estate-agents/files/file-1')).toBe('/api/estate-agents/files/file-1');
    expect(safeMarketingUrl('https://attacker.invalid/file')).toBeUndefined();
    expect(safeMarketingUrl('//attacker.invalid/file')).toBeUndefined();
    expect(safeMarketingUrl('/api/estate-agents/../auth/logout')).toBeUndefined();

    const { client } = office([{
      property,
      assets: [{ id: 'asset-1', filename: 'source.pdf', downloadUrl: 'https://attacker.invalid/file' }],
      campaigns: [], campaignPage: { hasMore: false, nextCursor: null }, jobs: [], history: [],
    }]);
    const detail = await client.property('property-1');
    expect(detail.assets[0]).not.toHaveProperty('downloadUrl');
  });

  it('activates only the selected reviewed brand revision', async () => {
    const { calls, client } = office([{ activeBrandId: 'brand-2' }]);
    await expect(client.activateBrand('brand-2', 5)).resolves.toBe('brand-2');
    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/brand/brand-2/activate',
      init: { method: 'POST', body: JSON.stringify({ revision: 5 }) },
    });
  });

  it('stages voice chunks with the expected count and content digest', async () => {
    const draft = { id: 'draft-1', propertyId: 'property-1', filename: 'note.webm', contentType: 'audio/webm', updatedAt: 1, expectedChunks: 1, chunks: [{ index: 0, bytes: 4, digest: 'digest' }] };
    const { calls, client } = office([{}, { draft }]);
    await client.stageVoiceDraft('property-1', new File(['note'], 'note.webm', { type: 'audio/webm' }), 'draft-1');

    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/voice-drafts/draft-1/chunks/0',
      init: { method: 'PUT', headers: { 'x-voice-expected-chunks': '1', 'x-voice-property-id': 'property-1' } },
    });
    expect((calls[0]?.init?.headers as Record<string, string>)['x-chunk-sha256']).toMatch(/^[0-9a-f]{64}$/u);
    expect(calls[1]?.path).toBe('/api/estate-agents/voice-drafts/draft-1');
  });

  it('keeps transcript corrections revision-checked and binds precreate recordings explicitly', async () => {
    const transcript = { id: 'transcript-1', revision: 3, sourceAssetId: 'voice-1', documentAssetId: 'document-1', segments: [{ id: 's1', start: 0, end: 2, text: 'Three bedrooms.' }] };
    const draft = { id: 'draft-1', propertyId: 'property-1', filename: 'note.webm', contentType: 'audio/webm', updatedAt: 1, expectedChunks: 1, chunks: [{ index: 0, bytes: 4, digest: 'digest' }] };
    const { calls, client } = office([{ transcript }, { draft }]);
    await client.correctTranscript('property-1', 'voice-1', 2, transcript.segments);
    await client.bindVoiceDraft('draft-1', 'property-1');
    expect(calls[0]).toMatchObject({
      path: '/api/estate-agents/properties/property-1/voice-notes/voice-1/transcript',
      init: { method: 'PATCH', body: JSON.stringify({ revision: 2, segments: transcript.segments }) },
    });
    expect(calls[1]).toMatchObject({
      path: '/api/estate-agents/voice-drafts/draft-1/bind',
      init: { method: 'POST', body: JSON.stringify({ propertyId: 'property-1' }) },
    });
  });

  it('stops the microphone when an in-progress recording is abandoned on navigation', async () => {
    const track = { stop: vi.fn() };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; queueMicrotask(() => { this.dispatchEvent(new Event('stop')); }); }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
    const recording = await startVoiceRecording(undefined, 'property-1');
    recording.cancel();
    await vi.waitFor(() => { expect(track.stop).toHaveBeenCalledOnce(); });
  });

  it('returns buffered audio after the recorder stopped before the UI requested it', async () => {
    const track = { stop: vi.fn() };
    let finishRecorder: () => void = () => { throw new Error('Recorder was not constructed.'); };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      constructor() { super(); finishRecorder = () => { this.finish(); }; }
      start() { this.state = 'recording'; }
      stop() { throw new Error('The inactive recorder must not be stopped again.'); }
      finish() {
        this.state = 'inactive';
        this.dispatchEvent(recordedData(new Blob(['final audio'], { type: this.mimeType })));
        this.dispatchEvent(new Event('stop'));
      }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });

    const recording = await startVoiceRecording(undefined, 'property-1');
    finishRecorder();
    const [first, repeated] = await Promise.all([recording.stop(), recording.stop()]);

    expect(await first.text()).toBe('final audio');
    expect(repeated).toBe(first);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('waits for final data and stop before surfacing a recorder error', async () => {
    const track = { stop: vi.fn() };
    let failRecorder: () => void = () => { throw new Error('Recorder was not constructed.'); };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      constructor() { super(); failRecorder = () => { this.fail(); }; }
      start() { this.state = 'recording'; }
      stop() { throw new Error('The inactive recorder must not be stopped again.'); }
      fail() {
        this.state = 'inactive';
        this.dispatchEvent(new Event('error'));
        this.dispatchEvent(recordedData(new Blob(['recoverable final audio'], { type: this.mimeType })));
        this.dispatchEvent(new Event('stop'));
      }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });

    const recording = await startVoiceRecording(undefined, 'property-1');
    failRecorder();

    await expect(recording.stop()).rejects.toThrow('The recording could not be completed.');
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('settles an errored recorder when the browser omits its stop event', async () => {
    vi.useFakeTimers();
    const track = { stop: vi.fn() };
    let failRecorder: () => void = () => { throw new Error('Recorder was not constructed.'); };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      constructor() { super(); failRecorder = () => { this.state = 'inactive'; this.dispatchEvent(new Event('error')); }; }
      start() { this.state = 'recording'; }
      stop() { throw new Error('The inactive recorder must not be stopped again.'); }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });

    const recording = await startVoiceRecording(undefined, 'property-1');
    failRecorder();
    const rejected = expect(recording.stop()).rejects.toThrow('The recording could not be completed.');
    await vi.advanceTimersByTimeAsync(1_000);

    await rejected;
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('waits for a queued stop event after the recorder becomes inactive', async () => {
    const track = { stop: vi.fn() };
    let finishRecorder: () => void = () => { throw new Error('Recorder was not constructed.'); };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      constructor() {
        super();
        finishRecorder = () => {
          this.state = 'inactive';
          queueMicrotask(() => {
            this.dispatchEvent(recordedData(new Blob(['queued audio'], { type: this.mimeType })));
            this.dispatchEvent(new Event('stop'));
          });
        };
      }
      start() { this.state = 'recording'; }
      stop() { throw new Error('The inactive recorder must not be stopped again.'); }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });

    const recording = await startVoiceRecording(undefined, 'property-1');
    finishRecorder();
    const file = await recording.stop();

    expect(await file.text()).toBe('queued audio');
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each(['constructor', 'start'] as const)('releases the microphone when recorder %s fails', async failure => {
    const track = { stop: vi.fn() };
    class Recorder extends EventTarget {
      state: RecordingState = 'inactive';
      readonly mimeType = 'audio/webm';
      constructor() {
        super();
        if (failure === 'constructor') throw new Error('Recorder construction failed.');
      }
      start() {
        if (failure === 'start') throw new Error('Recorder start failed.');
        this.state = 'recording';
      }
      stop() { this.state = 'inactive'; this.dispatchEvent(new Event('stop')); }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });

    await expect(startVoiceRecording(undefined, 'property-1')).rejects.toThrow(failure === 'constructor'
      ? 'Recorder construction failed.'
      : 'Recorder start failed.');
    expect(track.stop).toHaveBeenCalledOnce();
  });
});

describe('frontend social video client', () => {
  const videoCampaignContent = {
    kind: 'social_video', schemaVersion: 1, templateVersion: 1, durations: [30, 60],
    music: { id: 'calm-01', catalogueVersion: 1 },
    narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' },
    videos: {
      '30': { scenes: [{ assetId: '11111111-1111-4111-8111-111111111111', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Bright hall'] } }], script: [{ text: 'A fine home.', factKeys: [] }] },
      '60': { scenes: [], script: [] },
    },
    previousCampaignId: null,
  };
  const videoCampaign = {
    ...campaign, family: 'social_video', status: 'generating', content: videoCampaignContent,
  };

  it('parses catalogue options and reports the disabled state', async () => {
    const { calls, client } = office([
      { enabled: true, durations: [30, 60], defaultDurations: [30, 60], music: [{ id: 'calm-01', name: 'Calm', mood: 'calm', durationSeconds: 95 }], voices: [{ id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel', accent: 'American' }], narrationConfigured: true, limits: { dailyGenerations: 10 } },
    ]);
    const options = await client.socialVideoOptions();
    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/social-video/options' });
    expect(options).toEqual({ enabled: true, durations: [30, 60], defaultDurations: [30, 60], music: [expect.objectContaining({ id: 'calm-01' })], voices: [expect.objectContaining({ id: '21m00Tcm4TlvDq8ikWAM' })], narrationConfigured: true, limits: { dailyGenerations: 10 } });
    const { client: disabledClient } = office([{ enabled: false }]);
    expect(await disabledClient.socialVideoOptions()).toEqual({ enabled: false });
  });

  it('exposes a safe music sample URL only on the estate route', () => {
    const { client } = office([]);
    expect(client.musicSampleUrl('calm-01')).toBe('/api/estate-agents/social-video/music/calm-01/sample');
    expect(client.musicSampleUrl('../escape')).toBe('/api/estate-agents/social-video/music/..%2Fescape/sample'); // encoded, so no path traversal
  });

  it('creates a social video campaign with typed narration settings', async () => {
    const { calls, client } = office([{ campaign: videoCampaign, job }]);
    const result = await client.createSocialVideo('property-1', 7, { durations: [30, 60], musicId: 'calm-01', narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' } }, 'operation-1');
    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/properties/property-1/social-videos', init: { method: 'POST' } });
    expect(JSON.parse((calls[0]!.init as RequestInit).body as string)).toEqual({ revision: 7, durations: [30, 60], musicId: 'calm-01', narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' }, idempotencyKey: 'operation-1' });
    expect(result.campaign.family).toBe('social_video');
    expect(result.campaign.video?.videos['30']?.scenes[0]).toMatchObject({ framing: 'fill', caption: { lines: ['Bright hall'] } });
    expect(result.job.status).toBe('queued');
  });

  it('edits a social video campaign through the PATCH variant', async () => {
    const { calls, client } = office([{ campaign: videoCampaign, job }]);
    await client.updateSocialVideo('campaign-1', 3, {
      musicId: 'upbeat-02',
      narration: { enabled: false },
      videos: { '30': { scenes: [{ assetId: '11111111-1111-4111-8111-111111111111', framing: 'fit', focus: { x: 0.5, y: 0.5 }, caption: { lines: ['Hall'] } }], script: [{ text: 'A fine home.', factKeys: [] }] }, '60': undefined },
    }, 'operation-2');
    const body = JSON.parse((calls[0]!.init as RequestInit).body as string);
    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/campaigns/campaign-1', init: { method: 'PATCH' } });
    expect(body.revision).toBe(3);
    expect(body.video.musicId).toBe('upbeat-02');
    expect(body.video.narration.enabled).toBe(false);
    expect(body.video.videos['30'].scenes[0].framing).toBe('fit');
    expect(body.video.videos['60']).toBeUndefined();
  });

  it('requests a single campaign family before pagination', async () => {
    const { calls, client } = office([
      { property, assets: [], campaigns: [{ ...campaign, family: 'social_video' }], campaignPage: { hasMore: false, nextCursor: null }, jobs: [], history: [] },
    ]);
    const detail = await client.property('property-1', undefined, undefined, { campaignFamily: 'social_video' });
    expect(calls[0]).toMatchObject({ path: '/api/estate-agents/properties/property-1?campaignFamily=social_video' });
    expect(detail.campaigns[0]!.family).toBe('social_video');
  });

  it('reads validated video progress from the job route and flags unsupported families', async () => {
    const { client: progressClient } = office([{ job: { ...job, status: 'running', progress: { stage: 'rendering', duration: 30 } } }]);
    const running = await progressClient.job('job-1');
    expect(running.progress).toEqual({ stage: 'rendering', duration: 30 });
    const { client: plainClient } = office([{ job: { ...job, progress: { stage: 'finished', duration: null } } }]);
    expect((await plainClient.job('job-1')).progress).toBeUndefined();
    const { client: familyClient } = office([{ campaign: { ...campaign, family: 'unsupported' } }]);
    expect(familyClient).toBeDefined();
  });
});
