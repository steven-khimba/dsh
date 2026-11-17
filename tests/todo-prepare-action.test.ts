import { describe, expect, it } from 'vitest';
import { latestTodoPrepareAction } from '../packages/hosted-office/src/client/todo-prepare-action.js';

describe('agent To-Do conversation action', () => {
  it('recognises successful nested dispatches and rejects failed or malformed calls', () => {
    const taskId = 'd14db951-6de7-42ec-b854-1f748d246a92';
    const dispatch = (args: unknown, isError: unknown = false, name = 'todo_prepare_conversation') => ({
      type: 'event', event: { type: 'tool/ptc-dispatch', seq: 4, data: { name, rootCallId: 'root', subCallId: 'nested', arguments: args, isError } },
    });
    expect(latestTodoPrepareAction({ entries: [dispatch({ task_id: taskId })] })).toEqual({ taskId, sequence: 4 });
    expect(latestTodoPrepareAction({ entries: [dispatch({ task_id: taskId }, true)] })).toBeUndefined();
    expect(latestTodoPrepareAction({ entries: [dispatch({ task_id: 'bad' })] })).toBeUndefined();
    expect(latestTodoPrepareAction({ entries: [dispatch('{"task_id":"bad"}')] })).toBeUndefined();
    expect(latestTodoPrepareAction({ entries: [dispatch({ task_id: taskId }, undefined, 'other')] })).toBeUndefined();
  });
  it('offers only a matching successful prepare call with a valid task ID', () => {
    const taskId = 'd14db951-6de7-42ec-b854-1f748d246a92';
    const call = { type: 'event', event: { type: 'tool/call', seq: 1, data: { name: 'todo_prepare_conversation', callId: 'call-a', arguments: JSON.stringify({ task_id: taskId }) } } };
    const result = (callId: string, isError = false) => ({ type: 'event', event: { type: 'tool/result', seq: 2, data: { message: { source: { callId }, isError } } } });
    expect(latestTodoPrepareAction({ entries: [call, result('other')] })).toBeUndefined();
    expect(latestTodoPrepareAction({ entries: [call, result('call-a', true)] })).toBeUndefined();
    expect(latestTodoPrepareAction({ entries: [call, result('call-a')] })).toEqual({ taskId, sequence: 2 });
    expect(latestTodoPrepareAction({ entries: [{ ...call, event: { ...call.event, data: { ...call.event.data, arguments: '{' } } }, result('call-a')] })).toBeUndefined();
  });
});
