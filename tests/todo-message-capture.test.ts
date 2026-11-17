import { describe, expect, it } from 'vitest';
import { todoMessageChoices } from '../packages/hosted-office/src/client/todo-message-capture.js';

describe('conversation message capture', () => {
  it('offers actual text messages with their stable sequence, excluding tool output', () => {
    expect(todoMessageChoices({ entries: [
      { type: 'event', event: { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'Call the vendor' }] } } },
      { type: 'event', event: { type: 'tool/result', seq: 3, data: { content: [{ type: 'text', text: 'Do something else' }] } } },
      { type: 'event', event: { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'I will check.' }] } } } },
    ] })).toEqual([{ sequence: 4, label: 'Assistant: I will check.' }, { sequence: 2, label: 'You: Call the vendor' }]);
  });
});
