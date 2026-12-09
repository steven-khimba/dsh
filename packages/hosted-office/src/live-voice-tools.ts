import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  isSavedVoiceWork, liveVoiceTaskDraft, liveVoiceTodoDraft, liveVoiceWorkflow, liveVoiceWorkflows, type LiveVoiceHandoff,
} from './live-voice-workflows.js';
import { isReservedVolatileIdentity } from './persistence.js';

export interface LiveVoiceQuestionOption { label: string; }
export interface LiveVoiceQuestion {
  id: string;
  question: string;
  options?: LiveVoiceQuestionOption[];
}

const questionId = /^[a-z][a-z0-9_]{0,63}$/u;

function normaliseVoiceQuestions(value: readonly LiveVoiceQuestion[]): LiveVoiceQuestion[] {
  if (value.length < 1 || value.length > 3) throw new Error('Ask one to three questions at a time.');
  const ids = new Set<string>();
  return value.map(item => {
    const id = item.id.trim();
    const question = item.question.trim();
    if (!questionId.test(id) || ids.has(id)) throw new Error('Each voice question needs a unique stable id.');
    if (!question || question.length > 400) throw new Error('Keep each voice question concise.');
    ids.add(id);
    const labels = item.options?.map(option => option.label.trim());
    if (labels && (labels.length < 1 || labels.length > 4 || labels.some(label => !label || label.length > 80)
      || new Set(labels).size !== labels.length)) {
      throw new Error('Voice question options must contain one to four distinct short labels.');
    }
    return { id, question, ...(labels ? { options: labels.map(label => ({ label })) } : {}) };
  });
}

// The scoped skill loader exposes every model-invocable skill enabled for the
// current tenant. Its instructions do not widen this separate read-only tool
// surface; skills that need other capabilities must create a reviewed handoff.
export const liveVoiceReadTools = [
  'skill',
  'calendar_sources', 'calendar_events', 'calendar_event',
  'crm_property_work_get', 'crm_property_work_list', 'crm_record_get', 'crm_record_list',
  'crm_party_search', 'crm_person_search', 'crm_role_badges', 'crm_instruction_overlaps', 'crm_match_explain',
  'crm_document_search', 'crm_document_extraction_status', 'crm_brochure_get', 'crm_brochure_list', 'crm_calendar_availability', 'crm_calendar_status',
  'crm_email_draft_get', 'crm_email_draft_list', 'crm_recovery_restore_status', 'crm_proposal_get',
  'crm_connection_status', 'crm_intake_review_list', 'crm_intake_review_get',
  'crm_ledger_status', 'crm_ledger_matter_balance', 'crm_reconciliation_get', 'crm_ledger_extraction_status',
  'estate_valuation_property_search', 'estate_valuation_check_price_register', 'estate_valuation_search_price_register', 'lookup_eircode',
  'office_help', 'schedule_list', 'schedule_view', 'todo_list', 'todo_preferences', 'todo_get',
] as const;

const savedVoiceWorkTools = new Set<string>([...liveVoiceReadTools, 'ask_user_question', 'document_render', 'present']);

export function savedVoiceWorkToolAllowed(sessionId: string, tool: string): boolean {
  return !isSavedVoiceWork(sessionId) || savedVoiceWorkTools.has(tool);
}

/**
 * Whether the saved voice-work restriction applies to a session or any of its
 * delegation ancestors. The harness persists `parentSession` on each session
 * header, so ancestry is walked by id (the immediate parent id is checked
 * even when that parent session is no longer live). A reserved volatile
 * session itself is restricted at creation time; a *descendant* of one is
 * treated as restricted (deny-by-default) if it somehow exists. Residual
 * risk: ancestors beyond a missing live parent session cannot be resolved,
 * so a chain broken by an unattributed intermediate session is not walked.
 */
