import { describe, expect, it } from 'vitest';
import { createTodoMessageNavigationGuard, observeTodoMessageNavigation, todoMessageNavigationOutcome } from '../packages/hosted-office/src/client/todo-message-navigation.js';

describe('To-Do exact-message result routing', () => {
  it('reserves unavailable for a confirmed missing message', () => {
    expect(todoMessageNavigationOutcome('unavailable')).toBe('unavailable');
    expect(todoMessageNavigationOutcome('error')).toBe('retryable');
    expect(todoMessageNavigationOutcome('unexpected')).toBe('retryable');
  });

  it('keeps lifecycle and interruption statuses distinct', () => {
    expect(todoMessageNavigationOutcome('opening')).toBe('opening');
    expect(todoMessageNavigationOutcome('landed')).toBe('landed');
    expect(todoMessageNavigationOutcome('superseded')).toBe('interrupted');
    expect(todoMessageNavigationOutcome('interrupted')).toBe('interrupted');
  });
});

describe('To-Do exact-message navigation guard', () => {
  it('allows the requested switch to chat but interrupts a later panel choice', () => {
    const guard = createTodoMessageNavigationGuard('office-todo', 'chat-a');
    expect(guard.panelChanged('office-todo')).toBe(false);
    guard.opening();
    expect(guard.panelChanged(null)).toBe(false);
    expect(guard.panelChanged('office-calendar')).toBe(true);
  });

  it('interrupts selecting a different conversation after the target was selected', () => {
    const guard = createTodoMessageNavigationGuard('office-todo', 'chat-a');
    guard.opening();
    expect(guard.sessionsChanged({ 'chat-old': { retainedBy: { mainView: 1 } } })).toBe(false);
    expect(guard.sessionsChanged({ 'chat-a': { retainedBy: { mainView: 1 } }, 'chat-old': { retainedBy: { mainView: 1 } } })).toBe(false);
    expect(guard.sessionsChanged({ 'chat-a': { retainedBy: { mainView: 1 } } })).toBe(false);
    expect(guard.sessionsChanged({ 'chat-b': { retainedBy: { mainView: 1 } } })).toBe(true);
  });

  it('interrupts leaving To-Do before the native request opens chat', () => {
    const guard = createTodoMessageNavigationGuard('office-todo', 'chat-a');
    expect(guard.panelChanged('office-calendar')).toBe(true);
  });

  it('watches native panel and session stores until disposed', () => {
    let panel: string | null = 'office-todo';
    let byId: Record<string, { retainedBy: { mainView: number } }> = {};
    const panelListeners = new Set<() => void>();
    const sessionListeners = new Set<() => void>();
    let interrupted = 0;
    const guard = createTodoMessageNavigationGuard('office-todo', 'chat-a');
    const stop = observeTodoMessageNavigation(guard,
      { getSnapshot: () => ({ activePanelId: panel }), subscribe: listener => { panelListeners.add(listener); return () => { panelListeners.delete(listener); }; } },
      { getSnapshot: () => ({ byId }), subscribe: listener => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; } },
      () => { interrupted += 1; });
    guard.opening();
    byId = { 'chat-a': { retainedBy: { mainView: 1 } } };
    sessionListeners.forEach(listener => { listener(); });
    panel = null;
    panelListeners.forEach(listener => { listener(); });
    expect(interrupted).toBe(0);
    panel = 'office-calendar';
    panelListeners.forEach(listener => { listener(); });
    expect(interrupted).toBe(1);
    stop();
    expect(panelListeners.size).toBe(0);
    expect(sessionListeners.size).toBe(0);
  });
});
