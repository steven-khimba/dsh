import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { membership, privateWorkspace } from './db.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import type { AppBindings } from './types.js';

const workspaceId = z.string().regex(/^[a-f0-9]{32}$/u);
const recentQuery = z.strictObject({ expectedWorkspaceId: workspaceId, cursor: z.string().min(1).max(64).optional() });
const receiptQuery = z.strictObject({
  expectedWorkspaceId: workspaceId,
  expectedTaskId: z.uuid(),
  expectedAfterRevision: z.string().regex(/^[1-9]\d{0,15}$/u).transform(Number).pipe(z.number().int().positive()),
});

async function forward(c: Context<AppBindings>, operation: 'recent' | 'undo' | 'conversation'): Promise<Response> {
  const query = new URL(c.req.url).searchParams;
  const input = (operation === 'recent' ? recentQuery : receiptQuery).safeParse(Object.fromEntries(query));
  if (!input.success || query.size !== Object.keys(input.data).length) {
    return nativeError(400, 'The assistant change request is invalid.');
  }
  const receiptId = operation === 'recent' ? undefined : z.uuid().safeParse(c.req.param('receiptId'));
  if (receiptId && !receiptId.success) return nativeError(400, 'The assistant change receipt is invalid.');
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  if (input.data.expectedWorkspaceId !== workspace.id) {
    return nativeError(409, 'Your private workspace changed.', 'workspace_changed');
  }
  const suffix = receiptId ? `${receiptId.data}/${operation}` : 'recent';
  const url = new URL(`https://office.internal/todo/proactive/${suffix}`);
  url.searchParams.set('projection', 'native');
  const cursor = query.get('cursor');
  if (cursor) url.searchParams.set('cursor', cursor);
  if ('expectedTaskId' in input.data) {
    url.searchParams.set('expectedTaskId', input.data.expectedTaskId);
    url.searchParams.set('expectedAfterRevision', String(input.data.expectedAfterRevision));
  }
  return nativeOwnerResponse(await c.env.WORKSPACES.getByName(workspace.id).todoRequest(
    new Request(url, { method: c.req.method }),
  ));
}

export const nativeTodoAssistant = new Hono<AppBindings>();
nativeTodoAssistant.get('/', c => forward(c, 'recent'));
nativeTodoAssistant.post('/:receiptId/undo', c => forward(c, 'undo'));
nativeTodoAssistant.get('/:receiptId/conversation', c => forward(c, 'conversation'));
