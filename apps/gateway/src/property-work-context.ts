import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { boundedBody } from './security.js';
import type { Env } from './types.js';

export const propertyContextId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);

export type VerifiedPropertyWorkContext = {
  propertyId: string;
  propertyRevision: number;
  instructionId?: string;
  instructionRevision?: number;
};

export async function verifyPropertyWorkContext(
  env: Env,
  actor: { organisationId: string; userId: string },
  input: { propertyId: string; instructionId?: string },
  requestSignal?: AbortSignal,
): Promise<VerifiedPropertyWorkContext> {
  if (!env.CRM) throw new HTTPException(503, { message: 'The CRM is unavailable.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request('https://crm.internal/crm/v1/operations/property.work.get', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crm-agency-id': propertyContextId.parse(actor.organisationId),
        'x-crm-user-id': propertyContextId.parse(actor.userId),
      },
      body: JSON.stringify({ input }),
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    }));
  } catch {
    requestSignal?.throwIfAborted();
    throw new HTTPException(503, { message: 'The CRM is unavailable.' });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const status = response.status === 403 ? 403
      : response.status === 404 || response.status === 410 ? 404
        : response.status === 409 ? 409 : 502;
    throw new HTTPException(status, { message: status === 404
      ? 'This property or instruction is no longer available.'
      : status === 403 ? 'You do not have access to this property.' : 'The property context could not be verified.' });
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, 1024 * 1024))); }
  catch { requestSignal?.throwIfAborted(); throw new HTTPException(502, { message: 'The CRM returned an unreadable property context.' }); }
  const parsed = z.object({ result: z.looseObject({
    property: z.looseObject({ id: propertyContextId, revision: z.number().int().positive() }),
    selectedInstruction: z.looseObject({ id: propertyContextId, revision: z.number().int().positive() }).nullable(),
  }) }).safeParse(body);
  if (!parsed.success) throw new HTTPException(502, { message: 'The CRM returned an invalid property context.' });
  const envelope = parsed.data;
  if (envelope.result.property.id !== input.propertyId) throw new HTTPException(502, { message: 'The CRM returned a mismatched property context.' });
  if (input.instructionId && envelope.result.selectedInstruction?.id !== input.instructionId) {
    throw new HTTPException(502, { message: 'The CRM returned a mismatched instruction context.' });
  }
  return {
    propertyId: envelope.result.property.id, propertyRevision: envelope.result.property.revision,
    ...(input.instructionId ? {
      instructionId: input.instructionId, instructionRevision: envelope.result.selectedInstruction!.revision,
    } : {}),
  };
}
