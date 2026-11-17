import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Native runtime preparation module.
import { patchChatMessageNavigation } from '../runtime/patch-chat-message-navigation.mjs';

const pinnedFixture = 'var ChatNavigation=class{viewport;reading;input;onBusyTurn;onHistoryIntent;jump=null;settleFrame=null;historyFrame=null;historyIntent=`none`;historyRequested=false;constructor(viewport,reading){this.viewport=viewport;this.reading=reading}cancelFrame(){}clearTask(){this.cancelFrame();this.jump=null;this.viewport.stopPreserving();this.viewport.cancelHistoryPrepend()}cancel(){this.clearTask()};loadEarlier=()=>{}};var ChatViewport=class{scrollToTurn(turn){}scrollToTurnAtOrAfter(turn){}};function useChatScroll(){const navigation={navigateToTurn(){},loadEarlier(){}};return{navigateToTurn:navigation.navigateToTurn,loadEarlier:navigation.loadEarlier,}}const MOTION_TAIL_MS=800;function ChatView(){const sessionId=`session`,nodeStore={get(){}},turnNavigationItems=[],transcriptView=null;const scroll=useChatScroll({loadedTurns:turnNavigationItems,transcriptView});const interactionSurfaceRef=null;return interactionSurfaceRef}function apply(ctx){const chatSource=binding=>{let source=binding.chatSource;return source};registerConversationNodes(ctx);}';

