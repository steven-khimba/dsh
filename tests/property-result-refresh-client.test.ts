import { describe, expect, it, vi } from 'vitest';
import {
  latestPresentedSequence,
  observePresentedResults,
  resultsAfterPresentation,
} from '../packages/hosted-office/src/client/property-result-refresh.js';
import type { PropertyResultReference } from '../packages/hosted-office/src/client/property-file-review.js';

function source(entries: unknown[]) {
  const listeners = new Set<() => void>();
  let snapshot = { entries };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: unknown[]) {
      snapshot = { entries: next };
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

const event = (seq: number, type: string) => ({ type: 'event', event: { seq, type, time: seq, data: {} } });

describe('mounted property-result refresh', () => {
  it('finds only durable deliverables presentation coordinates', () => {
    expect(latestPresentedSequence({ entries: [
      event(2, 'tools/result'),
      { type: 'transient', event: { seq: 99, type: 'deliverables/presented' } },
      event(7, 'deliverables/presented'),
      event(5, 'deliverables/presented'),
    ] })).toBe(7);
    expect(latestPresentedSequence({ entries: [] })).toBe(-1);
    expect(latestPresentedSequence(null)).toBe(-1);
  });

  it('refreshes once for a new presentation, ignores other events and cleans up', () => {
    const events = source([event(3, 'deliverables/presented')]);
    const listListeners = new Set<() => void>();
    const refresh = vi.fn();
    const sessions = {
      list: {
        getSnapshot: () => ({}),
        subscribe(listener: () => void) {
          listListeners.add(listener);
          return () => { listListeners.delete(listener); };
        },
      },
      binding: () => ({ eventSource: events }),
    };
    const dispose = observePresentedResults(sessions, 'session-1', refresh);
    expect(refresh).toHaveBeenCalledWith(3);
    events.publish([event(3, 'deliverables/presented'), event(4, 'tools/result')]);
    expect(refresh).toHaveBeenCalledTimes(1);
    events.publish([event(3, 'deliverables/presented'), event(5, 'deliverables/presented')]);
    expect(refresh).toHaveBeenCalledWith(5);
    expect(refresh).toHaveBeenCalledTimes(2);

    dispose();
    expect(events.listeners.size).toBe(0);
    expect(listListeners.size).toBe(0);
    events.publish([event(8, 'deliverables/presented')]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('reattaches across a retained-session generation replacement without replaying its baseline', () => {
    const first = source([event(2, 'deliverables/presented')]);
    const second = source([event(2, 'deliverables/presented')]);
    const listListeners = new Set<() => void>();
    let active = first;
    const refresh = vi.fn();
    const sessions = {
      list: {
        getSnapshot: () => ({}),
        subscribe(listener: () => void) {
          listListeners.add(listener);
          return () => { listListeners.delete(listener); };
        },
      },
      binding: () => ({ eventSource: active }),
    };
    const dispose = observePresentedResults(sessions, 'session-1', refresh);
    expect(refresh).toHaveBeenCalledWith(2);
    active = second;
    for (const listener of listListeners) listener();
    expect(first.listeners.size).toBe(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    second.publish([event(2, 'deliverables/presented'), event(6, 'deliverables/presented')]);
    expect(refresh).toHaveBeenCalledWith(6);
    expect(refresh).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('retries a pre-commit empty list until the observed presentation is server-visible', async () => {
    const presented = {
      referenceId: '11111111-1111-4111-8111-111111111111',
      filename: 'report.pdf', contentType: 'application/pdf', bytes: 12,
      digest: 'a'.repeat(64), artifactVersion: 1, propertyId: 'property-1', instructionId: null,
      attributed: true, presentationVerified: true, presentedEventSeq: 9, createdAt: 1,
    } satisfies PropertyResultReference;
    const load = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([presented]);
    const waits: number[] = [];
    const result = await resultsAfterPresentation(load, 9, new AbortController().signal, async milliseconds => {
      waits.push(milliseconds);
    });
    expect(result).toEqual([presented]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([50]);
  });

  it('reconciles an already-visible presentation instead of losing its pre-commit server row', async () => {
    const events = source([event(9, 'deliverables/presented')]);
    const presented = {
      referenceId: '11111111-1111-4111-8111-111111111111',
      filename: 'report.pdf', contentType: 'application/pdf', bytes: 12,
      digest: 'a'.repeat(64), artifactVersion: 1, propertyId: 'property-1', instructionId: null,
      attributed: true, presentationVerified: true, presentedEventSeq: 9, createdAt: 1,
    } satisfies PropertyResultReference;
    const load = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([presented]);
    let reconciliation: Promise<readonly PropertyResultReference[]> | undefined;
    const dispose = observePresentedResults({
      list: { getSnapshot: () => ({}), subscribe: () => () => undefined },
      binding: () => ({ eventSource: events }),
    }, 'session-1', eventSeq => {
      reconciliation = resultsAfterPresentation(load, eventSeq, new AbortController().signal, async () => undefined);
    });
    await expect(reconciliation).resolves.toEqual([presented]);
    expect(load).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('loads an existing legacy checkpoint while preserving its unverified provenance', async () => {
    const legacy = {
      referenceId: '11111111-1111-4111-8111-111111111111',
      filename: 'legacy.pdf', contentType: 'application/pdf', bytes: 12,
      digest: 'a'.repeat(64), artifactVersion: 1, propertyId: null, instructionId: null,
      attributed: false, presentationVerified: false, presentedEventSeq: 9, createdAt: 1,
    } satisfies PropertyResultReference;
    const load = vi.fn().mockResolvedValueOnce([legacy]);
    await expect(resultsAfterPresentation(
      load, 9, new AbortController().signal, async () => undefined,
    )).resolves.toEqual([legacy]);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
