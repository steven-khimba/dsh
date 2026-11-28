import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { nativeFiles } from '../apps/gateway/src/native-files.js';
import { issueNativeSession, readNativePrincipal } from '../apps/gateway/src/native-sessions.js';
import { sha256Hex } from '../apps/gateway/src/security.js';
import type { AppBindings, Env, NativePrincipal } from '../apps/gateway/src/types.js';
import { environment } from './helpers.js';

function crc32(bytes: Uint8Array): number {
  let value = 0xFFFFFFFF;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = value >>> 1 ^ (value & 1 ? 0xEDB88320 : 0);
  }
  return (value ^ 0xFFFFFFFF) >>> 0;
}

function minimalUsdz(filename = 'model.usda'): { bytes: Uint8Array; centralOffset: number } {
  const name = new TextEncoder().encode(filename);
  const data = new TextEncoder().encode('#usda 1.0\n(\n    defaultPrim = "Room"\n)\ndef Xform "Room" {}\n');
  const extraLength = 64 - 30 - name.length;
  const dataOffset = 30 + name.length + extraLength;
  const centralOffset = dataOffset + data.length;
  const centralSize = 46 + name.length;
  const bytes = new Uint8Array(centralOffset + centralSize + 22);
  const view = new DataView(bytes.buffer);
  const checksum = crc32(data);
  view.setUint32(0, 0x04034B50, true);
  view.setUint16(4, 10, true);
  view.setUint32(14, checksum, true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, data.length, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, extraLength, true);
  bytes.set(name, 30);
  view.setUint16(30 + name.length, 0x1986, true);
  view.setUint16(32 + name.length, extraLength - 4, true);
  bytes.set(data, dataOffset);
  view.setUint32(centralOffset, 0x02014B50, true);
  view.setUint16(centralOffset + 4, 20, true);
  view.setUint16(centralOffset + 6, 10, true);
  view.setUint32(centralOffset + 16, checksum, true);
  view.setUint32(centralOffset + 20, data.length, true);
  view.setUint32(centralOffset + 24, data.length, true);
  view.setUint16(centralOffset + 28, name.length, true);
  bytes.set(name, centralOffset + 46);
  const end = centralOffset + centralSize;
  view.setUint32(end, 0x06054B50, true);
  view.setUint16(end + 8, 1, true);
  view.setUint16(end + 10, 1, true);
  view.setUint32(end + 12, centralSize, true);
  view.setUint32(end + 16, centralOffset, true);
  return { bytes, centralOffset };
}

function testApp(principal: NativePrincipal) {
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    c.set('nativePrincipal', principal);
    await next();
  });
  app.route('/api/mobile/v1/files', nativeFiles);
  return app;
}

async function setup() {
  const state = await environment();
  state.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const pair = await issueNativeSession(state.env, 'alice');
  const principal = await readNativePrincipal(state.env, pair.accessToken);
  if (!principal) throw new Error('Native test principal is unavailable');
  const workspace = await privateWorkspace(state.env, principal);
  return { ...state, principal, workspaceId: workspace.id };
}

function upload(
  env: Env,
  principal: NativePrincipal,
  workspaceId: string,
  bytes: Uint8Array,
  digest: string,
  headers: Record<string, string> = {},
) {
  return testApp(principal).fetch(new Request('https://office.example.com/api/mobile/v1/files/roomplan', {
    method: 'POST',
    headers: {
      'content-type': 'model/vnd.usdz+zip',
      'x-filename': encodeURIComponent('RoomPlan-11111111-1111-4111-8111-111111111111.usdz'),
      'x-file-bytes': String(bytes.length),
      'x-file-digest': digest,
      'x-office-workspace': workspaceId,
      ...headers,
    },
    body: bytes,
  }), env);
}

