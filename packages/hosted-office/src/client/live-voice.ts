import { normaliseLiveVoiceHandoff, type LiveVoiceHandoff } from '../live-voice-workflows.js';
import type { OfficeContext, ReactModule } from './client-types.js';
import type { SnapshotStore } from './launch-intent.js';
import { createLiveVoiceAudio, liveVoiceBrowserUrl, type LiveVoiceAudio } from './live-voice-audio.js';

type VoicePhase = 'idle' | 'connecting' | 'listening' | 'working' | 'speaking' | 'draining' | 'completed' | 'error';

interface VoiceView {
  phase: VoicePhase;
  status: string;
  handoffs: readonly LiveVoiceHandoff[];
}

interface LiveVoiceServerEvent {
  type: 'ready' | 'transcript' | 'thinking' | 'working' | 'reply' | 'speaking' | 'idle' | 'draining' | 'done' | 'error'
    | 'property_intake' | 'speech_started';
  text?: string;
  final?: boolean;
  playbackTiming?: boolean;
  playbackSegment?: string;
  handoffs?: readonly LiveVoiceHandoff[];
  workspacePending?: boolean;
  activitySound?: boolean;
  active?: boolean;
}

const SERVER_EVENTS = new Set<LiveVoiceServerEvent['type']>([
  'ready', 'transcript', 'thinking', 'working', 'reply', 'speaking', 'idle', 'draining', 'done', 'error',
  'property_intake', 'speech_started',
]);

const initialView = (): VoiceView => ({ phase: 'idle', status: '', handoffs: [] });
const TEMPORARY_VOICE_DISCLOSURE = 'AI voice. Speech-to-text helps Reagent check Eircodes during the call. Voice turns are temporary. Actions you review and save stay in Reagent. Speech and model providers process audio and context.';
const TRANSCRIBED_VOICE_DISCLOSURE = 'AI voice. A transcript of this spoken exchange will be saved privately as a Reagent conversation and can be reviewed or deleted. Raw audio remains temporary. Speech and model providers process audio and context.';

/** Parse the narrow server event protocol and discard unrecognised navigation. */
export function parseLiveVoiceServerEvent(value: unknown): LiveVoiceServerEvent | undefined {
  if (typeof value !== 'object' || value === null || !('type' in value)
    || typeof value.type !== 'string' || !SERVER_EVENTS.has(value.type as LiveVoiceServerEvent['type'])) return undefined;
  const input = value as {
    type: LiveVoiceServerEvent['type']; text?: unknown; final?: unknown; playbackTiming?: unknown;
    playbackSegment?: unknown; handoffs?: unknown; workspacePending?: unknown; activitySound?: unknown; active?: unknown;
  };
  if (input.text !== undefined && (typeof input.text !== 'string' || input.text.length > 24_000)) return undefined;
  if (input.playbackSegment !== undefined
    && (typeof input.playbackSegment !== 'string' || !input.playbackSegment || input.playbackSegment.length > 128)) return undefined;
  const handoffs = Array.isArray(input.handoffs)
    ? input.handoffs.map(normaliseLiveVoiceHandoff).filter((item): item is LiveVoiceHandoff => item !== undefined).slice(0, 4)
    : undefined;
  return {
    type: input.type,
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(typeof input.final === 'boolean' ? { final: input.final } : {}),
    ...(typeof input.playbackTiming === 'boolean' ? { playbackTiming: input.playbackTiming } : {}),
    ...(typeof input.playbackSegment === 'string' ? { playbackSegment: input.playbackSegment } : {}),
    ...(typeof input.workspacePending === 'boolean' ? { workspacePending: input.workspacePending } : {}),
    ...(typeof input.activitySound === 'boolean' ? { activitySound: input.activitySound } : {}),
    ...(typeof input.active === 'boolean' ? { active: input.active } : {}),
    ...(handoffs === undefined ? {} : { handoffs }),
  };
}