describe('native exact Chat message navigation patch', () => {
  it('patches the pinned bundle once and keeps all DOM work in the native Chat package', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-chat-message-patch-'));
    const path = join(directory, 'client.js');
    try {
      await writeFile(path, pinnedFixture);
      await patchChatMessageNavigation(path);
      const once = await readFile(path, 'utf8');
      await patchChatMessageNavigation(path);
      expect(await readFile(path, 'utf8')).toBe(once);
      execFileSync(process.execPath, ['--check', path]);
      expect(once).toContain('DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2');
      expect(once).toContain('DSH_OFFICE_CANCEL_CHAT_MESSAGE_V2');
      expect(once).toContain('await binding.session.loadThrough(SessionSeq(value.sequence))');
      expect(once).toContain('officeChatHistoryIdle(binding.session,task)');
      expect(once).toContain('node.data.finalNode?.seq===sequence');
      expect(once).toContain('(node.kind===`user`||node.kind===`steering`)&&node.data.seq===sequence');
      expect(once).toContain('navigateToNode:navigation.navigateToNode,cancelNode:navigation.cancelNode');
      expect(once).toContain('this.viewport.revealNode(task.key)');
      expect(once).toContain('this.reading.acceptNavigation(landing)');
      expect(once).toContain('ctx.effect(()=>installOfficeChatMessageNavigation(ctx,chatSource)');
      expect(once.match(/const DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2=/gu)).toHaveLength(1);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('fails without changing an unrecognised upstream Chat bundle', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-chat-message-drift-'));
    const path = join(directory, 'client.js');
    try {
      const changed = 'function changedChat() {}';
      await writeFile(path, changed);
      await expect(patchChatMessageNavigation(path)).rejects.toThrow('Harness Chat navigation changed');
      expect(await readFile(path, 'utf8')).toBe(changed);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('rejects a bundle that carries the marker without the complete patch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-chat-message-partial-'));
    const path = join(directory, 'client.js');
    try {
      const partial = 'const DSH_OFFICE_CHAT_MESSAGE_NAVIGATION_V2=`partial`;';
      await writeFile(path, partial);
      await expect(patchChatMessageNavigation(path)).rejects.toThrow('partially patched');
      expect(await readFile(path, 'utf8')).toBe(partial);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('survives repeated ordinary history-load collisions and cancellation while waiting', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-chat-message-runtime-'));
    const path = join(directory, 'client.js');
    try {
      await writeFile(path, pinnedFixture);
      await patchChatMessageNavigation(path);
      const source = await readFile(path, 'utf8');
      const listeners = new Map<string, Set<(event: { detail: unknown }) => void>>();
      const window = {
        addEventListener(type: string, listener: (event: { detail: unknown }) => void) { const set = listeners.get(type) ?? new Set(); set.add(listener); listeners.set(type, set); },
        removeEventListener(type: string, listener: (event: { detail: unknown }) => void) { listeners.get(type)?.delete(listener); },
        dispatchEvent(event: { type: string; detail: unknown }) { for (const listener of listeners.get(event.type) ?? []) listener(event); },
      };
      class CustomEvent { readonly type: string; readonly detail: unknown; constructor(type: string, init: { detail: unknown }) { this.type = type; this.detail = init.detail; } }
      const sessionListeners = new Set<() => void>();
      let loadingOlder = false; let historyLoadStatus = 'idle'; let hasMore = true; let calls = 0;
      let entries: unknown[] = [];
      let nodes: unknown[] = [];
      const binding = {
        eventSource: { getSnapshot: () => ({ entries }) },
        chatSource: { getSnapshot: () => ({ nodes: { values: () => nodes } }), subscribe: () => () => undefined },
        session: {
          getSnapshot: () => ({ loadingOlder, historyLoadStatus, hasMore }),
          subscribe(listener: () => void) { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; },
          async loadThrough() {
            calls += 1;
            if (calls <= 3) {
              loadingOlder = true; historyLoadStatus = 'loading';
              queueMicrotask(() => { loadingOlder = false; historyLoadStatus = 'idle'; for (const listener of sessionListeners) listener(); });
              return;
            }
            entries = [{ type: 'event', event: { seq: 5 } }];
            nodes = [{ kind: 'user', key: 'user-5', data: { seq: 5 }, location: { kind: 'turn', turn: { turn: 2 } } }];
            hasMore = false;
          },
        },
      };
      const opened: string[] = [];
      const effects: (() => void)[] = [];
      const ctx = {
        effect(setup: () => (() => void)) { effects.push(setup()); },
        sessions: { retain: () => ({ ready: Promise.resolve(binding), release() {} }) },
        uiWorkspace: { openSession(id: string) { opened.push(id); } },
      };
      runInNewContext(`${source};apply(ctx)`, {
        ctx, window, CustomEvent, SessionSeq: (value: number) => value, registerConversationNodes() {},
        setTimeout, clearTimeout, queueMicrotask, Date, Number, Map, Set, Promise,
      });
      const results: { status?: unknown }[] = [];
      window.addEventListener('dsh-office:open-chat-message-result', event => { results.push(event.detail as { status?: unknown }); });
      window.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: 'request-1234', sessionId: 'session-1', sequence: 5 } }));
      await expect.poll(() => results.some(result => result.status === 'opening')).toBe(true);
      expect(calls).toBe(4);
      expect(opened).toEqual(['session-1']);
      expect(results.some(result => result.status === 'unavailable')).toBe(false);

      window.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: 'request-missing', sessionId: 'session-1', sequence: 1 } }));
      await expect.poll(() => results.some(result => result.status === 'unavailable')).toBe(true);
      expect(opened).toEqual(['session-1']);

      loadingOlder = true; historyLoadStatus = 'loading';
      window.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId: 'request-5678', sessionId: 'session-2', sequence: 1 } }));
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('dsh-office:cancel-chat-message', { detail: { requestId: 'request-5678', sessionId: 'session-2', sequence: 1 } }));
      await expect.poll(() => results.some(result => result.status === 'interrupted')).toBe(true);
      expect(opened).toEqual(['session-1']);
      for (const dispose of effects) dispose();
    } finally { await rm(directory, { recursive: true }); }
  });

  it('cancels a delivered folded-row retry before its animation frame can land', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-chat-message-raf-'));
    const path = join(directory, 'client.js');
    try {
      await writeFile(path, pinnedFixture);
      await patchChatMessageNavigation(path);
      const source = await readFile(path, 'utf8');
      let frame: (() => void) | undefined;
      const Navigation = runInNewContext(`${source};ChatNavigation`, {
        requestAnimationFrame(callback: () => void) { frame = callback; return 1; },
        cancelAnimationFrame() { frame = undefined; }, setTimeout,
      }) as new (viewport: unknown, reading: unknown) => {
        navigateToNode(requestId: string, key: string, turn: number, finish: (status: string) => void): void;
        cancelNode(requestId: string, status?: string): boolean;
      };
      let scrollAttempts = 0;
      const viewport = {
        scrollToNode() { scrollAttempts += 1; return null; }, revealNode() { return true; }, markNode() {},
        stopPreserving() {}, cancelHistoryPrepend() {},
      };
      const statuses: string[] = [];
      const navigation = new Navigation(viewport, { pauseFollowing() {}, acceptNavigation() {} });
      navigation.navigateToNode('request-folded', 'node-1', 1, status => { statuses.push(status); });
      expect(scrollAttempts).toBe(1);
      expect(frame).toBeDefined();
      expect(navigation.cancelNode('request-folded')).toBe(true);
      frame?.();
      expect(statuses).toEqual(['interrupted']);
      expect(scrollAttempts).toBe(1);
    } finally { await rm(directory, { recursive: true }); }
  });
});
