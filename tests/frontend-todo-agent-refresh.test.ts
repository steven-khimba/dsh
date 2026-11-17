import { describe, expect, it, vi } from 'vitest';
import { latestToolResultSequence, observeRunningToolResults } from '../packages/hosted-office/src/client/todo-agent-refresh.js';

describe('agent To-Do refresh', () => {
  it('observes new tool results in running sessions and releases them on stop', async () => {
    let running = true;
    let listListener = () => {};
    let eventListener = () => {};
    let seq = 1;
    const release = vi.fn();
    const notify = vi.fn();
    const source = { getSnapshot: () => ({ entries: [{ type: 'event', event: { type: 'tool/result', seq } }] }), subscribe: (fn: () => void) => { eventListener = fn; return () => { eventListener = () => {}; }; } };
    const sessions = {
      list: { getSnapshot: () => ({ byId: { child: { running } } }), subscribe: (fn: () => void) => { listListener = fn; return () => {}; } },
      retain: () => ({ ready: Promise.resolve({ eventSource: source }), release }),
    };
    const dispose = observeRunningToolResults(sessions, notify);
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(1);
    eventListener();
    expect(notify).toHaveBeenCalledTimes(1);
    seq = 2; eventListener();
    expect(notify).toHaveBeenCalledTimes(2);
    running = false; listListener(); await Promise.resolve();
    expect(release).toHaveBeenCalledOnce();
    seq = 3; eventListener();
    expect(notify).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('ignores malformed and non-result session entries', () => {
    expect(latestToolResultSequence({ entries: [{ type: 'event', event: { type: 'tool/call', seq: 5 } }, null] })).toBe(-1);
  });
});
