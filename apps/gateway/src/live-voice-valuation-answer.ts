import { z } from 'zod';
import type { VoiceValuationAnswer, VoiceValuationJob } from './live-voice-valuation-job.js';
import { boundedJson } from './security.js';

type Questions = NonNullable<VoiceValuationJob['questions']>;
const receipt = z.object({ rpcId: z.string(), result: z.object({ ok: z.literal(true), value: z.literal(true) }) });

/** Use the owning conversation's normal question RPC so the answer resumes its actual saved turn. */
export async function submitVoiceValuationAnswer(
  conversationId: string,
  batchId: string,
  questions: Questions,
  answers: VoiceValuationAnswer[],
  forward: (request: Request) => Promise<Response>,
): Promise<boolean> {
  if (questions.batchId !== batchId || questions.items.length !== answers.length) return false;
  const byId = new Map(answers.map(answer => [answer.id, answer]));
  if (byId.size !== answers.length) return false;
  const ordered: VoiceValuationAnswer[] = [];
  for (const item of questions.items) {
    const answer = byId.get(item.id);
    if (!answer) return false;
    const selected = new Set(answer.selected);
    const allowed = new Set(item.options?.map(option => option.label) ?? []);
    const custom = answer.custom?.trim();
    if (selected.size !== answer.selected.length
      || [...selected].some(label => !allowed.has(label))
      || (item.multiSelect !== true && selected.size + Number(Boolean(custom)) > 1)
      || (!selected.size && !custom)) return false;
    ordered.push({ id: item.id, selected: answer.selected, ...(custom ? { custom } : {}) });
  }

  const method = 'userQuestions/answer';
  const rpcId = crypto.randomUUID();
  const response = await forward(new Request(`http://office.internal/api/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId, method,
      payload: { args: { agentId: conversationId, callId: batchId, answer: { answers: ordered } } },
    }),
  }));
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const result = receipt.safeParse(await boundedJson(response, 4_096).catch(() => null));
  return result.success && result.data.rpcId === rpcId;
}
