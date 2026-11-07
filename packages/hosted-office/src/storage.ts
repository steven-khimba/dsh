import type { Context } from '@deepseek-ai/cordis';
import { storageBackendServiceKey, type StorageBackend, type KvUnit, type KvUnitDescriptor } from '@deepseek-ai/dsh-storage';
import { rpc } from './client.js';
export function installStorage(ctx: Context) {
  const opened = new Map<string, KvUnit>(); const opening = new Set<string>(); let closed = false;
  const backend: StorageBackend = {
    kv: { async open(descriptor: KvUnitDescriptor) {
      if (closed || opened.has(descriptor.name) || opening.has(descriptor.name)) throw new Error('Storage unit already open or closed');
      opening.add(descriptor.name);
      try {
        await rpc('/units/open', descriptor); let unitClosed = false;
        const path = `/units/${descriptor.name}`;
        const guard = () => { if (closed || unitClosed) throw new Error('Storage unit is closed'); };
        const change = async (body: unknown) => { guard(); await rpc(path, body); };
        const unit: KvUnit = {
          async loadAll() { guard(); return rpc(path); },
          putRecord: (table, key, value) => change({ op: 'put', table, key, value }),
          deleteRecord: (table, key) => change({ op: 'delete', table, keys: [key] }),
          deleteRecords: (table, keys) => change({ op: 'delete', table, keys }),
          setGlobal: value => change({ op: 'global', value }),
          async close() { unitClosed = true; opened.delete(descriptor.name); },
        };
        if (closed) throw new Error('Storage backend is closed'); opened.set(descriptor.name, unit); return unit;
      } finally { opening.delete(descriptor.name); }
    } },
    async close() { closed = true; for (const unit of opened.values()) await unit.close(); },
  };
  ctx.effect(() => { const unregister = ctx.storage.backend.register('hosted', backend); return async () => { unregister(); await backend.close(); }; });
  ctx.provide(storageBackendServiceKey('hosted'), backend);
}
