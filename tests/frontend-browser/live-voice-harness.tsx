import React from 'react';
import { createRoot } from 'react-dom/client';
import type { OfficeContext } from '../../packages/hosted-office/src/client/client-types.js';
import { createComposerLiveVoice, LIVE_VOICE_CSS } from '../../packages/hosted-office/src/client/live-voice.js';

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next: T) { value = next; for (const listener of listeners) listener(); },
  };
}

const context = store<OfficeContext | null>({
  userId: 'proof-user',
  organisationId: 'proof-org',
  workspaceId: '0123456789abcdef0123456789abcdef',
  accountURL: '/account-proof',
  accountEmail: 'proof@example.test',
  accountName: 'Proof user',
  capabilities: { webFetch: false, webSearch: false, liveVoice: true, liveVoiceTranscription: true },
  theme: { appearance: 'light' },
});
const panel = store({ activePanelId: null as string | null });
const LiveVoice = createComposerLiveVoice(
  React,
  context,
  panel,
  async () => undefined,
  sessionId => {
    const proof = (window as typeof window & { __liveVoiceProof?: { openedSessions?: string[] } }).__liveVoiceProof;
    proof?.openedSessions?.push(sessionId);
  },
  () => 'applied',
);

const LiveVoiceComponent = LiveVoice as unknown as React.ComponentType<Record<string, unknown>>;
const recordActive = (active: boolean) => {
  const proof = (window as typeof window & { __liveVoiceProof?: { activeChanges?: boolean[] } }).__liveVoiceProof;
  proof?.activeChanges?.push(active);
};
const proof = (window as typeof window & { __liveVoiceProof?: {
  changePanel?: (panelId: string) => void;
  changeWorkspace?: (workspaceId: string) => void;
  changeTranscription?: (enabled: boolean) => void;
} }).__liveVoiceProof;
if (proof) {
  proof.changePanel = panelId => panel.set({ activePanelId: panelId });
  proof.changeWorkspace = workspaceId => {
    const current = context.getSnapshot();
    if (current) context.set({ ...current, workspaceId });
  };
  proof.changeTranscription = enabled => {
    const current = context.getSnapshot();
    if (current?.capabilities) context.set({
      ...current,
      capabilities: { ...current.capabilities, liveVoiceTranscription: enabled },
    });
  };
}
createRoot(document.querySelector('#root')!).render(
  <>
    <style>{`${LIVE_VOICE_CSS}
      .proof-scroll{box-sizing:border-box;width:100%;height:100vh;overflow:auto}
      .proof-spacer{height:0}
      .proof-card{box-sizing:border-box;width:min(920px,calc(100vw - 39px));max-width:100%;min-width:0;margin:16px auto;padding:4px;box-shadow:0 0 0 1px #0002}
      .proof-row{box-sizing:border-box;display:flex;align-items:center;width:100%;max-width:100%;min-width:0;gap:8px}
      .proof-leading,.proof-standard-controls{display:flex;align-items:center;flex:none;gap:4px}
      .proof-trailing{display:flex;align-items:center;flex:none;min-width:0;margin-left:auto;gap:12px}
      .proof-activity{display:flex;align-items:center;flex:1 1 0%;min-width:0}
      [data-slot='conversation.input.activity']{display:contents}
      .proof-native-voice{display:contents}
      :where(.proof-row button){min-width:32px;min-height:32px}
      .proof-send{flex:none;width:32px;height:32px}
      @media(max-width:600px){.proof-spacer{height:440px}.proof-row{flex-wrap:wrap}.proof-card{padding:0}.proof-trailing{gap:8px}:where(.proof-row button){min-width:44px;min-height:44px}}`}</style>
    <div className="proof-scroll" data-proof-scroll>
      <div className="proof-spacer" aria-hidden="true" />
      <div className="proof-card" data-composer-card>
        <div className="proof-row" data-proof-row>
          <div className="proof-leading">
            <button type="button">Tools</button>
            <button type="button" aria-label="Attach file">Attach</button>
          </div>
          <div className="proof-trailing" data-proof-trailing>
            <div className="proof-standard-controls">
              <button type="button" aria-label="Add context">+</button>
            </div>
            <div className="proof-activity">
              <div data-slot="conversation.input.activity">
                <LiveVoiceComponent locked={false} composerSessionId="proof-session" onActiveChange={recordActive} />
              </div>
            </div>
            <div className="proof-native-voice" data-slot="conversation.input.voice">
              <button type="button" className="dsh-composer-mic" aria-label="Record voice note">Mic</button>
            </div>
            <button type="button" className="proof-send">Send</button>
          </div>
        </div>
      </div>
    </div>
  </>,
);
