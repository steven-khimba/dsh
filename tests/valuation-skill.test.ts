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
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{ id: string; config?: { plugins?: Array<{ id: string; config?: { includeDefaultRoots?: boolean; customSkillDirs?: string[]; watch?: boolean } }> } }>;
    const config = patch.find(item => item.id === 'preset-standard')?.config?.plugins?.find(item => item.id === 'skill-filesystem')?.config;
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
