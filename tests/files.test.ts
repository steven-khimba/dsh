import { it, expect, vi, afterEach, beforeEach } from 'vitest';
import { appendFile, mkdir, mkdtemp, open, readFile, rm, realpath, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type * as FilesModule from '../packages/hosted-office/src/files.js';
let files: typeof FilesModule;
beforeEach(async () => { vi.resetModules(); files = await import('../packages/hosted-office/src/files.js'); });
const dirs: string[]=[];
afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
it.each(['../escape','/escape','a/../../escape','a\\escape','a/./escape'])('refuses saved file traversal %s',filename=>{expect(()=>files.fileTarget({filename,kind:'generated'})).toThrow();});
it('checkpoints and restores private visualization cards outside the user workspace', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-viz-workspace-')));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-viz-home-')));
  dirs.push(workspace, home);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', workspace);
  vi.stubEnv('DSH_HOME', home);
  const cardPath = join(home, 'visualize', 'sessions', 'session-1', 'summary.html');
  const imagePath = join(home, 'visualize', 'sessions', 'session-1', 'images', `${'a'.repeat(64)}.png`);
  await mkdir(join(cardPath, '..'), { recursive: true });
  await mkdir(join(imagePath, '..'), { recursive: true });
  await writeFile(cardPath, '<main>Private chart</main>');
  await writeFile(imagePath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const records = new Map<string, { id: string; filename: string; bytes: number; kind: string; digest: string; contentType: string; version: number; body: Uint8Array }>();
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const headers = new Headers(init.headers);
      const filename = decodeURIComponent(headers.get('x-filename')!);
      const body = new Uint8Array(await new Response(init.body).arrayBuffer());
      const record = { id: crypto.randomUUID(), filename, bytes: body.byteLength, kind: headers.get('x-file-kind')!,
        digest: createHash('sha256').update(body).digest('hex'), contentType: headers.get('content-type')!, version: records.size + 1, body };
      records.set(record.id, record);
      return Response.json(record);
    }
    if (url.pathname === '/files') return Response.json([...records.values()].map(({ body: _body, ...record }) => record));
    return new Response(records.get(url.pathname.slice('/files/'.length))?.body);
  }));

  await files.syncFiles();

  expect([...records.values()].map(record => [record.filename, record.kind]).sort()).toEqual([
    [`__visualizations__/sessions/session-1/images/${'a'.repeat(64)}.png`, 'visualization'],
    ['__visualizations__/sessions/session-1/summary.html', 'visualization'],
  ]);
  await rm(join(home, 'visualize'), { recursive: true, force: true });
  vi.resetModules();
  files = await import('../packages/hosted-office/src/files.js');
  await files.hydrateFiles();
  expect(await readFile(cardPath, 'utf8')).toBe('<main>Private chart</main>');
  expect(new Uint8Array(await readFile(imagePath))).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
});
it('restores the newest physical file only, even when older versions were source downloads',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'dsh-files-')));dirs.push(dir);vi.stubEnv('OFFICE_WORKSPACE_ROOT',dir);
  const data='new generated version';const digest=createHash('sha256').update(data).digest('hex');
  const fetch=vi.fn(async(url:URL)=>url.pathname==='/files'?Response.json([{id:'new',filename:'versions-test.docx',kind:'generated',bytes:Buffer.byteLength(data),digest},{id:'old',filename:'versions-test.docx',kind:'source',bytes:3,digest:'old'}]):new Response(data));vi.stubGlobal('fetch',fetch);
  await files.hydrateFiles();expect(await readFile(join(dir,'versions-test.docx'),'utf8')).toBe(data);expect(fetch).toHaveBeenCalledTimes(2);
});
it('persists ordinary dotfiles while excluding repository internals', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-hidden-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  await mkdir(join(dir, '.config'), { recursive: true });
  await mkdir(join(dir, '.git'), { recursive: true });
  await writeFile(join(dir, '.gitignore'), 'output/\n');
  await writeFile(join(dir, '.config', 'tool.json'), '{}');
  await writeFile(join(dir, '.git', 'index'), 'runtime metadata');
  const saved: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    const filename = decodeURIComponent(new Headers(init?.headers).get('x-filename')!);
    const chunks: Buffer[] = [];
    for await (const chunk of init?.body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    saved.push(filename);
    return Response.json({ id: crypto.randomUUID(), filename, kind: 'generated', bytes: data.length,
      digest: createHash('sha256').update(data).digest('hex'), contentType: new Headers(init?.headers).get('content-type'), version: saved.length });
  }));

  await files.syncFiles();

  expect(saved.sort()).toEqual(['.config/tool.json', '.gitignore']);
});
it('rescans when a completed write requests a sync during an active scan',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'dsh-files-rescan-')));dirs.push(dir);vi.stubEnv('OFFICE_WORKSPACE_ROOT',dir);
  const suffix=dir.split('/').at(-1)!;
  const names=[`${suffix}-one.txt`,`${suffix}-two.txt`];
  await Promise.all(names.map(name=>writeFile(join(dir,name),'old')));
  let firstName='';let secondStarted!:()=>void;const atSecond=new Promise<void>(resolve=>{secondStarted=resolve;});
  let releaseSecond!:()=>void;const secondGate=new Promise<void>(resolve=>{releaseSecond=resolve;});
  const uploads=new Map<string,string[]>();let uploadCount=0;
  const fetch=vi.fn(async(_url:URL,init?:RequestInit)=>{
    const filename=decodeURIComponent(new Headers(init?.headers).get('x-filename')!);
    uploadCount+=1;
    if(uploadCount===1)firstName=filename;
    if(uploadCount===2){secondStarted();await secondGate;}
    const chunks:Buffer[]=[];
    for await(const chunk of init!.body as unknown as AsyncIterable<Uint8Array>)chunks.push(Buffer.from(chunk));
    const text=Buffer.concat(chunks).toString();
    uploads.set(filename,[...(uploads.get(filename)??[]),text]);
    const digest=createHash('sha256').update(text).digest('hex');
    return Response.json({id:crypto.randomUUID(),filename,kind:'generated',bytes:Buffer.byteLength(text),digest,
      contentType:new Headers(init?.headers).get('content-type'),version:uploadCount});
  });
  vi.stubGlobal('fetch',fetch);

  const initial=files.syncFiles();
  await atSecond;
  await writeFile(join(dir,firstName),'new');
  const completedWriteSync=files.syncFiles();
  releaseSecond();
  await Promise.all([initial,completedWriteSync]);

  expect(uploads.get(firstName)).toEqual(['old','new']);
});
it('checkpoints an ordinary file again after its content changes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-changed-')));
  dirs.push(root);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', root);
  const path = join(root, 'report.txt');
  await writeFile(path, 'first version');
  const uploads: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
    uploads.push(new TextDecoder().decode(bytes));
    return Response.json({
      id: crypto.randomUUID(), filename: 'report.txt', kind: 'generated', bytes: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', version: uploads.length,
    });
  }));

  await files.syncFiles();
  await writeFile(path, 'second version');
  await files.syncFiles();

  expect(uploads).toEqual(['first version', 'second version']);
});
it('aborts a deadline-bound checkpoint and permits an exact retry', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-deadline-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  await writeFile(join(dir, 'late.txt'), 'late output');
  let started!: () => void;
  const uploadStarted = new Promise<void>(resolve => { started = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    started();
    await new Promise<void>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    throw new Error('unreachable');
  }));
  const controller = new AbortController();
  const stopped = files.syncFiles(controller.signal);
  await uploadStarted;
  controller.abort(new Error('checkpoint deadline'));
  await expect(stopped).rejects.toThrow('checkpoint deadline');

  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    const chunks: Buffer[] = [];
    for await (const chunk of init?.body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    return Response.json({
      id: crypto.randomUUID(), filename: 'late.txt', kind: 'generated', bytes: data.length,
      digest: createHash('sha256').update(data).digest('hex'), contentType: 'text/plain', version: 1,
    });
  }));
  await files.syncFiles();
});
it('rejects a mismatched save acknowledgement and retries the captured bytes', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-ack-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  await writeFile(join(dir, 'report.txt'), 'durable report');
  let attempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    attempts += 1;
    const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
    return Response.json({
      id: crypto.randomUUID(), filename: 'report.txt', kind: 'generated', bytes: bytes.length,
      digest: attempts === 1 ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
      contentType: 'text/plain', version: attempts,
    });
  }));

  await expect(files.syncFiles()).rejects.toThrow('durable copy did not match');
  await files.syncFiles();

  expect(attempts).toBe(2);
});
it('will only persist a file through its declared workspace path', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-root-')));
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-outside-')));
  dirs.push(root, outside);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', root);
  const path = join(outside, 'report.txt');
  await writeFile(path, 'outside');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  await expect(files.persistFile(path, 'report.txt', 'generated')).rejects.toThrow('outside its storage root');
  expect(fetch).not.toHaveBeenCalled();
});
it('bounds a captured snapshot when the file grows during the read', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-growing-')));
  dirs.push(root);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', root);
  const path = join(root, 'growing.txt');
  await writeFile(path, 'seed');
  const probe = await open(path, 'r');
  const prototype = Object.getPrototypeOf(probe) as { read: (...args: any[]) => Promise<{ bytesRead: number; buffer: unknown }> };
  await probe.close();
  const originalRead = prototype.read;
  let grew = false;
  let captureCapacity = 0;
  vi.spyOn(prototype, 'read').mockImplementation(async function (this: unknown, ...args: any[]) {
    captureCapacity = Math.max(captureCapacity, (args[0] as Uint8Array).byteLength);
    const result = await originalRead.apply(this, args);
    if (!grew && result.bytesRead > 0) {
      grew = true;
      await appendFile(path, 'x'.repeat(1024 * 1024));
    }
    return result;
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  await expect(files.persistFile(path, 'growing.txt', 'generated')).rejects.toThrow('file changed while being captured');

  expect(captureCapacity).toBe(Buffer.byteLength('seed') + 1);
  expect(fetch).not.toHaveBeenCalled();
});
it('bounds a checkpoint scan when the source changes during capture', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-scan-growing-')));
  dirs.push(root);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', root);
  const path = join(root, 'checkpoint.txt');
  await writeFile(path, 'seed');
  const probe = await open(path, 'r');
  const prototype = Object.getPrototypeOf(probe) as { read: (...args: any[]) => Promise<{ bytesRead: number; buffer: unknown }> };
  await probe.close();
  const originalRead = prototype.read;
  let changed = false;
  let captureCapacity = 0;
  vi.spyOn(prototype, 'read').mockImplementation(async function (this: unknown, ...args: any[]) {
    captureCapacity = Math.max(captureCapacity, (args[0] as Uint8Array).byteLength);
    const result = await originalRead.apply(this, args);
    if (!changed && result.bytesRead > 0) {
      changed = true;
      await appendFile(path, 'x'.repeat(1024 * 1024));
    }
    return result;
  });
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  await expect(files.syncFiles()).rejects.toThrow('Cannot checkpoint checkpoint.txt: file changed while being captured');

  expect(captureCapacity).toBe(Buffer.byteLength('seed') + 1);
  expect(fetch).not.toHaveBeenCalled();
});
it('saves the new name before removing the old name and does not restore deleted files', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-rename-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  const records = new Map<string, { id: string; filename: string; bytes: number; kind: string; digest: string; version: number }>();
  const operations: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const filename = decodeURIComponent(new Headers(init.headers).get('x-filename')!);
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      const record = { id: crypto.randomUUID(), filename, bytes: data.length, kind: 'generated',
        digest: createHash('sha256').update(data).digest('hex'), contentType: new Headers(init.headers).get('content-type'), version: operations.length + 1 };
      records.set(record.id, record);
      operations.push(`save ${filename}`);
      return Response.json(record);
    }
    if (init?.method === 'DELETE') {
      const id = url.pathname.slice(7);
      const record = records.get(id);
      expect(new Headers(init.headers).get('x-file-version')).toBe(String(record?.version));
      operations.push(`delete ${record?.filename}`);
      return Response.json({ deleted: records.delete(id) });
    }
    expect(url.pathname).toBe('/files');
    return Response.json([...records.values()]);
  });

  await writeFile(join(dir, 'old.txt'), 'report');
  await files.syncFiles();
  await rename(join(dir, 'old.txt'), join(dir, 'new.txt'));
  await files.syncFiles();
  await rm(join(dir, 'new.txt'));
  await files.syncFiles();

  expect(operations).toEqual(['save old.txt', 'save new.txt', 'delete old.txt', 'delete new.txt']);
  vi.resetModules();
  await (await import('../packages/hosted-office/src/files.js')).hydrateFiles();
  await expect(readFile(join(dir, 'old.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(join(dir, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('does not overwrite an unsynced local edit after a restart when no known entry exists', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-restart-conflict-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  await writeFile(join(dir, 'report.txt'), 'unsynced local edit');
  const remote = 'remote version';
  const digest = createHash('sha256').update(remote).digest('hex');
  vi.stubGlobal('fetch', vi.fn(async (url: URL) =>
    url.pathname === '/files'
      ? Response.json([{ id: 'remote-1', filename: 'report.txt', kind: 'generated', bytes: Buffer.byteLength(remote), digest, version: 2 }])
      : new Response(remote)));
  // Fresh module state simulates a container restart: the known manifest is empty.
  vi.resetModules();
  const restarted = await import('../packages/hosted-office/src/files.js');
  await expect(restarted.hydrateFiles()).rejects.toThrow('Save or rename your local changes to report.txt');
  expect(await readFile(join(dir, 'report.txt'), 'utf8')).toBe('unsynced local edit');
});
it('restores the highest-version duplicate row regardless of manifest order', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-dedupe-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  const contents: Record<string, string> = { v1: 'first version', v2: 'second version', v3: 'third version' };
  const rows = (['v1', 'v3', 'v2'] as const).map(id => ({
    id, filename: 'report.txt', kind: 'generated',
    bytes: Buffer.byteLength(contents[id]!), digest: createHash('sha256').update(contents[id]!).digest('hex'),
    version: Number(id.slice(1)),
  }));
  const fetch = vi.fn(async (url: URL) => url.pathname === '/files'
    ? Response.json(rows)
    : new Response(contents[url.pathname.slice('/files/'.length)]!));
  vi.stubGlobal('fetch', fetch);
  await files.hydrateFiles();
  expect(await readFile(join(dir, 'report.txt'), 'utf8')).toBe('third version');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(fetch.mock.calls[1]![0])).toContain('/files/v3');
});
it('does not let one caller abort fail a concurrent syncFiles caller', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-files-per-caller-')));
  dirs.push(dir);
  vi.stubEnv('OFFICE_WORKSPACE_ROOT', dir);
  await writeFile(join(dir, 'shared.txt'), 'shared content');
  let uploads = 0;
  let started!: () => void;
  const uploadStarted = new Promise<void>(resolve => { started = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init?: RequestInit) => {
    uploads += 1;
    if (uploads === 1) {
      started();
      await new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
    return Response.json({
      id: crypto.randomUUID(), filename: 'shared.txt', kind: 'generated', bytes: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', version: uploads,
    });
  }));
  const controller = new AbortController();
  const first = files.syncFiles(controller.signal);
  await uploadStarted;
  const second = files.syncFiles();
  controller.abort(new Error('first caller deadline'));
  await expect(first).rejects.toThrow('first caller deadline');
  await second;
  expect(uploads).toBeGreaterThanOrEqual(2);
});
