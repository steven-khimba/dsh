import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { describe, expect, it, vi } from 'vitest';
import { installLiveVoiceTools, savedVoiceWorkToolAllowed } from '../packages/hosted-office/src/live-voice-tools.js';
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

  it('accepts only canonical saved voice task conversations', () => {
    const conversationId = `voice-work-${'a'.repeat(43)}`;
    expect(normaliseLiveVoiceHandoff({ destination: '#today', conversationId }))
      .toEqual({ label: 'Open task in Chat', destination: '#today', conversationId });
    expect(normaliseLiveVoiceHandoff({ destination: '#today', conversationId: 'voice-task' })).toBeUndefined();
    expect(normaliseLiveVoiceHandoff({ destination: '#properties', conversationId })).toBeUndefined();
    expect(normaliseLiveVoiceHandoff({ destination: '#today', conversationId, taskPrompt: 'Run it again.' }))
      .toBeUndefined();
  });

  it('allows private document preparation in saved voice work and denies business writes and delegated execution', () => {
    const conversationId = `voice-work-${'a'.repeat(43)}`;
    for (const name of ['crm_record_get', 'document_render', 'present', 'ask_user_question']) {
      expect(savedVoiceWorkToolAllowed(conversationId, name)).toBe(true);
    }
    for (const name of ['crm_record_update', 'email_send', 'schedule_create', 'bash', 'run_code', 'subagent']) {
      expect(savedVoiceWorkToolAllowed(conversationId, name)).toBe(false);
      expect(savedVoiceWorkToolAllowed('ordinary-chat', name)).toBe(true);
    }
  });

  it('restricts voice to reviewed reads and emits a reviewable draft without saving', async () => {
    const scope = { tenant: 'agency-one' };
    const available = new Set([
      'skill', 'estate_valuation_property_search', 'lookup_eircode', 'todo_list',
      'todo_create', 'crm_record_update', 'bash', 'schedule_create',
    ]);
    const tools = {
      get: vi.fn((name: string, receivedScope?: unknown) => {
        expect(receivedScope).toBe(scope);
        return available.has(name) ? {} : undefined;
      }),
      restrict: vi.fn(),
      register: vi.fn<(tool: ToolDefinition) => void>(),
    };
    const emit = vi.fn();
    installLiveVoiceTools({ tools } as unknown as Pick<Context, 'tools'>, emit, scope as never);
    expect(tools.restrict).toHaveBeenCalledExactlyOnceWith({
      allow: ['skill', 'estate_valuation_property_search', 'lookup_eircode', 'todo_list'],
    });
    expect(tools.get).toHaveBeenCalledWith('skill', scope);
    const prepare = tools.register.mock.calls.find(([tool]) => tool.name === 'prepare_voice_todo')?.[0];
    if (!prepare) throw new Error('Missing native To-Do handoff');
    const execution = { signal: new AbortController().signal } as ToolRunContext;
    await expect(prepare.execute({ title: 'Call the seller' }, execution))
      .resolves.toBe('The to-do is ready to review on screen. It has not been saved.');
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      destination: '#todo', label: 'Review to-do', todoTitle: 'Call the seller',
    });
  });

  it('captures a bounded spoken question batch without opening a native question wait', async () => {
    const tools = {
      get: vi.fn(), restrict: vi.fn(), register: vi.fn<(tool: ToolDefinition) => void>(),
    };
    const questions = vi.fn();
    installLiveVoiceTools(
      { tools } as unknown as Pick<Context, 'tools'>,
      vi.fn(), undefined, questions,
    );
    const ask = tools.register.mock.calls.find(([tool]) => tool.name === 'ask_voice_question')?.[0];
    if (!ask) throw new Error('Missing voice question tool');
    const execution = { signal: new AbortController().signal } as ToolRunContext;
    await expect(ask.execute({ questions: [
      { id: 'valuation_purpose', question: '  What is the valuation for?  ', options: [{ label: ' Probate ' }, { label: 'Sale' }] },
      { id: 'inspection_scope', question: 'Will this be a desktop or physical inspection?' },
    ] }, execution)).resolves.toContain('What is the valuation for?');
    expect(questions).toHaveBeenCalledExactlyOnceWith([
      { id: 'valuation_purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }, { label: 'Sale' }] },
      { id: 'inspection_scope', question: 'Will this be a desktop or physical inspection?' },
    ]);
    await expect(ask.execute({ questions: [
      { id: 'duplicate', question: 'First?' }, { id: 'duplicate', question: 'Second?' },
    ] }, execution)).rejects.toThrow('unique stable id');
  });
});
