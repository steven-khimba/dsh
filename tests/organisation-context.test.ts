import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { organisationContext } from '../apps/gateway/src/auth.js';
import type { AppBindings } from '../apps/gateway/src/types.js';

describe('organisation response context', () => {
  it('stamps a final response whose fetch headers are immutable', async () => {
    const app = new Hono<AppBindings>();
    app.use('*', async (context, next) => {
      context.set('principal', {
        userId: 'alice', email: 'alice@example.com', name: 'Alice',
        organisationId: 'org-a', sessionHash: 'session',
      });
      return organisationContext(context, next);
    });
    app.get('/forwarded', async () => fetch('data:application/json,%7B%22ok%22%3Atrue%7D'));

    const response = await app.request('/forwarded');

    expect(response.status).toBe(200);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});
