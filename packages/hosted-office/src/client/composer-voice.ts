import type { ReactModule } from './index.js';
import type { SnapshotStore } from './launch-intent.js';
import { createComposerVoiceRecording } from './composer-voice-recording.js';

type VoiceState =
  | { phase: 'starting' | 'recording' | 'stopping' }
  | { phase: 'review'; file: File; url: string }
  | { phase: 'error'; message: string };

interface Capture {
  readonly controller: AbortController;
  readonly recording: ReturnType<typeof createComposerVoiceRecording>;
  url?: string;
}

function releaseCapture(capture: Capture | undefined): void {
  if (!capture) return;
  capture.controller.abort();
  capture.recording.cancel();
  if (capture.url) URL.revokeObjectURL(capture.url);
}

export const VOICE_COMPOSER_CSS = `
.dsh-composer-mic{display:grid;place-items:center;flex:none;width:34px;height:34px;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0}
.dsh-composer-mic:hover:not(:disabled){background:var(--office-tint,var(--dsw-alias-interactive-bg-hover));color:var(--office-accent,var(--dsw-alias-state-business-primary))}
.dsh-composer-mic:disabled{cursor:default;opacity:.45}
.dsh-composer-mic:focus-visible,.dsh-composer-voice button:focus-visible{outline:2px solid var(--office-accent,var(--dsw-focus-ring-color));outline-offset:2px}
.dsh-composer-voice{box-sizing:border-box;width:min(380px,calc(100vw - 32px));max-height:calc(100dvh - 32px);padding:20px;border:1px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:14px/1.45 var(--dsh-font-family-text,system-ui)}
.dsh-composer-voice::backdrop{background:#0006}
.dsh-composer-voice h2{margin:0 0 12px;font-size:18px}
.dsh-composer-voice p{margin:0 0 12px;color:var(--dsw-alias-label-secondary)}
.dsh-composer-voice audio{display:block;width:100%;margin-bottom:12px}
.dsh-composer-voice__actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.dsh-composer-voice__actions button{min-height:44px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.dsh-composer-voice__actions button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-composer-voice__actions button.dsh-composer-voice__primary{background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff)}
.dsh-composer-voice__actions button:disabled{cursor:default;opacity:.45}
@media(max-width:767px){.dsh-composer-mic{width:44px;height:44px}}
`;

export function createComposerVoiceAction(
  React: ReactModule,
  panelInfo: SnapshotStore<{ activePanelId: string | null }>,
): (props: Record<string, unknown>) => unknown {
  const { createElement: h } = React;
  function VoiceAction(props: Record<string, unknown>): unknown {
    const disabled = props.disabled !== false || typeof props.onAttach !== 'function';
    const dialog = React.useRef<HTMLDialogElement | null>(null);
    const current = React.useRef<Capture | undefined>(undefined);
    const [state, setState] = React.useState<VoiceState | null>(null);
    const titleId = React.useId();

    const dismiss = React.useMemo(() => () => {
      const capture = current.current;
      current.current = undefined;
      releaseCapture(capture);
      if (dialog.current?.open) dialog.current.close();
      setState(null);
    }, []);

    React.useEffect(() => {
      let panel = panelInfo.getSnapshot().activePanelId;
      const unsubscribe = panelInfo.subscribe(() => {
        const next = panelInfo.getSnapshot().activePanelId;
        if (next === panel) return;
        panel = next;
        if (current.current) dismiss();
      });
      const hide = () => { if (document.visibilityState === 'hidden' && current.current) dismiss(); };
      document.addEventListener('visibilitychange', hide);
      window.addEventListener('pagehide', dismiss);
      return () => {
        unsubscribe();
        document.removeEventListener('visibilitychange', hide);
        window.removeEventListener('pagehide', dismiss);
        const capture = current.current;
        current.current = undefined;
        releaseCapture(capture);
      };
    }, [dismiss]);

    React.useEffect(() => {
      if (disabled && current.current) dismiss();
    }, [disabled, dismiss]);

    const start = () => {
      const sheet = dialog.current;
      if (!sheet || current.current || disabled) return;
      sheet.showModal();
      const capture = { controller: new AbortController(), recording: createComposerVoiceRecording() } satisfies Capture;
      current.current = capture;
      setState({ phase: 'starting' });
      const showError = (error: unknown) => {
        if (current.current !== capture) return;
        setState({ phase: 'error', message: error instanceof Error ? error.message : 'The voice note could not be recorded.' });
      };
      capture.recording.start(capture.controller.signal).then(() => {
        if (current.current !== capture) return;
        setState({ phase: 'recording' });
        return capture.recording.result.then(file => {
          if (current.current !== capture) return;
          const url = URL.createObjectURL(file);
          current.current.url = url;
          setState({ phase: 'review', file, url });
        });
      }).catch(showError);
    };
    const stop = () => {
      const capture = current.current;
      if (!capture || state?.phase !== 'recording') return;
      setState({ phase: 'stopping' });
      capture.recording.stop().catch(() => undefined);
    };
    const attach = () => {
      if (disabled || state?.phase !== 'review' || typeof props.onAttach !== 'function') return;
      (props.onAttach as (files: readonly File[]) => void)([state.file]);
      dismiss();
    };
    const phase = state?.phase;
    return h(React.Fragment, null,
      h('button', { type: 'button', className: 'dsh-composer-mic', 'aria-label': 'Record voice note', title: 'Record voice note',
        disabled, onClick: start },
      h('svg', { 'aria-hidden': true, viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('rect', { x: 9, y: 2, width: 6, height: 12, rx: 3 }),
      h('path', { d: 'M19 10v2a7 7 0 0 1-14 0v-2m7 9v3m-3 0h6' }))),
      h('dialog', { ref: dialog, className: 'dsh-composer-voice', 'aria-labelledby': titleId,
        onCancel: (event: Event) => { event.preventDefault(); dismiss(); } },
      h('h2', { id: titleId }, phase === 'review' ? 'Review voice note' : 'Record voice note'),
      state?.phase === 'review' ? h('audio', { controls: true, preload: 'metadata', src: state.url, 'aria-label': 'Voice note recording' })
        : state?.phase === 'error' ? h('p', { role: 'alert' }, state.message)
          : h('p', { role: 'status' }, phase === 'recording' ? 'Recording…' : phase === 'stopping' ? 'Preparing recording…' : 'Waiting for microphone…'),
      h('div', { className: 'dsh-composer-voice__actions' },
        h('button', { type: 'button', onClick: dismiss }, phase === 'review' ? 'Discard' : phase === 'error' ? 'Close' : 'Cancel'),
        phase === 'recording'
          ? h('button', { type: 'button', className: 'dsh-composer-voice__primary', onClick: stop }, 'Stop recording')
          : phase === 'review'
            ? h('button', { type: 'button', className: 'dsh-composer-voice__primary', disabled, onClick: attach }, 'Attach recording')
            : null)));
  }
  // Key the local recording to the native session even if Harness reuses the slot instance.
  return props => h(VoiceAction, { ...props, key: props.composerSessionId });
}
