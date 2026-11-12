import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import type * as VoiceStorage from '../apps/frontend/src/adapters/voice-storage.js';

interface VoiceWindow extends Window { VoiceStorage: typeof VoiceStorage }

describe('frontend voice storage IndexedDB integration', () => {
  it('recovers ordered chunks, moves scopes, expires rows and fences queued sign-out writes', async () => {
    const bundle = await build({
      entryPoints: [resolve('apps/frontend/src/adapters/voice-storage.ts')],
      bundle: true,
      format: 'iife',
      globalName: 'VoiceStorage',
      platform: 'browser',
      write: false,
    });
    const source = bundle.outputFiles[0]?.text;
    if (source === undefined) throw new Error('The voice storage browser bundle was not produced.');
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>Voice storage test</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('The voice storage test server did not bind a port.');
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}`);
      await page.evaluate(() => new Promise<void>((resolvePromise, reject) => {
        const open = indexedDB.open('dsh-estate-voice', 1);
        open.onupgradeneeded = () => { open.result.createObjectStore('obsolete'); };
        open.onerror = () => { reject(open.error ?? new Error('IndexedDB setup failed.')); };
        open.onsuccess = () => { open.result.close(); resolvePromise(); };
      }));
      await page.addScriptTag({ content: source });
      const incompatible = await page.evaluate(async () => {
        const storage = (window as unknown as VoiceWindow).VoiceStorage;
        try {
          await storage.readVoiceRecording(storage.voiceStorageScope('org-a', 'alice'));
          return 'opened';
        } catch (error) {
          return error instanceof Error ? error.message : 'unknown';
        }
      });
      expect(incompatible).toBe("Local recording recovery is incompatible. Clear this site's stored data and try again.");
      await page.evaluate(() => new Promise<void>((resolvePromise, reject) => {
        const deletion = indexedDB.deleteDatabase('dsh-estate-voice');
        deletion.onerror = () => { reject(deletion.error ?? new Error('IndexedDB cleanup failed.')); };
        deletion.onsuccess = () => { resolvePromise(); };
      }));
      const recovery = await page.evaluate(async () => {
        const storage = (window as unknown as VoiceWindow).VoiceStorage;
        const unbound = storage.voiceStorageScope('org-a', 'alice', null);
        const property = storage.voiceStorageScope('org-a', 'alice', 'property-1');
        const draft = {
          id: 'draft-move', operationId: 'operation-move', filename: 'walkthrough.webm',
          contentType: 'audio/webm', expectedChunks: 2, voicePropertyId: null,
        };
        await storage.saveVoiceRecording(unbound, draft, [
          { index: 1, bytes: 1, blob: new Blob(['b']), synced: false },
          { index: 0, bytes: 1, blob: new Blob(['a']), synced: false },
        ]);
        const before = await storage.readVoiceRecording(unbound);
        const moved = await storage.moveVoiceRecording({
          organisationId: 'org-a', userId: 'alice', propertyId: 'property-1', draftId: draft.id,
        });
        const sourceAfterMove = await storage.readVoiceRecording(unbound);
        const targetAfterMove = await storage.readVoiceRecording(property);

        const old = {
          id: 'draft-old', operationId: 'operation-old', filename: 'old.webm', contentType: 'audio/webm',
        };
        await storage.saveVoiceRecording(property, old, {
          index: 0, bytes: 3, blob: new Blob(['old']), synced: false,
        });
        await new Promise<void>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-estate-voice', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const tx = open.result.transaction(['recordings', 'chunks'], 'readwrite');
            const store = tx.objectStore('recordings');
            const get = store.get([property, old.id]);
            get.onsuccess = () => {
              const value: unknown = get.result;
              if (typeof value !== 'object' || value === null || Array.isArray(value)) {
                tx.abort();
                return;
              }
              store.put({ ...value, updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 });
            };
            tx.oncomplete = () => { open.result.close(); resolvePromise(); };
            tx.onabort = () => { reject(tx.error ?? new Error('IndexedDB mutation failed.')); };
          };
        });

        const fresh = {
          id: 'draft-fresh', operationId: 'operation-fresh', filename: 'fresh.webm', contentType: 'audio/webm',
          voicePropertyId: 'property-1',
        };
        await storage.saveVoiceRecording(property, fresh, {
          index: 0, bytes: 5, blob: new Blob(['fresh']), synced: false,
        });
        const afterExpiry = await storage.readVoiceRecording(property);
        const databaseRows = await new Promise<{ recordings: IDBValidKey[]; chunks: IDBValidKey[] }>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-estate-voice', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const tx = open.result.transaction(['recordings', 'chunks'], 'readonly');
            const recordings = tx.objectStore('recordings').getAllKeys();
            const chunks = tx.objectStore('chunks').getAllKeys();
            tx.oncomplete = () => {
              open.result.close();
              resolvePromise({ recordings: recordings.result, chunks: chunks.result });
            };
            tx.onabort = () => { reject(tx.error ?? new Error('IndexedDB read failed.')); };
          };
        });
        return {
          beforeIndexes: before?.chunks.map(chunk => chunk.index),
          moved,
          sourceAfterMove: sourceAfterMove?.id,
          targetAfterMove: targetAfterMove?.id,
          newestAfterExpiry: afterExpiry?.id,
          databaseRows,
        };
      });

      expect(recovery).toMatchObject({
        beforeIndexes: [0, 1], moved: true, sourceAfterMove: undefined,
        targetAfterMove: 'draft-move', newestAfterExpiry: 'draft-fresh',
      });
      expect(recovery.databaseRows.recordings).not.toContainEqual([
        '["org-a","alice","property-1"]', 'draft-old',
      ]);
      expect(recovery.databaseRows.chunks).not.toContainEqual([
        '["org-a","alice","property-1"]', 'draft-old', 0,
      ]);

      const partial = await page.evaluate(async () => {
        const storage = (window as unknown as VoiceWindow).VoiceStorage;
        const scope = storage.voiceStorageScope('org-c', 'carol', 'property-partial');
        await new Promise<void>((resolvePromise, reject) => {
          const open = indexedDB.open('dsh-estate-voice', 1);
          open.onerror = () => { reject(open.error ?? new Error('IndexedDB open failed.')); };
          open.onsuccess = () => {
            const tx = open.result.transaction(['recordings', 'chunks'], 'readwrite');
            tx.objectStore('recordings').put({
              scope, id: 'partial', operationId: 'partial-operation', filename: 'partial.webm',
              contentType: 'audio/webm', updatedAt: Date.now(),
            });
            tx.objectStore('chunks').put({
              scope, id: 'partial', index: 0, bytes: 7, blob: new Blob(['partial']),
            });
            tx.oncomplete = () => { open.result.close(); resolvePromise(); };
            tx.onabort = () => { reject(tx.error ?? new Error('IndexedDB partial-row write failed.')); };
          };
        });
        const recording = await storage.readVoiceRecording(scope);
        return { id: recording?.id, indexes: recording?.chunks.map(chunk => chunk.index) };
      });
      expect(partial).toEqual({ id: 'partial', indexes: [0] });

      const signOut = await page.evaluate(async () => {
        const storage = (window as unknown as VoiceWindow).VoiceStorage;
        const aliceA = storage.voiceStorageScope('org-a', 'alice', 'property-a');
        const aliceB = storage.voiceStorageScope('org-b', 'alice', 'property-b');
        const bobA = storage.voiceStorageScope('org-a', 'bob', 'property-a');
        const make = (id: string) => ({ id, operationId: `operation-${id}`, filename: `${id}.webm`, contentType: 'audio/webm' });
        const chunk = (text: string) => ({ index: 0, bytes: text.length, blob: new Blob([text]), synced: false });
        await storage.saveVoiceRecording(aliceA, make('alice-a'), chunk('a'));
        await storage.saveVoiceRecording(aliceB, make('alice-b'), chunk('b'));
        await storage.saveVoiceRecording(bobA, make('bob-a'), chunk('c'));

        const queued = storage.saveVoiceRecording(aliceA, make('queued'), chunk('queued'))
          .then(() => 'saved', (error: unknown) => error instanceof Error ? error.message : 'unknown');
        await storage.clearEstateVoiceLocal(undefined, 'alice');
        const queuedOutcome = await queued;
        const laterOutcome = await storage.saveVoiceRecording(aliceA, make('later'), chunk('later'))
          .then(() => 'saved', (error: unknown) => error instanceof Error ? error.message : 'unknown');
        return {
          queuedOutcome,
          laterOutcome,
          aliceA: await storage.readVoiceRecording(aliceA),
          aliceB: await storage.readVoiceRecording(aliceB),
          bob: await storage.readVoiceRecording(bobA),
        };
      });
      expect(signOut.queuedOutcome).toBe('Sign in to save the recording.');
      expect(signOut.laterOutcome).toBe('Sign in to save the recording.');
      expect(signOut.aliceA).toBeUndefined();
      expect(signOut.aliceB).toBeUndefined();
      expect(signOut.bob?.id).toBe('bob-a');
    } finally {
      await browser.close();
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });
});
