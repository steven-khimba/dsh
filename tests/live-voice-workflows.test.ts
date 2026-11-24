import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { describe, expect, it, vi } from 'vitest';
import { installLiveVoiceTools } from '../packages/hosted-office/src/live-voice-tools.js';
import { normaliseLiveVoiceHandoff } from '../packages/hosted-office/src/live-voice-workflows.js';

describe('temporary voice workflow handoffs', () => {
  it('normalises known links and rejects external or arbitrary deep links', () => {
    expect(normaliseLiveVoiceHandoff({ label: 'Save now', destination: '#calendar' }))
      .toEqual({ label: 'Open Calendar', destination: '#calendar' });
    expect(normaliseLiveVoiceHandoff({ destination: '#properties/prospects' }))
      .toEqual({ label: 'Open Prospects', destination: '#properties/prospects' });
    expect(normaliseLiveVoiceHandoff({ destination: 'https://example.com' })).toBeUndefined();
    expect(normaliseLiveVoiceHandoff({ destination: '#properties/another-agency/private-record' })).toBeUndefined();
  });

  it('accepts only a bounded single-line draft for the To-Do screen', () => {
    expect(normaliseLiveVoiceHandoff({ destination: '#todo', todoTitle: '  Call the seller  ' }))
      .toEqual({ label: 'Review to-do', destination: '#todo', todoTitle: 'Call the seller' });
    for (const todoTitle of ['', 'One\nTwo', 'x'.repeat(201)]) {
      expect(normaliseLiveVoiceHandoff({ destination: '#todo', todoTitle })).toBeUndefined();
    }
    expect(normaliseLiveVoiceHandoff({ destination: '#email', todoTitle: 'Call the seller' })).toBeUndefined();
  });

  it('keeps a proposed chat task distinct from navigation and To-Do', () => {
    const taskPrompt = 'Prepare a draft brochure from the selected property.';
    expect(normaliseLiveVoiceHandoff({ destination: '#today', taskPrompt }))
      .toEqual({ label: 'Review task in chat', destination: '#today', taskPrompt });
    expect(normaliseLiveVoiceHandoff({ destination: '#email', taskPrompt })).toBeUndefined();
    expect(normaliseLiveVoiceHandoff({ destination: '#today', taskPrompt, todoTitle: 'Unrelated task' })).toBeUndefined();
  });

  it('restricts voice to reviewed reads and emits a reviewable draft without saving', async () => {
    const available = new Set(['todo_list', 'todo_create', 'crm_record_update', 'bash', 'schedule_create']);
    const tools = {
      get: vi.fn((name: string) => available.has(name) ? {} : undefined),
      restrict: vi.fn(),
      register: vi.fn<(tool: ToolDefinition) => void>(),
    };
    const emit = vi.fn();
    installLiveVoiceTools({ tools } as unknown as Pick<Context, 'tools'>, emit);
    expect(tools.restrict).toHaveBeenCalledExactlyOnceWith({ allow: ['todo_list'] });
    const prepare = tools.register.mock.calls.find(([tool]) => tool.name === 'prepare_voice_todo')?.[0];
    if (!prepare) throw new Error('Missing native To-Do handoff');
    const execution = { signal: new AbortController().signal } as ToolRunContext;
    await expect(prepare.execute({ title: 'Call the seller' }, execution))
      .resolves.toBe('The to-do is ready to review on screen. It has not been saved.');
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      destination: '#todo', label: 'Review to-do', todoTitle: 'Call the seller',
    });
  });
});
