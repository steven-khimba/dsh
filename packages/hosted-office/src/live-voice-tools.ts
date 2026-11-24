import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  liveVoiceTaskDraft, liveVoiceTodoDraft, liveVoiceWorkflow, liveVoiceWorkflows, type LiveVoiceHandoff,
} from './live-voice-workflows.js';

// These tools perform reads without requiring a browser approval or saving
// conversation evidence. A tool becomes eligible only after an explicit review.
export const liveVoiceReadTools = [
  'calendar_sources', 'calendar_events', 'calendar_event',
  'crm_property_work_get', 'crm_property_work_list', 'crm_record_get', 'crm_record_list',
  'crm_party_search', 'crm_person_search', 'crm_role_badges', 'crm_instruction_overlaps', 'crm_match_explain',
  'crm_document_search', 'crm_brochure_get', 'crm_brochure_list', 'crm_calendar_availability', 'crm_calendar_status',
  'estate_valuation_check_price_register', 'estate_valuation_search_price_register', 'lookup_eircode',
  'office_help', 'schedule_list', 'schedule_view', 'todo_list', 'todo_preferences', 'todo_get',
] as const;

const output = {
  schema: { type: 'string' } as const,
  render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
};

export function installLiveVoiceTools(ctx: Pick<Context, 'tools'>, emitHandoff: (handoff: LiveVoiceHandoff) => void): void {
  ctx.tools.restrict({ allow: liveVoiceReadTools.filter(name => ctx.tools.get(name) !== undefined) });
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
    description: 'Prepare a reviewable native chat task for requested work needing the standard assistant, such as creating a file or scheduling work. The user must choose to put this in the typed composer and send it. This does not submit a message or start any task.',
    parameters: {
      task: { type: 'string', required: true, description: 'State the concrete requested task in one paragraph, up to 1,000 characters. Include only necessary details, without quoting or summarising the voice conversation.' },
    }, output,
    async execute(args) {
      const taskPrompt = liveVoiceTaskDraft(args.task);
      if (!taskPrompt) throw new Error('Provide the requested task on one line, up to 1,000 characters.');
      emitHandoff({ label: 'Review task in chat', destination: '#today', taskPrompt });
      return 'The task is ready to review on screen. It has not been started.';
    },
  }));
}
