import { afterEach, describe, expect, it, vi } from 'vitest';
import { openProviderSocket } from '../apps/gateway/src/live-voice.js';
import { voiceStartup } from '../apps/gateway/src/live-voice-startup.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('live voice startup diagnostics', () => {
  it('reports the approved provider billing code without logging provider text', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      error: { type: 'insufficient_quota', code: 'credit_balance_exhausted', message: 'private provider detail' },
    }, { status: 429 })));
    const open = () => openProviderSocket('https://speech.example/realtime', 'test-key');
    await expect(voiceStartup('provider_upgrade', 'ios', open)).rejects.toThrow('Live voice provider connection failed');
    expect(warning).toHaveBeenCalledExactlyOnceWith('live_voice_start_status', {
      phase: 'provider_upgrade', client: 'ios', code: 'credit_balance_exhausted', status: 429,
    });
  });

  it('reports a bounded status for an unrecognised upstream code', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      error: { code: 'unexpected_private_code' },
    }, { status: 502 })));
    const open = () => openProviderSocket('https://speech.example/realtime', 'test-key');
    await expect(voiceStartup('provider_upgrade', 'ios', open)).rejects.toThrow('Live voice provider connection failed');
    expect(warning).toHaveBeenCalledExactlyOnceWith('live_voice_start_status', {
      phase: 'provider_upgrade', client: 'ios', code: 'http_502', status: 502,
    });
  });
});
