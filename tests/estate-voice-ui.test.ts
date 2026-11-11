import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is a browser-native module.
import { bindEstateVoice, checkpointEstateVoiceDraft, voiceChunkCount } from '../apps/gateway/public/estate-voice.js';

class Control extends EventTarget {
  hidden = false;
  disabled = false;
  textContent = '';
  value = '';
  src = '';
  files: File[] = [];
  dataset: Record<string, string> = {};

  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
}

function mount() {
  const controls = new Map<string, Control>();
  const nodes = new Map<string, Control>();
  for (const name of ['record', 'pause', 'resume', 'stop', 'load', 'recover', 'attach', 'discard']) {
    const button = new Control();
    button.dataset.voiceAction = name;
    controls.set(name, button);
  }
  return {
    controls,
    nodes,
    root: {
      querySelector(selector: string) {
        const name = selector.slice('[data-voice-'.length, -1);
        const node = new Control();
        nodes.set(name, node);
        return node;
      },
      querySelectorAll: () => [...controls.values()],
    },
  };
}

describe('private estate recording intake', () => {
  it('rejects incomplete and duplicate chunk sequences before publication', () => {
    expect(voiceChunkCount([{ index: 2 }, { index: 0 }, { index: 1 }])).toBe(3);
    expect(() => voiceChunkCount([{ index: 0 }, { index: 2 }])).toThrow(/parts are missing/);
    expect(() => voiceChunkCount([{ index: 0 }, { index: 0 }])).toThrow(/parts are missing/);
  });

  it('uploads private chunks and uses the same operation identity after a lost attach response', async () => {
    const { controls, nodes, root } = mount();
    const operations: { draftId: string; chunkCount: number; idempotencyKey: string }[] = [];
    const request = vi.fn(async (path: string, options?: { method?: string; body?: string }) => {
      if (options?.method === 'PUT') return { ok: true };
      if (options?.method === 'POST') {
        const operation = JSON.parse(options.body ?? '{}');
        operations.push(operation);
        if (operations.length === 1) throw new Error('Connection lost');
        return { job: { status: 'queued' } };
      }
      if (path.startsWith('/voice-drafts?')) return { drafts: [] };
      return { notes: [] };
    });
    const cleanup = bindEstateVoice(root, { request, propertyId: 'property', organisationId: 'agency', userId: 'user' });
    try {
      await vi.waitFor(() => expect(nodes.get('file')?.disabled).toBe(false));
      const file = nodes.get('file')!;
      file.files = [new File([new Uint8Array(1024 * 1024 + 2)], 'Walkthrough.m4a')];
      file.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(controls.get('attach')?.disabled).toBe(false));
      expect(operations).toHaveLength(0);

      controls.get('attach')?.dispatchEvent(new Event('click'));
      await vi.waitFor(() => {
        expect(nodes.get('error')?.textContent).toBe('Connection lost');
        expect(controls.get('attach')?.disabled).toBe(false);
      });
      controls.get('attach')?.dispatchEvent(new Event('click'));
      await vi.waitFor(() => expect(nodes.get('status')?.textContent).toMatch(/Transcription is queued/));
      expect(operations[0]).toEqual(operations[1]);
      expect(operations[0]?.chunkCount).toBe(2);
      const chunks = request.mock.calls.filter(([, options]) => options?.method === 'PUT');
      expect(chunks.map(([path]) => path)).toEqual([
        `/voice-drafts/${operations[0]?.draftId}/chunks/0`,
        `/voice-drafts/${operations[0]?.draftId}/chunks/1`,
      ]);
    } finally {
      cleanup();
    }
  });

  it('keeps the recorder usable when sign-out checkpoints but does not navigate', async () => {
    const { controls, nodes, root } = mount();
    const request = vi.fn(async (_path: string, options?: { method?: string }) => options?.method === 'PUT'
      ? { ok: true }
      : { notes: [], drafts: [] });
    const cleanup = bindEstateVoice(root, { request, propertyId: 'property', organisationId: 'agency', userId: 'user' });
    try {
      await vi.waitFor(() => expect(nodes.get('file')?.disabled).toBe(false));
      await checkpointEstateVoiceDraft(root);
      const file = nodes.get('file')!;
      file.files = [new File([new Uint8Array(32)], 'Walkthrough.m4a')];
      file.dispatchEvent(new Event('change'));
      await vi.waitFor(() => {
        expect(controls.get('attach')?.disabled).toBe(false);
        expect(request.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true);
      });
    } finally { cleanup(); }
  });

  it('releases the microphone and never sends a final chunk to another property after navigation', async () => {
    const { controls, root } = mount();
    const microphone = Object.assign(new EventTarget(), { stop: vi.fn() });
    const request = vi.fn(async (_path: string, _options?: { method?: string }) => ({ notes: [], drafts: [] }));
    let context = { version: 1, propertyId: 'property' };
    class Recorder extends EventTarget {
      state = 'inactive';
      mimeType = 'audio/mp4';
      static isTypeSupported() { return true; }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['audio']) }));
          this.dispatchEvent(new Event('stop'));
        });
      }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.stubGlobal('navigator', { mediaDevices: {
      getUserMedia: async () => ({ getTracks: () => [microphone], getAudioTracks: () => [microphone] }),
    } });
    const cleanup = bindEstateVoice(root, {
      request, propertyId: 'property', organisationId: 'agency', userId: 'user', getContext: () => context,
    });
    try {
      await vi.waitFor(() => expect(controls.get('record')?.disabled).toBe(false));
      controls.get('record')?.dispatchEvent(new Event('click'));
      await vi.waitFor(() => expect(controls.get('stop')?.hidden).toBe(false));
      context = { version: 2, propertyId: 'other' };
      cleanup();
      expect(microphone.stop).toHaveBeenCalled();
      await Promise.resolve();
      expect(request.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
    } finally { cleanup(); }
  });
});
