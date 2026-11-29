import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleLiveVoiceBridgeRequest, liveVoiceBridgeTimeout } from '../runtime/live-voice-bridge.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind');
  return address.port;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close(error => { if (error) reject(error); else resolve(); });
  });
}

afterEach(() => { vi.restoreAllMocks(); });

describe('temporary live voice internal bridge', () => {
  it('allows a full turn transport window while keeping setup and control bounded', () => {
    expect(liveVoiceBridgeTimeout('/__office/live-voice/turn')).toBe((12 * 60 + 15) * 1_000);
    expect(liveVoiceBridgeTimeout('/__office/live-voice/start')).toBe(70_000);
    expect(liveVoiceBridgeTimeout('/__office/live-voice/stop')).toBe(120_000);
  });

  it('rejects the reserved namespace before normal prompt receipt admission', () => {
    const source = readFileSync('runtime/bridge.mjs', 'utf8');
    const guard = source.indexOf('reservedVoiceSession.test(request.sessionId)');
    const receiptAdmission = source.search(/receipt\('claim',\s*descriptor\b/u);
    expect(guard).toBeGreaterThan(0);
    expect(receiptAdmission).toBeGreaterThan(guard);
  });

  it('authenticates private durability barriers with the native browser cookie', () => {
    const source = readFileSync('runtime/bridge.mjs', 'utf8');
    expect(source).toMatch(/fetch\(`\$\{target\}\/__office\/stop`,\s*\{[\s\S]*?headers:\s*nativeAuthHeaders\(\)/u);
    expect(source).toMatch(/fetch\(`\$\{target\}\/__office\/flush`,\{method:'POST',headers:nativeAuthHeaders\(\)/u);
  });

  it('forwards only exact bounded JSON POST routes with the private native cookie', async () => {
    const received: Array<{ url?: string; cookie?: string; body: string }> = [];
    const native = createServer((request, response) => {
      (async () => {
        let body = '';
        for await (const chunk of request) body += chunk.toString();
        received.push({ url: request.url, cookie: request.headers.cookie, body });
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'must-not-escape=true' });
        response.end('{"text":"hello"}');
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    });
    const nativePort = await listen(native);
    const target = `http://127.0.0.1:${nativePort}`;
    let cookie: string | undefined = 'native-session=secret';
    let quiescing = false;
    const bridge = createServer((request, response) => {
      handleLiveVoiceBridgeRequest(request, response, { target, cookie, quiescing }).then(handled => {
        if (!handled) { response.writeHead(404); response.end(); }
      }).catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    });
    const bridgePort = await listen(bridge);
    const base = `http://127.0.0.1:${bridgePort}/__office/live-voice`;
    try {
      const turn = await fetch(`${base}/turn`, {
        method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"voiceId":"voice-a"}',
      });
      expect(turn.status).toBe(200);
      expect(turn.headers.get('set-cookie')).toBeNull();
      expect(await turn.json()).toEqual({ text: 'hello' });
      expect(received).toEqual([{ url: '/__office/live-voice/turn', cookie: 'native-session=secret', body: '{"voiceId":"voice-a"}' }]);

      expect((await fetch(`${base}/turn?debug=true`, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(404);
      expect((await fetch(`${base}/unknown`, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(404);
      expect((await fetch(`${base}/turn`)).status).toBe(404);
      expect((await fetch(`${base}/turn`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status).toBe(404);
      expect((await fetch(`${base}/turn`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(64 * 1024 + 1) })).status).toBe(413);
      expect(received).toHaveLength(1);

      cookie = undefined;
      expect((await fetch(`${base}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(503);
      cookie = 'native-session=secret'; quiescing = true;
      expect((await fetch(`${base}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(409);
    } finally {
      await close(bridge);
      await close(native);
    }
  });

  it('contains an upstream transport failure to the voice request', async () => {
    const bridge = createServer((request, response) => {
      handleLiveVoiceBridgeRequest(request, response, {
        target: 'http://127.0.0.1:1', cookie: 'native-session=secret', quiescing: false,
      }).then(handled => {
        if (!handled) { response.writeHead(404); response.end(); }
      }).catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    });
    const bridgePort = await listen(bridge);
    try {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/__office/live-voice/turn`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      expect(response.status).toBe(502);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.text()).toBe('Live voice runtime is unavailable');
    } finally {
      await close(bridge);
    }
  });
});
