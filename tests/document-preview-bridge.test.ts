import { createServer, request as httpRequest, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { handleDocumentPreviewBridgeRequest } from '../runtime/document-preview-bridge.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind a port');
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
}

describe('document preview HTTP bridge', () => {
  it('forwards only the internal preview contract after readiness and stop guards', async () => {
    const received: Array<{ method?: string; url?: string; cookie?: string; body: string }> = [];
    const native = createServer((request, response) => {
      void (async () => {
        let body = '';
        for await (const chunk of request) body += chunk.toString();
        received.push({ method: request.method, url: request.url, cookie: request.headers.cookie, body });
        response.writeHead(request.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: request.method === 'POST' ? 'preparing' : 'ready' }));
      })().catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
    });
    const nativePort = await listen(native);
    const target = `http://127.0.0.1:${nativePort}`;
    let cookie: string | undefined = 'native-session=secret';
    let quiescing = false;
    const proxy = {
      web(request: Parameters<typeof handleDocumentPreviewBridgeRequest>[0], response: Parameters<typeof handleDocumentPreviewBridgeRequest>[1]) {
        const upstream = httpRequest(`${target}${request.url}`, {
          method: request.method, headers: request.headers,
        }, upstreamResponse => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        });
        upstream.on('error', error => response.destroy(error));
        request.pipe(upstream);
      },
    };
    const bridge = createServer((request, response) => {
      const handled = handleDocumentPreviewBridgeRequest(request, response, {
        target, cookie, quiescing, proxy,
        prepare: prepared => { prepared.headers.cookie = cookie; prepared.headers.host = `127.0.0.1:${nativePort}`; },
      });
      if (!handled) { response.writeHead(404); response.end(); }
    });
    const bridgePort = await listen(bridge);
    const base = `http://127.0.0.1:${bridgePort}/__office/document-previews`;
    const previewId = 'a'.repeat(43);
    try {
      const submitted = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"fixture":true}' });
      expect(submitted.status).toBe(202);
      expect(await submitted.json()).toEqual({ status: 'preparing' });
      const status = await fetch(`${base}/${previewId}`);
      expect(status.status).toBe(200);
      expect(received).toEqual([
        { method: 'POST', url: '/__office/document-previews', cookie: 'native-session=secret', body: '{"fixture":true}' },
        { method: 'GET', url: `/__office/document-previews/${previewId}`, cookie: 'native-session=secret', body: '' },
      ]);

      expect((await fetch(base)).status).toBe(404);
      expect((await fetch(`${base}/${previewId}`, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(404);
      expect((await fetch(`${base}/${previewId}?token=not-allowed`)).status).toBe(404);
      expect((await fetch(`${base}/${previewId}/pages/101`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${bridgePort}/__office/stop`)).status).toBe(404);
      expect(received).toHaveLength(2);

      cookie = undefined;
      expect((await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' } })).status).toBe(503);
      cookie = 'native-session=secret'; quiescing = true;
      expect((await fetch(`${base}/${previewId}`)).status).toBe(409);
      expect(received).toHaveLength(2);
    } finally {
      await close(bridge);
      await close(native);
    }
  });
});
