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
  capabilities: { webFetch: false, webSearch: false, liveVoice: true },
  theme: { appearance: 'light' },
});
const panel = store({ activePanelId: null as string | null });
const LiveVoice = createComposerLiveVoice(
  React,
  context,
  panel,
  async () => undefined,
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
} }).__liveVoiceProof;
if (proof) {
  proof.changePanel = panelId => panel.set({ activePanelId: panelId });
  proof.changeWorkspace = workspaceId => {
    const current = context.getSnapshot();
    if (current) context.set({ ...current, workspaceId });
  };
}
createRoot(document.querySelector('#root')!).render(
  <>
    <style>{`${LIVE_VOICE_CSS}
      .proof-row{box-sizing:border-box;display:flex;width:280px;max-width:100%;min-width:0;padding:4px}
      .proof-trailing{display:flex;align-items:center;flex:none;min-width:0;margin-left:auto;gap:12px}
      .proof-seat{display:flex;align-items:center;flex:none;min-width:0}
      .proof-send{flex:none;width:32px;height:32px}`}</style>
    <div className="proof-row" data-proof-row>
      <div className="proof-trailing">
        <div className="proof-seat">
          <LiveVoiceComponent locked={false} composerSessionId="proof-session" onActiveChange={recordActive} />
        </div>
        <button type="button" className="proof-send">Send</button>
      </div>
    </div>
  </>,
);