export const LIVE_VOICE_CSS = `
.dsh-live-voice-start{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:34px;padding:0 10px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:600 12px/16px var(--dsh-font-family-text,system-ui);cursor:pointer;white-space:nowrap}
.dsh-live-voice-start:hover:not(:disabled){background:var(--office-tint,var(--dsw-alias-interactive-bg-hover));color:var(--office-accent,var(--dsw-alias-state-business-primary))}.dsh-live-voice-start:disabled{cursor:default;opacity:.45}
.dsh-live-voice-start:focus-visible,.dsh-live-voice button:focus-visible,.dsh-live-voice a:focus-visible{outline:2px solid var(--office-accent,var(--dsw-focus-ring-color));outline-offset:2px}
div:has(>div>.dsh-live-voice){flex:1;min-width:0;margin-left:0}div:has(>.dsh-live-voice){flex:1;min-width:0;max-width:100%}
.dsh-live-voice{box-sizing:border-box;display:grid;gap:8px;width:min(460px,100%);max-width:100%;min-width:0;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 8px 28px #0002;font:13px/18px var(--dsh-font-family-text,system-ui)}
.dsh-live-voice__top{display:flex;align-items:center;gap:8px;min-width:0}.dsh-live-voice__pulse{flex:none;width:8px;height:8px;border-radius:50%;background:var(--office-accent,var(--dsw-alias-state-business-primary));box-shadow:0 0 0 4px var(--office-tint,transparent)}
.dsh-live-voice__status{overflow:hidden;min-width:0;text-overflow:ellipsis;white-space:nowrap;font-weight:650}.dsh-live-voice__temporary{margin-left:auto;color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap}
.dsh-live-voice__status[role=alert]{white-space:normal;overflow-wrap:anywhere}
.dsh-live-voice__handoffs{display:flex;flex-wrap:wrap;gap:6px}.dsh-live-voice__handoffs a{min-height:30px;padding:5px 9px;border:.5px solid var(--dsw-alias-border-l3);border-radius:7px;color:var(--office-accent,var(--dsw-alias-state-business-primary));font-weight:600;text-decoration:none}.dsh-live-voice__handoffs a:hover{background:var(--office-tint,var(--dsw-alias-interactive-bg-hover))}
.dsh-live-voice__footer{display:flex;align-items:center;gap:8px}.dsh-live-voice__disclosure{margin:0 auto 0 0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:15px}.dsh-live-voice__footer button{min-height:34px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:inherit;font:600 12px/16px var(--dsh-font-family-text,system-ui);cursor:pointer;white-space:nowrap}.dsh-live-voice__footer button:hover{background:var(--dsw-alias-interactive-bg-hover)}.dsh-live-voice__footer .dsh-live-voice__stop{color:var(--dsw-alias-state-error-primary,#b42318)}
.dsh-live-voice__sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
@media (max-width:820px), (pointer:coarse) {
  .dsh-live-voice-start,.dsh-live-voice__footer button,.dsh-live-voice__handoffs a {
    min-width:44px;
    min-height:44px;
  }
  .dsh-live-voice__handoffs a {display:inline-flex;align-items:center}
}
@media (max-width:820px) {
  /* Let the expanded activity take a full row below the native toolbar. */
  [data-composer-card] div:has(> div > div > [data-slot="conversation.input.activity"] > .dsh-live-voice) {
    flex-wrap:wrap;
  }
  [data-composer-card] div:has(> div > [data-slot="conversation.input.activity"] > .dsh-live-voice) {
    display:contents;
  }
  [data-composer-card] div:has(> [data-slot="conversation.input.activity"] > .dsh-live-voice) {
    flex:0 0 100%;
    order:1;
  }
  [data-composer-card] div:has(> div > [data-slot="conversation.input.activity"] > .dsh-live-voice)
    > [data-slot="conversation.input.voice"] > .dsh-composer-mic {margin-inline-start:auto}
  .dsh-live-voice {
    width:100%;
    grid-template-columns:minmax(0,1fr);
    padding:12px;
    box-shadow:none;
    scroll-margin-block:8px;
  }
  .dsh-live-voice__top {
    display:grid;
    grid-template-columns:8px minmax(0,1fr);
    align-items:start;
    gap:4px 8px;
  }
  .dsh-live-voice__pulse {margin-top:6px}
  .dsh-live-voice__status {white-space:normal;overflow-wrap:anywhere;font-size:14px;line-height:20px}
  .dsh-live-voice__temporary {grid-column:2;margin-inline-start:0}
  .dsh-live-voice__footer {flex-wrap:wrap;justify-content:flex-end}
  .dsh-live-voice__disclosure {flex-basis:100%;font-size:12px;line-height:17px}
}
`;

