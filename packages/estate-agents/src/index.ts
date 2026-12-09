import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { isTimedAskUserQuestionSchema, UserQuestionError, type UserQuestionService } from '@deepseek-ai/dsh-user-questions';
import { z } from 'zod';
import { isValuationComparableSession } from './contracts.js';
import { valuationComparableResearch } from './valuation-comparable-research.js';
import { valuationTools } from './valuation-tools.js';

/** Server entry: shared property APIs and jobs are enforced by the account gateway. */
export const name = 'estate-agents';
export const inject = ['agents', 'tools', 'userQuestions', 'sessionProjections', 'subagents'];

const gateway = () => process.env.OFFICE_GATEWAY ?? 'http://office.internal';

interface RequestOptions {
  signal: AbortSignal;
  sessionId?: string;
  method?: 'POST';
  body?: JsonValue;
}
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function checkedIdentifier(value: string, label: string): string {
  const clean = value.trim();
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(clean)) throw new Error(`${label} is invalid. Refresh Properties and try again.`);
  return clean;
}

function checkedPropertyIdentifier(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value)) throw new Error('Property id is invalid. Refresh Properties and try again.');
  return value;
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Bounded JSON read mirroring hosted-office client.ts (this package has no hosted-office dependency). */
async function boundedJsonValue(response: Response): Promise<JsonValue> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('The Estate Agents service returned an unreadable response. Retry from Properties.');
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return (raw === '' ? {} : JSON.parse(raw)) as JsonValue; }
  catch { throw new Error('The Estate Agents service returned an unreadable response. Retry from Properties.'); }
}

