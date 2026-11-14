export interface WorkspaceProfile {
  readonly organisationId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly accountURL?: string;
}
export interface WorkspaceProfileSource {
  readonly getSnapshot: () => WorkspaceProfile | null;
  readonly subscribe: (listener: () => void) => () => void;
}
export interface WorkspaceSnapshotStore<T> {
  readonly getSnapshot: () => T;
  readonly subscribe: (listener: () => void) => () => void;
}
export interface OfficeWorkspaceContext {
  effect(effect: () => undefined | (() => void), label?: string): void;
  readonly layout: {
    readonly panelInfo: WorkspaceSnapshotStore<{ readonly activePanelId: string | null }>;
  };
  readonly slots: {
    inject(name: string, effect: () => (() => void) | Iterable<() => void>): () => void;
    register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void;
  };
}
