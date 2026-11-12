import type { JsonRecord } from "../../adapters/property-client.js";
import { idempotencyKey } from "./internal.js";

export interface PendingCreate {
  readonly scope: string;
  readonly signature: string;
  readonly key: string;
  readonly input: JsonRecord;
}

/**
 * Keep one exact mutation envelope for retries of the same user intent.
 * The factory is deliberately lazy so generated values such as timestamps are
 * retained with the idempotency key rather than regenerated after an uncertain
 * response.
 */
export function preparePendingCreate(
  previous: PendingCreate | undefined,
  scope: string,
  intent: unknown,
  input: () => JsonRecord,
): PendingCreate {
  const signature = JSON.stringify(intent);
  return previous?.scope === scope && previous.signature === signature
    ? previous
    : { scope, signature, key: idempotencyKey(scope), input: input() };
}
