import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { UserQuestionService } from '@deepseek-ai/dsh-user-questions';
import { captureStableFile } from './files.js';
import { realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { gateway } from './client.js';

/**
 * Document signing tools. The API key lives in the Worker; these tools read the
 * PDF from the private workspace, ask the user to confirm, and post the request
 * to the workspace runtime at `/signudoc/*`.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type UserQuestions = Pick<UserQuestionService, 'ask'>;

const workspaceRoot = () => resolve(process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace');
const defaultMaximumBytes = 20 * 1024 * 1024;

const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};

function signingLimit(): number {
  const configured = Number(process.env.OFFICE_SIGNUDOC_MAX_FILE_BYTES ?? '');
  if (!Number.isSafeInteger(configured) || configured < 1) return defaultMaximumBytes;
  return Math.min(configured, defaultMaximumBytes);
}

async function signingRequest(path: string, options: {
  readonly method?: 'GET' | 'POST';
  readonly body?: FormData | Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly signal: AbortSignal;
}): Promise<Json> {
  const headers: Record<string, string> = {};
  if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) body = options.body;
  else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(new URL(path, gateway()), {
    method: options.method ?? 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: 'manual',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]),
  });
  const raw = await response.text();
  let value: Json;
  try { value = raw === '' ? {} : JSON.parse(raw) as Json; }
  catch { throw new Error('Signing returned an unreadable response.'); }
  if (!response.ok) {
    const envelope = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const error = typeof envelope.error === 'object' && envelope.error !== null && !Array.isArray(envelope.error)
      ? envelope.error as Record<string, Json> : {};
    const message = typeof error.message === 'string' ? error.message
      : typeof envelope.error === 'string' ? envelope.error : `Signing request failed (${response.status}).`;
    throw new Error(message.slice(0, 800));
  }
  return value;
}

/** Read one PDF from the private workspace with the same path rules as saved files. */
export async function readWorkspacePdf(requested: string, signal: AbortSignal): Promise<{ name: string; bytes: Buffer }> {
  const trimmed = requested.trim();
  if (trimmed === '' || trimmed.includes('\\') || trimmed.split('/').some(part => part === '' || part === '.' || part === '..')
    || [...trimmed].some(character => character.charCodeAt(0) <= 31)) {
    throw new Error('Use a saved workspace PDF path, such as NDA.pdf.');
  }
  const root = workspaceRoot();
  const target = resolve(root, trimmed);
  if (!target.startsWith(`${root}${sep}`)) throw new Error('That file is outside the workspace.');
  const rootReal = await realpath(root);
  const bytes = await captureStableFile(target, rootReal, signingLimit(), 'Signing document', signal);
  if (bytes.length < 5 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('Only PDF documents can be sent for signature.');
  }
  return { name: relative(root, target), bytes };
}

interface SignerInput { readonly ref?: string; readonly name: string; readonly email: string; readonly order?: number }

function signersFrom(input: readonly SignerInput[]): Array<Record<string, Json>> {
  return input.map((signer, index) => ({
    ref: signer.ref ?? `signer${index + 1}`,
    name: signer.name,
    email: signer.email,
    order: signer.order ?? index + 1,
  }));
}

const signerSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    ref: { type: 'string', description: 'Optional short reference used in fields, such as client.' },
    name: { type: 'string', required: true, description: 'Signer full name.' },
    email: { type: 'string', required: true, description: 'Signer email address that receives the signing link.' },
    order: { type: 'integer', description: 'Signing order starting at 1. Signers with the same order sign together.' },
  },
} as const;

const confirmationId = 'signudoc-send-confirm';

/** Ask the person to approve the send. Anything other than one explicit Send cancels. */
export async function confirmSend(
  userQuestions: UserQuestions,
  input: { readonly recipient: string; readonly title: string; readonly expiresInDays?: number },
  exec: { readonly agent?: Parameters<UserQuestionService['ask']>[0]['agent']; readonly signal: AbortSignal },
): Promise<boolean> {
  let answer: Awaited<ReturnType<UserQuestionService['ask']>>;
  try {
    answer = await userQuestions.ask({
      questions: [{
        id: confirmationId,
        header: 'Send for signing',
        question: `Send ${input.recipient} “${input.title}” for signing?`,
        detail: input.expiresInDays === undefined
          ? 'SignuDoc will email the signing link. Nothing is sent unless you choose Send.'
          : `SignuDoc will email the signing link. The invitation expires in ${input.expiresInDays} days.`,
        options: [{ label: 'Send', description: 'Create the envelope and email the signing link now.' }],
      }],
      agent: exec.agent,
      signal: exec.signal,
    });
  } catch { return false; }
  const selection = answer.answers.find(item => item.id === confirmationId);
  if (!selection || (selection.custom !== undefined && selection.custom.trim() !== '')) return false;
  return selection.selected.length === 1 && selection.selected[0] === 'Send';
}

