import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  getHelpGuide,
  helpGuides,
  searchHelpGuides,
  type HelpGuide,
  type HelpLayout,
} from './help-catalogue.js';

const outputSchema = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    guideIds: { type: 'array' as const, required: true as const, items: { type: 'string' as const } },
    stepId: { type: 'string' as const },
    layout: { type: 'string' as const, enum: ['phone', 'tablet', 'desktop'] },
    text: { type: 'string' as const, required: true as const },
  },
};

function guideText(guide: HelpGuide, stepId?: string, layout?: HelpLayout): string {
  const steps = stepId ? guide.steps.filter(step => step.id === stepId) : guide.steps;
  const renderedSteps = steps.map((step, index) => {
    const layoutInstruction = layout ? ` ${step.layouts[layout].instruction}` : '';
    return `${String(index + 1)}. ${step.title}. ${step.body}${layoutInstruction}`;
  });
  return [
    guide.title,
    guide.summary,
    ...(guide.requirement ? [`Before you begin: ${guide.requirement}`] : []),
    ...renderedSteps,
  ].join('\n');
}

export function officeHelpTool() {
  return defineTool({
    name: 'office_help',
    description: 'Show DSH product help in an interactive, device-aware guide card. Use for questions about how to use DSH, where a control is, or why a documented workflow is blocked. Supply guide_id when known; otherwise search with the user’s own task wording. This tool reads bundled guides only and does not perform the task.',
    parameters: {
      query: { type: 'string' as const, description: 'The user’s DSH task or question, such as “approve a marketing pack”.' },
      guide_id: { type: 'string' as const, enum: helpGuides.map(guide => guide.id), description: 'Exact bundled guide to show when already identified.' },
      step_id: { type: 'string' as const, description: 'Optional exact step to open within the selected guide.' },
      layout: { type: 'string' as const, enum: ['phone', 'tablet', 'desktop'], description: 'Only set when the user explicitly asks for instructions for a particular layout. Otherwise the card follows the current browser.' },
    },
    output: {
      schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => ({
        officeHelp: {
          guideIds: value.guideIds,
          ...(value.stepId ? { stepId: value.stepId } : {}),
          ...(value.layout ? { layout: value.layout } : {}),
        },
      }),
    },
    async execute(args) {
      let selected: readonly HelpGuide[];
      if (args.guide_id) {
        const guide = getHelpGuide(args.guide_id);
        if (!guide) throw new Error('That DSH help guide is unavailable.');
        selected = [guide];
      } else {
        const matching = args.query?.trim() ? searchHelpGuides(args.query) : helpGuides;
        selected = args.query?.trim() && !args.step_id ? matching.slice(0, 1) : matching;
      }
      const stepId = args.step_id;
      if (stepId) {
        selected = selected.filter(guide => guide.steps.some(step => step.id === stepId));
        if (!selected.length) throw new Error('That step is not part of the selected DSH help guide.');
      }
      const layout = args.layout as HelpLayout | undefined;
      return {
        guideIds: selected.map(guide => guide.id),
        ...(stepId ? { stepId } : {}),
        ...(layout ? { layout } : {}),
        text: selected.length ? selected.map(guide => guideText(guide, stepId, layout)).join('\n\n') : 'There is no matching DSH guide. Ask which DSH screen or task the user needs help with.',
      };
    },
  });
}

export function installHelpTool(ctx: Pick<Context, 'tools'>): void {
  ctx.tools.register(officeHelpTool());
}
