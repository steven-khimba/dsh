export type TodoMessageNavigationOutcome = 'opening' | 'landed' | 'interrupted' | 'retryable' | 'unavailable';

/** Keep permanent missing-message UX distinct from transport and controller failures. */
export function todoMessageNavigationOutcome(status: unknown): TodoMessageNavigationOutcome {
  if (status === 'opening' || status === 'landed' || status === 'unavailable') return status;
  if (status === 'superseded' || status === 'interrupted') return 'interrupted';
  return 'retryable';
}

/** Fence the expected switch to Chat without ignoring a later navigation. */
export function createTodoMessageNavigationGuard(panelId: string, sessionId: string) {
  let opening = false;
  let chatVisible = false;
  let targetSelected = false;
  return {
    opening() { opening = true; },
    panelChanged(activePanelId: string | null): boolean {
      if (!opening) return activePanelId !== panelId;
      if (activePanelId === null) { chatVisible = true; return false; }
      return chatVisible || activePanelId !== panelId;
    },
    sessionsChanged(sessions: Record<string, { retainedBy?: Record<string, number | undefined> } | undefined>): boolean {
      if (!opening) return false;
      const target = (sessions[sessionId]?.retainedBy?.['mainView'] ?? 0) > 0;
      if (target) { targetSelected = true; return false; }
      return targetSelected;
    },
  };
}

/** Subscribe to both shell selection owners until the message jump settles. */
export function observeTodoMessageNavigation(
  guard: ReturnType<typeof createTodoMessageNavigationGuard>,
  panels: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void },
  sessions: { getSnapshot(): { byId: Record<string, { retainedBy?: Record<string, number | undefined> } | undefined> }; subscribe(listener: () => void): () => void },
  interrupt: () => void,
): () => void {
  const stopPanel = panels.subscribe(() => { if (guard.panelChanged(panels.getSnapshot().activePanelId)) interrupt(); });
  const stopSession = sessions.subscribe(() => { if (guard.sessionsChanged(sessions.getSnapshot().byId)) interrupt(); });
  return () => { stopPanel(); stopSession(); };
}
