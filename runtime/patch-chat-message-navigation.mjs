import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const requestEvent = 'dsh-office:open-chat-message';
const cancelEvent = 'dsh-office:cancel-chat-message';
const resultEvent = 'dsh-office:open-chat-message-result';
const patchMarker = 'DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2';
const patchSentinels = [
  patchMarker,
  'DSH_OFFICE_CANCEL_CHAT_MESSAGE_V2',
  'navigateToNode:navigation.navigateToNode,cancelNode:navigation.cancelNode',
  'ui-chat: Office exact message navigation',
  'officeChatHistoryIdle',
  'scrollToNode(key,turn)',
  'officeChatMessageNavigation.subscribe(sessionId,target=>',
  'await binding.session.loadThrough(SessionSeq(value.sequence))',
  'ctx.uiWorkspace.openSession(value.sessionId)',
];

/** Add exact, replaceable message navigation to the pinned native Chat view. */
export async function patchChatMessageNavigation(path = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-chat/client'))) {
  const original = await readFile(path, 'utf8');
  if (original.includes(patchMarker)) {
    const missing = patchSentinels.filter(sentinel => !original.includes(sentinel));
    if (missing.length > 0) throw new Error(`Harness Chat exact message navigation is partially patched: ${missing.join(', ')}`);
    new Script(original, { filename: String(path) });
    return;
  }
  if (original.includes('DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V1')) {
    throw new Error('Harness Chat has the obsolete exact message navigation V1 patch. Restore the pinned bundle before preparing V2.');
  }
  let bundle = original;

  const navigationFields = 'var ChatNavigation=class{viewport;reading;input;onBusyTurn;onHistoryIntent;jump=null;settleFrame=null;historyFrame=null;historyIntent=`none`;historyRequested=false;';
  const navigationFieldsPatched = 'var ChatNavigation=class{viewport;reading;input;onBusyTurn;onHistoryIntent;jump=null;settleFrame=null;historyFrame=null;nodeJump=null;nodeFrame=null;historyIntent=`none`;historyRequested=false;';
  if (!bundle.includes(navigationFields)) throw new Error('Harness Chat navigation changed. Review the exact message navigation patch.');
  bundle = bundle.replace(navigationFields, navigationFieldsPatched);

  const clearTask = 'clearTask(){this.cancelFrame();this.jump=null;this.viewport.stopPreserving();this.viewport.cancelHistoryPrepend()}';
  const clearTaskPatched = 'clearTask(){this.cancelFrame();this.jump=null;this.clearNode(`interrupted`);this.viewport.stopPreserving();this.viewport.cancelHistoryPrepend()}clearNode(status){if(this.nodeFrame!==null){cancelAnimationFrame(this.nodeFrame);this.nodeFrame=null}const nodeJump=this.nodeJump;this.nodeJump=null;nodeJump?.finish(status)}';
  if (!bundle.includes(clearTask)) throw new Error('Harness Chat task cancellation changed. Review the exact message navigation patch.');
  bundle = bundle.replace(clearTask, clearTaskPatched);

  const nodeInsertion = ';loadEarlier=()=>{';
  const nodeNavigation = ';navigateToNode=(requestId,key,turn,finish)=>{this.cancel();this.reading.pauseFollowing();this.nodeJump={requestId,key,turn,finish,attempts:0};this.landNode()};cancelNode=(requestId,status=`interrupted`)=>{if(this.nodeJump?.requestId!==requestId)return false;this.clearNode(status);return true};landNode(){const task=this.nodeJump;if(task===null)return;const landing=this.viewport.scrollToNode(task.key,task.turn);if(landing!==null){this.nodeJump=null;this.reading.acceptNavigation(landing);this.viewport.markNode(task.key);task.finish(`landed`);return}this.viewport.revealNode(task.key);if(task.attempts++>=120){this.nodeJump=null;task.finish(`unavailable`);return}this.nodeFrame=requestAnimationFrame(()=>{this.nodeFrame=null;if(this.nodeJump===task)this.landNode()})};loadEarlier=()=>{';
  const navigationIndex = bundle.indexOf(nodeInsertion, bundle.indexOf('var ChatNavigation=class'));
  if (navigationIndex < 0) throw new Error('Harness Chat navigation actions changed. Review the exact message navigation patch.');
  bundle = bundle.slice(0, navigationIndex) + nodeNavigation + bundle.slice(navigationIndex + nodeInsertion.length);

  const viewportInsertion = '}scrollToTurnAtOrAfter(turn){';
  const viewportMethods = '}nodeRow(key,visible){if(this.elements===null)return null;let fallback=null;for(const row of this.elements.list.querySelectorAll(`[data-chat-node-key]`)){if(row.dataset.chatNodeKey!==key)continue;if(visible&&row.closest(`[hidden]`)!==null)continue;if(row.dataset.chatGroupPart===`response`)return row;if(fallback===null)fallback=row}return fallback}revealNode(key){const row=this.nodeRow(key,false);if(row===null)return false;row.dispatchEvent(new Event(`beforematch`,{bubbles:true}));return true}scrollToNode(key,turn){const row=this.nodeRow(key,true);if(row===null)return null;const body=row.closest(`[data-step-process-body]`);if(body!==null&&body.scrollHeight>body.clientHeight){const bodyRect=body.getBoundingClientRect();const rowRect=row.getBoundingClientRect();if(rowRect.top<bodyRect.top+8||rowRect.bottom>bodyRect.bottom-8)body.scrollTop+=rowRect.top-bodyRect.top-16}return this.align(row,24,turn)}markNode(key){if(this.elements===null)return;for(const row of this.elements.list.querySelectorAll(`[data-dsh-office-message-target]`))delete row.dataset.dshOfficeMessageTarget;const row=this.nodeRow(key,true);if(row===null)return;row.dataset.dshOfficeMessageTarget=``;setTimeout(()=>{if(row.dataset.dshOfficeMessageTarget!==void 0)delete row.dataset.dshOfficeMessageTarget},3000)}scrollToTurnAtOrAfter(turn){';
  const viewportIndex = bundle.indexOf(viewportInsertion, bundle.indexOf('var ChatViewport=class'));
  if (viewportIndex < 0) throw new Error('Harness Chat viewport navigation changed. Review the exact message navigation patch.');
  bundle = bundle.slice(0, viewportIndex) + viewportMethods + bundle.slice(viewportIndex + viewportInsertion.length);

  const scrollReturn = 'navigateToTurn:navigation.navigateToTurn,loadEarlier:navigation.loadEarlier,';
  const scrollReturnPatched = 'navigateToTurn:navigation.navigateToTurn,navigateToNode:navigation.navigateToNode,cancelNode:navigation.cancelNode,loadEarlier:navigation.loadEarlier,';
  if (!bundle.includes(scrollReturn)) throw new Error('Harness Chat scroll face changed. Review the exact message navigation patch.');
  bundle = bundle.replace(scrollReturn, scrollReturnPatched);

  const chatViewMarker = 'const MOTION_TAIL_MS=800;function ChatView(';
  // SessionFace.loadThrough has no AbortSignal. Cancellation therefore fences every
  // observable effect immediately; an already-started shared history pull may finish in the background.
  const controller = `const DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2=${JSON.stringify(requestEvent)},DSH_OFFICE_CANCEL_CHAT_MESSAGE_V2=${JSON.stringify(cancelEvent)},DSH_OFFICE_CHAT_MESSAGE_RESULT_V2=${JSON.stringify(resultEvent)};const officeChatMessageNavigation=(()=>{let pending=null;const listeners=new Map;return{set(target){pending?.finish(\`superseded\`);pending=target;listeners.get(target.sessionId)?.deliver()},cancel(requestId,status){if(pending?.requestId===requestId){const target=pending;pending=null;target.finish(status)}for(const listener of listeners.values())listener.cancel(requestId,status)},subscribe(sessionId,receive,cancel){const listener={deliver:()=>{if(pending?.sessionId!==sessionId)return;const target=pending;pending=null;receive(target)},cancel};listeners.set(sessionId,listener);listener.deliver();return()=>{if(listeners.get(sessionId)===listener)listeners.delete(sessionId)}}}})();function officeChatMessageTarget(snapshot,sequence){for(const node of snapshot.nodes.values()){const matches=(node.kind===\`user\`||node.kind===\`steering\`)&&node.data.seq===sequence||node.kind===\`assistant-step\`&&node.data.finalNode?.seq===sequence;if(!matches)continue;const location=node.location;if(location.kind===\`turn\`||location.kind===\`step\`)return{key:node.key,turn:location.turn.turn}}return null}function officeChatHistoryIdle(session,task){if(task.cancelled)return Promise.resolve(false);if(!session.getSnapshot().loadingOlder)return Promise.resolve(true);return new Promise(resolve=>{let stop=()=>{};let settled=false;const check=()=>{if(settled||!task.cancelled&&session.getSnapshot().loadingOlder)return;settled=true;stop();task.waiters.delete(check);resolve(!task.cancelled)};task.waiters.add(check);stop=session.subscribe(check);check()})}function officeChatEventFloor(binding){const entries=binding.eventSource.getSnapshot().entries;if(!Array.isArray(entries))return Number.POSITIVE_INFINITY;let floor=Number.POSITIVE_INFINITY;for(const entry of entries){const seq=entry?.type===\`event\`?entry.event?.seq:void 0;if(Number.isSafeInteger(seq)&&seq>=0)floor=Math.min(floor,seq)}return floor}function installOfficeChatMessageNavigation(ctx,chatSource){const tasks=new Map;const cancelTask=(task,status)=>{if(task.cancelled)return;task.cancelled=true;for(const wake of[...task.waiters])wake();officeChatMessageNavigation.cancel(task.requestId,status);task.finish(status)};const cancelAll=status=>{for(const task of[...tasks.values()])cancelTask(task,status)};const receive=event=>{const value=event.detail;if(!value||typeof value!==\`object\`||typeof value.requestId!==\`string\`||value.requestId.length<8||value.requestId.length>256||typeof value.sessionId!==\`string\`||value.sessionId.length<1||value.sessionId.length>256||!Number.isSafeInteger(value.sequence)||value.sequence<0)return;cancelAll(\`superseded\`);let finished=false;const task={requestId:value.requestId,cancelled:false,waiters:new Set,finish:status=>{if(finished)return;finished=true;tasks.delete(value.requestId);window.dispatchEvent(new CustomEvent(DSH_OFFICE_CHAT_MESSAGE_RESULT_V2,{detail:{requestId:value.requestId,sessionId:value.sessionId,sequence:value.sequence,status}}))}};tasks.set(value.requestId,task);let reference;try{reference=ctx.sessions.retain(value.sessionId,{source:\`controllerOperation\`})}catch{task.finish(\`unavailable\`);return}void reference.ready.then(async binding=>{const source=chatSource(binding);const stop=source.subscribe(()=>{});try{let target=null;let attempts=0;const deadline=Date.now()+15000;while(target===null&&!task.cancelled){if(!await officeChatHistoryIdle(binding.session,task)||task.cancelled)return;target=officeChatMessageTarget(source.getSnapshot(),value.sequence);if(target!==null)break;const snapshot=binding.session.getSnapshot();if(officeChatEventFloor(binding)<=value.sequence||!snapshot.hasMore){task.finish(\`unavailable\`);return}if(snapshot.historyLoadStatus===\`error\`){task.finish(\`error\`);return}if(attempts++>=128||Date.now()>=deadline){task.finish(\`interrupted\`);return}await binding.session.loadThrough(SessionSeq(value.sequence));if(task.cancelled)return;await new Promise(resolve=>setTimeout(resolve,0))}if(target===null||task.cancelled)return;window.dispatchEvent(new CustomEvent(DSH_OFFICE_CHAT_MESSAGE_RESULT_V2,{detail:{requestId:value.requestId,sessionId:value.sessionId,sequence:value.sequence,status:\`opening\`}}));if(task.cancelled)return;ctx.uiWorkspace.openSession(value.sessionId);if(task.cancelled)return;officeChatMessageNavigation.set({...target,requestId:value.requestId,sessionId:value.sessionId,finish:task.finish})}finally{stop()}}).catch(()=>{if(!task.cancelled)task.finish(\`error\`)}).finally(()=>{reference.release()})};const cancel=event=>{const value=event.detail;if(!value||typeof value!==\`object\`||typeof value.requestId!==\`string\`)return;const task=tasks.get(value.requestId);if(task!==void 0)cancelTask(task,\`interrupted\`);else officeChatMessageNavigation.cancel(value.requestId,\`interrupted\`)};window.addEventListener(DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2,receive);window.addEventListener(DSH_OFFICE_CANCEL_CHAT_MESSAGE_V2,cancel);return()=>{cancelAll(\`interrupted\`);window.removeEventListener(DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2,receive);window.removeEventListener(DSH_OFFICE_CANCEL_CHAT_MESSAGE_V2,cancel)}}${chatViewMarker}`;
  if (!bundle.includes(chatViewMarker)) throw new Error('Harness Chat view changed. Review the exact message navigation patch.');
  bundle = bundle.replace(chatViewMarker, controller);

  const viewScroll = 'loadedTurns:turnNavigationItems,transcriptView});const interactionSurfaceRef=';
  const viewScrollPatched = 'loadedTurns:turnNavigationItems,transcriptView});(0,react.useLayoutEffect)(()=>officeChatMessageNavigation.subscribe(sessionId,target=>{if(nodeStore.get(target.key)===void 0){target.finish(`unavailable`);return}scroll.navigateToNode(target.requestId,target.key,target.turn,target.finish)},(requestId,status)=>{scroll.cancelNode(requestId,status)}),[sessionId,nodeStore,scroll.navigateToNode,scroll.cancelNode]);const interactionSurfaceRef=';
  if (!bundle.includes(viewScroll)) throw new Error('Harness Chat view scroll binding changed. Review the exact message navigation patch.');
  bundle = bundle.replace(viewScroll, viewScrollPatched);

  const applyController = 'return source};registerConversationNodes(ctx);';
  const applyControllerPatched = 'return source};ctx.effect(()=>installOfficeChatMessageNavigation(ctx,chatSource),`ui-chat: Office exact message navigation`);registerConversationNodes(ctx);';
  if (!bundle.includes(applyController)) throw new Error('Harness Chat apply lifecycle changed. Review the exact message navigation patch.');
  bundle = bundle.replace(applyController, applyControllerPatched);

  new Script(bundle, { filename: String(path) });
  await writeFile(path, bundle);
}
