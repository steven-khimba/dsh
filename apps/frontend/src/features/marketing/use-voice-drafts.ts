import { useCallback, useEffect, useState } from 'react';
import { createMarketingOperationId, startVoiceRecording, type VoiceDraft, type VoiceRecording } from '../../adapters/marketing-client.js';
import { readVoiceRecording, removeVoiceRecording, type StoredVoiceRecording } from '../../adapters/voice-storage.js';

interface VoiceDraftClient {
  readonly stageVoiceDraft: (propertyId: string | undefined, file: File, draftId: string, recoveryScope?: string) => Promise<VoiceDraft>;
  readonly discardVoiceDraft: (id: string) => Promise<void>;
}

/**
 * Shared voice-note staging for the property marketing panel and the
 * create-property draft panel. Draft listing/reloading stays with each
 * surface through onChanged; recording, recovery and staging are identical.
 */
export function useVoiceDrafts(options: {
  readonly client: VoiceDraftClient;
  readonly scope: string;
  readonly propertyId?: string;
  readonly onChanged: () => Promise<void>;
  readonly refreshRecoveryAfterStop?: boolean;
  readonly incompleteMessage: string;
  readonly errorText: (error: unknown) => string;
}) {
  const { client, scope, propertyId, onChanged, refreshRecoveryAfterStop = false, incompleteMessage, errorText } = options;
  const [recording, setRecording] = useState<VoiceRecording>();
  const [recovery, setRecovery] = useState<StoredVoiceRecording>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();

  const loadRecovery = useCallback(async () => {
    setRecovery(await readVoiceRecording(scope));
  }, [scope]);

  const refreshRecoveryAfterFailure = useCallback(async () => {
    setRecovery(await readVoiceRecording(scope).catch(() => undefined));
  }, [scope]);

  useEffect(() => () => { recording?.cancel(); }, [recording]);

  const stage = useCallback(async (file: File, draftId: string = createMarketingOperationId()) => {
    setBusy(true); setFailure(undefined);
    try {
      await client.stageVoiceDraft(propertyId, file, draftId, scope);
      await onChanged();
      await loadRecovery();
    } catch (error) {
      setFailure(errorText(error));
      await refreshRecoveryAfterFailure();
    } finally { setBusy(false); }
  }, [client, errorText, loadRecovery, onChanged, propertyId, refreshRecoveryAfterFailure, scope]);

  const start = useCallback(async () => {
    setFailure(undefined);
    try { setRecording(await startVoiceRecording(scope, propertyId)); }
    catch (error) { setFailure(errorText(error)); }
  }, [errorText, propertyId, scope]);

  const stop = useCallback(async () => {
    if (!recording) return;
    setBusy(true); setFailure(undefined);
    try {
      const file = await recording.stop();
      setRecording(undefined);
      await client.stageVoiceDraft(propertyId, file, recording.draftId, scope);
      await onChanged();
      if (refreshRecoveryAfterStop) await loadRecovery();
    } catch (error) {
      setRecording(undefined);
      setFailure(errorText(error));
      await refreshRecoveryAfterFailure();
    } finally { setBusy(false); }
  }, [client, errorText, loadRecovery, onChanged, propertyId, recording, refreshRecoveryAfterFailure, refreshRecoveryAfterStop, scope]);

  useEffect(() => {
    if (!recording) return;
    const timer = setTimeout(() => { stop().catch(() => undefined); }, Math.max(0, recording.expiresAt - Date.now()));
    return () => { clearTimeout(timer); };
  }, [recording, stop]);

  const recover = useCallback(async () => {
    if (!recovery) return;
    const chunks = recovery.chunks.filter((chunk): chunk is typeof chunk & { readonly blob: Blob } => chunk.blob instanceof Blob).sort((left, right) => left.index - right.index);
    if (!chunks.length || recovery.expectedChunks !== undefined && chunks.length !== recovery.expectedChunks) { setFailure(incompleteMessage); return; }
    await stage(new File(chunks.map(chunk => chunk.blob), recovery.filename, { type: recovery.contentType }), recovery.id);
  }, [incompleteMessage, recovery, stage]);

  const discard = useCallback(async (draft: VoiceDraft) => {
    setBusy(true); setFailure(undefined);
    try {
      await client.discardVoiceDraft(draft.id);
      await removeVoiceRecording(scope, draft.id);
      await onChanged();
      await loadRecovery();
    } catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  }, [client, errorText, loadRecovery, onChanged, scope]);

  return { recording, recovery, busy, failure, setBusy, setFailure, loadRecovery, stage, start, stop, recover, discard };
}
