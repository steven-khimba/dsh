import { describe, it, expect, vi } from 'vitest';
import { GrantVault } from '../apps/gateway/src/vault.js';
import { googleConsentMarker } from '../apps/gateway/src/providers.js';
import { environment, withSerialTransactions } from './helpers.js';
import { now } from '../apps/gateway/src/security.js';
import type { Grant } from '../apps/gateway/src/types.js';
function state() {
  const values=new Map<string,unknown>();
  let alarm:number|null=null;
  const storage=withSerialTransactions({
    get:async(key:string|string[])=>Array.isArray(key)?new Map(key.map(k=>[k,values.get(k)])):values.get(key),
    put:async(key:string|Record<string,unknown>,value:unknown)=>{if(typeof key==='string')values.set(key,value);else for(const [k,v]of Object.entries(key))values.set(k,v);},
    delete:async(key:string)=>values.delete(key),setAlarm:async(value:number)=>{alarm=value;},getAlarm:async()=>alarm,
  });
  return{storage,values,alarm:()=>alarm};
}
async function fixture(){const f=await environment();f.db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('c','org-a','alice','microsoft','subject','mail@example.com','[]','connected',1,now(),now());const ctx=state();const vault=new GrantVault(ctx as any,f.env);const grant:Grant={connectionId:'c',generation:1,provider:'microsoft',accessToken:'old-token',refreshToken:'old-refresh',expiresAt:now()-1,scopes:['Mail.Read']};await vault.save(grant);const sessionHash=(f.db.raw.prepare("SELECT token_hash FROM sessions WHERE user_id='alice'").get() as {token_hash:string}).token_hash;return{...f,...ctx,vault,grant,sessionHash};}
describe('encrypted grant lifecycle',()=>{
  it('requires organisation consent before using an earlier Google grant', async () => {
    const { vault, grant } = await fixture();
    await vault.save({ ...grant, provider: 'google', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] });
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(vault.access('c', 1)).rejects.toThrow('Reconnect this Google account');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('requires reconnect if Google refresh exceeds the confirmed permissions', async () => {
    const { vault, grant, db } = await fixture();
    await vault.save({ ...grant, provider: 'google', scopes: [googleConsentMarker, 'https://www.googleapis.com/auth/gmail.readonly'] });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'new-token', expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events' })));
    await expect(vault.access('c', 1)).rejects.toThrow('Reconnect this Google account');
    expect(db.raw.prepare("SELECT status FROM connections WHERE id='c'").get()).toEqual({ status: 'needs_auth' });
  });
  it('requires reconnect if Google narrows the confirmed permissions during refresh', async () => {
    const { vault, grant, db } = await fixture();
    await vault.save({ ...grant, provider: 'google', scopes: [googleConsentMarker,
      'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.events.readonly'] });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'new-token', expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/gmail.readonly' })));
    await expect(vault.access('c', 1)).rejects.toThrow('Reconnect this Google account');
    expect(db.raw.prepare("SELECT status FROM connections WHERE id='c'").get()).toEqual({ status: 'needs_auth' });
  });
  it('requires reconnect if Microsoft narrows permissions and accepts equivalent scope representations', async () => {
    const { vault, grant, db } = await fixture();
    await vault.save({ ...grant, scopes: ['https://graph.microsoft.com/Mail.Read', 'Calendars.Read'] });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'new-token', expires_in: 3600,
      scope: 'Calendars.Read Mail.Read Mail.Read' })));
    expect(await vault.access('c', 1)).toBe('new-token');
    await vault.save({ ...grant, accessToken: 'expired-again', scopes: ['Mail.Read', 'Calendars.Read'] });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'narrow-token', expires_in: 3600,
      scope: 'Mail.Read' })));
    await expect(vault.access('c', 1)).rejects.toThrow('Reconnect this Microsoft account');
    expect(db.raw.prepare("SELECT status FROM connections WHERE id='c'").get()).toEqual({ status: 'needs_auth' });
  });
  it('rejects token redirects without forwarding a refresh token',async()=>{const{vault}=await fixture();const fetch=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>new Response(null,{status:307,headers:{location:'https://untrusted.example/token'}}));vi.stubGlobal('fetch',fetch);await expect(vault.access('c',1)).rejects.toThrow();expect(fetch).toHaveBeenCalledOnce();expect(fetch.mock.calls[0]?.[1]).toMatchObject({redirect:'manual'});});
  it('bounds a malformed refresh response before parsing it',async()=>{const{vault}=await fixture();const fetch=vi.fn(async()=>new Response('x'.repeat(1024*1024+1)));vi.stubGlobal('fetch',fetch);await expect(vault.access('c',1)).rejects.toThrow('too large');expect(fetch).toHaveBeenCalledOnce();});
  it('removes a Google grant locally without calling the provider revoke endpoint',async()=>{const{vault,grant,values}=await fixture();await vault.save({...grant,provider:'google'});const fetch=vi.fn();vi.stubGlobal('fetch',fetch);await vault.disconnectLocal('c',2);expect(fetch).not.toHaveBeenCalled();expect(values.has('encrypted')).toBe(false);expect(values.get('generation')).toBe(2);});
  it('preserves a newer staged reconnect when a delayed local disconnect arrives',async()=>{
    const{vault,grant,values,db,sessionHash}=await fixture();
    db.raw.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)').run('marker-newer','grant:microsoft',sessionHash,'committing',now()+600);
    await vault.stage({...grant,generation:3,accessToken:'newer-token',expiresAt:now()+3600},'marker-newer','grant:microsoft',sessionHash);
    await vault.disconnectLocal('c',2);
    expect(values.get('generation')).toBe(2);expect(values.has('encrypted')).toBe(false);expect(values.has('staged')).toBe(true);
    db.raw.exec("UPDATE connections SET generation=3,status='connected' WHERE id='c'; DELETE FROM oauth_states WHERE state_hash='marker-newer'");
    expect(await vault.access('c',3)).toBe('newer-token');
  });
  it('stores no plaintext tokens',async()=>{const{values}=await fixture();expect(JSON.stringify([...values.values()])).not.toContain('old-token');expect(JSON.stringify([...values.values()])).not.toContain('old-refresh');});
  it('stages a replacement without changing the active grant and promotes it only after D1 commits',async()=>{
    const{vault,db,grant,values,alarm,sessionHash}=await fixture();
    const replacement={...grant,generation:2,accessToken:'replacement-token',refreshToken:'replacement-refresh',expiresAt:now()+3600};
    await vault.stage(replacement,'marker-promote','grant:microsoft',sessionHash);
    expect(values.get('generation')).toBe(1);expect(values.has('staged')).toBe(true);expect(alarm()).toBeGreaterThan(Date.now());
    db.raw.exec("UPDATE connections SET generation=2,status='connected' WHERE id='c'");
    expect(await vault.access('c',2)).toBe('replacement-token');
    expect(values.get('generation')).toBe(2);expect(values.has('staged')).toBe(false);
  });
  it('fences an earlier concurrent stage before replacing it',async()=>{
    const{vault,grant,values,db,sessionHash}=await fixture();
    db.raw.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)').run('marker-first','grant:microsoft',sessionHash,'committing',now()+600);
    await vault.stage({...grant,generation:2,accessToken:'first-staged',expiresAt:now()+3600},'marker-first','grant:microsoft',sessionHash);
    await vault.stage({...grant,generation:2,accessToken:'second-staged',expiresAt:now()+3600},'marker-second','grant:microsoft',sessionHash);
    expect(values.get('generation')).toBe(1);expect(db.raw.prepare("SELECT state_hash FROM oauth_states WHERE state_hash='marker-first'").get()).toBeUndefined();
  });
  it('discards an uncommitted stage without touching the active generation',async()=>{
    const{vault,grant,values,sessionHash}=await fixture();
    await vault.stage({...grant,generation:2,accessToken:'discarded',expiresAt:now()+3600},'marker-discard','grant:microsoft',sessionHash);
    await vault.discard('c',2);
    expect(values.get('generation')).toBe(1);expect(values.has('encrypted')).toBe(true);expect(values.has('staged')).toBe(false);
  });
  it('fences and deletes an uncommitted stage without provider revocation',async()=>{
    const{vault,grant,values,db,sessionHash}=await fixture();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    db.raw.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)').run('marker-abandoned','grant:microsoft',sessionHash,'committing',now()+600);
    await vault.stage({...grant,generation:2,accessToken:'abandoned',expiresAt:now()+3600},'marker-abandoned','grant:microsoft',sessionHash);
    await vault.alarm();
    expect(values.has('staged')).toBe(false);expect(values.get('generation')).toBe(1);expect(fetch).not.toHaveBeenCalled();
  });
  it('promotes a committed stage when its cleanup alarm observes a lost callback response',async()=>{
    const{vault,db,grant,values,sessionHash}=await fixture();
    await vault.stage({...grant,generation:2,accessToken:'committed-staged',expiresAt:now()+3600},'marker-committed','grant:microsoft',sessionHash);
    db.raw.exec("UPDATE connections SET generation=2,status='connected' WHERE id='c'");
    await vault.alarm();
    expect(values.get('generation')).toBe(2);expect(values.has('staged')).toBe(false);expect(await vault.access('c',2)).toBe('committed-staged');
  });
  it('fences a late connection CAS when alarm reconciliation wins the D1 order',async()=>{
    const{vault,db,grant,values,sessionHash,env}=await fixture();
    db.raw.prepare('INSERT INTO oauth_states VALUES(?,?,?,?,?)').run('marker-late-cas','grant:microsoft',sessionHash,'committing',now()+600);
    await vault.stage({...grant,generation:2,accessToken:'late-cas-token',expiresAt:now()+3600},'marker-late-cas','grant:microsoft',sessionHash);
    await vault.alarm();
    const [write] = await env.DB.batch<{id:string}>([
      env.DB.prepare(`UPDATE connections SET generation=2,status='connected' WHERE id='c' AND generation=1
        AND EXISTS(SELECT 1 FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=?) RETURNING id`)
        .bind('marker-late-cas','grant:microsoft',sessionHash),
      env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND session_hash=?')
        .bind('marker-late-cas','grant:microsoft',sessionHash),
    ]);
    expect(write?.results).toEqual([]);expect(db.raw.prepare("SELECT generation FROM connections WHERE id='c'").get()).toEqual({generation:1});
    expect(values.has('staged')).toBe(false);
  });
  it('does not refresh a locally retained grant after D1 authority is removed',async()=>{
    const{vault,db}=await fixture();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);db.raw.exec("UPDATE connections SET status='needs_auth'");
    await expect(vault.access('c',1)).rejects.toThrow('disconnected');expect(fetch).not.toHaveBeenCalled();
  });
  it('refreshes once for concurrent requests and persists a rotated refresh token',async()=>{const{vault}=await fixture();const fetch=vi.fn(async()=>Response.json({access_token:'new-token',refresh_token:'rotated',expires_in:3600}));vi.stubGlobal('fetch',fetch);expect(await Promise.all([vault.access('c',1),vault.access('c',1)])).toEqual(['new-token','new-token']);expect(fetch).toHaveBeenCalledTimes(1);expect(await vault.access('c',1)).toBe('new-token');expect(fetch).toHaveBeenCalledTimes(1);});
  it('cannot resurrect a grant when local disconnect races a refresh',async()=>{const{vault,db,grant}=await fixture();let release!:(r:Response)=>void;const response=new Promise<Response>(resolve=>{release=resolve;});vi.stubGlobal('fetch',vi.fn(()=>response));const access=vault.access('c',1);const rejection=expect(access).rejects.toThrow();await new Promise<void>(resolve=>{setTimeout(resolve,5);});db.raw.exec("UPDATE connections SET generation=2,status='disconnected'");await vault.disconnectLocal('c',2);release(Response.json({access_token:'late-token',expires_in:3600}));await rejection;await expect(vault.save(grant)).rejects.toThrow();await expect(vault.access('c',1)).rejects.toThrow();});
});
