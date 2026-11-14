import { readFile,writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const root=resolve(process.env.OFFICE_SMOKE_DATA??'.data/smoke');
const receipt=resolve(root,'native-receipt.json');
const bridgePort=Number(process.env.OFFICE_BRIDGE_PORT??8080),gatewayPort=Number(process.env.OFFICE_SMOKE_GATEWAY_PORT??8799);
/** @typedef {{ rpcId: string, result?: { ok?: boolean, value?: { sessionId?: string }, error?: { code?: string } } }} RpcEnvelope */
/** @typedef {{ seq: number, type: string, [key: string]: unknown }} RuntimeEvent */
/**
 * @param {string} method
 * @param {Record<string, unknown>} request
 * @returns {Promise<RpcEnvelope>}
 */
async function rawRpc(method,request){
  const rpcId=crypto.randomUUID(),response=await fetch(`http://localhost:${bridgePort}/api/${method}`,{method:'POST',headers:{'content-type':'application/json',origin:`http://localhost:${bridgePort}`},body:JSON.stringify({type:'client-request',rpcId,method,payload:{args:{request}}}),signal:AbortSignal.timeout(30000)});
  const result=/** @type {RpcEnvelope} */(await response.json());assert.equal(result.rpcId,rpcId,'Prompt response was not correlated to the retrying caller');return result;
}
/**
 * @param {string} method
 * @param {Record<string, unknown>} request
 */
async function rpc(method,request){const result=await rawRpc(method,request);assert.equal(result.result?.ok,true,JSON.stringify(result.result?.error));return result.result.value;}
const resumed=process.argv.includes('--resume'),previous=/** @type {{ sessionId: string, request?: Record<string, unknown> } | undefined} */(resumed?JSON.parse(await readFile(receipt,'utf8')):undefined);
if (resumed && !previous) throw new Error('Native verifier receipt is missing');
const sessionId=resumed?previous?.sessionId:(await rpc('session/create',{cwd:resolve(root,'workspace')}))?.sessionId;
if (typeof sessionId !== 'string') throw new Error('Native verifier did not receive a session ID');
/** @returns {Promise<RuntimeEvent[]>} */
const history=()=>fetch(`http://127.0.0.1:${gatewayPort}/sessions/${sessionId}/events?offset=0&limit=1000`).then(r=>/** @type {Promise<RuntimeEvent[]>} */(r.json()));
const before=await history();const completedBefore=before.filter(e=>e.type==='turn/end').length;
if(previous?.request){await rpc('session/prompt',previous.request);assert.equal((await history()).filter(e=>e.type==='turn/end').length,completedBefore,'A persisted prompt was duplicated after restart');}
const request={sessionId,requestId:crypto.randomUUID(),mode:'queue',content:[{type:'text',text:'Verify the hosted runtime with one brief test response.'}]};
await Promise.all([rpc('session/prompt',request),rpc('session/prompt',request)]);
assert.ok((await history()).some(e=>JSON.stringify(e).includes(request.requestId)),'Prompt acknowledgement preceded durable input');
await rpc('session/prompt',request); // Exact input retries must not create a second user turn.
const conflict=await rawRpc('session/prompt',{...request,content:[{type:'text',text:'Conflicting retry payload'}]});
assert.equal(conflict.result?.error?.code,'gateway/conflict','Conflicting prompt retry was not rejected');
const deadline=Date.now()+30000;
/** @type {RuntimeEvent[]} */
let events=[];
while(Date.now()<deadline){events=await history();if(events.filter(e=>e.type==='turn/end').length>completedBefore)break;await new Promise(r=>{setTimeout(r,100);});}
assert.equal(events.filter(e=>e.type==='turn/end').length,completedBefore+1);
assert.ok(events.every((e,i)=>e.seq===i),'Non-contiguous event log');
assert.ok(events.some(e=>JSON.stringify(e).includes('The local integration test completed successfully.')));
const result={passed:true,sessionId,request,eventCount:events.length,completedTurns:completedBefore+1,durablePromptAcknowledgement:true,idempotentPromptRetry:true,concurrentPromptRetry:true,conflictingPromptRetryRejected:true,restartReplayChecked:Boolean(previous?.request)};
await writeFile(receipt,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
