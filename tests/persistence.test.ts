import { Context } from '@deepseek-ai/cordis';
import { it, expect, vi, afterEach } from 'vitest';
import { RemoteHandle, RemotePersistence, withNativeCreateAdmission } from '../packages/hosted-office/src/persistence.js';
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session';
import { MessageId } from '@deepseek-ai/dsh-llm';
import { WorkspaceStore, type SqlDatabase } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';
const event: SessionEvent = { type:'turn/start',seq:SessionSeq(0),time:1000,data:{turn:1} };
const stored={header:{id:SessionId('durability-test'),version:4 as const,createdAt:1000,isSeeded:false},inheritedEventCount:0,eventCount:0,revision:'0'};
const presented = { type:'deliverables/presented',seq:SessionSeq(0),time:1001,data:{
  turn:1,callId:'present-call',files:[{path:'/workspace/result.txt',exact:true}],
} } as unknown as SessionEvent;
const suffix = { type:'session/title',seq:SessionSeq(1),time:1002,data:{title:'Saved result'} } as unknown as SessionEvent;
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('sends a native creation nonce only for its exact session within the admitted async call', async () => {
  const id = SessionId(`ios-${'A'.repeat(43)}`);
  const fallback = SessionId('session-fallback');
  const admissionId = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
  const payloads: Array<{ header: typeof stored.header; inheritedEventCount: number; nativeCreateAdmissionId?: string }> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as typeof payloads[number];
    payloads.push(body);
    if (body.header.id === id && body.nativeCreateAdmissionId !== admissionId) return new Response(null, { status: 403 });
    return Response.json({ ...stored, header: body.header });
  }));
  const browser = new RemotePersistence(new Context());
  const native = new RemotePersistence(new Context());
  let continueNative!: () => void;
  const barrier = new Promise<void>(resolve => { continueNative = resolve; });
  const nativeRequest = withNativeCreateAdmission(id, admissionId, async () => {
    await barrier;
    await expect(native.create({ ...stored.header, id: fallback })).rejects.toThrow('different session identity');
    await native.create({ ...stored.header, id });
  });
  try { await expect(browser.create({ ...stored.header, id })).rejects.toThrow('(403)'); }
  finally { continueNative(); }
  await nativeRequest;
  expect(payloads.map(payload => [payload.header.id, payload.nativeCreateAdmissionId])).toEqual([
    [id, undefined], [id, admissionId],
  ]);
  expect(payloads[1]?.header).not.toHaveProperty('nativeCreateAdmissionId');
});

