import { ghostIcon } from './ghost-icons.js';
import { moveVoiceRecording, readVoiceRecording, removeVoiceRecording, saveVoiceRecording, voiceStorageScope } from './estate-voice-storage.js';
import { createDraftController } from './private-drafts.js';

export { clearEstateVoiceLocal } from './estate-voice-storage.js';

const maximumBytes = 50 * 1024 * 1024;
const maximumDuration = 20 * 60 * 1000;
const uploadChunkBytes = 1024 * 1024;
const interval = 4000;
const pending = new Set(['queued', 'retry', 'running']);
const types = {
  m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', webm: 'audio/webm',
};
const recorderTypes = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
const enc = encodeURIComponent;
const finishDraft = new WeakMap();
const checkpointDraft = new WeakMap();

export function finishEstateVoiceDraft(root) {
  return finishDraft.get(root)?.() ?? Promise.resolve();
}

export function checkpointEstateVoiceDraft(root) {
  return checkpointDraft.get(root)?.() ?? Promise.resolve();
}

function bindVoiceRecording(request, draftId, propertyId, organisationId) {
  return request(`/voice-drafts/${enc(draftId)}/bind`, {
    organisationId, method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ propertyId }),
  });
}

export async function promoteEstateVoiceDraft(options) {
  const { request, draftId, propertyId, organisationId } = options;
  if (!draftId) return;
  const actions = [moveVoiceRecording(options)];
  if (request) actions.push(bindVoiceRecording(request, draftId, propertyId, organisationId).then(result =>
    result.draft?.id === draftId && result.draft?.propertyId === propertyId));
  const results = await Promise.allSettled(actions);
  if (!results.some(result => result.status === 'fulfilled' && result.value)) {
    throw new Error('The recording is still saved under Add property.');
  }
}

export function voiceUploadType(name) {
  const extension = name.split('.').pop()?.toLowerCase();
  return Object.hasOwn(types, extension) ? types[extension] : undefined;
}

export function voiceTimestamp(seconds) {
  const numeric = Number(seconds);
  const value = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}

export function voiceChunkCount(chunks) {
  if (!chunks?.length) return 0;
  const positions = [...new Set(chunks.map(chunk => chunk.index))].sort((a, b) => a - b);
  if (positions.length !== chunks.length || positions.some((position, index) => position !== index)) throw new Error('Some recording parts are missing. Reconnect on the original device to recover them.');
  return positions.length;
}

export function estateVoicePanel({ draftOnly = false } = {}) {
  return `<section class="panel estate-voice" data-estate-voice aria-labelledby="estate-voice-title">
    <h2 id="estate-voice-title">Voice notes</h2>
    <p>Record a walkthrough or upload a voice note. Your recording stays private until you add it to the property.</p>
    <div class="estate-voice__actions">
      <button type="button" class="secondary" data-voice-action="record">Record voice note</button>
      <label class="upload-label button secondary" data-voice-upload>Upload recording<input type="file" data-voice-file accept=".m4a,.mp4,.mp3,.wav,.webm"></label>
      <button type="button" class="icon-button" aria-label="Pause recording" data-voice-action="pause" hidden>${ghostIcon('pause')}</button>
      <button type="button" class="icon-button" aria-label="Resume recording" data-voice-action="resume" hidden>${ghostIcon('resume')}</button>
      <button type="button" data-voice-action="stop" hidden>Stop recording</button>
    </div>
    <p data-voice-timer hidden></p>
    <p class="estate-voice__status" data-voice-status role="status"></p>
    <p class="estate-voice__error" data-voice-error role="alert" hidden></p>
    <div class="estate-voice__actions" data-voice-recovery hidden>
      <span data-voice-recovery-name></span>
      <button type="button" class="secondary" data-voice-action="recover">Review private recording</button>
    </div>
    <div data-voice-review hidden>
      <h3 data-voice-draft-name>Private recording</h3>
      <audio controls preload="metadata" data-voice-preview aria-label="Preview private recording" hidden></audio>
      <button type="button" class="secondary" data-voice-action="load" hidden>Load recording for playback</button>
      <p>${draftOnly ? 'After creating the property, review and add this voice note from Photos &amp; documents.' : 'Adding a voice note shares it with your agency and sends the audio to Deepgram for transcription.'}</p>
      <div class="estate-voice__actions">
        <button type="button" data-voice-action="attach"${draftOnly ? ' hidden' : ''}>Add to property and transcribe</button>
        <button type="button" class="secondary" data-voice-action="discard">Discard recording</button>
      </div>
    </div>
    <div data-voice-notes></div>
  </section>`;
}

