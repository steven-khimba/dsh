import { expect, test, type Page } from '@playwright/test';

async function prepareLiveVoiceBrowser(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const proof = {
      sockets: [] as Array<{ sent: unknown[]; closeCalls: number; open(): void; message(value: unknown): void; binary(): void }>,
      microphoneRequests: 0,
      trackStops: 0,
      activeChanges: [] as boolean[],
      openedSessions: [] as string[],
      socketUrls: [] as string[],
      workletUrls: [] as string[],
      playbackStops: 0,
      activityStarts: 0,
      activityStops: 0,
      throwSocket: false,
      delayMicrophone: false,
      microphoneError: false,
      endMicrophone: undefined as (() => void) | undefined,
      releaseMicrophone: undefined as (() => void) | undefined,
      advancePlayback: undefined as ((seconds: number) => void) | undefined,
      sendMicrophone: undefined as ((samples: Float32Array) => void) | undefined,
    };
    Object.assign(window, { __liveVoiceProof: proof });

    class ProofSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly sent: unknown[] = [];
      closeCalls = 0;
      readyState = ProofSocket.CONNECTING;
      binaryType = '';
      constructor(url: string) {
        if (proof.throwSocket) throw new Error('WebSocket unavailable');
        super();
        proof.socketUrls.push(url);
        proof.sockets.push(this);
      }
      open() { this.readyState = ProofSocket.OPEN; this.dispatchEvent(new Event('open')); }
      message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
      binary() { this.dispatchEvent(new MessageEvent('message', { data: new ArrayBuffer(4) })); }
      send(value: string | ArrayBuffer) { this.sent.push(typeof value === 'string' ? JSON.parse(value) as unknown : value); }
      close() { this.closeCalls += 1; this.readyState = ProofSocket.CLOSED; this.dispatchEvent(new CloseEvent('close')); }
    }
    Object.defineProperty(window, 'WebSocket', { configurable: true, value: ProofSocket });

    const track = Object.assign(new EventTarget(), { stop: () => { proof.trackStops += 1; } });
    proof.endMicrophone = () => track.dispatchEvent(new Event('ended'));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia: async () => {
        proof.microphoneRequests += 1;
        if (proof.microphoneError) throw new DOMException('Denied', 'NotAllowedError');
        if (proof.delayMicrophone) await new Promise<void>(resolve => { proof.releaseMicrophone = resolve; });
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    } });
    class ProofAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      destination = {};
      audioWorklet = { addModule: async (url: string) => { proof.workletUrls.push(url); } };
      constructor() { proof.advancePlayback = seconds => { this.currentTime = seconds; }; }
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createBuffer(_channels: number, length: number) { return { duration: 1, getChannelData: () => new Float32Array(length) }; }
      createBufferSource() {
        const node = Object.assign(new EventTarget(), {
          buffer: undefined as AudioBuffer | undefined,
          loop: false,
          connect() {},
          start() { if (node.loop) proof.activityStarts += 1; },
          stop() {
            if (node.loop) proof.activityStops += 1;
            else proof.playbackStops += 1;
          },
        });
        return node;
      }
      createGain() {
        return {
          connect() {},
          gain: {
            value: 1,
            cancelScheduledValues() {},
            setValueAtTime(value: number) { this.value = value; },
            linearRampToValueAtTime(value: number) { this.value = value; },
          },
        };
      }
    }
    class ProofWorkletNode {
      port = { onmessage: null as ((event: MessageEvent<Float32Array>) => void) | null };
      constructor() { proof.sendMicrophone = samples => this.port.onmessage?.({ data: samples } as MessageEvent<Float32Array>); }
      connect() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: ProofAudioContext });
    Object.defineProperty(window, 'AudioWorkletNode', { configurable: true, value: ProofWorkletNode });
  });
}

