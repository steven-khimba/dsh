import { readFile,writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const root=resolve(process.env.OFFICE_SMOKE_DATA??'.data/smoke');
const receipt=resolve(root,'native-receipt.json');
async function rpc(method,request){
  const response=await fetch(`http://localhost:8080/api/${method}`,{method:'POST',headers:{'content-type':'application/json',origin:'http://localhost:8080'},body:JSON.stringify({type:'client-request',rpcId:crypto.randomUUID(),method,payload:{args:{request}}}),signal:AbortSignal.timeout(30000)});
  const result=await response.json();assert.equal(result.result?.ok,true,JSON.stringify(result.result?.error));return result.result.value;
}
const sessionId=process.argv.includes('--resume')?JSON.parse(await readFile(receipt,'utf8')).sessionId:(await rpc('session/create',{cwd:resolve(root,'workspace')})).sessionId;
const history=()=>fetch(`http://127.0.0.1:8799/sessions/${sessionId}/events?offset=0&limit=1000`).then(r=>r.json());
const before=await history();const completedBefore=before.filter(e=>e.type==='turn/end').length;
const request={sessionId,requestId:crypto.randomUUID(),mode:'queue',content:[{type:'text',text:'Verify the hosted runtime with one brief test response.'}]};
await rpc('session/prompt',request);
assert.ok((await history()).some(e=>JSON.stringify(e).includes(request.requestId)),'Prompt acknowledgement preceded durable input');
await rpc('session/prompt',request); // Exact input retries must not create a second user turn.
const deadline=Date.now()+30000;let events;
while(Date.now()<deadline){events=await history();if(events.filter(e=>e.type==='turn/end').length>completedBefore)break;await new Promise(r=>{setTimeout(r,100);});}
assert.equal(events.filter(e=>e.type==='turn/end').length,completedBefore+1);
assert.ok(events.every((e,i)=>e.seq===i),'Non-contiguous event log');
assert.ok(events.some(e=>JSON.stringify(e).includes('The local integration test completed successfully.')));
const result={passed:true,sessionId,eventCount:events.length,completedTurns:completedBefore+1,durablePromptAcknowledgement:true,idempotentPromptRetry:true};
await writeFile(receipt,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
