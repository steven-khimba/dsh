import { it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, realpath, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type * as FilesModule from '../packages/hosted-office/src/files.js';
let files: typeof FilesModule;
beforeEach(async () => { vi.resetModules(); files = await import('../packages/hosted-office/src/files.js'); });
const dirs: string[]=[];
afterEach(async()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
it.each(['../escape','/escape','a/../../escape','a\\escape','a/./escape'])('refuses saved file traversal %s',filename=>{expect(()=>files.fileTarget({filename,kind:'generated'})).toThrow();});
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
    return Response.json({ id: filename, filename, kind: 'generated', bytes: data.length, digest: createHash('sha256').update(data).digest('hex'), version: saved.length });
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
    return Response.json({id:`saved-${uploadCount}`,filename,kind:'generated',bytes:Buffer.byteLength(text),digest});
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
      id: 'late', filename: 'late.txt', kind: 'generated', bytes: data.length,
      digest: createHash('sha256').update(data).digest('hex'), version: 1,
    });
  }));
  await files.syncFiles();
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
      const record = { id: crypto.randomUUID(), filename, bytes: data.length, kind: 'generated', digest: createHash('sha256').update(data).digest('hex'), version: operations.length + 1 };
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
