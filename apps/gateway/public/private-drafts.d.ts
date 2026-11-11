export interface DraftIdentity { userId: string; organisationId: string }
export type DraftKind = 'property-create' | 'property-details' | 'property-facts' | 'property-assistant' | 'marketing' | 'brand' | 'transcript' | 'schedule' | 'chat';
export type DraftBase = string | number | null;
export interface RemoteDraft {
  data: Record<string, unknown>;
  baseRevision: DraftBase;
  revision: string;
}
export interface DraftSnapshot extends Omit<RemoteDraft, 'revision'> {
  revision: string | null;
  writeId: string;
  dirty: boolean;
}
export type DraftStatus = {
  state: 'editing' | 'local' | 'saved' | 'unavailable' | 'conflict' | 'empty';
  current?: RemoteDraft | null;
};
export interface DraftRequestOptions {
  organisationId?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
export interface DraftStorage {
  get(key: string[]): Promise<unknown>;
  put(key: string[], value: unknown): Promise<unknown>;
  remove(key: string[]): Promise<unknown>;
}
export interface DraftController {
  restore(): Promise<DraftSnapshot | null>;
  change(data: Record<string, unknown>, baseRevision?: DraftBase): void;
  flush(): Promise<DraftSnapshot | null>;
  snapshot(): DraftSnapshot | null;
  resolveConflict(current: RemoteDraft | null | undefined, data: Record<string, unknown>, baseRevision?: DraftBase): void;
  committed(snapshot: DraftSnapshot | null): Promise<void>;
  discard(): Promise<void>;
  dispose(): void;
}
export function createDraftController(options: {
  request(path: string, options: DraftRequestOptions): Promise<unknown>;
  identity: DraftIdentity;
  id: string;
  kind: DraftKind;
  resourceId?: string | null;
  baseRevision?: DraftBase;
  onStatus?(value: DraftStatus): void;
  endpoint?: string;
  storage?: DraftStorage;
}): DraftController;
export function clearNativeComposerDrafts(): void;
export function clearLocalDrafts(identity: { userId: string; organisationId?: string }): Promise<void>;
export function localDraftIds(identity: DraftIdentity): Promise<string[]>;
export function purgeExpiredLocalDrafts(): Promise<void>;
