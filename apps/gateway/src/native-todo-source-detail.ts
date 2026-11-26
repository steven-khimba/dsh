import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { boundedJson } from './security.js';
import { readValidatedTodoWork, todoSourceSchema } from './todo-sources.js';
import type { AppBindings } from './types.js';

const sourceResult = z.object({ source: todoSourceSchema });

/** Resolve details under the exact persisted To-Do link, without exposing a generic record reader. */
export function nativeTodoSourceDetail(
  verify: (context: Context<AppBindings>) => Promise<Response>,
): Hono<AppBindings> {
  const routes = new Hono<AppBindings>();
  routes.get('/tasks/:id/sources/:index/detail', async c => {
    const reference = await verify(c);
    if (!reference.ok) return nativeOwnerResponse(reference);
    const checked = sourceResult.safeParse(await boundedJson(reference, 4096).catch(() => null));
    if (!checked.success) return nativeError(502, 'The linked item could not be verified');
    const source = checked.data.source;
    if (source.type !== 'crm_task' && source.type !== 'enquiry') {
      return nativeError(404, 'Details are unavailable for this linked item');
    }
    const principal = c.get('principal');
    if (!principal.organisationId) return nativeError(409, 'Choose an organisation first');
    const record = await readValidatedTodoWork(c.env, {
      userId: principal.userId, organisationId: principal.organisationId,
    }, source);
    const current = await verify(c);
    if (!current.ok) return nativeOwnerResponse(current);
    await current.body?.cancel();
    return Response.json({ type: 'work', record }, { headers: { 'cache-control': 'private, no-store' } });
  });
  return routes;
}
