import { describe, expect, it, vi } from 'vitest';
import { latestTodoMutationSequence, observeRunningToolResults } from '../packages/hosted-office/src/client/todo-agent-refresh.js';

const call = (seq: number, name: string, callId: string) => ({ type: 'event', event: { type: 'tool/call', seq, data: { name, callId } } });
const result = (seq: number, callId: string, isError = false) => ({ type: 'event', event: { type: 'tool/result', seq, data: { message: { source: { callId }, isError } } } });
const boundary = (seq: number, type: string) => ({ type: 'event', event: { type, seq, data: {} } });

describe('agent To-Do refresh', () => {
  it('ignores unrelated, read-only and failed tools, and refreshes after a successful mutation', async () => {
    let running = true;
    let listListener = () => {};
    let eventListener = () => {};
    const entries = [boundary(1, 'turn/start')];
    const release = vi.fn();
    const notify = vi.fn();
    const source = { getSnapshot: () => ({ entries }), subscribe: (fn: () => void) => { eventListener = fn; return () => { eventListener = () => {}; }; } };
    const sessions = {
      list: { getSnapshot: () => ({ byId: { child: { running } } }), subscribe: (fn: () => void) => { listListener = fn; return () => {}; } },
      retain: () => ({ ready: Promise.resolve({ eventSource: source }), release }),
    };
    const dispose = observeRunningToolResults(sessions, notify);
    await Promise.resolve();
    entries.push(call(2, 'search_mail', 'a'), result(3, 'a'), call(4, 'todo_list', 'b'), result(5, 'b'), call(6, 'todo_create', 'c'), result(7, 'c', true));
    eventListener();
    expect(notify).not.toHaveBeenCalled();
    entries.push(call(8, 'todo_update', 'd'), result(9, 'd'));
    eventListener();
    expect(notify).toHaveBeenCalledOnce();
    running = false; listListener(); await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    entries.push(boundary(10, 'turn/end')); eventListener();
    expect(release).toHaveBeenCalledOnce();
    dispose();
  });

  it('retains a fast completed run until initial history is ready', async () => {
    let running = true;
    let listListener = () => {};
    const release = vi.fn();
    const notify = vi.fn();
    let resolve!: (value: { eventSource: { getSnapshot(): unknown; subscribe(fn: () => void): () => void } }) => void;
    const ready = new Promise<{ eventSource: { getSnapshot(): unknown; subscribe(fn: () => void): () => void } }>(r => { resolve = r; });
    const sessions = {
      list: { getSnapshot: () => ({ byId: { child: { running } } }), subscribe: (fn: () => void) => { listListener = fn; return () => {}; } },
      retain: () => ({ ready, release }),
    };
    const dispose = observeRunningToolResults(sessions, notify);
    running = false; listListener(); await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    resolve({ eventSource: { getSnapshot: () => ({ entries: [boundary(1, 'turn/start'), call(2, 'todo_create', 'a'), result(3, 'a'), boundary(4, 'turn/end')] }), subscribe: () => () => {} } });
    await Promise.resolve();
    expect(notify).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    dispose();
  });

  it('requires a matching successful mutation call', () => {
    expect(latestTodoMutationSequence({ entries: [call(1, 'todo_get', 'a'), result(2, 'a'), call(3, 'todo_create', 'b'), result(4, 'b', true)] })).toBe(-1);
  });

  it('detects a committed nested mutation even when run_code later fails', () => {
    const nested = (seq: number, name: string, isError?: boolean) => ({ type: 'event', event: {
      type: 'tool/ptc-dispatch', seq, data: { name, isError, rootCallId: 'outer', subCallId: `child-${seq}` },
    } });
    const start = call(1, 'run_code', 'outer');
    expect(latestTodoMutationSequence({ entries: [start, nested(2, 'todo_capture', false), result(3, 'outer', true)] })).toBe(2);
    expect(latestTodoMutationSequence({ entries: [start, nested(2, 'todo_capture', true), result(3, 'outer')] })).toBe(-1);
    expect(latestTodoMutationSequence({ entries: [start, nested(2, 'todo_capture'), result(3, 'outer')] })).toBe(-1);
    expect(latestTodoMutationSequence({ entries: [start, nested(2, 'todo_list', false), result(3, 'outer')] })).toBe(-1);
  });
});
