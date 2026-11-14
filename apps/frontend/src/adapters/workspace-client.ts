import type { OfficeClient } from './office-client.js';

export interface WorkspaceFile {
  readonly id: string;
  readonly filename: string;
  readonly bytes: number;
  readonly kind: string;
  readonly version: number;
  readonly createdAt: number;
}
export interface WorkspaceConversation { readonly id: string; readonly title: string; readonly createdAt: number }
export interface WorkspaceSummary {
  readonly runtime: string;
  readonly running: boolean;
  readonly conversations: readonly WorkspaceConversation[];
  readonly files: readonly WorkspaceFile[];
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The saved workspace response could not be read.');
  return value as Record<string, unknown>;
}

export function createWorkspaceClient(client: OfficeClient) {
  return {
    async load(signal?: AbortSignal): Promise<WorkspaceSummary> {
      const data = record(await client.request<unknown>('/api/workspace', signal ? { signal } : {}));
      if (!Array.isArray(data['conversations']) || !Array.isArray(data['artifacts'])) throw new Error('Saved work is unavailable.');
      const conversations = data['conversations'].map(value => {
        const item = record(value), header = record(item['header']);
        if (typeof header['id'] !== 'string' || typeof header['createdAt'] !== 'number'
          || item['title'] !== undefined && item['title'] !== null && typeof item['title'] !== 'string') throw new Error('A saved conversation could not be read.');
        return { id: header['id'], title: typeof item['title'] === 'string' && item['title'] ? item['title'] : 'Untitled task', createdAt: header['createdAt'] };
      });
      const files = data['artifacts'].map(value => {
        const item = record(value);
        if (typeof item['id'] !== 'string' || typeof item['filename'] !== 'string' || typeof item['bytes'] !== 'number'
          || typeof item['kind'] !== 'string' || !Number.isSafeInteger(item['version']) || Number(item['version']) <= 0
          || typeof item['created_at'] !== 'number') throw new Error('A saved file could not be read.');
        return { id: item['id'], filename: item['filename'], bytes: item['bytes'], kind: item['kind'], version: Number(item['version']), createdAt: item['created_at'] * 1000 };
      });
      const currentFiles = [...files.filter(file => file.kind !== 'attachment' && file.kind !== 'visualization').reduce((byFilename, file) => {
        const current = byFilename.get(file.filename);
        if (!current || current.version < file.version) byFilename.set(file.filename, file);
        return byFilename;
      }, new Map<string, WorkspaceFile>()).values()].sort((left, right) => right.version - left.version);
      return { runtime: typeof data['runtime'] === 'string' ? data['runtime'] : 'stopped', running: Boolean(data['run']), conversations, files: currentFiles };
    },
    async upload(file: File): Promise<void> {
      await client.request('/api/workspace/upload', { method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) }, body: file });
    },
    async removeFile(file: Pick<WorkspaceFile, 'id' | 'version'>): Promise<void> {
      await client.request(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE', headers: { 'x-file-version': String(file.version) } });
    },
    async stop(): Promise<void> { await client.request('/api/workspace/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); },
  };
}
