import { vi } from 'vitest';
import { LiveVoiceConnection, type LiveVoiceRuntime } from '../apps/gateway/src/live-voice.js';

export const liveVoiceTestEnv = { LIVE_VOICE_OPENAI_API_KEY: 'server-secret', LIVE_VOICE_ORGANISATIONS: 'org-a, org-b' };

export const baseConnection = (overrides: Record<string, unknown> = {}) => {
  const provider = { send: vi.fn(), close: vi.fn() };
  const browser = { send: vi.fn(), close: vi.fn() };
  const runtime = {
    start: vi.fn<LiveVoiceRuntime['start']>(),
    turn: vi.fn<LiveVoiceRuntime['turn']>(async () => ({ text: 'Workspace answer' })),
    end: vi.fn<LiveVoiceRuntime['end']>(async () => ({ draining: false })),
    stop: vi.fn<LiveVoiceRuntime['stop']>(async () => undefined),
  };
  const connection = Object.create(LiveVoiceConnection.prototype) as any;
  Object.assign(connection, {
    voiceId: 'voice-test', state: 'active', generation: 1, gracefulEnding: false,
    browserOpen: true, browser, provider, playbackSegments: [], bufferedAudio: false,
    committedAudioBytes: 0, committedTurns: 0, commitAttempts: 0,
    pendingCommits: [], commitItems: new Set(), ignoredProviderErrors: new Set(),
    activeTurn: undefined, queuedTurns: [], detachedToolWork: new Map(),
    contextItems: [], contextTurns: [], startedAt: Date.now(), openedAt: Date.now(),
    options: { env: liveVoiceTestEnv, runtime, authorised: async () => true, onClosed: vi.fn() },
    ...overrides,
  });
  return { connection, provider, browser, runtime };
};

export const activeTurn = (overrides: Record<string, unknown> = {}) => {
  let resolve!: () => void;
  return {
    id: 'commit-one', startedAt: Date.now(), index: 1, itemId: 'user-one', acceptedAt: Date.now(),
    settled: new Promise<void>(done => { resolve = done; }), settle: () => resolve(),
    responseCommandId: undefined as string | undefined,
    responseId: undefined as string | undefined,
    responseTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    audioBytes: 0, interrupted: undefined as boolean | undefined, items: ['user-one'], ...overrides,
  };
};
