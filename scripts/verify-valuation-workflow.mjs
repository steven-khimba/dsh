import assert from 'node:assert/strict';
import { sleep } from './verify-harness.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { fixtureEnvironment } from './fixture-environment.mjs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

const runFile = promisify(execFile);
const projectRoot = resolve('.');
const dataRoot = resolve('.data/valuation-qualification');
const runtimeDataRoot = resolve('.data/valuation-qualification-runtime');
const stageRoot = resolve(dataRoot, 'stage');
const inputRoot = resolve(dataRoot, 'inputs');
const outputRoot = resolve('output/valuation-qualification');
const outputPath = resolve(outputRoot, 'Valuation-Qualification-Specimen.docx');
const hostedOutputPath = resolve(outputRoot, 'Hosted-Valuation-Qualification-Specimen.docx');
const hostedWorkspace = resolve(runtimeDataRoot, 'workspace');
const hostedInputRoot = resolve(hostedWorkspace, 'valuation-inputs');
const skillRoot = resolve('packages/estate-agents/skills/property-valuation');
const staging = resolve(skillRoot, 'scripts/stage_valuation_report.py');
const calculations = resolve(skillRoot, 'scripts/valuation_calculations.py');

/** @param {string} path */
async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function pythonExecutable() {
  const candidates = [
    process.env.DSH_PRIMARY_RUNTIME
      ? resolve(process.env.DSH_PRIMARY_RUNTIME, 'dependencies/python/bin/python3')
      : undefined,
    resolve(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3'),
    'python3',
  ].filter(candidate => candidate !== undefined);
  for (const candidate of candidates) {
    if (candidate === 'python3' || await exists(candidate)) return candidate;
  }
  throw new Error('A Python runtime is required for valuation qualification.');
}

/** @param {string} name @param {unknown} value */
async function writeJson(name, value) {
  const path = resolve(inputRoot, `${name}.json`);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

/** @param {string} value */
function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** @param {string} python @param {string[]} args @returns {Promise<Record<string, unknown>>} */
async function runPython(python, args) {
  const result = await runFile(python, args, { cwd: projectRoot, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return result.stdout.trim() ? /** @type {Record<string, unknown>} */ (JSON.parse(result.stdout)) : {};
}

async function freePort() {
  const server = createServer();
  server.unref();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise(undefined));
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  await new Promise((resolvePromise, reject) => {
    server.close(error => { if (error) reject(error); else resolvePromise(undefined); });
  });
  return address.port;
}

/** @template T @param {string} name @param {() => Promise<T | undefined | false>} check @param {number} [timeoutMs] @returns {Promise<T>} */
async function waitFor(name, check, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${name}${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}

/** @template T @param {number} port @param {string} method @param {Record<string, unknown>} request @returns {Promise<T>} */
async function rpc(port, method, request) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }),
    signal: AbortSignal.timeout(30_000),
  });
  const envelope = await response.json();
  assert.equal(envelope?.result?.ok, true, JSON.stringify(envelope?.result?.error));
  return /** @type {T} */ (envelope.result.value);
}

/** @typedef {{ type?: string, data?: { name?: string, callId?: string, reason?: { kind?: string }, message?: { toolCallId?: string, content?: Array<{ type?: string, text?: string }> }, header?: { tools?: Array<{ name?: string }> } } }} RuntimeEvent */
/** @typedef {{ id: string, filename: string }} HostedFile */
/** @typedef {{ header: { id: string, origin?: string, parentSession?: string }, inheritedEventCount: number }} HostedSession */