describe('native RoomPlan evidence upload', () => {
  it('stores an exact reviewed USDZ as an idempotent private source file', async () => {
    const { env, stub, principal, workspaceId } = await setup();
    const { bytes } = minimalUsdz();
    const exactDigest = await sha256Hex(bytes);
    const receipt = {
      id: '11111111-1111-4111-8111-111111111111',
      filename: 'RoomPlan-11111111-1111-4111-8111-111111111111.usdz',
      contentType: 'model/vnd.usdz+zip', bytes: bytes.length, digest: exactDigest,
      kind: 'source', version: 7, createdAt: 1_800_000,
    } as const;
    (stub as any).putArtifact = vi.fn(async () => receipt);
    (stub as any).nativeFileMetadata = vi.fn(async () => receipt);

    const first = await upload(env, principal, workspaceId, bytes, exactDigest);
    const retry = await upload(env, principal, workspaceId, bytes, exactDigest);

    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(await first.json()).toEqual({ file: receipt });
    expect(await retry.json()).toEqual({ file: receipt });
    expect((stub as any).putArtifact).toHaveBeenNthCalledWith(
      1, receipt.filename, bytes, receipt.contentType, 'source',
    );
    expect((stub as any).putArtifact).toHaveBeenNthCalledWith(
      2, receipt.filename, bytes, receipt.contentType, 'source',
    );
  });

  it('rejects unsupported types and integrity mismatches before owner persistence', async () => {
    const { env, stub, principal, workspaceId } = await setup();
    (stub as any).putArtifact = vi.fn();
    const { bytes } = minimalUsdz();
    const exactDigest = await sha256Hex(bytes);

    const wrongType = await upload(
      env, principal, workspaceId, bytes, exactDigest, { 'content-type': 'application/octet-stream' },
    );
    const wrongBytes = await upload(
      env, principal, workspaceId, bytes, exactDigest, { 'x-file-bytes': String(bytes.length + 1) },
    );
    const wrongDigest = await upload(env, principal, workspaceId, bytes, 'a'.repeat(64));
    const wrongWorkspace = await upload(
      env, principal, workspaceId, bytes, exactDigest, { 'x-office-workspace': 'replaced-workspace' },
    );
    const notZip = new TextEncoder().encode('not a USDZ archive');
    const wrongSignature = await upload(
      env, principal, workspaceId, notZip, await sha256Hex(notZip),
    );

    expect(wrongType.status).toBe(415);
    expect(wrongBytes.status).toBe(409);
    expect(wrongDigest.status).toBe(409);
    expect(wrongWorkspace.status).toBe(409);
    expect(await wrongWorkspace.json()).toMatchObject({ code: 'workspace_changed' });
    expect(wrongSignature.status).toBe(422);
    expect((stub as any).putArtifact).not.toHaveBeenCalled();
  });

  it('rejects malformed, compressed, and misaligned ZIP containers as RoomPlan evidence', async () => {
    const { env, stub, principal, workspaceId } = await setup();
    (stub as any).putArtifact = vi.fn();
    const fakeZip = new Uint8Array([0x50, 0x4B, 0x03, 0x04, ...new TextEncoder().encode('not an archive')]);
    const compressed = minimalUsdz();
    new DataView(compressed.bytes.buffer).setUint16(8, 8, true);
    new DataView(compressed.bytes.buffer).setUint16(compressed.centralOffset + 10, 8, true);
    const misaligned = minimalUsdz();
    new DataView(misaligned.bytes.buffer).setUint16(28, 23, true);

    for (const bytes of [fakeZip, compressed.bytes, misaligned.bytes, minimalUsdz('usda').bytes]) {
      const response = await upload(env, principal, workspaceId, bytes, await sha256Hex(bytes));
      expect(response.status).toBe(422);
    }
    expect((stub as any).putArtifact).not.toHaveBeenCalled();
  });

  it('rejects a streamed body over the RoomPlan cap without owner persistence', async () => {
    const { env, stub, principal, workspaceId } = await setup();
    (stub as any).putArtifact = vi.fn();
    const maximum = 20 * 1024 * 1024;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(maximum));
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const request = new Request('https://office.example.com/api/mobile/v1/files/roomplan', {
      method: 'POST', duplex: 'half', body,
      headers: {
        'content-type': 'model/vnd.usdz+zip', 'x-filename': encodeURIComponent('RoomPlan-test.usdz'),
        'x-file-bytes': String(maximum), 'x-file-digest': 'a'.repeat(64), 'x-office-workspace': workspaceId,
      },
    } as RequestInit & { duplex: 'half' });

    const response = await testApp(principal).fetch(request, env);

    expect(response.status).toBe(413);
    expect((stub as any).putArtifact).not.toHaveBeenCalled();
  });
});
