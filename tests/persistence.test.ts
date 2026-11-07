import { it, expect, vi } from 'vitest';
import { RemoteHandle } from '../packages/hosted-office/src/persistence.js';
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session';
const event: SessionEvent = { type:'turn/start',seq:SessionSeq(0),time:1000,data:{turn:1} };
const stored={header:{id:SessionId('durability-test'),version:4 as const,createdAt:1000,isSeeded:false},inheritedEventCount:0,eventCount:0,revision:'0'};
it('retains an unacknowledged batch and retries the exact same sequence',async()=>{
  const requests:string[]=[];let attempts=0;vi.stubGlobal('fetch',vi.fn(async(_url:unknown,init:RequestInit)=>{requests.push(String(init.body));if(++attempts===1)throw new Error('lost acknowledgement');return Response.json({ok:true});}));
  const handle=new RemoteHandle(stored,'write',()=>{});await expect(handle.append([event])).rejects.toThrow('lost acknowledgement');await handle.flush();expect(requests[0]).toBe(requests[1]);await handle.close();
});
it('rejects writes through read handles and operations after close',async()=>{
  const handle=new RemoteHandle(stored,'read',()=>{});await expect(handle.append([event])).rejects.toThrow();await handle.close();await expect(handle.read()).rejects.toThrow();
});
it('returns validated saved events when reopening',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json([event])));const handle=new RemoteHandle({...stored,eventCount:1},'read',()=>{});expect((await handle.read()).events).toEqual([event]);await handle.close();
});
