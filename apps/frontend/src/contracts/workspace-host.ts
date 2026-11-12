export interface WorkspaceProfile { readonly organisationId?: string }
export interface WorkspaceProfileSource {
  readonly getSnapshot: () => WorkspaceProfile | null;
  readonly subscribe: (listener: () => void) => () => void;
}
export interface OfficeWorkspaceContext {
  effect(effect: () => undefined | (() => void), label?: string): void;
  readonly slots: {
    inject(name: string, effect: () => (() => void) | Iterable<() => void>): () => void;
    register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void;
  };
}
