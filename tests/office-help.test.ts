import { describe, expect, it } from 'vitest';
import {
  getHelpGuide,
  helpGuides,
  parseHelpResult,
  searchHelpGuides,
} from '../packages/hosted-office/src/help-catalogue.js';
import { officeHelpTool } from '../packages/hosted-office/src/help-tool.js';

describe('DSH help catalogue', () => {
  it('keeps stable, unique guides with complete device instructions', () => {
    expect(helpGuides.map(guide => guide.id)).toEqual([
      'prepare-approve-marketing-pack',
      'start-property-valuation',
      'set-up-agency-brand',
      'connect-work-email',
    ]);
    expect(new Set(helpGuides.map(guide => guide.id)).size).toBe(helpGuides.length);
    for (const guide of helpGuides) {
      expect(guide.steps.length).toBeGreaterThan(1);
      for (const step of guide.steps) {
        expect(Object.keys(step.layouts).sort()).toEqual(['desktop', 'phone', 'tablet']);
        expect(Object.values(step.layouts).every(value => value.screen.length > 0 && value.instruction.length > 0)).toBe(true);
      }
    }
  });

  it('finds task-focused guides and validates replay metadata', () => {
    expect(searchHelpGuides('Why can’t I approve my brochure?')[0]?.id).toBe('prepare-approve-marketing-pack');
    expect(searchHelpGuides('Connect Outlook')[0]?.id).toBe('connect-work-email');
    expect(getHelpGuide('start-property-valuation')?.steps.some(step => step.id === 'start-valuation')).toBe(true);
    expect(parseHelpResult({ guideIds: ['connect-work-email'], layout: 'phone' })).toEqual({ guideIds: ['connect-work-email'], layout: 'phone' });
    expect(parseHelpResult({ guideIds: ['missing'] })).toBeUndefined();
    expect(parseHelpResult({ guideIds: [] })).toEqual({ guideIds: [] });
  });
});

describe('office_help tool', () => {
  it('returns model-readable guidance and replayable card metadata', async () => {
    const tool = officeHelpTool();
    const value = await tool.execute({ guide_id: 'start-property-valuation', step_id: 'start-valuation', layout: 'phone' }, {} as never) as {
      guideIds: string[]; stepId: string; layout: string; text: string;
    };
    expect(value).toMatchObject({ guideIds: ['start-property-valuation'], stepId: 'start-valuation', layout: 'phone' });
    expect(value.text).toContain('Start a valuation from a property');
    expect(value.text).toContain('tap Start valuation');
    expect(tool.output.presentationMeta?.({}, value)).toEqual({
      officeHelp: { guideIds: ['start-property-valuation'], stepId: 'start-valuation', layout: 'phone' },
    });
  });

  it('rejects a step that does not belong to the selected guide', async () => {
    const tool = officeHelpTool();
    await expect(tool.execute({ guide_id: 'connect-work-email', step_id: 'confirm-facts' }, {} as never))
      .rejects.toThrow('not part of the selected');
  });

  it('lists guides on a bare request and reports uncovered tasks without guessing', async () => {
    const tool = officeHelpTool();
    await expect(tool.execute({}, {} as never)).resolves.toMatchObject({ guideIds: helpGuides.map(guide => guide.id) });
    await expect(tool.execute({ query: 'How do I configure webhooks?' }, {} as never)).resolves.toMatchObject({
      guideIds: [], text: expect.stringContaining('no matching DSH guide'),
    });
  });
});