test('workspace activity sound follows explicit control without clobbering a newer voice phase', async ({ page }) => {
  await prepareLiveVoiceBrowser(page);
  await page.goto('/live-voice-proof');
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ open(): void; message(value: unknown): void }>;
    } }).__liveVoiceProof.sockets[0];
    socket?.open();
    socket?.message({ type: 'ready', playbackTiming: true });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    __liveVoiceProof: { microphoneRequests: number };
  }).__liveVoiceProof.microphoneRequests)).toBe(1);

  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ message(value: unknown): void }>;
    } }).__liveVoiceProof.sockets[0];
    socket?.message({ type: 'thinking' });
    socket?.message({ type: 'working', workspacePending: false, activitySound: false });
    socket?.message({ type: 'working', workspacePending: true, activitySound: true });
  });
  await expect(page.getByText('Working…')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    __liveVoiceProof: { activityStarts: number };
  }).__liveVoiceProof.activityStarts)).toBe(1);

  await page.evaluate(() => {
    const send = (window as unknown as {
      __liveVoiceProof: { sendMicrophone?: (samples: Float32Array) => void };
    }).__liveVoiceProof.sendMicrophone;
    send?.(new Float32Array(4_096).fill(0.1));
    send?.(new Float32Array(4_096).fill(0.1));
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    __liveVoiceProof: { activityStops: number };
  }).__liveVoiceProof.activityStops)).toBe(1);
  await expect(page.getByText('Working…')).toBeVisible();

  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ message(value: unknown): void; binary(): void }>;
    } }).__liveVoiceProof.sockets[0];
    socket?.message({ type: 'speaking', playbackSegment: 'newer-reply' });
    socket?.binary();
    socket?.message({ type: 'working', workspacePending: false, activitySound: false });
  });
  await expect(page.getByText('Reagent is speaking')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as {
    __liveVoiceProof: { activityStarts: number; activityStops: number };
  }).__liveVoiceProof)).toMatchObject({ activityStarts: 1, activityStops: 1 });

  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ message(value: unknown): void }>;
  } }).__liveVoiceProof.sockets[0]?.message({ type: 'done' }));
  await expect(page.getByRole('button', { name: 'Start live voice' })).toBeVisible();
});

test('saved voice work opens its exact chat and keeps distinct conversation links', async ({ page }) => {
  await prepareLiveVoiceBrowser(page);
  await page.goto('/live-voice-proof');
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const firstId = `voice-work-${'a'.repeat(43)}`;
    const secondId = `voice-work-${'b'.repeat(43)}`;
    const socket = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ open(): void; message(value: unknown): void }>;
    } }).__liveVoiceProof.sockets[0];
    socket?.open();
    socket?.message({ type: 'ready' });
    socket?.message({ type: 'reply', handoffs: [
      { label: 'Open task in Chat', destination: '#today', conversationId: firstId },
      { label: 'Open task in Chat', destination: '#today', conversationId: secondId },
    ] });
  });

  const taskLinks = page.getByRole('link', { name: 'Open task in Chat' });
  await expect(taskLinks).toHaveCount(2);
  await taskLinks.nth(1).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {
    __liveVoiceProof: { openedSessions: string[] };
  }).__liveVoiceProof.openedSessions)).toEqual([`voice-work-${'b'.repeat(43)}`]);
});

