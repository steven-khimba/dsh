import { HTTPException } from 'hono/http-exception';
import { describe, expect, it, vi } from 'vitest';
import { buildNativeTodoLaunchContext, nativeTodoConversationPrompt } from '../apps/gateway/src/native-todo-launch-context.js';

const taskId = '019aa333-3333-4333-8333-333333333333';
const source = (type: string, id: string, parentId?: string) => ({ type, id, ...(parentId ? { parentId } : {}) });
const task = (revision = 7) => ({
  id: taskId, title: 'Prepare offer', notes: 'Check the terms', revision,
  checklist: [{ id: 'check-1', title: 'Call client', done: false }],
  sources: [
    source('property', 'property-a'),
    source('crm_task', 'work-1', 'property-b'),
    source('marketing', 'campaign-1', 'property-c'),
    source('email', 'message-1'),
  ],
});

describe('native To-Do conversation context', () => {
  it('uses exact owner reads, omits native Marketing context and offers verified properties', async () => {
    const value = task();
    const verifySource = vi.fn(async (index: number, revision: number) => {
      expect(revision).toBe(7);
      if (index === 3) throw new HTTPException(404, { message: 'Gone' });
      return value.sources[index];
    });
    const verifyProperty = vi.fn(async (propertyId: string) => ({
      propertyId, propertyRevision: propertyId === 'property-a' ? 4 : 9,
      title: propertyId === 'property-a' ? '1 Main Street' : '2 Main Street',
    }));
    const context = await buildNativeTodoLaunchContext({
      task: value, expectedRevision: 7, selectedPropertyId: 'property-b', verifySource, verifyProperty,
    });

    expect(verifySource.mock.calls.map(call => call[0])).toEqual([0, 1, 2, 3]);
    expect(verifyProperty.mock.calls.map(call => call[0])).toEqual(['property-a', 'property-b']);
    expect(context.properties).toEqual([{ id: 'property-a', title: '1 Main Street' }, { id: 'property-b', title: '2 Main Street' }]);
    expect(context.property).toEqual({ propertyId: 'property-b', propertyRevision: 9 });
    expect(context.prompt).toContain('"id":"property-a"');
    expect(context.prompt).not.toContain('campaign-1');
    expect(context.prompt).not.toContain('message-1');
    expect(context.prompt).toContain('2 linked items are unavailable or access has changed.');
    expect(context.contextFingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('returns multiple choices without selecting one and keeps recovery fingerprints stable across link-only revisions', async () => {
    const verifyProperty = async (propertyId: string) => ({ propertyId, propertyRevision: 3, title: propertyId });
    const build = async (revision: number) => {
      const value = { ...task(revision), sources: [source('property', 'property-a'), source('property', 'property-b')] };
      return buildNativeTodoLaunchContext({
        task: value, expectedRevision: revision,
        verifySource: async index => value.sources[index], verifyProperty,
      });
    };
    const beforeLink = await build(7);
    const afterLink = await build(8);
    expect(beforeLink.property).toBeUndefined();
    expect(beforeLink.contextFingerprint).toBe(afterLink.contextFingerprint);
  });

  it('blocks transient errors, conflicts, mismatched slots and unavailable property selections', async () => {
    const value = { ...task(), sources: [source('property', 'property-a')] };
    const property = async (propertyId: string) => ({ propertyId, propertyRevision: 1, title: 'Property' });
    await expect(buildNativeTodoLaunchContext({
      task: value, expectedRevision: 7, verifySource: async () => { throw new HTTPException(409); }, verifyProperty: property,
    })).rejects.toMatchObject({ status: 409 });
    await expect(buildNativeTodoLaunchContext({
      task: value, expectedRevision: 7, verifySource: async () => { throw new Error('offline'); }, verifyProperty: property,
    })).rejects.toThrow('offline');
    await expect(buildNativeTodoLaunchContext({
      task: value, expectedRevision: 7, verifySource: async () => source('property', 'forged'), verifyProperty: property,
    })).rejects.toMatchObject({ status: 409 });
    await expect(buildNativeTodoLaunchContext({
      task: value, expectedRevision: 7, selectedPropertyId: 'property-b', verifySource: async () => value.sources[0], verifyProperty: property,
    })).rejects.toMatchObject({ status: 403 });
  });

  it('keeps prompt budgets Unicode-safe', () => {
    const prompt = nativeTodoConversationPrompt({
      title: `${'a'.repeat(199)}😀`, notes: `${'n'.repeat(499)}😀after`,
      checklist: [{ id: '1', title: `${'x'.repeat(299)}😀`, done: false }],
    }, [], 0);
    expect(prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(prompt).toContain('[Notes truncated. Open To-Do to review.]');
  });
});