it('retains an unacknowledged batch and retries the exact same sequence',async()=>{
  const requests:string[]=[];let attempts=0;vi.stubGlobal('fetch',vi.fn(async(_url:unknown,init:RequestInit)=>{requests.push(String(init.body));if(++attempts===1)throw new Error('lost acknowledgement');return Response.json({ok:true});}));
  const handle=new RemoteHandle(stored,'write',()=>{});await expect(handle.append([event])).rejects.toThrow('lost acknowledgement');await handle.flush();expect(requests[0]).toBe(requests[1]);await handle.close();
});
it('preserves an rc.2 session batch as one remote append',async()=>{
  const requests:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(_url:unknown,init:RequestInit)=>{requests.push(String(init.body));return Response.json({ok:true});}));
  const ctx=new Context();
  const persistence=new RemotePersistence(ctx);
  const handle=new RemoteHandle(stored,'write',()=>{});
  (persistence as any).writers.set(handle.id,handle);
  const session:{id:typeof handle.id;seq:number;currentBatchPublication:SessionEvent}={id:handle.id,seq:2,currentBatchPublication:event};
  ctx.emit('session/event',session as any,event);
  await Promise.resolve();
  expect(requests).toEqual([]);
  session.currentBatchPublication=suffix;
  ctx.emit('session/event',session as any,suffix);
  await persistence.flush();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!)).toEqual([event,suffix]);
});
it('commits a native steer together after the pending prefix and retries the exact grouped batch', async () => {
  const db = database();
  const store = new WorkspaceStore(db.storage as unknown as SqlDatabase);
  store.createSession({ header: stored.header });
  const id = stored.header.id;
  let prefixStarted!: () => void;
  let releasePrefix!: () => void;
  const startedPrefix = new Promise<void>(resolve => { prefixStarted = resolve; });
  const waitForPrefix = new Promise<void>(resolve => { releasePrefix = resolve; });
  const batches: SessionEvent[][] = [];
  let groupedAttempts = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
    if (init.method === 'GET') return Response.json(store.session(id));
    const batch = JSON.parse(String(init.body)) as SessionEvent[];
    batches.push(batch);
    if (batch[0]?.seq === 0) { prefixStarted(); await waitForPrefix; }
    const saved = store.append(id, batch);
    if (batch[0]?.seq === 1000 && ++groupedAttempts === 1) throw new Error('Lost grouped acknowledgement');
    return Response.json(saved);
  }));
  const persistence = new RemotePersistence(new Context());
  const handle = await persistence.open(id, 'write');
  if (!(handle instanceof RemoteHandle)) throw new Error('Expected remote writer');
  handle.enqueue(event);
  const inFlight = handle.flush();
  await startedPrefix;
  for (let seq = 1; seq < 1000; seq += 1) handle.enqueue({ ...event, seq: SessionSeq(seq) });
  const itemId = MessageId('queued-item');
  const mark = persistence.prepareNativeSteer(id, 1000, itemId);
  handle.enqueue({ type: 'agent/inbox/spliced', seq: SessionSeq(1000), time: 1, data: {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  } });
  handle.enqueue({ type: 'agent/inbox/spliced', seq: SessionSeq(1001), time: 2, data: {
    target: 'next-step', start: 0, inserted: [{ id: itemId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Pending' }] }],
  } });
  expect(mark(1002)).toBe(true);
  handle.enqueue({ ...event, seq: SessionSeq(1002) });
  releasePrefix();
  await expect(inFlight).rejects.toThrow('Lost grouped acknowledgement');
  expect(store.session(id)?.eventCount).toBe(1002);
  expect(await persistence.flushSession(id)).toBe(1003);
  expect(batches.map(batch => [batch[0]?.seq, batch.length])).toEqual([[0, 1], [1, 999], [1000, 2], [1000, 2], [1002, 1]]);
  expect(batches[2]).toEqual(batches[3]);
  expect(store.readEvents(id, 1000, 2)).toEqual(batches[2]);
  await handle.close();
});