test('live voice waits for ready, cancels connecting, and separates End from Stop', async ({ page }) => {
  await prepareLiveVoiceBrowser(page);
  await page.goto('/live-voice-proof');

  const startButton = page.getByRole('button', { name: 'Start live voice' });
  await expect(startButton).toHaveText(/saves transcript/u);
  await expect(startButton).toHaveAccessibleDescription('AI voice. A transcript of this spoken exchange will be saved privately as a Reagent conversation and can be reviewed or deleted. Raw audio remains temporary. Speech and model providers process audio and context.');
  await startButton.click();
  await page.getByRole('button', { name: 'End voice' }).click();
  let snapshot = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[]; closeCalls: number; open(): void }>;
    microphoneRequests: number;
  } }).__liveVoiceProof);
  expect(snapshot.sockets[0]?.closeCalls).toBe(1);
  expect(snapshot.microphoneRequests).toBe(0);
  expect(new URL((await page.evaluate(() => (window as unknown as { __liveVoiceProof: { socketUrls: string[] } }).__liveVoiceProof.socketUrls[0]))!).pathname).toBe('/api/voice/live');
  expect(await page.evaluate(() => (window as unknown as { __liveVoiceProof: { activeChanges: boolean[] } }).__liveVoiceProof.activeChanges)).toEqual([true, false]);
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void }> } }).__liveVoiceProof.sockets[0]?.open());
  snapshot = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[]; closeCalls: number; open(): void }>;
    microphoneRequests: number;
  } }).__liveVoiceProof);
  expect(snapshot.sockets[0]?.sent).toEqual([]);

  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void }> } }).__liveVoiceProof.sockets[1]?.open());
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets[1]?.sent)).toEqual([{
    type: 'start',
    sourceSessionId: 'proof-session',
    transcription: true,
    workspaceId: '0123456789abcdef0123456789abcdef',
    organisationId: 'proof-org',
  }]);
  expect(await page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(0);
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ message(value: unknown): void }>;
  } }).__liveVoiceProof.sockets[1]?.message({ type: 'ready' }));
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(1);
  expect(new URL((await page.evaluate(() => (window as unknown as { __liveVoiceProof: { workletUrls: string[] } }).__liveVoiceProof.workletUrls[0]))!).pathname).toBe('/api/voice/live-worklet.js');

  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      advancePlayback?: (seconds: number) => void; sendMicrophone?: (samples: Float32Array) => void;
      sockets: Array<{ message(value: unknown): void; binary(): void }>;
    } }).__liveVoiceProof;
    proof.sockets[1]?.message({ type: 'speaking' });
    proof.sockets[1]?.binary();
    proof.advancePlayback?.(0.215);
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
  });
  const legacyInterrupt = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets[1]?.sent.find(value => typeof value === 'object' && value !== null
    && 'type' in value && value.type === 'interrupt'));
  expect(legacyInterrupt).toEqual({ type: 'interrupt' });

  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[1];
    socket?.message({ type: 'transcript', text: 'Book ', final: false });
    socket?.message({ type: 'transcript', text: 'a viewing', final: false });
    socket?.message({ type: 'transcript', text: 'Book a viewing', final: true });
    socket?.message({ type: 'thinking', text: 'Private reasoning must stay off screen.' });
  });
  await expect(page.getByText('You: Book a viewing')).toHaveCount(0);
  await expect(page.getByText('Private reasoning must stay off screen.')).toHaveCount(0);
  await expect(page.getByText('Working…')).toBeVisible();

  await page.getByRole('button', { name: 'End voice' }).click();
  await expect(page.getByText('Voice ended. Finishing accepted work…')).toBeVisible();
  await page.getByRole('button', { name: 'Stop work' }).click();
  const sent = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets[1]?.sent);
  expect(sent?.slice(-2)).toEqual([{ type: 'end' }, { type: 'stop' }]);
  expect(await page.evaluate(() => (window as unknown as { __liveVoiceProof: { trackStops: number } }).__liveVoiceProof.trackStops)).toBe(1);

  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ message(value: unknown): void }>;
  } }).__liveVoiceProof.sockets[1]?.message({ type: 'reply', text: 'This cancelled result must not appear.' }));
  await expect(page.getByText('This cancelled result must not appear.')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ message(value: unknown): void }>;
  } }).__liveVoiceProof.sockets[1]?.message({ type: 'done' }));
  await expect(page.getByRole('button', { name: 'Start live voice' })).toBeVisible();

  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void; message(value: unknown): void }> } }).__liveVoiceProof.sockets[2];
    socket?.open();
    socket?.message({ type: 'ready', playbackTiming: true });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(2);
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      sendMicrophone?: (samples: Float32Array) => void;
      sockets: Array<{ message(value: unknown): void }>;
    } }).__liveVoiceProof;
    proof.sockets[2]?.message({ type: 'thinking' });
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
  });
  const beforePlaybackInterrupt = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets[2]?.sent.find(value => typeof value === 'object' && value !== null
    && 'beforePlayback' in value && value.beforePlayback === true));
  expect(beforePlaybackInterrupt).toEqual({ type: 'interrupt', playedMs: 0, beforePlayback: true });
  await page.evaluate(() => {
    const send = (window as unknown as { __liveVoiceProof: {
      sendMicrophone?: (samples: Float32Array) => void;
    } }).__liveVoiceProof.sendMicrophone;
    for (let index = 0; index < 6; index += 1) send?.(new Float32Array(4_096));
  });
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void; binary(): void }> } }).__liveVoiceProof.sockets[2];
    socket?.message({ type: 'speaking', playbackSegment: 'segment-current' });
    socket?.binary();
    socket?.message({ type: 'reply', text: 'The answer is available on screen.', handoffs: [{ destination: '#properties' }] });
  });
  await expect(page.getByText('The answer is available on screen.')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open Properties' })).toBeVisible();
  await expect(page.getByText('Reagent is speaking')).toBeVisible();
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      advancePlayback?: (seconds: number) => void; sendMicrophone?: (samples: Float32Array) => void;
    } }).__liveVoiceProof;
    proof.advancePlayback?.(0.315);
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
  });
  const timedInterrupt = await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets[2]?.sent.find(value => typeof value === 'object' && value !== null
    && 'type' in value && value.type === 'interrupt' && !('beforePlayback' in value)));
  expect(timedInterrupt).toEqual({ type: 'interrupt', playedMs: 300, playbackSegment: 'segment-current' });
  await expect(page.getByRole('link', { name: 'Open Properties' })).toHaveCount(0);
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[2];
    socket?.message({ type: 'error', text: 'Voice playback was unavailable. The answer is on screen.' });
  });
  expect(await page.evaluate(() => (window as unknown as { __liveVoiceProof: { playbackStops: number } }).__liveVoiceProof.playbackStops)).toBe(2);
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[2];
    socket?.message({ type: 'draining', text: 'The live voice time limit was reached. Finishing accepted work…' });
    socket?.message({ type: 'reply', text: `The viewing request is ready. ${'Details remain available here. '.repeat(20)}`, handoffs: [{ destination: '#properties' }] });
    socket?.message({ type: 'done' });
  });
  await expect(page.getByText(/The viewing request is ready\./u)).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open Properties' })).toBeVisible();
  await expect(page.getByText('Voice complete')).toBeVisible();
  const compactLayout = await page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('[data-proof-row]')!;
    const panel = document.querySelector<HTMLElement>('.dsh-live-voice')!;
    const send = document.querySelector<HTMLElement>('.proof-send')!;
    const panelBox = panel.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    const sendBox = send.getBoundingClientRect();
    return { mobile: window.matchMedia('(max-width:820px)').matches,
      panelLeft: panelBox.left, panelRight: panelBox.right, panelTop: panelBox.top,
      rowLeft: rowBox.left, rowRight: rowBox.right, sendLeft: sendBox.left, sendBottom: sendBox.bottom };
  });
  expect(compactLayout.panelLeft).toBeGreaterThanOrEqual(compactLayout.rowLeft);
  if (compactLayout.mobile) {
    expect(compactLayout.panelRight).toBeLessThanOrEqual(compactLayout.rowRight);
    expect(compactLayout.panelTop).toBeGreaterThanOrEqual(compactLayout.sendBottom);
  } else {
    expect(compactLayout.panelRight).toBeLessThanOrEqual(compactLayout.sendLeft);
  }
  expect((await page.evaluate(() => (window as unknown as { __liveVoiceProof: { activeChanges: boolean[] } }).__liveVoiceProof.activeChanges)).at(-1)).toBe(false);
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: { changeWorkspace?: (workspaceId: string) => void } }).__liveVoiceProof.changeWorkspace?.('fedcba9876543210fedcba9876543210'));
  await expect(page.getByRole('button', { name: 'Start live voice' })).toBeVisible();
  await expect(page.getByText(/The viewing request is ready\./u)).toHaveCount(0);

  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void; message(value: unknown): void }> } }).__liveVoiceProof.sockets[3];
    socket?.open();
    socket?.message({ type: 'ready' });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(3);
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      changePanel?: (panelId: string) => void;
      sockets: Array<{ message(value: unknown): void }>;
    } }).__liveVoiceProof;
    proof.sockets[3]?.message({ type: 'draining', text: 'Finishing accepted work…' });
    proof.changePanel?.('account');
  });
  await expect(page.getByRole('button', { name: 'Stop work' })).toBeVisible();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[3];
    socket?.message({ type: 'reply', text: 'This reply belongs to the previous screen.', handoffs: [{ destination: '#properties' }] });
    socket?.message({ type: 'done' });
  });
  await expect(page.getByText('This reply belongs to the previous screen.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start live voice' })).toBeVisible();

  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ open(): void; message(value: unknown): void }>;
    } }).__liveVoiceProof;
    proof.sockets[4]?.open();
    proof.sockets[4]?.message({ type: 'ready' });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(4);
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[4];
    socket?.message({ type: 'reply', text: 'The microphone-ended task is ready.', handoffs: [{ destination: '#todo', todoTitle: 'Call the vendor' }] });
  });
  await expect(page.getByText('The microphone-ended task is ready.')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: { endMicrophone?: () => void } }).__liveVoiceProof.endMicrophone?.());
  await expect(page.getByText('The microphone disconnected. Finishing accepted work…')).toBeVisible();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ message(value: unknown): void }> } }).__liveVoiceProof.sockets[4];
    socket?.message({ type: 'done' });
  });
  await expect(page.getByText('The microphone-ended task is ready.')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Review to-do' })).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  await page.evaluate(() => { (window as unknown as { __liveVoiceProof: { delayMicrophone: boolean } }).__liveVoiceProof.delayMicrophone = true; });
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void; message(value: unknown): void }> } }).__liveVoiceProof.sockets[5];
    socket?.open();
    socket?.message({ type: 'ready' });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(5);
  await page.getByRole('button', { name: 'End voice' }).click();
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: { delayMicrophone: boolean; releaseMicrophone?: () => void } }).__liveVoiceProof;
    proof.delayMicrophone = false;
    proof.releaseMicrophone?.();
  });
  await expect(page.getByText('Voice ended. Finishing accepted work…')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ message(value: unknown): void }>;
  } }).__liveVoiceProof.sockets[5]?.message({ type: 'done' }));

  await page.evaluate(() => { (window as unknown as { __liveVoiceProof: { microphoneError: boolean } }).__liveVoiceProof.microphoneError = true; });
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const socket = (window as unknown as { __liveVoiceProof: { sockets: Array<{ open(): void; message(value: unknown): void }> } }).__liveVoiceProof.sockets[6];
    socket?.open();
    socket?.message({ type: 'ready' });
  });
  await expect(page.getByRole('alert')).toHaveText('Microphone access was not allowed.');
  expect((await page.evaluate(() => (window as unknown as { __liveVoiceProof: { activeChanges: boolean[] } }).__liveVoiceProof.activeChanges)).at(-1)).toBe(false);
  await page.getByRole('button', { name: 'Close' }).click();

  await startButton.click();
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ open(): void; message(value: unknown): void; close(): void }>;
    } }).__liveVoiceProof;
    const socket = proof.sockets.at(-1);
    socket?.open();
    socket?.message({ type: 'error', text: 'Daily live voice limit reached (40 starts). Resets at midnight UTC.' });
    socket?.close();
  });
  const limitAlert = page.getByRole('alert');
  await expect(limitAlert).toHaveText('Daily live voice limit reached (40 starts). Resets at midnight UTC.');
  expect(await limitAlert.evaluate(element => ({
    wraps: getComputedStyle(element).whiteSpace === 'normal',
    clipped: element.scrollWidth > element.clientWidth,
  }))).toEqual({ wraps: true, clipped: false });
  expect(await page.evaluate(() => (window as unknown as { __liveVoiceProof: { microphoneRequests: number } }).__liveVoiceProof.microphoneRequests)).toBe(6);
  await page.getByRole('button', { name: 'Close' }).click();

  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: { microphoneError: boolean; throwSocket: boolean } }).__liveVoiceProof;
    proof.microphoneError = false;
    proof.throwSocket = true;
  });
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await expect(page.getByRole('alert')).toHaveText('Live voice could not connect. You can continue by typing.');
  expect((await page.evaluate(() => (window as unknown as { __liveVoiceProof: { activeChanges: boolean[] } }).__liveVoiceProof.activeChanges)).at(-1)).toBe(false);
});

