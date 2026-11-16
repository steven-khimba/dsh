import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { hash, now } from './security.js';
import type { Env, Principal } from './types.js';

export interface Receipt {
  key: string;
  fingerprint: string;
  userId: string;
  organisationId: string;
}

const receiptKey = z.uuid();
export async function estateReceipt(request: Request, principal: Principal, scope: string, payload: unknown): Promise<Receipt | undefined> {
  const key = request.headers.get('x-idempotency-key');
  if (key === null) return;
  return {
    key: receiptKey.parse(key),
    fingerprint: await hash(JSON.stringify([scope, payload])),
    userId: principal.userId,
    organisationId: principal.organisationId!,
  };
}

async function previous(env: Env, receipt: Receipt | undefined) {
  if (!receipt) return;
  const row = await env.DB.prepare(
    'SELECT fingerprint,resource_id FROM estate_operation_receipts WHERE organisation_id=? AND user_id=? AND operation_id=?'
  ).bind(receipt.organisationId, receipt.userId, receipt.key).first<{ fingerprint: string; resource_id: string }>();
  if (!row) return;
  if (row.fingerprint !== receipt.fingerprint) throw new HTTPException(409, { message: 'This retry belongs to a different operation.' });
  return row.resource_id;
}

export async function replayEstateReceipt<T>(
  env: Env, receipt: Receipt | undefined, load: (id: string) => Promise<T | null>,
): Promise<T | undefined> {
  const resourceId = await previous(env, receipt);
  if (!resourceId) return;
  const row = await load(resourceId);
  if (!row) throw new HTTPException(409, { message: 'This operation was saved, but its result is no longer available.' });
  return row;
}

/** D1 batches are transactional. Insert a receipt only if the revision-guarded write matched. */
export async function writeEstateReceipt<T>(
  env: Env, receipt: Receipt | undefined, resourceId: string, write: D1PreparedStatement,
  load: (id: string) => Promise<T | null>,
): Promise<{ row: T | null; replayed: boolean }> {
  if (!receipt) return { row: await write.first<T>(), replayed: false };
  try {
    const [result] = await env.DB.batch<T>([
      write,
      env.DB.prepare(`
        INSERT INTO estate_operation_receipts(organisation_id,user_id,operation_id,fingerprint,resource_id,created_at)
        SELECT ?,?,?,?,?,? WHERE changes()=1
      `).bind(receipt.organisationId, receipt.userId, receipt.key, receipt.fingerprint, resourceId, now()),
    ]);
    const row = result?.results[0];
    if (row) return { row, replayed: false };
  } catch (error) {
    const row = await replayEstateReceipt(env, receipt, load);
    if (row) return { row, replayed: true };
    throw error;
  }
  const row = await replayEstateReceipt(env, receipt, load);
  return { row: row ?? null, replayed: row !== undefined };
}
