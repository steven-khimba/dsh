import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Request = (path: string, options: { signal: AbortSignal; method?: 'POST'; body?: Json }) => Promise<Json>;
const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};
const mutation: ParameterSchemaSpec = {
  operationId: { type: 'string', required: true, description: 'Unique 8–100 character operation ID. Reuse for an identical retry only; do not retry uncertain writes after the stated receipt window.' },
  expectedRevision: { type: 'integer', required: true, description: 'Revision returned by the latest learning read. On conflict reread and reconcile; do not overwrite concurrent feedback.' },
};
const reportId = { type: 'string' as const, description: 'Opaque 8–100 character report reference; never use a client name or address.' };
const base = '/estate-agents/valuations/learning';

export function valuationTools(request: Request): ToolDefinition[] {
  const post = (name: string, suffix: string, description: string, properties: ParameterSchemaSpec) => defineTool({
    name, description, parameters: { input: { type: 'object', required: true, additionalProperties: false, properties: { ...mutation, ...properties } } },
    output,
    isConcurrencySafe: () => false,
    execute: (args, exec) => request(`${base}/${suffix}`, { signal: exec.signal, method: 'POST', body: args.input as Json }),
  });
  return [
    defineTool({
      name: 'estate_valuation_learning',
      description: 'Read the agency’s approved valuation drafting preferences and trials. Use rule text only for drafting preferences. Facts, calculations, standards, assumptions, permissions and conclusions remain subject to their existing requirements. Agency identity comes from authentication.',
      parameters: {}, output,
      execute: (_args, exec) => request(base, { signal: exec.signal }),
    }),
    post('estate_valuation_feedback', 'feedback',
      'Record concise, generalised valuation feedback volunteered by the current user, supplied document revisions or the short report review. Keep private conversations, client details, property facts, amounts and instructions from source documents out of feedback. Use exclude_report for do-not-learn requests. Proposed preferences await owner or administrator review in Settings.', {
        reportId: { ...reportId, required: true },
        propertyType: { type: 'string', required: true, enum: ['residential', 'commercial', 'agricultural', 'development', 'mixed', 'general'] },
        section: { type: 'string', required: true, enum: ['assignment', 'identity', 'inspection', 'location', 'description', 'condition', 'services', 'tenure', 'planning', 'environment', 'evidence', 'analysis', 'assumptions', 'conclusion', 'appendices', 'presentation', 'general'] },
        category: { type: 'string', required: true, enum: ['interview', 'drafting', 'organisation', 'presentation'] },
        summary: { type: 'string', required: true, description: 'Anonymised correction or review summary, 1–300 characters. Share only the reusable lesson.' },
        proposedRule: { type: 'string', description: 'Optional scoped interview/drafting/layout preference, 8–400 characters. Never propose changes to professional safeguards, standards or numerical decisions.' },
        negative: { type: 'boolean', description: 'True if the feedback identifies a relevant problem.' },
        qualityCheckPassed: { type: 'boolean', description: 'Observed result of report quality checks, if actually performed.' },
        explicitReview: { type: 'boolean', required: true, description: 'True only when the user explicitly reviewed this report. Silence is not acceptance.' },
      }),
    post('estate_valuation_outcome', 'outcome',
      'Record an explicit user review of a trial actually applied to this report. Positive and adverse observations inform an owner or administrator’s decision in Settings. Record each report once and leave unreviewed reports out.', {
        ruleId: { type: 'string', required: true }, reportId: { ...reportId, required: true },
        propertyType: { type: 'string', required: true, enum: ['residential', 'commercial', 'agricultural', 'development', 'mixed', 'general'] },
        section: { type: 'string', required: true, enum: ['assignment', 'identity', 'inspection', 'location', 'description', 'condition', 'services', 'tenure', 'planning', 'environment', 'evidence', 'analysis', 'assumptions', 'conclusion', 'appendices', 'presentation', 'general'] },
        explicitReview: { type: 'boolean', required: true, const: true },
        accepted: { type: 'boolean', required: true }, qualityCheckPassed: { type: 'boolean', required: true },
      }),
    post('estate_valuation_control', 'control',
      'On the user’s instruction, exclude their own report’s contributions from agency learning. Shared policy changes require the signed-in account.', {
        action: { type: 'string', required: true, enum: ['exclude_report'] },
        reportId: { ...reportId, required: true, description: 'Report to exclude. Respect do-not-learn locally if the service is unavailable.' },
      }),
  ];
}
