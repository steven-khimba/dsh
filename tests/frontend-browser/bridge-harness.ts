import { createOfficeFrameBridge } from '../../apps/frontend/src/adapters/frame-bridge.js';

interface FrameRecord {
  readonly element: HTMLIFrameElement;
  readonly peer: Window;
}

interface PendingWait {
  readonly controller: AbortController;
  readonly result: Promise<boolean>;
}

const frames = new Map<string, FrameRecord>();
const waits = new Map<string, PendingWait>();
let waitSequence = 0;

function loaded(frame: HTMLIFrameElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('Frame did not load.')), 3_000);
    frame.addEventListener('load', () => {
      window.clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
}

async function addFrame(id: string, url: string): Promise<void> {
  if (frames.has(id)) throw new Error(`Frame ${id} already exists.`);
  const element = document.createElement('iframe');
  element.dataset.frameId = id;
  element.src = url;
  document.querySelector('#frames')?.append(element);
  await loaded(element);
  const peer = element.contentWindow;
  if (!peer) throw new Error(`Frame ${id} has no browser window.`);
  frames.set(id, { element, peer });
}

async function navigateFrame(id: string, url: string): Promise<void> {
  const frame = frames.get(id);
  if (!frame) throw new Error(`Unknown frame ${id}.`);
  const ready = loaded(frame.element);
  frame.element.src = url;
  await ready;
}

async function replaceFrame(id: string, url: string): Promise<void> {
  const frame = frames.get(id);
  if (!frame) throw new Error(`Unknown frame ${id}.`);
  frame.element.remove();
  frames.delete(id);
  await addFrame(id, url);
}

function startWait(frameId: string, nonce: string, expectedOrigin: string, timeoutMs = 400): string {
  const frame = frames.get(frameId);
  if (!frame) throw new Error(`Unknown frame ${frameId}.`);
  const key = `wait-${++waitSequence}`;
  const controller = new AbortController();
  const bridge = createOfficeFrameBridge({ target: frame.peer, targetOrigin: expectedOrigin, timeoutMs });
  waits.set(key, { controller, result: bridge.waitForSignedOutAck(nonce, controller.signal) });
  return key;
}

function sendAck(frameId: string, nonce: string, delayMs = 0): void {
  const frame = frames.get(frameId);
  if (!frame) throw new Error(`Unknown frame ${frameId}.`);
  frame.peer.postMessage({ command: 'ack', nonce, delayMs }, '*');
}

function abortWait(key: string): void {
  const pending = waits.get(key);
  if (!pending) throw new Error(`Unknown wait ${key}.`);
  pending.controller.abort('identity-changed');
}

async function waitResult(key: string): Promise<boolean> {
  const pending = waits.get(key);
  if (!pending) throw new Error(`Unknown wait ${key}.`);
  try {
    return await pending.result;
  } finally {
    waits.delete(key);
  }
}

declare global {
  interface Window {
    bridgeProof: {
      addFrame(id: string, url: string): Promise<void>;
      navigateFrame(id: string, url: string): Promise<void>;
      replaceFrame(id: string, url: string): Promise<void>;
      startWait(frameId: string, nonce: string, expectedOrigin: string, timeoutMs?: number): string;
      sendAck(frameId: string, nonce: string, delayMs?: number): void;
      abortWait(key: string): void;
      waitResult(key: string): Promise<boolean>;
    };
  }
}

window.bridgeProof = { addFrame, navigateFrame, replaceFrame, startWait, sendAck, abortWait, waitResult };
