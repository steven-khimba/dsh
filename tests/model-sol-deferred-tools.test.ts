import { expect, it } from 'vitest';
import { modelConnection, modelRequestBody } from '../apps/gateway/src/model.js';

it('sends deferred office tools as ordinary functions to Sol without removing their schemas', () => {
  const env = { MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '',
    OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'openai/gpt-6.2-sol', OPENROUTER_REASONING_EFFORT: 'medium' } as const;
  const input_schema = { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] };
  const names = ['document_convert', 'document_render'];
  const tools = names.map(name => ({ name, input_schema, description: 'Process the document.', defer_loading: true }));
  const body = modelRequestBody({
    model: 'deepseek-flash', max_tokens: 8192, stream: true, tools,
    messages: [{ role: 'user', content: 'Prepare the report.' }],
  }, env, modelConnection(env)!);
  expect(body.tools).toEqual(expect.arrayContaining(names.map(name => ({ name, input_schema, description: 'Process the document.' }))));
  expect(body.output_config).toMatchObject({ effort: 'medium' });
});