function socketUrl(): string {
  const url = new URL(liveVoiceBrowserUrl('api/voice/live'));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

function mergeHandoffs(current: readonly LiveVoiceHandoff[], incoming: readonly LiveVoiceHandoff[] | undefined): readonly LiveVoiceHandoff[] {
  if (!incoming?.length) return current;
  const key = (item: LiveVoiceHandoff) => 'conversationId' in item ? `conversation:${item.conversationId}` : item.destination;
  const keyed = new Map(current.map(item => [key(item), item]));
  for (const item of incoming) keyed.set(key(item), item);
  return [...keyed.values()].slice(-4);
}

export function createComposerLiveVoice(
  React: ReactModule,
  contextStore: SnapshotStore<OfficeContext | null>,
  panelInfo: SnapshotStore<{ activePanelId: string | null }>,
  navigate: (destination: string) => Promise<void>,
  openSession: (sessionId: string) => void,
  prepareTaskDraft: (sessionId: string, prompt: string) => 'applied' | 'preserved' | 'blocked',
): (props: Record<string, unknown>) => unknown {
  const { createElement: h } = React;
  function LiveVoice(props: Record<string, unknown>): unknown {
    const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
    const enabled = context?.capabilities?.liveVoice === true;
    const transcription = context?.capabilities?.liveVoiceTranscription === true;
    const disclosure = transcription ? TRANSCRIBED_VOICE_DISCLOSURE : TEMPORARY_VOICE_DISCLOSURE;
    const locked = props['locked'] !== false;
    const sourceSessionId = typeof props['composerSessionId'] === 'string' ? props['composerSessionId'] : undefined;
    const disclosureId = React.useId();
    const onActiveChange = typeof props['onActiveChange'] === 'function'
      ? props['onActiveChange'] as (active: boolean) => void : () => undefined;
    const [view, setViewState] = React.useState<VoiceView>(initialView);
    const viewRef = React.useRef(view);
    const voicePanel = React.useRef<HTMLElement | null>(null);
    const socket = React.useRef<WebSocket | undefined>(undefined);
    const audio = React.useRef<LiveVoiceAudio | undefined>(undefined);
    const generation = React.useRef(0);
    const deliberateClose = React.useRef(false);
    const serverError = React.useRef<string | undefined>(undefined);
    const acceptAudio = React.useRef(false);
    const resultPolicy = React.useRef<'auto' | 'preserve' | 'discard'>('auto');
    const stopRequested = React.useRef(false);
    const playbackTiming = React.useRef(false);

    const setView = (next: VoiceView | ((current: VoiceView) => VoiceView)) => {
      const value = typeof next === 'function' ? next(viewRef.current) : next;
      viewRef.current = value;
      setViewState(value);
    };
    const send = (message: Record<string, unknown>) => {
      if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
    };
    const releaseMedia = () => {
      const active = audio.current;
      audio.current = undefined;
      active?.release();
    };
    const finish = () => {
      deliberateClose.current = true;
      generation.current += 1;
      releaseMedia();
      acceptAudio.current = false;
      socket.current?.close(1000, 'Voice session finished');
      socket.current = undefined;
      onActiveChange(false);
      setView(initialView());
    };
    const fail = (status: string, connection?: WebSocket) => {
      deliberateClose.current = true;
      generation.current += 1;
      acceptAudio.current = false;
      releaseMedia();
      const activeConnection = connection ?? socket.current;
      if (!connection || socket.current === connection) socket.current = undefined;
      try { activeConnection?.close(); } catch { /* A failed transport may already be closed. */ }
      onActiveChange(false);
      setView({ phase: 'error', status, handoffs: [] });
    };
    const complete = () => {
      const current = viewRef.current;
      if (stopRequested.current || resultPolicy.current !== 'preserve' || current.handoffs.length === 0) {
        finish();
        return;
      }
      deliberateClose.current = true;
      generation.current += 1;
      releaseMedia();
      acceptAudio.current = false;
      socket.current?.close(1000, 'Voice session completed');
      socket.current = undefined;
      onActiveChange(false);
      resultPolicy.current = 'discard';
      setView({ phase: 'completed', status: 'Voice complete', handoffs: current.handoffs });
    };
    const endVoice = (stop = false, keepResult = false) => {
      if (viewRef.current.phase === 'idle') return;
      if (viewRef.current.phase === 'completed' || viewRef.current.phase === 'error') { finish(); return; }
      if (stop) {
        stopRequested.current = true;
        resultPolicy.current = 'discard';
      } else if (keepResult) {
        resultPolicy.current = 'preserve';
      } else {
        resultPolicy.current = 'discard';
      }
      if (viewRef.current.phase === 'draining') {
        if (stop) {
          send({ type: 'stop' });
          setView({ phase: 'draining', status: 'Stopping work…', handoffs: [] });
        } else {
          setView({ phase: 'draining', status: viewRef.current.status, handoffs: [] });
        }
        return;
      }
      releaseMedia();
      acceptAudio.current = false;
      if (viewRef.current.phase === 'connecting') {
        deliberateClose.current = true;
        generation.current += 1;
        socket.current?.close(1000, 'Voice session cancelled');
        socket.current = undefined;
        onActiveChange(false);
        setView(initialView());
        return;
      }
      send({ type: stop ? 'stop' : 'end' });
      const current = viewRef.current;
      setView({ phase: 'draining', status: stop ? 'Stopping work…' : 'Voice ended. Finishing accepted work…',
        handoffs: keepResult ? current.handoffs : [] });
    };

    const handleEvent = (event: LiveVoiceServerEvent) => {
      if (event.type === 'done') { complete(); return; }
      if (viewRef.current.phase === 'draining' && !['draining', 'error', 'reply'].includes(event.type)) return;
      if (event.type === 'reply' && (stopRequested.current
        || viewRef.current.phase === 'draining' && resultPolicy.current !== 'preserve')) return;
      if (event.type === 'error') {
        serverError.current = event.text || 'Live voice could not continue.';
        if (viewRef.current.phase === 'draining') {
          setView(current => ({ ...current, status: serverError.current! }));
        } else {
          audio.current?.stopActivitySound();
          audio.current?.stopPlayback();
          acceptAudio.current = false;
          setView(current => ({ ...current, phase: 'listening', status: serverError.current! }));
        }
        return;
      }
      const current = viewRef.current;
      const handoffs = mergeHandoffs(current.handoffs, event.handoffs);
      if (event.type === 'ready') {
        serverError.current = undefined;
        playbackTiming.current = event.playbackTiming === true;
        acceptAudio.current = false;
        setView({ ...current, phase: 'listening', status: 'Listening', handoffs });
      } else if (event.type === 'transcript') {
        // Older servers may still stream transcript text during a staggered release.
        // Keep it out of visual state while retaining the final-turn status.
        if (event.final) setView({ ...current, phase: 'working', status: 'Working…', handoffs: [] });
      } else if (event.type === 'thinking') {
        setView({ ...current, phase: 'working', status: 'Working…', handoffs });
      } else if (event.type === 'working') {
        if (event.activitySound === true) audio.current?.startActivitySound();
        else if (event.activitySound === false || event.workspacePending === false) audio.current?.stopActivitySound();
      } else if (event.type === 'reply') {
        // A background handoff can arrive while a newer reply is speaking.
        setView({ ...current, handoffs });
      } else if (event.type === 'speaking') {
        audio.current?.stopActivitySound();
        audio.current?.beginPlaybackSegment(event.playbackSegment);
        acceptAudio.current = true;
        setView({ ...current, phase: 'speaking', status: 'Reagent is speaking', handoffs });
      } else if (event.type === 'idle') {
        audio.current?.stopActivitySound();
        serverError.current = undefined;
        acceptAudio.current = false;
        setView({ ...current, phase: 'listening', status: 'Listening', handoffs });
      } else if (event.type === 'draining') {
        if (resultPolicy.current === 'auto') resultPolicy.current = 'preserve';
        acceptAudio.current = false;
        releaseMedia();
        setView({ ...current, phase: 'draining', status: event.text || 'Finishing accepted work…',
          handoffs: resultPolicy.current === 'preserve' ? current.handoffs : [] });
      }
    };

    const start = async () => {
      if (!enabled || locked || viewRef.current.phase !== 'idle') return;
      const activeGeneration = generation.current + 1;
      generation.current = activeGeneration;
      deliberateClose.current = false;
      serverError.current = undefined;
      resultPolicy.current = 'auto';
      stopRequested.current = false;
      playbackTiming.current = false;
      onActiveChange(true);
      setView({ phase: 'connecting', status: 'Connecting live voice…', handoffs: [] });
      let connection: WebSocket;
      try {
        connection = new WebSocket(socketUrl());
      } catch {
        fail('Live voice could not connect. You can continue by typing.');
        return;
      }
      socket.current = connection;
      connection.binaryType = 'arraybuffer';
      let serverReady = false;
      let mediaStarted = false;
      let propertyIntake = false;
      const media = createLiveVoiceAudio({
        audio: bytes => {
          if (serverReady && generation.current === activeGeneration && connection.readyState === WebSocket.OPEN) connection.send(bytes);
        },
        speechStarted: () => {
          if (!serverReady || generation.current !== activeGeneration) return;
          if (propertyIntake) return;
          const phase = viewRef.current.phase;
          media.stopActivitySound();
          if (viewRef.current.phase !== 'draining') {
            setView({ ...viewRef.current, handoffs: [] });
          }
          const beforePlayback = playbackTiming.current && phase === 'working';
          if (beforePlayback || media.playing || phase === 'speaking') {
            acceptAudio.current = false;
            const interrupted = media.stopPlayback();
            if (connection.readyState === WebSocket.OPEN) {
              connection.send(JSON.stringify(playbackTiming.current
                ? { type: 'interrupt', ...interrupted, ...(beforePlayback ? { beforePlayback: true } : {}) }
                : { type: 'interrupt' }));
            }
          }
        },
        speechEnded: () => {
          if (!serverReady || generation.current !== activeGeneration || viewRef.current.phase === 'draining') return;
          if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'commit' }));
          if (!propertyIntake) setView(current => current.phase === 'draining' ? current : { ...current, phase: 'working', status: 'Working…' });
        },
        interrupted: () => {
          audio.current = undefined;
          acceptAudio.current = false;
          if (resultPolicy.current === 'auto') resultPolicy.current = 'preserve';
          if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'end' }));
          const current = viewRef.current;
          const keepResult = resultPolicy.current === 'preserve';
          setView({ phase: 'draining', status: 'The microphone disconnected. Finishing accepted work…',
            handoffs: keepResult ? current.handoffs : [] });
        },
      });
      audio.current = media;
      try {
        media.prepare();
      } catch {
        fail('Live voice is unavailable in this browser.', connection);
        return;
      }
      connection.addEventListener('open', () => {
        if (generation.current !== activeGeneration || socket.current !== connection) return;
        connection.send(JSON.stringify({
          type: 'start', ...(sourceSessionId ? { sourceSessionId } : {}),
          ...(transcription ? { transcription: true } : {}),
          workspaceId: context.workspaceId, organisationId: context.organisationId,
        }));
      });
      connection.addEventListener('message', message => {
        if (generation.current !== activeGeneration) return;
        if (message.data instanceof ArrayBuffer) {
          if (acceptAudio.current && viewRef.current.phase !== 'draining') media.play(message.data);
          return;
        }
        if (typeof message.data !== 'string') return;
        try {
          const parsed = parseLiveVoiceServerEvent(JSON.parse(message.data) as unknown);
          if (!parsed) return;
          if (parsed.type === 'property_intake') { propertyIntake = parsed.active === true; return; }
          if (parsed.type === 'speech_started' && propertyIntake) {
            media.stopActivitySound();
            acceptAudio.current = false;
            if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'interrupt', ...media.stopPlayback() }));
            return;
          }
          handleEvent(parsed);
          if (parsed.type === 'ready' && viewRef.current.phase !== 'draining' && !mediaStarted) {
            serverReady = true;
            mediaStarted = true;
            media.start().catch((error: unknown) => {
              if (generation.current !== activeGeneration || viewRef.current.phase === 'draining' || audio.current !== media) return;
              const permission = error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
              fail(permission ? 'Microphone access was not allowed.' : 'Live voice is unavailable in this browser.', connection);
            });
          }
        } catch { /* Malformed provider details never reach the UI. */ }
      });
      connection.addEventListener('close', () => {
        if (generation.current !== activeGeneration || deliberateClose.current) return;
        fail(serverError.current || 'The live voice connection ended. Accepted work may still finish.', connection);
      });
      connection.addEventListener('error', () => {
        if (generation.current !== activeGeneration) return;
        fail('Live voice could not connect. You can continue by typing.', connection);
      });
    };

    React.useEffect(() => {
      let activePanel = panelInfo.getSnapshot().activePanelId;
      const unsubscribe = panelInfo.subscribe(() => {
        const nextPanel = panelInfo.getSnapshot().activePanelId;
        if (nextPanel === activePanel) return;
        activePanel = nextPanel;
        if (viewRef.current.phase !== 'idle') endVoice(false);
      });
      const hide = () => { if (document.visibilityState === 'hidden' && viewRef.current.phase !== 'idle') endVoice(false); };
      const leave = () => { if (viewRef.current.phase !== 'idle') finish(); };
      document.addEventListener('visibilitychange', hide);
      window.addEventListener('pagehide', leave);
      return () => {
        unsubscribe();
        document.removeEventListener('visibilitychange', hide);
        window.removeEventListener('pagehide', leave);
        generation.current += 1;
        releaseMedia();
        if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ type: 'end' }));
        socket.current?.close();
        socket.current = undefined;
        onActiveChange(false);
      };
    }, []);
    React.useEffect(() => { if ((!enabled || locked) && viewRef.current.phase !== 'idle') finish(); }, [enabled, locked]);
    React.useEffect(() => {
      if (viewRef.current.phase !== 'idle') finish();
    }, [context?.workspaceId, context?.organisationId, context?.userId]);

    const expanded = enabled && view.phase !== 'idle';
    const settled = view.phase === 'error' || view.phase === 'completed';
    React.useLayoutEffect(() => {
      if (expanded && window.matchMedia('(max-width:820px)').matches) {
        voicePanel.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }, [expanded, settled]);

    if (!enabled) return null;
    if (view.phase === 'idle') {
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'dsh-live-voice-start', disabled: locked,
          onClick: () => { start().catch(() => setView({ phase: 'error', status: 'Live voice could not start.', handoffs: [] })); },
          'aria-label': 'Start live voice', 'aria-describedby': disclosureId },
        h('span', { 'aria-hidden': true }, '●'), transcription ? 'Live voice (saves transcript)' : 'Live voice'),
        h('span', { id: disclosureId, className: 'dsh-live-voice__sr' }, disclosure));
    }
    const navigateHandoff = (event: Event, handoff: LiveVoiceHandoff) => {
      event.preventDefault();
      if ('taskPrompt' in handoff) {
        if (!sourceSessionId) return;
        try {
          const result = prepareTaskDraft(sourceSessionId, handoff.taskPrompt);
          if (result === 'applied') {
            endVoice(false);
          } else if (result === 'preserved') {
            setView(current => ({ ...current, status: 'Your existing chat draft was kept. Send or clear it, then try again.' }));
          } else {
            setView(current => ({ ...current, status: 'This chat is not ready for a draft. Try again shortly.' }));
          }
        } catch {
          setView(current => ({ ...current, status: 'The task draft could not be prepared. Try again.' }));
        }
        return;
      }
      endVoice(false);
      if ('conversationId' in handoff) {
        openSession(handoff.conversationId);
        return;
      }
      if ('todoTitle' in handoff) {
        window.dispatchEvent(new CustomEvent('dsh-office:review-voice-todo', { detail: { title: handoff.todoTitle } }));
        return;
      }
      navigate(handoff.destination).catch(() => {
        setView({ phase: 'error', status: 'That Reagent screen is unavailable.', handoffs: [] });
      });
    };
    return h('section', { ref: voicePanel, className: 'dsh-live-voice', 'aria-label': 'Live voice' },
      h('div', { className: 'dsh-live-voice__top' },
        h('span', { className: 'dsh-live-voice__pulse', 'aria-hidden': true }),
        h('span', { className: 'dsh-live-voice__status', role: view.phase === 'error' ? 'alert' : 'status' }, view.status),
        view.phase === 'error' ? null : h('span', { className: 'dsh-live-voice__temporary' },
          transcription ? 'Saved transcript' : 'Temporary conversation')),
      view.handoffs.length ? h('nav', { className: 'dsh-live-voice__handoffs', 'aria-label': 'Continue in Reagent' },
        ...view.handoffs.filter(handoff => !('taskPrompt' in handoff) || sourceSessionId).map(handoff => h('a', {
          key: 'conversationId' in handoff ? `${handoff.destination}-${handoff.conversationId}` : `${handoff.destination}-${handoff.label}`, href: handoff.destination,
          onClick: (event: Event) => navigateHandoff(event, handoff) }, handoff.label))) : null,
      h('div', { className: 'dsh-live-voice__footer' },
        h('p', { className: 'dsh-live-voice__disclosure' }, disclosure),
        view.phase === 'error' || view.phase === 'completed'
          ? h('button', { type: 'button', onClick: finish }, 'Close')
          : h(React.Fragment, null,
            view.phase === 'draining' ? null : h('button', { type: 'button', onClick: () => endVoice(false, true) }, 'End voice'),
            h('button', { type: 'button', className: 'dsh-live-voice__stop', onClick: () => endVoice(true) }, 'Stop work'))));
  }
  return props => h(LiveVoice, { ...props, key: props['composerSessionId'] });
}