it('does not persist a native steer that removed its item without reinserting it', async () => {
  const fetch = vi.fn(async () => Response.json(stored));
  vi.stubGlobal('fetch', fetch);
  const persistence = new RemotePersistence(new Context());
  const handle = await persistence.open(stored.header.id, 'write');
  if (!(handle instanceof RemoteHandle)) throw new Error('Expected remote writer');
  const mark = persistence.prepareNativeSteer(handle.id, 0, 'queued-item');
  handle.enqueue({ type: 'agent/inbox/spliced', seq: SessionSeq(0), time: 1, data: {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  } });
  const queuedFlush = handle.flush();
  expect(() => mark(1)).toThrow('complete pending suffix');
  await queuedFlush;
  expect(handle.failed).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it('rejects writes through read handles and operations after close',async()=>{
  const handle=new RemoteHandle(stored,'read',()=>{});await expect(handle.append([event])).rejects.toThrow();await handle.close();await expect(handle.read()).rejects.toThrow();
});
it('returns validated saved events when reopening',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json([event])));const handle=new RemoteHandle({...stored,eventCount:1},'read',()=>{});expect((await handle.read()).events).toEqual([event]);await handle.close();
});
it('reads only the requested suffix from a volatile session', async () => {
  const persistence = new RemotePersistence(new Context());
  const id = SessionId('voice-00000000-0000-4000-8000-000000000001');
  const release = persistence.reserveVolatileSession(id);
  const handle = await persistence.create({ ...stored.header, id });
  release();
  await handle.append([event, suffix]);
  expect(await persistence.volatileEventCount(id)).toBe(2);
  expect(await persistence.readVolatileEvents(id, 1)).toEqual([suffix]);
  await handle.close();
});
it('retries a lost atomic acknowledgement and persists only the ordered suffix generically',async()=>{
  const requests:Array<{url:string;body:string}>=[];let presentAttempts=0;
  vi.stubGlobal('fetch',vi.fn(async(input:URL|RequestInfo,init?:RequestInit)=>{
    const url=String(input);requests.push({url,body:String(init?.body)});
    if(url.endsWith('/result-refs/present')&&++presentAttempts===1)throw new Error('lost response');
    return Response.json({ok:true});
  }));
  const handle=new RemoteHandle(stored,'write',()=>{});
  handle.enqueue(presented);handle.enqueue(suffix);
  await handle.commitAtomicPresentation(presented,[{artifactId:'artifact'}]);
  await handle.flush();
  expect(requests.map(request=>new URL(request.url).pathname)).toEqual([
    '/result-refs/present','/result-refs/present','/sessions/durability-test/append',
  ]);
  expect(requests[0]!.body).toBe(requests[1]!.body);
  expect(JSON.parse(requests[2]!.body)).toEqual([suffix]);
  expect((handle as any).pending).toEqual([]);
});
it('keeps global flush behind the atomic presentation barrier',async()=>{
  const requests:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(input:URL|RequestInfo)=>{requests.push(new URL(String(input)).pathname);return Response.json({ok:true});}));
  const persistence=new RemotePersistence(new Context());
  const handle=new RemoteHandle(stored,'write',()=>{});
  (persistence as any).writers.set(handle.id,handle);
  const reservation=persistence.prepareAtomicPresentation(handle.id);
  handle.enqueue(presented);
  await persistence.flush();
  expect(requests).toEqual([]);
  await reservation.commit(presented,[{artifactId:'artifact'}]);
  handle.enqueue(suffix);
  await persistence.flush();
  expect(requests).toEqual(['/result-refs/present','/sessions/durability-test/append']);
  expect((handle as any).pending).toEqual([]);
});
it('releases an unused presentation barrier when append throws before enqueue',async()=>{
  const requests:string[]=[];
  vi.stubGlobal('fetch',vi.fn(async(input:URL|RequestInfo)=>{requests.push(new URL(String(input)).pathname);return Response.json({ok:true});}));
  const persistence=new RemotePersistence(new Context());
  const handle=new RemoteHandle(stored,'write',()=>{});
  (persistence as any).writers.set(handle.id,handle);
  persistence.prepareAtomicPresentation(handle.id).abandon();
  expect(handle.failed).toBe(false);
  handle.enqueue(event);
  await persistence.flush();
  expect(requests).toEqual(['/sessions/durability-test/append']);
});
it('fails closed when append enqueues its presentation and then throws',async()=>{
  const persistence=new RemotePersistence(new Context());
  const handle=new RemoteHandle(stored,'write',()=>{});
  (persistence as any).writers.set(handle.id,handle);
  const reservation=persistence.prepareAtomicPresentation(handle.id);
  handle.enqueue(presented);
  reservation.abandon();
  expect(handle.failed).toBe(true);
  expect(handle.pendingCount).toBe(0);
  expect(()=>handle.enqueue(suffix)).toThrow(/closed handle/u);
});
it('fails closed after the final atomic commit failure and discards the poisoned suffix',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('storage unavailable');}));
  const handle=new RemoteHandle(stored,'write',()=>{});
  handle.enqueue(presented);handle.enqueue(suffix);
  await expect(handle.commitAtomicPresentation(presented,[{artifactId:'artifact'}])).rejects.toThrow('storage unavailable');
  handle.failAtomicPresentation(presented);
  expect((handle as any).pending).toEqual([]);
  expect(handle.failed).toBe(true);
  expect(()=>handle.enqueue(suffix)).toThrow(/closed handle/u);
  await expect(handle.flush()).rejects.toThrow(/closed handle/u);
});
it('requests runtime termination when the atomic presentation cannot become durable',async()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('storage unavailable');}));
  const kill=vi.spyOn(process,'kill').mockReturnValue(true);
  const previous=process.env.NODE_ENV;process.env.NODE_ENV='production';
  try{
    const persistence=new RemotePersistence(new Context());
    const handle=new RemoteHandle(stored,'write',()=>{});
    (persistence as any).writers.set(handle.id,handle);
    handle.enqueue(presented);handle.enqueue(suffix);
    await expect(persistence.prepareAtomicPresentation(handle.id).commit(presented,[{artifactId:'artifact'}])).rejects.toThrow('storage unavailable');
    await new Promise<void>(resolve=>{setTimeout(resolve,0);});
    expect(kill).toHaveBeenCalledWith(process.pid,'SIGTERM');
    expect((handle as any).pending).toEqual([]);
    expect(handle.failed).toBe(true);
  }finally{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}
});
