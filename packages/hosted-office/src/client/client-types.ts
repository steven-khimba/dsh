export interface OfficeContext {
  accountURL: string;
  accountName?: string;
  accountEmail?: string;
  workspaceId: string;
  userId?: string;
  organisationId?: string;
  agencyExperience?: boolean;
  estateAgents?: { enabled: boolean; voiceEnabled?: boolean };
  crmScope?: 'full' | 'catalogue_demo' | null;
  crmPeopleEnabled?: boolean;
  websiteEnabled?: boolean;
  capabilities?: {
    webSearch: boolean;
    webFetch: boolean;
    liveVoice?: boolean;
    liveVoiceTranscription?: boolean;
  };
  theme: {
    appearance: 'system' | 'light' | 'dark';
  };
}

export interface ReactModule {
  Fragment: unknown;
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown;
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useLayoutEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useRef<T>(value: T): { current: T };
  useMemo<T>(factory: () => T, dependencies: readonly unknown[]): T;
  useId(): string;
  useState<T>(value: T | (() => T)): [T, (value: T | ((current: T) => T)) => void];
  useSyncExternalStore<T>(
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T;
}
