import { describe, it, expect, vi } from 'vitest';
import { handleMcp } from '../apps/gateway/src/mcp.js';
import { availableTools, officeTools, toolInput } from '../apps/gateway/src/office-tools.js';
import { googleConsentMarker, requestedScopes } from '../apps/gateway/src/providers.js';
import { environment } from './helpers.js';
import { now, seal } from '../apps/gateway/src/security.js';
import type { WorkspaceRecord } from '../apps/gateway/src/types.js';
const workspace = { id:'a'.repeat(32),organisation_id:'org-a',user_id:'alice',created_at:now(),deleted_at:null } as WorkspaceRecord;
function call(method: string, params?: unknown) { return new Request('http://office.internal/mcp/google',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}); }
const authorised = async () => true;
async function fixture(provider = 'google', scopes = ['https://www.googleapis.com/auth/gmail.readonly']) {
  const f = await environment();
  const localScopes = provider === 'google' ? [...scopes, googleConsentMarker] : scopes;
  f.db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('connection-a','org-a','alice',provider,'subject','office@example.com',JSON.stringify(localScopes),'connected',1,now(),now());
  return f;
}
describe('curated read-only office tools', () => {
  it('returns a JSON-RPC parse error for malformed JSON', async () => {
    const {env}=await environment();
    const request=new Request('http://office.internal/mcp/google',{method:'POST',body:'{"jsonrpc":'});
    const response=await handleMcp(request,env,workspace,'google',undefined,authorised);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});
  });
  it('requests read permissions only for both providers', async () => {
    const {env} = await environment(); for(const provider of ['google','microsoft'] as const) { const scopes = requestedScopes(env,provider,['mail','calendar','files','sharepoint']); expect(scopes.join(' ')).not.toMatch(/ReadWrite|\.Send|compose|modify|\.write/); }
  });
  it('publishes only tools covered by the actual grant', () => { expect(availableTools('microsoft',['Mail.Read']).map(t=>t.name)).toEqual(['search_mail','read_mail']); expect(availableTools('google',[])).toEqual([]); });
  it('refuses arbitrary URLs, methods and unknown fields', () => { const spec = officeTools.find(t => t.provider==='google' && t.name==='read_mail')!; expect(()=>toolInput(spec,{id:'123',url:'https://evil.test',method:'DELETE'})).toThrow(); expect(()=>toolInput(spec,{id:'../evil'})).toThrow(); });
  it('bounds sheet reads and calendar ranges', () => {
    const sheet=officeTools.find(t=>t.name==='read_sheet')!; expect(()=>toolInput(sheet,{id:'sheet',range:'A1:ZZ99999'})).toThrow('10,000'); expect(toolInput(sheet,{id:'sheet',range:'A1:J1000'})).toBeDefined();
    const calendar=officeTools.find(t=>t.name==='list_events')!; expect(()=>toolInput(calendar,{start:'2025-01-01T00:00:00Z',end:'2027-01-01T00:00:00Z'})).toThrow();
  });
  it('performs a fixed GET with the vault token, then returns provenance', async () => {
    const {env,grants}=await fixture(); const fetch=vi.fn(async(_url: RequestInfo | URL, _init?: RequestInit)=>Response.json({messages:[{id:'m1'}]})); vi.stubGlobal('fetch',fetch);
    const response=await handleMcp(call('tools/call',{name:'search_mail',arguments:{query:'invoice'}}),env,workspace,'google',undefined,authorised); const result=await response.json() as any;
    expect(result.result.structuredContent).toMatchObject({source:'google',readOnly:true}); expect(fetch.mock.calls[0]?.[0]).toContain('https://gmail.googleapis.com/gmail/v1/users/me/messages?');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({headers:{Authorization:'Bearer test-provider-token'},redirect:'manual'}); expect(grants.access).toHaveBeenCalledWith('connection-a',1);
  });
  it('refuses write tools without fetching', async () => {
    const {env}=await fixture(); const fetch=vi.fn(); vi.stubGlobal('fetch',fetch); const response=await handleMcp(call('tools/call',{name:'send_mail',arguments:{}}),env,workspace,'google',undefined,authorised); expect((await response.json() as any).result.isError).toBe(true); expect(fetch).not.toHaveBeenCalled();
  });
  it('isolates tools from another tenant grant', async () => { const {env}=await fixture(); const response=await handleMcp(call('tools/list'),env,{...workspace,organisation_id:'org-b'},'google',undefined,authorised); expect((await response.json() as any).result.tools).toEqual([]); });
  it('requires a current administrator role for SharePoint tools', async () => {
    const {env,db}=await fixture('microsoft',['Sites.Read.All']);
    const admin=await handleMcp(call('tools/list'),env,workspace,'microsoft',undefined,authorised);
    expect((await admin.json() as any).result.tools.map((tool:any)=>tool.name)).toContain('search_sites');
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const member=await handleMcp(call('tools/list'),env,workspace,'microsoft',undefined,authorised);
    expect((await member.json() as any).result.tools.map((tool:any)=>tool.name)).not.toContain('search_sites');
  });
  it('does not return SharePoint data when the administrator is downgraded during provider I/O', async () => {
    const {env,db}=await fixture('microsoft',['Sites.Read.All']);
    vi.stubGlobal('fetch',vi.fn(async()=>{
      db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
      return Response.json({secret:'site data'});
    }));
    const response=await handleMcp(call('tools/call',{name:'search_sites',arguments:{query:'sales'}}),env,workspace,'microsoft',undefined,authorised);
    const body=await response.text();
    expect(body).toContain('requires an organisation administrator');
    expect(body).not.toContain('site data');
  });
  it('does not return data fetched during disconnect', async () => {
    const {env,db}=await fixture(); vi.stubGlobal('fetch',vi.fn(async()=>{db.raw.exec("UPDATE connections SET status='disconnected',generation=2");return Response.json({secret:'message'});}));
    const response=await handleMcp(call('tools/call',{name:'read_mail',arguments:{id:'message'}}),env,workspace,'google',undefined,authorised); const body=await response.text(); expect(body).toContain('disconnected'); expect(body).not.toContain('secret');
  });
  it('does not return data fetched after workspace membership or epoch authority is revoked', async () => {
    const {env}=await fixture(); let authorised=true;
    vi.stubGlobal('fetch',vi.fn(async()=>{authorised=false;return Response.json({secret:'message'});}));
    const response=await handleMcp(call('tools/call',{name:'read_mail',arguments:{id:'message'}}),env,workspace,'google','current',async()=>authorised);
    const body=await response.text(); expect(body).toContain('Workspace access was revoked'); expect(body).not.toContain('secret');
  });
  it('does not exercise a provider grant after its runtime epoch is already revoked', async () => {
    const {env,grants}=await fixture();
    const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    const response=await handleMcp(call('tools/call',{name:'read_mail',arguments:{id:'message'}}),env,workspace,'google','stale',async()=>false);
    expect(await response.text()).toContain('Workspace access was revoked');
    expect(grants.access).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('binds pagination to the connection, tool and fixed provider origin', async () => {
    const {env}=await fixture(); const cursor=await seal({tool:'search_mail',url:'https://evil.test/gmail/v1/users/me/messages'},'cursor:connection-a:1',env.TOKEN_ENCRYPTION_KEYS);
    const fetch=vi.fn();vi.stubGlobal('fetch',fetch); const response=await handleMcp(call('tools/call',{name:'search_mail',arguments:{query:'x',cursor}}),env,workspace,'google',undefined,authorised);expect((await response.json() as any).result.isError).toBe(true);expect(fetch).not.toHaveBeenCalled();
  });
  it('drops the Graph bearer on permitted download redirects', async () => {
    const {env}=await fixture('microsoft',['Files.Read']);const fetch=vi.fn().mockResolvedValueOnce(new Response(null,{status:302,headers:{location:'https://tenant.sharepoint.com/download?test=1'}})).mockResolvedValueOnce(new Response('file'));vi.stubGlobal('fetch',fetch);
    const response=await handleMcp(call('tools/call',{name:'download_file',arguments:{id:'abc',filename:'report.docx'}}),env,workspace,'microsoft',undefined,authorised);expect((await response.json() as any).result.isError).not.toBe(true);expect(fetch.mock.calls[1]?.[1]).not.toHaveProperty('headers');
  });
  it('does not follow a preauthenticated download redirect after runtime authority is revoked', async () => {
    const {env}=await fixture('microsoft',['Files.Read']);let authorised=true;
    const fetch=vi.fn(async()=>{authorised=false;return new Response(null,{status:302,headers:{location:'https://tenant.sharepoint.com/download?test=1'}});});
    vi.stubGlobal('fetch',fetch);
    const response=await handleMcp(call('tools/call',{name:'download_file',arguments:{id:'abc',filename:'report.docx'}}),env,workspace,'microsoft','current',async()=>authorised);
    expect(await response.text()).toContain('Workspace access was revoked during this download');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects a download redirect to a foreign host', async () => {
    const {env}=await fixture('microsoft',['Files.Read']);const fetch=vi.fn(async()=>new Response(null,{status:302,headers:{location:'https://evil.test/file'}}));vi.stubGlobal('fetch',fetch);
    const response=await handleMcp(call('tools/call',{name:'download_file',arguments:{id:'abc',filename:'report.docx'}}),env,workspace,'microsoft',undefined,authorised);expect((await response.json() as any).result.isError).toBe(true);expect(fetch).toHaveBeenCalledTimes(1);
  });
});
