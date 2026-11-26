import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import type * as PrivateDrafts from '../apps/frontend/src/adapters/private-drafts.js';

interface DraftWindow extends Window { PrivateDrafts: typeof PrivateDrafts }

describe('frontend private draft IndexedDB integration', () => {
  it('moves a dirty draft between replicas, respects identity bounds and purges expired rows', async () => {
    const bundle = await build({
      entryPoints: [resolve('apps/frontend/src/adapters/private-drafts.ts')],
      bundle: true,
      format: 'iife',
      globalName: 'PrivateDrafts',
      platform: 'browser',
      write: false,
    });
    const source = bundle.outputFiles[0]?.text;
    if (source === undefined) throw new Error('The private draft browser bundle was not produced.');

    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Private draft test</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('The private draft test server did not bind a port.');

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}`);
      await page.evaluate(() => new Promise<void>((resolvePromise, reject) => {
        const open = indexedDB.open('dsh-office-private-drafts-v1', 1);
        open.onupgradeneeded = () => { open.result.createObjectStore('obsolete'); };
        open.onerror = () => { reject(open.error ?? new Error('IndexedDB setup failed.')); };
        open.onsuccess = () => { open.result.close(); resolvePromise(); };
      }));
      await page.addScriptTag({ content: source });
      const incompatible = await page.evaluate(async () => {
        const drafts = (window as unknown as DraftWindow).PrivateDrafts;
        try {
          await drafts.purgeExpiredLocalDrafts();
          return 'opened';
        } catch (error) {
          return error instanceof Error ? error.message : 'unknown';
        }
      });
      expect(incompatible).toBe("Private draft storage is incompatible. Clear this site's stored data and try again.");
      await page.evaluate(() => new Promise<void>((resolvePromise, reject) => {
        const deletion = indexedDB.deleteDatabase('dsh-office-private-drafts-v1');
        deletion.onerror = () => { reject(deletion.error ?? new Error('IndexedDB cleanup failed.')); };
        deletion.onsuccess = () => { resolvePromise(); };
      }));
      await page.evaluate(async () => {
        const drafts = (window as unknown as DraftWindow).PrivateDrafts;
        sessionStorage.setItem('dsh-office-private-drafts-v1', 'replica-old');
        const request = async (): Promise<unknown> => {
          throw Object.assign(new Error('Offline'), { status: 404 });
        };
        const editor = drafts.createDraftController({
          identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:one', kind: 'chat', request,
        });
        editor.change({ text: 'Recover this private draft' });
        await editor.flush();
        editor.dispose();
      });

      // A fresh copy of the module represents another tab/session replica while
      // retaining the same origin-scoped IndexedDB database.
      await page.addScriptTag({ content: source });
      const recovery = await page.evaluate(async () => {
        const drafts = (window as unknown as DraftWindow).PrivateDrafts;
        sessionStorage.setItem('dsh-office-private-drafts-v1', 'replica-new');
        const request = async (): Promise<unknown> => {
          throw Object.assign(new Error('Offline'), { status: 404 });
        };
        const recovered = drafts.createDraftController({
          identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:one', kind: 'chat', request,
        });
        const snapshot = await recovered.restore();
        recovered.dispose();

        const otherDrafts = [
          drafts.createDraftController({
            identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:two', kind: 'chat', request,
          }),
          drafts.createDraftController({
            identity: { userId: 'alice', organisationId: 'other' }, id: 'chat:other-org', kind: 'chat', request,
          }),
          drafts.createDraftController({
            identity: { userId: 'bob', organisationId: 'agency' }, id: 'chat:other-user', kind: 'chat', request,
          }),
        ];
        for (const [index, editor] of otherDrafts.entries()) {
          editor.change({ text: `Private ${String(index)}` });
          await editor.flush();
          editor.dispose();
        }
        const ids = await drafts.localDraftIds({ userId: 'alice', organisationId: 'agency' });
        const keys = await new Promise<IDBValidKey[]>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-office-private-drafts-v1', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const transaction = open.result.transaction('drafts', 'readonly');
            const requestKeys = transaction.objectStore('drafts').getAllKeys();
            requestKeys.onsuccess = () => { resolvePromise(requestKeys.result); };
            transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB read failed.')); };
          };
        });
        return { snapshot, ids, keys };
      });

      expect(recovery.snapshot?.data['text']).toBe('Recover this private draft');
      expect(recovery.ids.sort()).toEqual(['chat:one', 'chat:two']);
      expect(recovery.keys).toContainEqual(['alice', 'agency', 'chat:one', 'replica-new']);
      expect(recovery.keys).not.toContainEqual(['alice', 'agency', 'chat:one', 'replica-old']);

      const remaining = await page.evaluate(async () => {
        const drafts = (window as unknown as DraftWindow).PrivateDrafts;
        const key = ['alice', 'agency', 'chat:one', 'replica-new'];
        await new Promise<void>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-office-private-drafts-v1', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const transaction = open.result.transaction('drafts', 'readwrite');
            const store = transaction.objectStore('drafts');
            const get = store.get(key);
            get.onsuccess = () => {
              const value: unknown = get.result;
              if (typeof value !== 'object' || value === null || Array.isArray(value)) {
                transaction.abort();
                return;
              }
              store.put({ ...value, savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }, key);
            };
            transaction.oncomplete = () => { resolvePromise(); };
            transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB mutation failed.')); };
          };
        });
        await drafts.purgeExpiredLocalDrafts();
        return new Promise<IDBValidKey[]>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-office-private-drafts-v1', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const transaction = open.result.transaction('drafts', 'readonly');
            const get = transaction.objectStore('drafts').getAllKeys();
            get.onsuccess = () => { resolvePromise(get.result); };
            transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB read failed.')); };
          };
        });
      });
      expect(remaining).not.toContainEqual(['alice', 'agency', 'chat:one', 'replica-new']);
      expect(remaining).toContainEqual(['alice', 'agency', 'chat:two', 'replica-new']);
      expect(remaining).toContainEqual(['alice', 'other', 'chat:other-org', 'replica-new']);
      expect(remaining).toContainEqual(['bob', 'agency', 'chat:other-user', 'replica-new']);

      const afterDeletion = await page.evaluate(async () => {
        const drafts = (window as unknown as DraftWindow).PrivateDrafts;
        const identity = { userId: 'alice', organisationId: 'agency' };
        const statuses: string[] = [];
        const editor = drafts.createDraftController({
          identity, id: 'chat:two', kind: 'chat',
          request: async () => { throw Object.assign(new Error('Conversation deleted'), { status: 410, code: 'conversation_deleted' }); },
          onStatus: status => { statuses.push(status.state); },
        });
        const snapshot = await editor.restore();
        editor.change({ text: 'A late editor event' });
        await editor.flush();
        return { snapshot, statuses, ids: await drafts.localDraftIds(identity),
          otherIds: await drafts.localDraftIds({ userId: 'alice', organisationId: 'other' }) };
      });
      expect(afterDeletion).toEqual({ snapshot: null, statuses: ['deleted'], ids: [], otherIds: ['chat:other-org'] });
    } finally {
      await browser.close();
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });
});