test('live voice keeps the legacy temporary contract when transcript saving is unavailable', async ({ page }) => {
  await prepareLiveVoiceBrowser(page);
  await page.goto('/live-voice-proof');
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    changeTranscription?: (enabled: boolean) => void;
  } }).__liveVoiceProof.changeTranscription?.(false));

  const start = page.getByRole('button', { name: 'Start live voice' });
  await expect(start).toHaveAccessibleDescription(/Speech-to-text helps Reagent check Eircodes during the call\. Voice turns are temporary\./u);
  await start.click();
  await page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ open(): void }>;
  } }).__liveVoiceProof.sockets.at(-1)?.open());
  await expect.poll(() => page.evaluate(() => (window as unknown as { __liveVoiceProof: {
    sockets: Array<{ sent: unknown[] }>;
  } }).__liveVoiceProof.sockets.at(-1)?.sent)).toEqual([{
    type: 'start',
    sourceSessionId: 'proof-session',
    workspaceId: '0123456789abcdef0123456789abcdef',
    organisationId: 'proof-org',
  }]);
  await expect(page.getByText('Temporary conversation')).toBeVisible();
});

test('Eircode intake waits for the gateway before stopping browser playback', async ({ page }) => {
  await prepareLiveVoiceBrowser(page);
  await page.goto('/live-voice-proof');
  await page.getByRole('button', { name: 'Start live voice' }).click();
  await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ open(): void; message(value: unknown): void }>;
    } }).__liveVoiceProof;
    proof.sockets[0]?.open();
    proof.sockets[0]?.message({ type: 'ready', playbackTiming: true });
  });
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as {
    __liveVoiceProof: { sendMicrophone?: unknown };
  }).__liveVoiceProof.sendMicrophone))).toBe(true);
  const evidence = await page.evaluate(() => {
    const proof = (window as unknown as { __liveVoiceProof: {
      sockets: Array<{ message(value: unknown): void; binary(): void; sent: Array<{ type?: string }> }>;
      sendMicrophone?: (samples: Float32Array) => void;
      playbackStops: number;
    } }).__liveVoiceProof;
    const socket = proof.sockets[0]!;
    socket.message({ type: 'property_intake', active: true });
    socket.message({ type: 'speaking', playbackSegment: 'address-read-back' });
    socket.binary();
    proof.sendMicrophone?.(new Float32Array(4_096).fill(0.1));
    const tentativeStops = proof.playbackStops;
    socket.message({ type: 'speech_started' });
    return { tentativeStops, confirmedStops: proof.playbackStops, reports: socket.sent.filter(event => event.type === 'interrupt') };
  });
  expect(evidence).toEqual({
    tentativeStops: 0, confirmedStops: 1, reports: [{ type: 'interrupt', playedMs: 0, playbackSegment: 'address-read-back' }],
  });
});