/** @param {string} python @param {Record<string, unknown>} report */
async function qualifyHostedSkill(python, report) {
  const runtimePort = await freePort();
  const fixturePort = await freePort();
  await mkdir(hostedInputRoot, { recursive: true });
  const reportInput = await writeJson('report', report);
  await writeFile(resolve(hostedInputRoot, 'calculation-input.json'), `${JSON.stringify({
    currency: 'EUR', operations: report.calculations,
  }, null, 2)}\n`);
  const commands = [
    'set -eu',
    `${shellQuote(python)} ${shellQuote(staging)} checkpoint valuation-work valuation-inputs/report.json --report-id hosted-qualification-specimen >/dev/null`,
    `${shellQuote(python)} ${shellQuote(calculations)} valuation-inputs/calculation-input.json --output valuation-calculations.json`,
    `${shellQuote(python)} ${shellQuote(staging)} build valuation-work valuation-qualification.docx --calculations valuation-calculations.json > valuation-build-result.json`,
    'test -s valuation-qualification.docx',
    "printf 'VALUATION_BUILD_COMPLETE\\n'",
  ];
  let diagnostics = '';
  const child = spawn(process.execPath, ['scripts/smoke.mjs'], {
    cwd: projectRoot,
    env: {
      ...fixtureEnvironment(),
      OFFICE_SMOKE_DATA: runtimeDataRoot,
      OFFICE_BRIDGE_PORT: String(runtimePort),
      OFFICE_SMOKE_GATEWAY_PORT: String(fixturePort),
      OFFICE_SMOKE_VALUATION_INPUT: reportInput,
      OFFICE_SMOKE_VALUATION_COMMAND: commands.join('\n'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-20_000); });
  let result;
  try {
    await waitFor('hosted valuation runtime', async () => (await fetch(`http://127.0.0.1:${runtimePort}/__bridge/ready`)).ok);
    const session = /** @type {{ sessionId: string }} */ (await rpc(runtimePort, 'session/create', {
      cwd: resolve(runtimeDataRoot, 'workspace'),
    }));
    await rpc(runtimePort, 'session/prompt', {
      sessionId: session.sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: '/property-valuation Create the supplied off-file qualification report. VALUATION_WORKFLOW_FIXTURE PARENT_ONLY_VALUATION_PRIVATE_PROOF' }],
    });
    const firstHistory = await waitFor('hosted valuation turn to end', async () => {
      const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${session.sessionId}/events?offset=0&limit=1000`);
      if (!response.ok) return undefined;
      const events = /** @type {RuntimeEvent[]} */ (await response.json());
      return events.some(event => event.type === 'turn/end') ? events : undefined;
    }, 150_000);
    assert.equal(firstHistory.find(event => event.type === 'turn/end')?.data?.reason?.kind, 'completed');
    assert(firstHistory.some(event => event.type === 'assistant/message'
      && event.data?.message?.content?.some(block => block.type === 'text'
        && block.text?.includes('VALUATION_WORKFLOW_COMPLETE'))));
    assert(firstHistory.some(event => event.type === 'deliverables/presented'));
    const sessionListResponse = await fetch(`http://127.0.0.1:${fixturePort}/sessions`);
    assert.equal(sessionListResponse.ok, true);
    const sessions = /** @type {HostedSession[]} */ (await sessionListResponse.json());
    const researchChildren = sessions.filter(candidate => candidate.header.id.startsWith('session-valuation-comparables-'));
    assert.equal(researchChildren.length, 1);
    assert.equal(researchChildren[0].header.origin, 'subagent');
    assert.equal(researchChildren[0].header.parentSession, session.sessionId);
    assert.equal(researchChildren[0].inheritedEventCount, 0);
    const collected = firstHistory.find(event => event.type === 'tool/call'
      && event.data?.name === 'estate_valuation_comparables_collect');
    assert(collected?.data?.callId);
    const evidence = firstHistory.find(event => event.type === 'tool/result'
      && event.data?.message?.toolCallId === collected.data?.callId)?.data?.message?.content
      ?.find(block => block.type === 'text')?.text;
    assert(evidence);
    assert.deepEqual(JSON.parse(evidence), { outcome: 'completed', evidence: { candidates: [{
      address: 'Synthetic nearby sales address',
      sale_date: '2026-02-03',
      price_eur: 475000,
      sale_source_url: 'https://example.com/sale',
      sale_source_kind: 'secondary',
      market_price_flag: 'unknown',
      comparison_notes: 'Synthetic example only.',
    }], limitations: [] } });
    await rpc(runtimePort, 'session/prompt', {
      sessionId: session.sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: 'Confirm the normal tool inventory is restored. VALUATION_RESTRICTION_RELEASE_FIXTURE' }],
    });
    const restoredHistory = await waitFor('general tool restoration after valuation', async () => {
      const response = await fetch(`http://127.0.0.1:${fixturePort}/sessions/${session.sessionId}/events?offset=0&limit=1000`);
      if (!response.ok) return undefined;
      const events = /** @type {RuntimeEvent[]} */ (await response.json());
      const completedTurns = events.filter(event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed');
      return completedTurns.length >= 2 && events.some(event => event.type === 'assistant/message'
        && event.data?.message?.content?.some(block => block.type === 'text'
          && block.text?.includes('VALUATION_RESTRICTION_RELEASE_COMPLETE'))) ? events : undefined;
    });
    const calls = restoredHistory.filter(event => event.type === 'tool/call').map(event => event.data?.name);
    const researchTools = ['estate_valuation_comparables_start', 'estate_valuation_comparables_collect'];
    assert.deepEqual(calls, [researchTools[0], 'write', researchTools[1], 'bash', 'skill', 'document_render', 'present']);
    const renderResult = restoredHistory.find(event => event.type === 'tool/result'
      && event.data?.message?.content?.some(block => block.type === 'text' && /^Rendered \d+ images? of /u.test(block.text ?? '')));
    const renderBlocks = renderResult?.data?.message?.content ?? [];
    const pageCount = Number(/\((\d+) in the document\)/u.exec(renderBlocks[0]?.text ?? '')?.[1]);
    assert(pageCount > 1, 'Expected a multi-page report');
    assert.equal(renderBlocks.filter(block => block.type === 'image').length, pageCount);
    for (let page = 1; page <= pageCount; page++) {
      assert(renderBlocks.some(block => block.type === 'text' && block.text?.startsWith(`Page ${page}:`)), `Missing rendered page ${page}`);
    }
    const requestToolSets = restoredHistory
      .filter(event => event.type === 'request/header')
      .map(event => event.data?.header?.tools?.map(tool => tool.name).filter(Boolean) ?? []);
    assert(requestToolSets.length >= 2);
    const focusedNames = requestToolSets[0];
    const restoredNames = requestToolSets.at(-1) ?? [];
    for (const names of [focusedNames]) {
      assert(names.includes('bash'));
      assert(names.includes('present'));
      assert(names.includes('estate_valuation_property_search'));
      assert(researchTools.every(tool => names.includes(tool)));
      for (const forbidden of ['estate_brochure_context', 'email_search', 'calendar_events', 'todo_list']) {
        assert.equal(names.includes(forbidden), false);
      }
    }
    for (const restored of ['estate_brochure_context', 'email_search', 'calendar_events', 'todo_list']) {
      assert(restoredNames.includes(restored));
    }
    assert(researchTools.every(tool => !restoredNames.includes(tool)));
    for (const forbidden of ['estate_brochure_context', 'email_search', 'calendar_events', 'todo_list']) {
      assert.equal(calls.includes(forbidden), false);
    }
    const filesResponse = await fetch(`http://127.0.0.1:${fixturePort}/files`);
    assert.equal(filesResponse.ok, true);
    const files = /** @type {HostedFile[]} */ (await filesResponse.json());
    const presented = files.find(file => file.filename === 'valuation-qualification.docx');
    assert(presented);
    const artifactResponse = await fetch(`http://127.0.0.1:${fixturePort}/files/${presented.id}`);
    assert.equal(artifactResponse.ok, true);
    const artifact = Buffer.from(await artifactResponse.arrayBuffer());
    assert.equal(artifact.subarray(0, 2).toString('ascii'), 'PK');
    await writeFile(hostedOutputPath, artifact);
    result = {
      ok: true,
      sessionId: session.sessionId,
      calls,
      renderedPages: pageCount,
      research: { isolatedChild: true, collectedAfterReportPreparation: true },
      toolInventory: {
        focusedCount: focusedNames.length,
        restoredCount: restoredNames.length,
      },
      outputPath: hostedOutputPath,
      bytes: artifact.byteLength,
    };
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nHosted diagnostics:\n${diagnostics}`, { cause: error });
  } finally {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(8_000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  if (child.exitCode && child.exitCode !== 0) throw new Error(`Hosted runtime failed (${child.exitCode}): ${diagnostics}`);
  return result;
}

async function buildSpecimen() {
  const python = await pythonExecutable();
  await rm(dataRoot, { recursive: true, force: true });
  await rm(runtimeDataRoot, { recursive: true, force: true });
  await mkdir(inputRoot, { recursive: true });
  await mkdir(outputRoot, { recursive: true });

  const report = {
    assignment: {
      client_name: 'Example Retail Holdings Limited',
      addressee: 'The Directors',
      county: 'Kildare',
      purpose: 'Software qualification specimen for an internal valuation workflow',
      property_count: 1,
      letter_subject: 'Valuation of Example Foodstore, County Kildare',
    },
    property: {
      address: 'Example Foodstore, Market Road, Sampletown, County Kildare',
      county: 'Kildare',
      category: 'commercial',
      interest: 'Freehold investment interest subject to the fictional occupational lease described in this report',
    },
    dates: { inspection: '2026-11-10', valuation: '2026-11-10', report: '2026-11-19' },
    inspection: {
      type: 'physical',
      physical_inspection: true,
      limitations: 'The roof void, concealed services and below-ground construction were not inspected.',
    },
    covering_letter: {
      date: '2026-11-19',
      addressee: 'The Directors, Example Retail Holdings Limited',
      subject: 'Valuation of Example Foodstore, County Kildare',
      body: 'We refer to your instruction to provide a software qualification specimen of a valuation report.\n\nThe enclosed report records the fictional property information, synthetic evidence and deterministic analysis used solely to verify the report workflow.',
      closing: 'Yours faithfully',
      signatory: 'Qualification Valuer',
      signatory_title: 'Synthetic test signatory',
    },
    sections: {
      location: 'The fictional subject is described as occupying a prominent roadside site on Market Road in Sampletown. For this qualification specimen, it is treated as an established grocery-trading location with local services, road access and surface parking. No statement in this section is evidence about a real property.',
      description: 'A fictional purpose-built, single-storey grocery supermarket extending to approximately 1,950 square metres gross internal area, with a sales floor, stockroom, staff accommodation, service yard and 85 surface car spaces. These details are synthetic inputs created to exercise commercial report layout and must not be reused for a real instruction.',
      services: 'For test purposes, mains electricity, water and drainage are assumed to be connected. No service, plant item or supplier record was tested or reviewed.',
      tenure: 'The instructed fictional interest is the freehold investment subject to a fifteen-year full repairing and insuring lease from 1 January 2024. The synthetic net annual rent is €175,000 with five-yearly reviews. Good and marketable title and enforceable lease terms are expressly confirmed qualification assumptions.',
      planning: 'No planning search was carried out because this is a software qualification specimen. A real report must identify and verify the applicable planning authority, permitted grocery use, zoning, building-control evidence and any conditions affecting continued occupation.',
      condition: 'The property is assumed to be in average condition for its fictional age and use. No structural, environmental, mechanical, electrical or services survey is represented by this specimen.',
      methodology: 'The income-capitalisation method is used for the fictional freehold investment. The confirmed synthetic net annual rent of €175,000 is capitalised at an adopted equivalent yield of 7.00 per cent. The adopted yield is informed by the three synthetic investment transactions listed in the evidence schedule; it is not market evidence for any real property.',
      reconciliation: 'The deterministic income-capitalisation indication is €2,500,000. The confirmed synthetic conclusion adopts that amount solely to exercise commercial valuation wording, schedules and layout.',
    },
    evidence: [
      { id: 'investment-a', description: 'Synthetic completed grocery investment sale used to test evidence scheduling; equivalent yield 6.75 per cent.', status: 'supplied', transaction_status: 'completed_sale', source: { title: 'Qualification fixture investment A', date: '2026-09-12' } },
      { id: 'investment-b', description: 'Synthetic completed grocery investment sale used to test evidence scheduling; equivalent yield 7.10 per cent.', status: 'supplied', transaction_status: 'completed_sale', source: { title: 'Qualification fixture investment B', date: '2026-08-28' } },
      { id: 'investment-c', description: 'Synthetic completed grocery investment sale used to test evidence scheduling; equivalent yield 7.25 per cent.', status: 'supplied', transaction_status: 'completed_sale', source: { title: 'Qualification fixture investment C', date: '2026-07-19' } },
      { id: 'lease', description: 'Synthetic lease summary recording €175,000 net annual rent and fictional lease terms.', status: 'supplied', transaction_status: 'not_applicable', source: { title: 'Qualification fixture lease summary', date: '2026-11-10' } },
    ],
    calculations: [{
      id: 'income-method',
      method: 'income_capitalisation',
      inputs_confirmed: true,
      net_annual_rent: '175000',
      yield_percent: '7',
      evidence_refs: ['investment-a', 'investment-b', 'investment-c', 'lease'],
    }],
    assumptions: [
      { text: 'Good and marketable title can be shown.', confirmed: true },
      { text: 'The synthetic floor area of 1,950 square metres is adopted for qualification.', confirmed: true },
      { text: 'The fictional occupational lease is valid, enforceable and contains the terms summarised in this report.', confirmed: true },
    ],
    limitations: [
      'This document contains fictional property and evidence data and is suitable only for software qualification.',
      'No structural, environmental, planning, legal or services investigation was undertaken.',
      'The synthetic conclusion must not be relied upon as a professional valuation opinion.',
    ],
    standards: [{
      title: 'Qualification-only report contract',
      version: 'Synthetic fixture version 1',
      verified_date: '2026-11-19',
      url: 'https://example.test/qualification-contract',
    }],
    valuation: {
      basis: 'Market Value',
      amount: '2500000',
      currency: 'EUR',
      tax_treatment: 'Exclusive of VAT and transaction costs',
      confirmed: true,
      methodology_confirmed: true,
      material_assumptions_confirmed: true,
      confirmed_by: 'Qualification Valuer',
      confirmed_at: '2026-11-19',
    },
    professional_review: {
      review_confirmed: true,
      material_facts_confirmed: true,
      reliance_and_conflicts_confirmed: true,
      inspection_scope_confirmed: true,
      tax_and_costs_confirmed: true,
      signatory_qualified_confirmed: true,
      selected_method_ids: ['income-method'],
      confirmed_by: 'Qualification Reviewer',
      qualifications: 'Synthetic software qualification reviewer',
      confirmed_at: '2026-11-19',
    },
  };

  const init = await runPython(python, [staging, 'init', stageRoot, '--report-id', 'qualification-specimen-1']);
  assert.deepEqual(init.missingCoreSections, ['assignment', 'dates', 'inspection', 'property', 'sections']);
  for (const [section, value] of Object.entries(report)) {
    const input = await writeJson(section, value);
    await runPython(python, [staging, 'put', stageRoot, section, input]);
  }
  const status = await runPython(python, [staging, 'status', stageRoot]);
  assert.equal(status.readyForDraft, true);
  assert.deepEqual(status.missingCoreSections, []);

  const calculationInput = await writeJson('calculation-input', { currency: 'EUR', operations: report.calculations });
  const calculationOutput = resolve(dataRoot, 'calculation-results.json');
  await runPython(python, [calculations, calculationInput, '--output', calculationOutput]);
  const built = await runPython(python, [staging, 'build', stageRoot, outputPath, '--calculations', calculationOutput]);
  assert.equal(built.ok, true);
  assert.equal(built.status, 'final');
  assert.deepEqual(built.issues, []);
  assert.equal(await exists(outputPath), true);

  const text = await runFile(python, ['-c', [
    'from zipfile import ZipFile',
    'from lxml import etree as E',
    `path=${JSON.stringify(outputPath)}`,
    "with ZipFile(path) as archive:",
    " root=E.fromstring(archive.read('word/document.xml'))",
    " print(' '.join(root.xpath('.//*[local-name()=\"t\"]/text()')))",
  ].join('\n')], { encoding: 'utf8' });
  for (const expected of ['Property Valuation Report', 'Example Foodstore', '€2,500,000.00', 'Evidence', 'Valuation Analysis']) {
    assert.match(text.stdout, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
  }
  assert.doesNotMatch(text.stdout, /CRM property ID|CRM revision/iu);
  return { python, report, outputPath, stageRoot, built };
}

const report = await buildSpecimen();
const hosted = await qualifyHostedSkill(report.python, report.report);
console.log(JSON.stringify({
  ok: true,
  standalone: { outputPath: report.outputPath, stageRoot: report.stageRoot, built: report.built },
  hosted,
}, null, 2));