function element(tag, content) {
  const item = document.createElement(tag);
  if (content !== undefined) item.textContent = content;
  return item;
}

function control(label, handler, className = 'secondary') {
  const button = element('button', label);
  button.type = 'button';
  button.className = className;
  button.addEventListener('click', handler);
  return button;
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

function displayError(error, fallback) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return 'Microphone access was denied. Allow access in your browser or upload a recording.';
  if (error?.name === 'NotFoundError') return 'No microphone was found. Connect a microphone or upload a recording.';
  if (error?.name === 'NotReadableError') return 'The microphone is unavailable. Close any app using it and try again.';
  if (error?.name === 'TimeoutError') return 'The request took too long. Try again.';
  return error instanceof Error ? error.message : fallback;
}

async function digest(blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), byte =>
    byte.toString(16).padStart(2, '0')).join('');
}

function sameContext(expected, current, propertyId) {
  return !expected || (current?.version === expected.version && (current?.propertyId ?? null) === (propertyId ?? null));
}

export function bindEstateVoice(root, {
  request, propertyId, organisationId, userId, getContext, getPropertyRevision, onChanged, onUseTranscript, draftRequest,
}) {
  const context = getContext?.();
  const scope = organisationId && userId ? voiceStorageScope(organisationId, userId, propertyId) : null;
  const unboundScope = organisationId && userId ? voiceStorageScope(organisationId, userId, null) : null;
  const path = `/properties/${enc(propertyId)}/voice-notes`;
  const nodes = Object.fromEntries(['timer', 'status', 'error', 'review', 'draft-name', 'preview', 'notes', 'upload', 'file', 'recovery', 'recovery-name'].map(name =>
    [name, root.querySelector(`[data-voice-${name}]`)]));
  const buttons = Object.fromEntries([...root.querySelectorAll('[data-voice-action]')].map(button => [button.dataset.voiceAction, button]));
  const visibleNotes = new Map();
  let disposed = false;
  let recording;
  let stream;
  let draft;
  let previewUrl;
  let saveQueue = Promise.resolve();
  let syncQueue = Promise.resolve();
  let poll;
  let pollFailures = 0;
  let pollError;
  let notesRequest = 0;
  let timer;
  let startedAt = 0;
  let elapsed = 0;
  let bytes = 0;
  let nextIndex = 0;
  let running = false;
  let interrupted = false;
  let finishing = false;
  let focusAfterStop = false;
  let remotePreview;
  let activeAction = Promise.resolve();
  let recordingDone = Promise.resolve();
  let promotePending = false;
  let closing = false;
  let unboundRecording;

  const active = () => !disposed && sameContext(context, getContext?.(), propertyId);
  const api = (route, options) => {
    if (!active()) return Promise.reject(new Error('The property changed. Reopen it to continue.'));
    return request(route, { ...options, organisationId });
  };
  const read = route => api(route, { signal: AbortSignal.timeout(15_000) });
  const post = (route, body, method = 'POST') => api(route, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  function status(message) {
    if (active()) nodes.status.textContent = message;
  }

  function error(message) {
    if (!active()) return;
    nodes.error.textContent = message;
    nodes.error.hidden = !message;
  }

  function renderControls() {
    if (!active()) return;
    const mode = recording?.state ?? 'inactive';
    const inProgress = mode !== 'inactive' || finishing;
    buttons.record.hidden = inProgress || Boolean(draft);
    nodes.upload.hidden = inProgress || Boolean(draft);
    nodes.file.disabled = running;
    buttons.pause.hidden = mode !== 'recording';
    buttons.resume.hidden = mode !== 'paused';
    buttons.stop.hidden = mode === 'inactive';
    nodes.timer.hidden = !inProgress;
    nodes.review.hidden = !draft || inProgress || (running && nodes.review.hidden);
    buttons.attach.hidden = !propertyId;
    buttons.attach.disabled = running || !draft?.chunks?.length;
    buttons.discard.disabled = running;
    buttons.load.hidden = !draft || nodes.review.hidden || !nodes.preview.hidden;
    buttons.load.disabled = running;
    nodes.recovery.hidden = !propertyId || !unboundRecording || Boolean(draft) || inProgress;
    buttons.recover.disabled = running;
    if (unboundRecording) nodes['recovery-name'].textContent = unboundRecording.filename;
    buttons.record.disabled = running || !globalThis.MediaRecorder || !navigator.mediaDevices?.getUserMedia;
    if (draft) nodes['draft-name'].textContent = draft.filename;
  }

  function updatePreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    const local = (draft?.chunks ?? []).filter(chunk => chunk.blob);
    const blob = remotePreview ?? (local.length && local.length === draft.chunks.length
      ? new Blob(local.map(chunk => chunk.blob), { type: draft.contentType })
      : undefined);
    if (blob) {
      previewUrl = URL.createObjectURL(blob);
      nodes.preview.src = previewUrl;
      nodes.preview.hidden = false;
    } else {
      nodes.preview.removeAttribute('src');
      nodes.preview.hidden = true;
    }
  }

  function run(action) {
    if (!active() || running || closing) return;
    running = true;
    error('');
    renderControls();
    activeAction = Promise.resolve().then(action).catch(reason => error(displayError(reason, 'The action could not be completed. Try again.'))).finally(() => {
      running = false;
      renderControls();
    });
  }

  function makeDraft(filename, contentType) {
    const id = crypto.randomUUID();
    return { id, operationId: id, filename, contentType, voicePropertyId: propertyId ?? null, chunks: [] };
  }

  function syncChunk(target, chunk) {
    syncQueue = syncQueue.catch(() => {}).then(async () => {
      if (!active() || chunk.synced) return;
      try {
        if (!chunk.digest) chunk.digest = await digest(chunk.blob);
        await api(`/voice-drafts/${enc(target.id)}/chunks/${chunk.index}`, {
          method: 'PUT',
          headers: {
            'content-type': target.contentType,
            'x-filename': enc(target.filename),
            ...(target.voicePropertyId ? { 'x-voice-property-id': target.voicePropertyId } : {}),
            'x-chunk-sha256': chunk.digest,
            ...(target.expectedChunks ? { 'x-voice-expected-chunks': String(target.expectedChunks) } : {}),
          },
          body: chunk.blob,
        });
        chunk.synced = true;
        await bindPromotedRecording(target);
        if (scope && !promotePending) await saveVoiceRecording(scope, target, chunk).catch(() => {});
        if (!running && !recording && draft === target && target.chunks.every(part => part.synced)) {
          status('Private recording synced. Review it before sharing.');
        }
      } catch (reason) {
        if (!chunk.local) error('This part of the recording has not been saved. Keep this page open and try again.');
        if (reason?.code === 'organisation_changed') error('Your organisation changed. Reopen the property to continue.');
      }
    });
    return syncQueue;
  }

  async function bindPromotedRecording(target) {
    if (!propertyId || target.voicePropertyId) return;
    try {
      await bindVoiceRecording(api, target.id, propertyId, organisationId);
      target.voicePropertyId = propertyId;
    } catch { /* Continue recovering local audio even when remote binding cannot complete yet. */ }
  }

  function storeChunk(target, chunk) {
    target.chunks.push(chunk);
    saveQueue = saveQueue.catch(() => {}).then(async () => {
      if (scope) {
        try {
          await saveVoiceRecording(scope, target, chunk);
          chunk.local = true;
        } catch {
          error('Local recording recovery is unavailable. Keep this page open until the recording is synced.');
        }
      }
      void syncChunk(target, chunk);
    });
    return saveQueue;
  }

  function syncRecoveredRecording() {
    if (!active() || !draft) return;
    const target = draft;
    for (const chunk of target.chunks) if (chunk.blob && !chunk.synced) void syncChunk(target, chunk);
  }

  function endRecording(wasInterrupted = false) {
    if (recording?.state === 'inactive' || !recording) return;
    interrupted ||= wasInterrupted;
    finishing = true;
    recording.stop();
  }

  function tick() {
    if (!active() || !recording) return;
    const duration = elapsed + (recording.state === 'recording' ? performance.now() - startedAt : 0);
    nodes.timer.textContent = `${voiceTimestamp(duration / 1000)} / 20:00`;
    if (duration >= maximumDuration) endRecording();
  }

  async function record() {
    const mimeType = recorderTypes.find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error('Recording is unavailable in this browser. Upload a voice note instead.');
    const media = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!active() || closing) {
      stopTracks(media);
      return;
    }
    let recorder;
    try { recorder = new MediaRecorder(media, { mimeType, audioBitsPerSecond: 64_000 }); }
    catch (reason) {
      stopTracks(media);
      throw reason;
    }
    const format = (recorder.mimeType || mimeType).split(';')[0].toLowerCase();
    const filename = `Voice note ${new Date().toISOString().slice(0, 10)}.${format === 'audio/mp4' ? 'm4a' : 'webm'}`;
    const target = makeDraft(filename, format);
    draft = target;
    stream = media;
    recording = recorder;
    elapsed = 0;
    bytes = 0;
    nextIndex = 0;
    interrupted = false;
    focusAfterStop = false;
    recorder.addEventListener('dataavailable', event => {
      if (!event.data.size) return;
      if (bytes + event.data.size > maximumBytes) {
        endRecording(true);
        return;
      }
      bytes += event.data.size;
      for (let offset = 0; offset < event.data.size; offset += uploadChunkBytes) {
        const blob = event.data.slice(offset, offset + uploadChunkBytes, format);
        void storeChunk(target, { index: nextIndex++, bytes: blob.size, blob, synced: false });
      }
    });
    for (const track of media.getAudioTracks()) track.addEventListener('ended', () => endRecording(true), { once: true });
    recorder.addEventListener('error', () => endRecording(true));
    let finish;
    recordingDone = new Promise(resolve => { finish = resolve; });
    recorder.addEventListener('stop', () => {
      clearInterval(timer);
      stopTracks(media);
      if (recording === recorder) {
        recording = undefined;
        stream = undefined;
      }
      void saveQueue.then(() => {
        finish();
        finishing = false;
        if (!active() || draft !== target) return;
        if (!target.chunks.length) {
          draft = undefined;
          error('No audio was captured. Try recording again.');
          status('');
        } else {
          status(interrupted ? 'Recording interrupted. Review the audio that was captured.' : 'Recording ready to review.');
          updatePreview();
        }
        renderControls();
        if (focusAfterStop) {
          focusAfterStop = false;
          if (nodes.preview.hidden) buttons.record.focus();
          else nodes.preview.focus();
        }
      });
    }, { once: true });
    try { recorder.start(interval); }
    catch (reason) {
      finish();
      draft = undefined;
      recording = undefined;
      stream = undefined;
      stopTracks(media);
      throw reason;
    }
    startedAt = performance.now();
    timer = setInterval(tick, 500);
    tick();
    status('Recording…');
  }

  async function upload(file) {
    if (!file) return;
    const type = voiceUploadType(file.name);
    if (!type) throw new Error('Choose an M4A, MP3, WAV, WebM or MP4 recording.');
    if (!file.size) throw new Error('This recording is empty.');
    if (file.size > maximumBytes) throw new Error('Choose a recording up to 50 MiB.');
    const target = makeDraft(file.name, type);
    target.expectedChunks = Math.ceil(file.size / uploadChunkBytes);
    draft = target;
    status('Preparing your private recording…');
    for (let offset = 0, index = 0; offset < file.size; offset += uploadChunkBytes, index += 1) {
      const blob = file.slice(offset, offset + uploadChunkBytes, type);
      target.chunks.push({ index, bytes: blob.size, blob, synced: false });
    }
    if (scope) {
      try {
        await saveVoiceRecording(scope, target, target.chunks);
        for (const chunk of target.chunks) chunk.local = true;
      } catch {
        error('Local recording recovery is unavailable. Keep this page open until the recording is synced.');
      }
    }
    if (!active() || closing) return;
    syncRecoveredRecording();
    updatePreview();
    status('Recording ready to review.');
  }

  async function restoreRecording() {
    if (scope) {
      try {
        const local = await readVoiceRecording(scope);
        if (active() && !draft && local?.chunks.length) {
          draft = local;
          for (const chunk of local.chunks) chunk.local = true;
        }
      } catch { /* A remote draft may still be available. */ }
    }
    if (!draft) {
      try {
        const result = await read(propertyId ? `/voice-drafts?propertyId=${enc(propertyId)}` : '/voice-drafts');
        if (!active() || draft) return;
        const remote = result.drafts?.find(item => item.chunks?.length);
        if (remote) {
          draft = { ...remote, operationId: remote.id, voicePropertyId: remote.propertyId, chunks: remote.chunks.map(chunk => ({ ...chunk, synced: true })) };
          if (scope) {
            const target = draft;
            await saveVoiceRecording(scope, target, target.chunks).catch(() => {});
          }
        }
      } catch { /* Recording remains available when recovery cannot reach the server. */ }
    }
    if (!active()) return;
    if (draft) {
      updatePreview();
      status(draft.chunks.some(chunk => chunk.blob)
        ? 'Recovered a private recording from this device. Review it before sharing.'
        : 'Recovered a synced private recording. Load it for playback before sharing.');
      void bindPromotedRecording(draft);
      syncRecoveredRecording();
    }
    if (propertyId) void findUnboundRecording();
  }

  async function findUnboundRecording() {
    if (!active()) return;
    unboundRecording = undefined;
    if (unboundScope) {
      try { unboundRecording = await readVoiceRecording(unboundScope); }
      catch { /* The server may still have the recording. */ }
    }
    if (!unboundRecording && active()) {
      try {
        const result = await read('/voice-drafts');
        const remote = result.drafts?.find(item => item.chunks?.length);
        if (remote) unboundRecording = {
          ...remote, operationId: remote.id, voicePropertyId: null,
          chunks: remote.chunks.map(chunk => ({ ...chunk, synced: true })),
        };
      } catch { /* Continue with the current property recording. */ }
    }
    renderControls();
  }

  async function recoverUnboundRecording() {
    if (!unboundRecording || !propertyId || draft) return;
    const target = unboundRecording;
    await promoteEstateVoiceDraft({ request: api, draftId: target.id, organisationId, userId, propertyId });
    if (!active()) return;
    draft = target;
    unboundRecording = undefined;
    updatePreview();
    status('Private recording recovered. Review it before sharing.');
    syncRecoveredRecording();
  }

  async function loadPreview() {
    const target = draft;
    if (!target) return;
    voiceChunkCount(target.chunks);
    const chunks = [];
    status('Loading your private recording…');
    const loadPart = async part => {
      if (part.blob) return part.blob;
      const response = await fetch(`/api/estate-agents/voice-drafts/${enc(target.id)}/chunks/${part.index}`, {
        credentials: 'same-origin', headers: { 'x-office-organisation': organisationId },
      });
      if (!response.ok || response.headers.get('x-office-organisation') !== organisationId) {
        throw new Error('A part of the recording could not be loaded. Try again.');
      }
      const blob = await response.blob();
      if (blob.size !== part.bytes || await digest(blob) !== part.digest) {
        throw new Error('A part of the recording failed verification. Try again.');
      }
      return blob;
    };
    for (let offset = 0; offset < target.chunks.length; offset += 6) {
      chunks.push(...await Promise.all(target.chunks.slice(offset, offset + 6).map(loadPart)));
      if (!active()) return;
    }
    if (draft !== target) return;
    remotePreview = new Blob(chunks, { type: target.contentType });
    updatePreview();
    status('Recording ready to review.');
  }

  async function attach() {
    if (!propertyId || !draft?.chunks.length) return;
    const target = draft;
    status('Saving your recording…');
    await saveQueue;
    await syncQueue;
    const chunkCount = voiceChunkCount(target.chunks);
    if (Number.isInteger(target.expectedChunks) && chunkCount !== target.expectedChunks) {
      throw new Error('The upload was interrupted before all parts were saved. Discard this partial draft and select the original file again.');
    }
    for (const chunk of target.chunks) if (!chunk.synced) await syncChunk(target, chunk);
    if (target.chunks.some(chunk => !chunk.synced)) throw new Error('The recording could not sync. Reconnect and try adding it again.');
    await post(path, { draftId: target.id, chunkCount, idempotencyKey: target.operationId });
    if (scope) await removeVoiceRecording(scope, target.id).catch(() => {});
    if (!active()) return;
    draft = undefined;
    remotePreview = undefined;
    updatePreview();
    status('Voice note added. Transcription is queued.');
    await refreshNotes();
    if (active()) await onChanged?.();
  }

  async function discard() {
    if (!draft) return;
    const target = draft;
    await saveQueue;
    await syncQueue;
    if (target.chunks.some(chunk => chunk.synced)) await api(`/voice-drafts/${enc(target.id)}`, { method: 'DELETE' });
    if (scope) await removeVoiceRecording(scope, target.id).catch(() => {});
    if (!active()) return;
    draft = undefined;
    remotePreview = undefined;
    updatePreview();
    status('Recording discarded.');
  }

  function setJobControls(entry, job) {
    entry.job.replaceChildren();
    if (!job) return;
    const labels = { queued: 'Queued for transcription', retry: 'Waiting to retry transcription', running: 'Transcribing…', failed: 'Transcription failed', cancelled: 'Transcription cancelled' };
    if (labels[job.status]) entry.job.append(element('p', labels[job.status]));
    if (job.error) entry.job.append(element('p', job.error));
    const action = job.status === 'failed' ? 'retry' : pending.has(job.status) ? 'cancel' : undefined;
    if (action) entry.job.append(control(action === 'retry' ? 'Retry transcription' : 'Cancel transcription', () => run(async () => {
      await post(`/jobs/${enc(job.id)}/${action}`, {});
      await refreshNotes();
    })));
  }

  function addNote(note) {
    const row = element('article');
    row.className = 'estate-voice__note';
    const name = element('h3', note.asset.filename);
    const audio = element('audio');
    audio.controls = true;
    audio.preload = 'none';
    audio.src = `/api/estate-agents${path}/${enc(note.asset.id)}/audio`;
    audio.setAttribute('aria-label', `Play ${note.asset.filename}`);
    const job = element('div');
    job.setAttribute('role', 'status');
    const actions = element('div');
    actions.className = 'estate-voice__actions';
    const editor = element('div');
    row.append(name, audio, job, actions, editor);
    nodes.notes.append(row);
    return { row, audio, actions, job, editor, transcript: null, controller: null, revision: null, jobSignature: null };
  }

  async function openTranscript(entry, note) {
    const assetPath = `${path}/${enc(note.asset.id)}`;
    const result = await read(assetPath);
    if (!active() || !result.transcript || !entry.row.isConnected) return;
    const transcript = result.transcript;
    entry.transcript = transcript;
    entry.actions.querySelector('button')?.setAttribute('aria-expanded', 'true');
    entry.controller?.dispose();
    const list = element('ol');
    list.className = 'estate-voice__segments';
    const editors = new Map();
    for (const segment of transcript.segments) {
      const row = element('li');
      row.className = 'estate-voice__segment';
      const time = voiceTimestamp(segment.start);
      const seek = control(time, () => {
        entry.audio.currentTime = segment.start;
        void entry.audio.play().catch(() => error('Play the recording using its audio controls.'));
      }, 'text-button estate-voice__seek');
      seek.setAttribute('aria-label', `Play source at ${time}`);
      const edit = element('textarea');
      edit.value = segment.text;
      edit.maxLength = 2000;
      edit.setAttribute('aria-label', `Transcript at ${time}`);
      editors.set(segment.id, edit);
      row.append(seek, edit);
      list.append(row);
    }
    const values = () => transcript.segments.flatMap(segment => {
      const text = editors.get(segment.id).value.trim();
      return text === segment.text ? [] : [{ id: segment.id, text }];
    });
    const dirty = () => values().length > 0;
    const draftStatus = element('p');
    draftStatus.setAttribute('role', 'status');
    const conflictPanel = element('div');
    let conflicted = false;
    const actions = element('div');
    actions.className = 'estate-voice__actions';
    const save = control('Save transcript corrections', () => run(async () => {
      if (conflicted) throw new Error('Resolve the private draft conflict before saving.');
      const segments = values();
      if (segments.some(segment => !segment.text)) throw new Error('Correct the text of each segment before saving.');
      for (const edit of editors.values()) edit.disabled = true;
      try {
        const snapshot = await entry.controller?.flush();
        if (conflicted) throw new Error('Resolve the private draft conflict before saving.');
        const saved = await post(`${assetPath}/transcript`, { revision: transcript.revision, segments }, 'PATCH');
        await entry.controller?.committed(snapshot);
        if (active() && saved.transcript) {
          await openTranscript(entry, note);
          status('Transcript corrections saved to the property.');
        }
      } finally {
        for (const edit of editors.values()) edit.disabled = false;
      }
    }));
    let extractionKey;
    let extractionRevision;
    const extract = control('Use transcript to suggest details', () => run(async () => {
      if (dirty()) throw new Error('Save your transcript corrections before suggesting details.');
      const revision = getPropertyRevision?.();
      if (!Number.isInteger(revision)) throw new Error('Reload the property before suggesting details.');
      if (revision !== extractionRevision) {
        extractionRevision = revision;
        extractionKey = crypto.randomUUID();
      }
      const extraction = await post(`${assetPath}/extract`, {
        revision, transcriptRevision: transcript.revision, idempotencyKey: extractionKey,
      });
      extractionKey = undefined;
      extractionRevision = undefined;
      status('Fact suggestions queued. Check the property details when they are ready.');
      if (active()) await (onUseTranscript ?? onChanged)?.(extraction.job);
    }), '');
    const close = control('Close transcript', () => run(() => {
      const controller = entry.controller;
      if (controller) void controller.flush().finally(() => controller.dispose()).catch(() => {});
      entry.controller = null;
      entry.editor.replaceChildren();
      entry.transcript = null;
      const review = entry.actions.querySelector('button');
      review?.setAttribute('aria-expanded', 'false');
      review?.focus();
    }), 'text-button');
    actions.append(extract, save, close);
    const updateActions = () => {
      save.disabled = conflicted || !dirty();
      extract.disabled = conflicted || dirty();
    };
    const restoreValues = segments => {
      for (const segment of transcript.segments) editors.get(segment.id).value = segment.text;
      for (const segment of segments) {
        const edit = editors.get(segment.id);
        if (edit && typeof segment.text === 'string') edit.value = segment.text;
      }
      updateActions();
    };
    entry.editor.replaceChildren(element('h4', `Review transcript · Version ${transcript.revision}`), list, draftStatus, conflictPanel, actions);
    updateActions();
    for (const edit of editors.values()) edit.addEventListener('input', () => {
      updateActions();
      entry.controller?.change({ segments: values() });
    });
    if (draftRequest && organisationId && userId) {
      entry.controller = createDraftController({
        request: draftRequest, identity: { organisationId, userId }, id: `transcript:${note.asset.id}`, kind: 'transcript',
        resourceId: propertyId, baseRevision: transcript.revision,
        onStatus: ({ state, current }) => {
          draftStatus.textContent = {
            editing: 'Saving private draft…', local: 'Saved on this device — waiting to sync',
            saved: 'Private draft saved', unavailable: 'Draft recovery is unavailable.',
            conflict: 'This draft was edited elsewhere. Review both versions before saving.',
          }[state] ?? '';
          if (state !== 'conflict') return;
          conflicted = true;
          updateActions();
          conflictPanel.replaceChildren();
          const remote = current?.data?.segments;
          if (Array.isArray(remote)) {
            for (const segment of remote) {
              const edit = editors.get(segment.id);
              if (edit && segment.text !== edit.value) {
                conflictPanel.append(element('p', `Other device: ${segment.text}`), element('p', `This device: ${edit.value}`));
              }
            }
          }
          const resolve = useRemote => {
            if (useRemote && Array.isArray(remote)) restoreValues(remote);
            entry.controller.resolveConflict(current, { segments: values() });
            conflicted = false;
            conflictPanel.replaceChildren();
            updateActions();
          };
          conflictPanel.append(control('Keep edits on this device', () => resolve(false)));
          if (Array.isArray(remote)) conflictPanel.append(control('Use edits from the other device', () => resolve(true)));
        },
      });
      const saved = await entry.controller.restore();
      if (!active() || entry.transcript !== transcript || !saved?.data?.segments || dirty()) return;
      const restore = () => restoreValues(saved.data.segments);
      if (saved.baseRevision === transcript.revision) restore();
      else {
        const review = element('div');
        review.append(element('p', 'The shared transcript changed. Compare your private draft with the current transcript before restoring it.'));
        for (const segment of saved.data.segments) {
          const current = editors.get(segment.id);
          if (current && segment.text !== current.value) {
            review.append(element('p', `Current: ${current.value}`), element('p', `Your draft: ${segment.text}`));
          }
        }
        review.append(control('Restore my edits', () => {
          restore();
          entry.controller?.change({ segments: values() });
          review.remove();
        }));
        entry.editor.prepend(review);
      }
    }
  }

  async function refreshNotes() {
    if (!propertyId) return;
    clearTimeout(poll);
    const requestVersion = ++notesRequest;
    let again = false;
    try {
      const { notes = [] } = await read(path);
      if (!active() || requestVersion !== notesRequest) return;
      pollFailures = 0;
      if (pollError && nodes.error.textContent === pollError) error('');
      pollError = undefined;
      const available = new Set(notes.map(note => note.asset.id));
      for (const [id, entry] of visibleNotes) if (!available.has(id)) {
        entry.controller?.dispose();
        entry.row.remove();
        visibleNotes.delete(id);
      }
      for (const note of notes) {
        const entry = visibleNotes.get(note.asset.id) ?? addNote(note);
        visibleNotes.set(note.asset.id, entry);
        const signature = JSON.stringify([note.job?.id, note.job?.status, note.job?.error]);
        if (entry.jobSignature !== signature) {
          entry.jobSignature = signature;
          setJobControls(entry, note.job);
        }
        if (note.transcript && entry.revision !== note.transcript.revision) {
          entry.revision = note.transcript.revision;
          const review = control('Review transcript', () => run(() => openTranscript(entry, note)));
          review.setAttribute('aria-expanded', String(Boolean(entry.transcript)));
          entry.actions.replaceChildren(review);
        }
        again ||= pending.has(note.job?.status);
      }
    } catch (reason) {
      if (!active() || requestVersion !== notesRequest) return;
      pollFailures += 1;
      pollError = displayError(reason, 'Voice notes could not be loaded. Retrying…');
      error(pollError);
      again = true;
    } finally {
      if (active() && again && requestVersion === notesRequest) {
        poll = setTimeout(() => { void refreshNotes(); }, Math.min(30_000, 2500 * 2 ** Math.min(pollFailures, 4)));
      }
    }
  }

  buttons.record.addEventListener('click', () => run(record));
  buttons.pause.addEventListener('click', () => run(() => {
    if (recording?.state !== 'recording') return;
    elapsed += performance.now() - startedAt;
    recording.pause();
    recording.requestData();
    status('Recording paused.');
  }));
  buttons.resume.addEventListener('click', () => run(() => {
    if (recording?.state !== 'paused') return;
    startedAt = performance.now();
    recording.resume();
    status('Recording…');
  }));
  buttons.stop.addEventListener('click', () => run(() => {
    focusAfterStop = true;
    endRecording();
  }));
  buttons.load.addEventListener('click', () => run(loadPreview));
  buttons.recover.addEventListener('click', () => run(recoverUnboundRecording));
  buttons.attach.addEventListener('click', () => run(attach));
  buttons.discard.addEventListener('click', () => run(discard));
  nodes.file.addEventListener('change', () => {
    const file = nodes.file.files?.[0];
    nodes.file.value = '';
    run(() => upload(file));
  });
  const pagehide = () => endRecording(true);
  globalThis.addEventListener?.('online', syncRecoveredRecording);
  globalThis.addEventListener?.('pagehide', pagehide);
  renderControls();
  run(restoreRecording);
  void refreshNotes();
  finishDraft.set(root, async () => {
    await activeAction;
    endRecording();
    await recordingDone;
    await saveQueue;
    if (!draft?.chunks.length) return;
    if (!scope || draft.chunks.some(chunk => !chunk.local && !chunk.synced)) {
      throw new Error('This recording has not been saved. Keep the page open and wait for it to sync before creating the property.');
    }
    promotePending = true;
    return draft.id;
  });
  checkpointDraft.set(root, async () => {
    closing = true;
    endRecording(true);
    let deadline;
    try {
      await Promise.race([
        recordingDone.then(() => saveQueue),
        new Promise(resolve => { deadline = setTimeout(resolve, 1000); }),
      ]);
    } finally {
      clearTimeout(deadline);
      // A failed sign-out must leave the controls usable.
      closing = false;
    }
  });
  return () => {
    disposed = true;
    finishDraft.delete(root);
    checkpointDraft.delete(root);
    clearTimeout(poll);
    clearInterval(timer);
    globalThis.removeEventListener?.('online', syncRecoveredRecording);
    globalThis.removeEventListener?.('pagehide', pagehide);
    endRecording(true);
    stopTracks(stream);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    for (const entry of visibleNotes.values()) entry.controller?.dispose();
  };
}
