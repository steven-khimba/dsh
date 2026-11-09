import { describe, it, expect, vi } from 'vitest';
import { GrantVault } from '../apps/gateway/src/vault.js';
import { environment } from './helpers.js';
import { now } from '../apps/gateway/src/security.js';
import type { Grant } from '../apps/gateway/src/types.js';
function state() {
  const values=new Map<string,unknown>(); let chain: Promise<unknown>=Promise.resolve();
  const storage:any={get:async(key:string|string[])=>Array.isArray(key)?new Map(key.map(k=>[k,values.get(k)])):values.get(key),put:async(key:string|Record<string,unknown>,value:unknown)=>{if(typeof key==='string')values.set(key,value);else for(const [k,v]of Object.entries(key))values.set(k,v);},delete:async(key:string)=>values.delete(key)};
  storage.transaction=(fn:(tx:any)=>Promise<unknown>)=>{const next=chain.then(()=>fn(storage));chain=next.catch(()=>{});return next;};return{storage,values};
}
async function fixture(){const f=await environment();f.db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('c','org-a','alice','microsoft','subject','mail@example.com','[]','connected',1,now(),now());const ctx=state();const vault=new GrantVault(ctx as any,f.env);const grant:Grant={connectionId:'c',generation:1,provider:'microsoft',accessToken:'old-token',refreshToken:'old-refresh',expiresAt:now()-1,scopes:['Mail.Read']};await vault.save(grant);return{...f,...ctx,vault,grant};}
describe('encrypted grant lifecycle',()=>{
  it('stores no plaintext tokens',async()=>{const{values}=await fixture();expect(JSON.stringify([...values.values()])).not.toContain('old-token');expect(JSON.stringify([...values.values()])).not.toContain('old-refresh');});
  it('refreshes once for concurrent requests and persists a rotated refresh token',async()=>{const{vault}=await fixture();const fetch=vi.fn(async()=>Response.json({access_token:'new-token',refresh_token:'rotated',expires_in:3600}));vi.stubGlobal('fetch',fetch);expect(await Promise.all([vault.access('c',1),vault.access('c',1)])).toEqual(['new-token','new-token']);expect(fetch).toHaveBeenCalledTimes(1);expect(await vault.access('c',1)).toBe('new-token');expect(fetch).toHaveBeenCalledTimes(1);});
  it('cannot resurrect a grant when disconnect races a refresh',async()=>{const{vault,db,grant}=await fixture();let release!:(r:Response)=>void;const response=new Promise<Response>(resolve=>{release=resolve;});vi.stubGlobal('fetch',vi.fn(()=>response));const access=vault.access('c',1);const rejection=expect(access).rejects.toThrow();await new Promise<void>(resolve=>{setTimeout(resolve,5);});db.raw.exec("UPDATE connections SET generation=2,status='disconnected'");await vault.disconnect('c',2);release(Response.json({access_token:'late-token',expires_in:3600}));await rejection;await expect(vault.save(grant)).rejects.toThrow();await expect(vault.access('c',1)).rejects.toThrow();});
});
