import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { prepareProfile } from '../runtime/profile.mjs';

it('discovers the valuation skill through the actual hosted profile and resolves its resources', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-valuation-discovery-'));
  const controller = new AbortController();
  try {
    const profile = await prepareProfile(home, process.cwd(), 'http://office.internal');
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{ id: string; config?: { plugins?: Array<{ id: string; config?: { includeDefaultRoots?: boolean; customSkillDirs?: string[]; watch?: boolean; mode?: string; timeout?: number } }> } }>;
    const plugins = patch.find(item => item.id === 'preset-standard')?.config?.plugins;
    expect(plugins?.find(item => item.id === 'tool-ask-user')?.config).toEqual({ mode: 'timed', timeout: 45 });
    const config = plugins?.find(item => item.id === 'skill-filesystem')?.config;
    expect(config).toBeDefined();
    const provider = new FileSystemSkillProvider(new Context(), { signal: controller.signal, invalidate: () => {} }, config);
    const observation = await provider.list({ cwd: home });
    const candidates = Array.isArray(observation) ? observation : observation.candidates;
    const candidate = candidates.find(item => item.name === 'property-valuation');
    expect(candidate).toBeDefined();
    expect(candidate?.invocation).toEqual({ modelInvocable: true, userInvocable: true });
    const skill = await provider.get(candidate!, {});
    expect(skill?.resourceBase).toEqual({ kind: 'directory', path: resolve('packages/estate-agents/skills/property-valuation') });
    const directory = resolve('packages/estate-agents/skills/property-valuation');
    for (const match of skill!.content.matchAll(/\]\(((?:references|scripts|assets)\/[^)]+)\)/gu)) {
      expect((await stat(join(directory, match[1]!))).size).toBeGreaterThan(0);
    }
    expect(candidates.some(item => item.name === 'estate-brochure')).toBe(true);
    await provider.dispose();
  } finally {
    controller.abort();
    await rm(home, { recursive: true, force: true });
  }
});

it('keeps the structured interview and human catalogue in agreement', async () => {
  const directory = resolve('packages/estate-agents/skills/property-valuation/references');
  const bank = JSON.parse(await readFile(join(directory, 'question-bank.json'), 'utf8')) as {
    questions: Array<{ id: string; section: string; prompt: string; answer: string; requirement: string; appliesWhen: string; evidence: string[]; origin: string }>;
  };
  const catalogue = await readFile(join(directory, 'question-catalogue.md'), 'utf8');
  const catalogueIds = [...catalogue.matchAll(/^- `([a-z_]+\.[a-z_]+)`/gmu)].map(match => match[1]);
  const ids = bank.questions.map(question => question.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort()).toEqual(catalogueIds.sort());
  for (const question of bank.questions) {
    expect(question.id).toMatch(/^[a-z_]+\.[a-z_]+$/u);
    expect(['required', 'conditional', 'optional']).toContain(question.requirement);
    expect(['source_template', 'supplementary']).toContain(question.origin);
    for (const field of [question.section, question.prompt, question.answer, question.appliesWhen]) expect(field.trim()).not.toBe('');
    expect(question.evidence.length).toBeGreaterThan(0);
  }
});

it('searches CRM first and keeps off-file valuation intake compact and resumable', async () => {
  const skill = await readFile(resolve('packages/estate-agents/skills/property-valuation/SKILL.md'), 'utf8');
  expect(skill).toContain('call `estate_valuation_property_search` as the first tool with that identifier');
  expect(skill).toContain('If no usable identifier is available, ask for one and then search.');
  expect(skill).not.toContain('Where should I take the property details from?');
  expect(skill).toContain('After the user selects manual intake, do not search CRM again.');
  expect(skill).toContain('continue off-file without asking the valuer to choose manual intake');
  expect(skill).toContain('Use an unambiguous sourced match as the working address without asking for confirmation');
  expect(skill).toMatch(/call `estate_valuation_search_price_register` with only the Eircode[\s\S]*If the result is unavailable, absent or inconclusive, search the web/u);
  expect(skill).toContain('use one compact `ask_user_question` call with up to three short questions');
  expect(skill).toContain('Do not ask the user to repeat an accepted answer.');
  expect(skill).toContain('Defer sign-off details that do not affect the draft');
  expect(skill).toContain('Use the native `ask_user_question` default wait and omit a timeout override.');
  expect(skill).toContain('Treat a later `answer_to_pending_question` message as resumption of that exact batch');
  expect(skill).toContain('Do not read the question catalogue, question bank or standards reference while the initial manual-intake batch is unresolved.');
});

it('preserves fact provenance and keeps draft delivery focused', async () => {
  const directory = resolve('packages/estate-agents/skills/property-valuation');
  const [skill, evidence, questions, learning] = await Promise.all([
    readFile(join(directory, 'SKILL.md'), 'utf8'),
    readFile(join(directory, 'references/standards-and-evidence.md'), 'utf8'),
    readFile(join(directory, 'references/question-catalogue.md'), 'utf8'),
    readFile(join(directory, 'references/learning-workflow.md'), 'utf8'),
  ]);

  expect(skill).toContain('A user\'s confirmation establishes what the user supplied; it does not make the fact independently verified.');
  expect(skill).toContain('Never infer specific heating, renewable-energy, construction, condition, operating-cost or value details from a BER rating.');
  expect(skill).toContain('locality, county and valuation date before any web search for comparable sales');
  expect(skill).toContain('Similar price and date alone do not establish a match.');
  expect(evidence).toContain('A rating supplied by the user remains user-supplied until checked against the certificate or register.');
  expect(evidence).toContain('Do not infer heating systems, heat pumps, solar equipment, construction, condition, operating cost or value from the rating.');
  expect(questions).toContain('Preserve an Eircode used in an unsuccessful CRM search');
  expect(questions).toContain('The feedback items are optional follow-ups for an explicit review or revision.');
  expect(skill).toContain('list no more than three material unresolved blockers');
  expect(skill).toContain('Do not repeat the report contents or append a general review questionnaire.');
  expect(learning).toContain('Do not add a feedback questionnaire to ordinary report delivery');
});
