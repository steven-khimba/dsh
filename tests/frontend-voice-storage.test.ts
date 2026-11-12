import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearEstateVoiceLocal,
  moveVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
  voiceStorageScope,
} from '../apps/frontend/src/adapters/voice-storage.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('strict frontend voice storage adapter', () => {
  it('preserves the exact organisation, user and nullable property scope key', () => {
    expect(voiceStorageScope('org-a', 'alice', 'property-1')).toBe('["org-a","alice","property-1"]');
    expect(voiceStorageScope('org-a', 'alice', null)).toBe('["org-a","alice",null]');
  });

  it('fails clearly when local recording recovery is unsupported', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(readVoiceRecording(voiceStorageScope('org-a', 'alice', null)))
      .rejects.toThrow('does not support local recording recovery');
  });

  it('keeps no-op move and sign-out calls independent of IndexedDB', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(moveVoiceRecording({ organisationId: 'org-a', userId: 'alice', propertyId: null, draftId: 'draft' }))
      .resolves.toBe(false);
    await expect(clearEstateVoiceLocal('org-a', undefined)).resolves.toBeUndefined();
  });

  it('rejects malformed recovery scopes before accepting a queued write', () => {
    expect(() => saveVoiceRecording('not-json', {
      id: 'draft', operationId: 'operation', filename: 'voice.webm', contentType: 'audio/webm',
    }, { index: 0, bytes: 1, blob: new Blob(['a']), synced: false })).toThrow();
  });
});