for (const [width, height] of [[320, 568], [390, 844], [820, 1180]] as const) {
  test(`live voice quota stays inside the ${width}px composer`, async ({ page }) => {
    await prepareLiveVoiceBrowser(page);
    await page.setViewportSize({ width, height });
    await page.goto('/live-voice-proof');

    const start = page.getByRole('button', { name: 'Start live voice' });
    const startBox = await start.boundingBox();
    expect(startBox?.height).toBeGreaterThanOrEqual(44);
    await start.click();
    await page.evaluate(() => {
      const socket = (window as unknown as { __liveVoiceProof: {
        sockets: Array<{ open(): void; message(value: unknown): void; close(): void }>;
      } }).__liveVoiceProof.sockets.at(-1);
      socket?.open();
      socket?.message({ type: 'error', text: 'Daily live voice limit reached (40 starts). Resets at midnight UTC.' });
      socket?.close();
    });

    const alert = page.getByRole('alert');
    await expect(alert).toHaveText('Daily live voice limit reached (40 starts). Resets at midnight UTC.');
    const layout = await page.evaluate(() => {
      const composer = document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect();
      const row = document.querySelector<HTMLElement>('[data-proof-row]')!.getBoundingClientRect();
      const scrollport = document.querySelector<HTMLElement>('[data-proof-scroll]')!.getBoundingClientRect();
      const card = document.querySelector<HTMLElement>('.dsh-live-voice')!.getBoundingClientRect();
      const alertElement = document.querySelector<HTMLElement>('.dsh-live-voice__status[role="alert"]')!;
      const alertRect = alertElement.getBoundingClientRect();
      const controls = [...document.querySelectorAll<HTMLElement>('.dsh-live-voice__footer button')]
        .map(control => control.getBoundingClientRect());
      return {
        cardInsideComposer: card.left >= composer.left - 0.5 && card.right <= composer.right + 0.5,
        takesFullRow: Math.abs(card.left - row.left) <= 0.5 && Math.abs(card.right - row.right) <= 0.5,
        quotaVisibleInScrollport: card.top >= scrollport.top - 0.5 && card.bottom <= scrollport.bottom + 0.5
          && alertRect.top >= scrollport.top - 0.5 && alertRect.bottom <= scrollport.bottom + 0.5
          && controls.every(control => control.top >= scrollport.top - 0.5 && control.bottom <= scrollport.bottom + 0.5),
        documentFitsViewport: document.documentElement.scrollWidth <= window.innerWidth,
        alertFullyVisible: alertElement.scrollWidth <= alertElement.clientWidth
          && alertElement.scrollHeight <= alertElement.clientHeight,
        controlsMeetTouchTarget: controls.length > 0
          && controls.every(control => control.width >= 44 && control.height >= 44),
      };
    });
    expect(layout).toEqual({
      cardInsideComposer: true,
      takesFullRow: true,
      quotaVisibleInScrollport: true,
      documentFitsViewport: true,
      alertFullyVisible: true,
      controlsMeetTouchTarget: true,
    });
    expect(await page.evaluate(() => (window as unknown as {
      __liveVoiceProof: { microphoneRequests: number };
    }).__liveVoiceProof.microphoneRequests)).toBe(0);
  });
}