export function signudocTools(userQuestions: UserQuestions): ToolDefinition[] {
  return [
    defineTool({
      name: 'signudoc_status',
      description: 'Check whether document signing is configured for this workspace and whether the current user may send. Use before promising a send, never to claim one happened.',
      parameters: {}, output, isConcurrencySafe: () => false,
      execute: (_args, exec) => signingRequest('/signudoc/status', { signal: exec.signal }),
    }),
    defineTool({
      name: 'signudoc_send',
      description: 'Send one PDF from the private workspace to a signer through SignuDoc. Always ask the person to confirm the recipient, document and expiry first. This tool shows a Send/Cancel card; the envelope is created and emailed only after an explicit Send. Never claim a document was sent unless the result contains an envelope id.',
      parameters: {
        path: { type: 'string', required: true, description: 'Saved workspace PDF path, such as NDA.pdf.' },
        title: { type: 'string', required: true, description: 'Document title shown in SignuDoc, 1–200 characters.' },
        signers: { type: 'array', required: true, items: signerSchema, description: 'One to ten signers in signing order.' },
        copyRecipients: {
          type: 'array',
          items: { type: 'object', additionalProperties: false, properties: {
            name: { type: 'string', required: true, description: 'Recipient name.' },
            email: { type: 'string', required: true, description: 'Recipient email address.' },
          } },
          description: 'Optional people who receive the finished copy without signing.',
        },
        expiresInDays: { type: 'integer', description: 'Days before the invitation expires, 1–365. Omit to use the install default.' },
      },
      output, isConcurrencySafe: () => false,
      async execute(args, exec): Promise<Json> {
        const signers = signersFrom(args.signers);
        const recipientLabel = signers.map(signer => `${String(signer.name)} <${String(signer.email)}>`).join(', ');
        const confirmed = await confirmSend(userQuestions, {
          recipient: recipientLabel, title: args.title,
          ...(args.expiresInDays === undefined ? {} : { expiresInDays: args.expiresInDays }),
        }, { ...(exec.agent === undefined ? {} : { agent: exec.agent }), signal: exec.signal });
        if (!confirmed) return { outcome: 'cancelled', reason: 'The person did not confirm the send.' };
        const document = await readWorkspacePdf(args.path, exec.signal);
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(document.bytes)], { type: 'application/pdf' }), document.name);
        form.append('data', JSON.stringify({
          title: args.title,
          filename: document.name,
          signers,
          copyRecipients: (args.copyRecipients ?? []).map(recipient => ({ name: recipient.name, email: recipient.email })),
          ...(args.expiresInDays === undefined ? {} : { send: { expiresInDays: args.expiresInDays } }),
          confirmed: true,
        }));
        const sessionId = exec.agent?.session.id ?? 'no-session';
        const envelope = await signingRequest('/signudoc/envelopes', {
          method: 'POST', body: form, signal: exec.signal,
          idempotencyKey: `signudoc:${sessionId}:${exec.callId}`,
        });
        return { outcome: 'sent', envelope };
      },
    }),
    defineTool({
      name: 'signudoc_envelope',
      description: 'Read one SignuDoc envelope: status, signer states and whether the signed PDF and certificate exist yet.',
      parameters: { envelopeId: { type: 'string', required: true, description: 'Envelope id returned by signudoc_send or signudoc_list.' } },
      output, isConcurrencySafe: () => false,
      execute: (args, exec) => signingRequest(`/signudoc/envelopes/${encodeURIComponent(args.envelopeId)}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'signudoc_list',
      description: 'List recent SignuDoc envelopes for this agency, newest first.',
      parameters: {
        status: { type: 'string', enum: ['draft', 'sent', 'completed', 'declined', 'voided'], description: 'Optional status filter.' },
        limit: { type: 'integer', description: 'How many envelopes to return, 1–50.' },
      },
      output, isConcurrencySafe: () => false,
      execute: (args, exec) => {
        const search = new URLSearchParams();
        if (args.status !== undefined) search.set('status', args.status);
        if (args.limit !== undefined) search.set('limit', String(args.limit));
        const suffix = search.size === 0 ? '' : `?${search.toString()}`;
        return signingRequest(`/signudoc/envelopes${suffix}`, { signal: exec.signal });
      },
    }),
    defineTool({
      name: 'signudoc_remind',
      description: 'Email a reminder to the signer whose turn it is. SignuDoc allows at most one reminder a day per envelope.',
      parameters: { envelopeId: { type: 'string', required: true, description: 'Envelope id returned by signudoc_send or signudoc_list.' } },
      output, isConcurrencySafe: () => false,
      execute: (args, exec) => signingRequest(`/signudoc/envelopes/${encodeURIComponent(args.envelopeId)}/remind`, { method: 'POST', body: {}, signal: exec.signal }),
    }),
    defineTool({
      name: 'signudoc_void',
      description: 'Void a sent SignuDoc envelope. Ask the person to confirm and give a reason first; a voided envelope cannot be signed.',
      parameters: {
        envelopeId: { type: 'string', required: true, description: 'Envelope id returned by signudoc_send or signudoc_list.' },
        reason: { type: 'string', required: true, description: 'Why the envelope is void, 1–400 characters.' },
      },
      output, isConcurrencySafe: () => false,
      async execute(args, exec): Promise<Json> {
        const confirmed = await confirmSend(userQuestions, {
          recipient: `the signers of envelope ${args.envelopeId}`, title: `void: ${args.reason}`,
        }, { ...(exec.agent === undefined ? {} : { agent: exec.agent }), signal: exec.signal });
        if (!confirmed) return { outcome: 'cancelled', reason: 'The person did not confirm the void.' };
        return signingRequest(`/signudoc/envelopes/${encodeURIComponent(args.envelopeId)}/void`, {
          method: 'POST', body: { reason: args.reason }, signal: exec.signal,
        });
      },
    }),
  ];
}

export function installSignudocTools(ctx: Context, userQuestions: UserQuestions): void {
  for (const tool of signudocTools(userQuestions)) ctx.tools.register(tool);
}