export function isVoiceWorkRestricted(
  sessionId: string,
  parentOf: (sessionId: string) => string | undefined,
): boolean {
  const visited = new Set<string>();
  let current: string | undefined = sessionId;
  let isSelf = true;
  for (let depth = 0; current !== undefined && depth < 16; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);
    if (isSavedVoiceWork(current)) return true;
    if (!isSelf && isReservedVolatileIdentity(current)) return true;
    isSelf = false;
    current = parentOf(current);
  }
  return false;
}

export function voiceWorkToolAllowed(
  sessionId: string,
  tool: string,
  parentOf: (id: string) => string | undefined,
): boolean {
  return !isVoiceWorkRestricted(sessionId, parentOf) || savedVoiceWorkTools.has(tool);
}

const output = {
  schema: { type: 'string' } as const,
  render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
};

export function installLiveVoiceTools(
  ctx: Pick<Context, 'tools'>,
  emitHandoff: (handoff: LiveVoiceHandoff) => void,
  scope?: Parameters<Context['tools']['get']>[1],
  emitQuestions: (questions: readonly LiveVoiceQuestion[]) => void = () => {},
): void {
  ctx.tools.restrict({ allow: liveVoiceReadTools.filter(name => ctx.tools.get(name, scope) !== undefined) });
  ctx.tools.register(defineTool({
    name: 'ask_voice_question',
    description: 'Ask the caller one to three concise unresolved questions aloud. Use this in temporary live voice where a loaded skill says to use ask_user_question. Keep the same question order and meaning. Do not use this when the answer is already known.',
    parameters: {
      questions: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', required: true, description: 'Stable lowercase question id.' },
        question: { type: 'string', required: true, description: 'One concise spoken question.' },
        options: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
          label: { type: 'string', required: true, description: 'Short spoken choice.' },
        } } },
      } } },
    }, output,
    async execute(args) {
      const questions = normaliseVoiceQuestions(args.questions);
      emitQuestions(questions);
      return `Ask these questions aloud now: ${questions.map(item => item.question).join(' ')}`;
    },
  }));
  ctx.tools.register(defineTool({
    name: 'open_voice_workflow',
    description: 'Offer an on-screen link to the existing Reagent workflow. Use it when an action needs the user to review, save or approve it in Reagent. This creates no record and opens no screen automatically.',
    parameters: {
      workflow: {
        type: 'string', required: true, enum: liveVoiceWorkflows,
        description: 'The owning workflow for the requested action. Use Today for private workspace files and work.',
      },
    }, output,
    async execute(args) {
      const workflow = liveVoiceWorkflow(args.workflow);
      emitHandoff(workflow);
      return 'The user can open the workflow from the screen. No action has been submitted.';
    },
  }));
  ctx.tools.register(defineTool({
    name: 'prepare_voice_todo',
    description: 'Prepare a new personal to-do from the user’s explicit request. The user can review the title and save it in the existing To-Do form.',
    parameters: {
      title: { type: 'string', required: true, description: 'A concise task title, up to 200 characters on one line.' },
    }, output,
    async execute(args) {
      const todoTitle = liveVoiceTodoDraft(args.title);
      if (!todoTitle) throw new Error('Provide a task title on one line, up to 200 characters.');
      emitHandoff({ label: 'Review to-do', destination: '#todo', todoTitle });
      return 'The to-do is ready to review on screen. It has not been saved.';
    },
  }));
  ctx.tools.register(defineTool({
    name: 'prepare_voice_task',
    description: 'Prepare a reviewable chat task when a skill needs tools outside the call, such as a valuation report, creating a file or scheduling work. The user reviews and sends the message. This does not start the task.',
    parameters: {
      task: { type: 'string', required: true, description: 'State the requested task in one paragraph, up to 1,000 characters. Include the exact skill name when applicable and only the details needed to start the work.' },
    }, output,
    async execute(args) {
      const taskPrompt = liveVoiceTaskDraft(args.task);
      if (!taskPrompt) throw new Error('Provide the requested task on one line, up to 1,000 characters.');
      emitHandoff({ label: 'Review task in chat', destination: '#today', taskPrompt });
      return 'The task is ready to review on screen. It has not been started.';
    },
  }));
}
