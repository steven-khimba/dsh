import { it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileTarget, hydrateFiles } from '../packages/hosted-office/src/files.js';
const dirs: string[]=[];
afterEach(async()=>{vi.unstubAllEnvs();for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
it.each(['../escape','/escape','a/../../escape','a\\escape','a/./escape'])('refuses saved file traversal %s',filename=>{expect(()=>fileTarget({filename,kind:'generated'})).toThrow();});
it('restores the newest physical file only, even when older versions were source downloads',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'dsh-files-')));dirs.push(dir);vi.stubEnv('OFFICE_WORKSPACE_ROOT',dir);
  const data='new generated version';const digest=createHash('sha256').update(data).digest('hex');
  const fetch=vi.fn(async(url:URL)=>url.pathname==='/files'?Response.json([{id:'new',filename:'versions-test.docx',kind:'generated',bytes:Buffer.byteLength(data),digest},{id:'old',filename:'versions-test.docx',kind:'source',bytes:3,digest:'old'}]):new Response(data));vi.stubGlobal('fetch',fetch);
  await hydrateFiles();expect(await readFile(join(dir,'versions-test.docx'),'utf8')).toBe(data);expect(fetch).toHaveBeenCalledTimes(2);
});