async function estateRequest(path: string, options: RequestOptions): Promise<JsonValue> {
  const headers = new Headers();
  if (options.method) headers.set('content-type', 'application/json');
  if (options.sessionId) headers.set('x-office-session-id', options.sessionId);
  const response = await fetch(new URL(path, gateway()), {
    redirect: 'manual',
    headers,
    ...(options.method ? { method: options.method, body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
  });
  const value = await boundedJsonValue(response);
  if (!response.ok) {
    const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
    const nested = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
      ? record.error as { message?: unknown } : undefined;
    const message = typeof record.error === 'string'
      ? record.error
      : typeof nested?.message === 'string'
        ? nested.message
        : `Estate Agents request failed (${response.status}).`;
    const action = typeof record.actionUrl === 'string' ? ` Open ${record.actionUrl}` : '';
    throw new Error(`${message}${action}`.slice(0, 800));
  }
  return value;
}

const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};

export function estateBrochureTools(request = estateRequest): ToolDefinition[] {
  return [
    defineTool({
      name: 'estate_brochure_context',
      description: 'Read the authorised organisation’s Marketing Studio readiness, approved brand state and one page of properties. Pass the returned properties.next as after to read another page. Start new brochures from their property page in Properties.',
      parameters: {
        after: { type: 'string', description: 'Continuation cursor from properties.next in a previous context result. Omit for the first page.' },
      },
      output,
      async execute(args, exec) {
        if (args.after !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(args.after)) throw new Error('Property cursor is invalid. Read the first page again.');
        const status = await request('/estate-agents/status', { signal: exec.signal });
        const enabled = typeof status === 'object' && status !== null && !Array.isArray(status) && status.enabled === true;
        if (!enabled) return { status, properties: { properties: [] } };
        const properties = await request(`/estate-agents/properties${args.after ? `?after=${encodeURIComponent(args.after)}` : ''}`, { signal: exec.signal });
        return { status, properties };
      },
    }),
    defineTool({
      name: 'estate_brochure_property',
      description: 'Read one authorised property’s confirmed facts, preparation state, available assets, campaign input budget and latest campaign. Use only a property id returned by estate_brochure_context. Never infer missing facts from photographs.',
      parameters: {
        property_id: { type: 'string', required: true, description: 'Property id returned by estate_brochure_context.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/properties/${encodeURIComponent(checkedPropertyIdentifier(args.property_id))}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'estate_brochure_status',
      description: 'Read the status of a known Marketing Studio campaign job and any draft preview links.',
      parameters: {
        job_id: { type: 'string', required: true, description: 'Generation job id from the property campaign.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/jobs/${encodeURIComponent(checkedIdentifier(args.job_id, 'Job id'))}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'estate_brochure_campaign',
      description: 'Read one generated campaign draft, including copy, issues and available preview links. Use the campaign id returned by estate_brochure_status after generation succeeds. Download links appear only for an already human-approved campaign; this tool cannot approve it.',
      parameters: {
        campaign_id: { type: 'string', required: true, description: 'Campaign id returned after a successful generation job.' },
      },
      output,
      execute: (args, exec) => request(`/estate-agents/campaigns/${encodeURIComponent(checkedIdentifier(args.campaign_id, 'Campaign id'))}`, { signal: exec.signal }),
    }),
  ];
}

const questionScopeSchema = z.object({ inheritedEvents: z.number().int().nonnegative(), scoped: z.boolean(), calls: z.array(z.string()) });
type QuestionScope = ProjectionDefinition<'officeValuationQuestions', z.infer<typeof questionScopeSchema>>;

function valuationQuestionScope(capabilities: ReadonlySet<string>): QuestionScope {
  return {
    key: 'officeValuationQuestions',
    stateVersion: 1,
    // The pinned Harness projection consumes Zod 4.6.6 while Office uses 4.6.7.
    stateSchema: questionScopeSchema as unknown as QuestionScope['stateSchema'],
    init: (_header, inheritedEvents) => ({ inheritedEvents, scoped: false, calls: [] }),
    apply(state, event) {
      if (event.seq < state.inheritedEvents) return state;
      if (event.type === 'request/header') {
        const tools = event.data.header.tools ?? [];
        const scoped = tools.some(tool => tool.name === 'estate_valuation_property_search')
          && tools.every(tool => capabilities.has(tool.name)) && tools.some(isTimedAskUserQuestionSchema);
        return scoped === state.scoped ? state : { ...state, scoped };
      }
      if (event.type === 'tool/call' && state.scoped && event.data.name === 'ask_user_question') {
        return { ...state, calls: [...state.calls, event.data.callId] };
      }
      if (event.type === 'user/message' && event.data.source.kind === 'user-question-reply') {
        const { callId } = event.data.source;
        if (state.calls.includes(callId)) return { ...state, calls: state.calls.filter(id => id !== callId) };
      }
      if (event.type === 'tool/result' && event.data.error?.code !== 'TOOL_OUTCOME_UNKNOWN') {
        const { toolCallId, content } = event.data.message;
        if (!state.calls.includes(toolCallId)) return state;
        const text = content.find(block => block.type === 'text')?.text;
        try {
          const result: unknown = text && JSON.parse(text);
          if (result && typeof result === 'object' && 'pending' in result && result.pending === true) return state;
        } catch { /* ordinary error result */ }
        return { ...state, calls: state.calls.filter(id => id !== toolCallId) };
      }
      return state;
    },
  };
}

export async function apply(ctx: Context): Promise<void> {
  const valuation = estateValuationTools(ctx.userQuestions);
  const restrictions = new Map<string, () => void>();
  const valuationAgents = new Map<string, Agent>();
  const research = valuationComparableResearch(ctx, id => restrictions.has(id));
  for (const tool of [...estateBrochureTools(), ...valuation]) ctx.tools.register(tool);
  const researchTools = new AgentToolRegistry();
  for (const tool of [research.start, research.collect]) researchTools.register(tool);
  ctx.tools.include(researchTools);
  ctx.on('agent/created', ({ agent }) => {
    if (!isValuationComparableSession(agent.session.header)) return;
    // Remove inherited CRM, connector, filesystem and delegation tools. The
    // gateway's model-hosted web_search/web_fetch tools are not registry
    // tools and are unaffected by this restriction; the child's instructions
    // limit research to them, require an empty result when they are absent,
    // and the parent's register-batch verification is the evidence gate.
    agent.ctx.tools.restrict({ allow: [] });
    agent.ctx.tools.guard(exec => exec.name === 'structured_output' ? undefined : 'This comparable-sales subagent can only return structured evidence.');
  });

  const valuationCapabilities = new Set([
    ...valuation.map(tool => tool.name),
    research.start.name, research.collect.name,
    'ask_user_question', 'ask_voice_question', 'skill', 'load_workspace_dependencies', 'prepare_voice_task',
    'read', 'read_image', 'write', 'edit', 'bash',
    'job_output', 'job_list', 'job_kill',
    'document_render', 'document_convert', 'document_recalculate', 'present',
  ]);
  const questionScopes = await ctx.sessionProjections.register(valuationQuestionScope(valuationCapabilities));
  function release(id: string): void {
    research.cancel(id);
    const agent = valuationAgents.get(id);
    if (agent) researchTools.set(agent, []);
    valuationAgents.delete(id);
    restrictions.get(id)?.();
    restrictions.delete(id);
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      release(session.id);
      return;
    }
    if ((event.type !== 'turn/start' && event.type !== 'user/message') || restrictions.has(session.id)) return;
    const agent = ctx.agents.get(session.id);
    if (agent?.session !== session) return;
    if (event.type === 'turn/start') {
      // The initial tool snapshot is resolved before slash skill instructions are projected.
      const next = agent.inbox.nextTurn[0];
      const invokesValuation = next?.source.kind === 'user' && next.content.some(block => block.type === 'text'
        && /^\s*\/property-valuation(?=\s|$)/u.test(block.text));
      const replyIds = [...agent.inbox.nextStep, ...(next ? [next] : [])].flatMap(message =>
        message.source.kind === 'user-question-reply' ? [message.source.callId] : []);
      if (!invokesValuation) {
        if (!replyIds.length) return;
        // The persisted question's original scope survives intervening turns and restarts.
        const { calls } = questionScopes.stateOf(session);
        if (!replyIds.some(callId => calls.includes(callId))) return;
      }
    } else {
      const source: unknown = event.data.source;
      if (!source || typeof source !== 'object' || !('kind' in source) || source.kind !== 'skill-invocation'
        || !('name' in source) || source.name !== 'property-valuation') return;
    }
    if (ctx.subagents.getProvider('spawn') !== undefined) {
      researchTools.set(agent, [research.start.name, research.collect.name]);
      valuationAgents.set(session.id, agent);
    }
    // Keep the Agent's currently callable valuation surface, plus the document
    // tools that Office's AgentToolRegistry adds only after its skill loads.
    // Restrictions may name those known inherited tools before they are added.
    const allow = [...new Set([
      ...agent.ctx.tools.getAll(agent).map(tool => tool.name).filter(name => valuationCapabilities.has(name)),
      'document_render', 'document_convert', 'document_recalculate',
    ])];
    restrictions.set(session.id, agent.ctx.tools.restrict({ allow }));
  });
  ctx.on('user-questions/request', async (request, next) => {
    if (!request.wait?.timed || !request.agent || !restrictions.has(request.agent.session.id)) return next();
    // The client can pause its countdown while editing. Release the active run
    // anyway so the persisted question stays answerable beyond the task limit.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new UserQuestionError('The valuation question is still open.', 'ASK_TIMED_OUT')), 60_000);
    });
    try { return await Promise.race([next(), expired]); }
    finally { clearTimeout(deadline); }
  }, { prepend: true, global: true });
  ctx.on('agent/disposed', ({ agent }) => { release(agent.session.id); });
  ctx.effect(() => () => { for (const id of restrictions.keys()) release(id); });
}

export function estateValuationTools(userQuestions: Pick<UserQuestionService, 'ask'>, request = estateRequest): ToolDefinition[] {
  return valuationTools(request, userQuestions);
}
