import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const python = process.env.DSH_PRIMARY_RUNTIME
  ? join(process.env.DSH_PRIMARY_RUNTIME, 'dependencies/python/bin/python3')
  : 'python3';
const calculations = resolve('packages/estate-agents/skills/property-valuation/scripts/valuation_calculations.py');
const builder = resolve('packages/estate-agents/skills/property-valuation/scripts/build_valuation_report.py');
const staging = resolve('packages/estate-agents/skills/property-valuation/scripts/stage_valuation_report.py');
const stagedExample = resolve(
  'packages/estate-agents/skills/property-valuation/references/report-sections.example.json',
);
const temporary: string[] = [];

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'valuation-report-test-'));
  temporary.push(path);
  return path;
}

function json(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function execute(file: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error); else resolvePromise(stdout);
    });
  });
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (existsSync(path)) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function baseReport(): any {
  return {
    assignment: { client_name: 'Example Client Limited', addressee: 'Property Director', county: 'Dublin',
      purpose: 'To provide an opinion of market value for internal review', property_count: 1,
      letter_subject: 'Valuation of a property in Dublin' },
    property: { address: '1 Example Square, Dublin', county: 'Dublin', category: 'commercial', interest: 'Freehold' },
    inspection: { type: 'physical', physical_inspection: true, limitations: 'Roof void not accessed.' },
    dates: { inspection: '2026-10-01', valuation: '2026-10-01', report: '2026-10-03' },
    sections: { location: 'The property is in an established mixed-use district.',
      description: 'A two-storey commercial property with independently measured accommodation.',
      tenure: 'The instructed interest is freehold.', planning: 'Planning evidence is listed in the evidence schedule.' },
    evidence: [{ id: 'measurement-1', description: 'Measured floor area schedule', status: 'supplied', transaction_status: 'not_applicable',
      source: { title: 'Measurement schedule', date: '2026-09-28' } },
    { id: 'sale-1', description: 'Comparable transaction', status: 'calculated', transaction_status: 'completed_sale',
      source: { title: 'Public register', date: '2026-09-20', url: 'https://example.test/evidence' } }],
    calculations: [{ id: 'income-check', method: 'income_capitalisation', inputs_confirmed: true,
      net_annual_rent: '62500', yield_percent: '5', evidence_refs: ['sale-1'] }],
    assumptions: [{ text: 'Good and marketable title can be shown.', confirmed: true }],
    limitations: ['No structural survey was undertaken.'],
    standards: [{ title: 'Applicable valuation standards', version: 'current at valuation date',
      verified_date: '2026-10-03', url: 'https://example.test/standards' }],
    valuation: { basis: 'Market Value', tax_treatment: 'Exclusive of VAT and transaction costs',
      amount: '1250000', currency: 'EUR', confirmed: true,
      methodology_confirmed: true, material_assumptions_confirmed: true,
      confirmed_by: 'Qualified Valuer', confirmed_at: '2026-10-03' },
    professional_review: { review_confirmed: true, material_facts_confirmed: true,
      reliance_and_conflicts_confirmed: true, inspection_scope_confirmed: true,
      tax_and_costs_confirmed: true, signatory_qualified_confirmed: true,
      selected_method_ids: ['income-check'], confirmed_by: 'Qualified Valuer',
      qualifications: 'Registered valuer', confirmed_at: '2026-10-03',
      confirmation_receipt: { receipt_id: '11111111-2222-4333-8444-555555555555',
        conversation_id: 'valuation-session', confirmed_at: '2026-10-03',
        payload_digest: 'a'.repeat(64) } },
  };
}

function documentText(path: string): string {
  return execFileSync(python, ['-c', [
    'from zipfile import ZipFile',
    'from lxml import etree as E',
    `p=${JSON.stringify(path)}`,
    "with ZipFile(p) as z:",
    " r=E.fromstring(z.read('word/document.xml'))",
    " print(' '.join(r.xpath('.//*[local-name()=\"t\"]/text()')))",
  ].join('\n')], { encoding: 'utf8' });
}

function coreProperties(path: string): string {
  return execFileSync(python, ['-c', `from zipfile import ZipFile; p=${JSON.stringify(path)}; print(ZipFile(p).read('docProps/core.xml').decode())`], { encoding: 'utf8' });
}

function explicitPageBreaks(path: string): number {
  return Number(execFileSync(python, ['-c', `from zipfile import ZipFile; p=${JSON.stringify(path)}; print(ZipFile(p).read('word/document.xml').count(b'w:type="page"'))`], { encoding: 'utf8' }));
}

afterEach(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
  temporary.length = 0;
});

describe('property valuation calculation helper', () => {
  it('calculates independently checkable methods with decimal arithmetic', () => {
    const dir = directory();
    const input = join(dir, 'calculations.json');
    json(input, { currency: 'EUR', operations: [
      { id: 'income', method: 'income_capitalisation', inputs_confirmed: true, net_annual_rent: '62500', yield_percent: '5' },
      { id: 'residual', method: 'residual', inputs_confirmed: true, gross_development_value: '3000000', costs: ['1250000', '250000'], developer_profit: '500000' },
      { id: 'area', method: 'area_conversion', inputs_confirmed: true, value: '100', from_unit: 'sqm', to_unit: 'sqft' },
    ] });
    const result = JSON.parse(execFileSync(python, [calculations, input], { encoding: 'utf8' }));
    expect(result.results[0].result.indicated_value).toBe('1250000.00');
    expect(result.results[1].result.indicated_residual_value).toBe('1000000.00');
    expect(result.results[2].result.value).toBe('1076.3910');
  });

  it('rejects unconfirmed inputs and mislabelled comparable evidence', () => {
    const dir = directory();
    const unconfirmed = join(dir, 'unconfirmed.json');
    json(unconfirmed, { operations: [{ id: 'income', method: 'income_capitalisation', inputs_confirmed: false,
      net_annual_rent: '1', yield_percent: '1' }] });
    expect(spawnSync(python, [calculations, unconfirmed], { encoding: 'utf8' }).status).toBe(2);
    const badEvidence = join(dir, 'bad-evidence.json');
    json(badEvidence, { operations: [{ id: 'comparison', method: 'comparable_analysis', inputs_confirmed: true,
      subject_area: '100', area_unit: 'sqm', comparables: [{ price: '100000', area: '100', evidence_status: 'sale' }] }] });
    const failed = spawnSync(python, [calculations, badEvidence], { encoding: 'utf8' });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain('evidence_status is invalid');
  });

  it('normalizes decimal overflow and extreme rounding as calculation errors', () => {
    const dir = directory();
    const dcf = join(dir, 'dcf-overflow.json');
    json(dcf, { operations: [{ id: 'dcf', method: 'discounted_cash_flow', inputs_confirmed: true,
      discount_rate_percent: '5', cash_flows: [{ period: 1000000, amount: '1000000' }] }] });
    const overflow = spawnSync(python, [calculations, dcf], { encoding: 'utf8' });
    expect(overflow.status).toBe(2);
    expect(overflow.stderr).toContain('supported');

    const large = join(dir, 'large-rounding.json');
    json(large, { operations: [{ id: 'residual', method: 'residual', inputs_confirmed: true,
      gross_development_value: `9${'0'.repeat(999)}`, costs: ['1'], developer_profit: '1' }] });
    const rounding = spawnSync(python, [calculations, large], { encoding: 'utf8' });
    expect(rounding.status).toBe(2);
    expect(rounding.stderr).toContain('residual exceeds the supported numeric range');
  });
});

describe('property valuation Word report builder', () => {
  it('renders a draft when the complete review has no confirmation receipt', () => {
    const dir = directory();
    const input = join(dir, 'report.json');
    const output = join(dir, 'report.docx');
    const payload = baseReport();
    delete payload.professional_review.confirmation_receipt;
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues.join(' ')).toContain('confirmation receipt');
    expect(documentText(output)).toContain('Draft Property Valuation Report');
  });

  it('creates a final report with evidence, workings and matching amount words', () => {
    const dir = directory();
    const input = join(dir, 'report.json');
    const output = join(dir, 'report.docx');
    const payload = baseReport();
    payload.covering_letter = { date: '2026-10-03', addressee: 'Property Director', subject: 'Valuation report',
      body: 'Please find enclosed our valuation report.\n\nThe report records the evidence and analysis used.',
      closing: 'Yours faithfully', signatory: 'Qualified Valuer', signatory_title: 'Registered Valuer' };
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('final');
    const content = documentText(output);
    expect(content).toContain('Property Valuation Report');
    expect(content).toContain('€1,250,000.00 (one million two hundred and fifty thousand euro)');
    expect(content).toContain('Completed Sale');
    expect(content).toContain('measurement-1');
    expect(content).toContain('Please find enclosed our valuation report.');
    expect(content).toMatch(/Covering Letter.*Property Valuation Report.*Instructions and Scope.*Valuation Conclusion.*Appendix 1 Valuation Evidence.*Appendix 2 Assumptions and Limitations/u);
    expect(content).toMatch(/Signature +_+ Qualified Valuer Registered valuer/u);
    expect(content).toContain('Net Annual Rent');
    expect(content).toContain('€62,500.00');
    expect(content).not.toContain('Draft status');
    const metadata = coreProperties(output);
    expect(metadata).toContain('DSH Property Valuation');
    expect(metadata).not.toContain('Leanne Loughman');
    expect(metadata).not.toContain('Steven Nally');
  });

  it('makes an incomplete or contradictory instruction visibly draft', () => {
    const dir = directory();
    const input = join(dir, 'draft.json');
    const output = join(dir, 'draft.docx');
    const payload = baseReport();
    payload.assignment.county = 'Kildare';
    payload.assignment.letter_subject = 'Valuation of multiple units';
    payload.inspection = { type: 'desktop', physical_inspection: true };
    payload.valuation.confirmed = false;
    payload.assumptions[0].confirmed = false;
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('county'), expect.stringContaining('plural'), expect.stringContaining('desktop'),
      expect.stringContaining('qualified valuer'), expect.stringContaining('assumption'),
    ]));
    const content = documentText(output);
    expect(content).toContain('Draft Property Valuation Report');
    expect(content).toContain('must not be signed or relied upon');
  });

  it('renders desktop instructions without an inspection date and labels other dates separately', () => {
    const dir = directory();
    const input = join(dir, 'desktop.json');
    const output = join(dir, 'desktop.docx');
    const payload = baseReport();
    payload.inspection = { type: 'desktop', physical_inspection: false };
    payload.dates.inspection = '';
    payload.dates.instruction = '2026-09-27';
    payload.dates.desktop_review = '2026-10-02';
    payload.valuation.confirmed = false;
    json(input, payload);

    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).not.toContain('Confirm inspection date.');
    expect(documentText(output)).toContain(
      'Inspection date No inspection carried out Instruction date 2026-09-27 Desktop review date 2026-10-02 Valuation date 2026-10-01',
    );
  });

  it('flags a populated inspection date for a desktop instruction and omits it from the draft', () => {
    const dir = directory();
    const input = join(dir, 'desktop-date.json');
    const output = join(dir, 'desktop-date.docx');
    const payload = baseReport();
    payload.inspection = { type: 'desktop', physical_inspection: false };
    payload.dates.inspection = '2026-09-29';
    json(input, payload);

    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toContain(
      'Leave the inspection date blank for a desktop instruction. Record the instruction or desktop review date separately.',
    );
    const content = documentText(output);
    expect(content).toContain('Inspection date No inspection carried out');
    expect(content).not.toContain('2026-09-29');
  });

  it.each(['physical', 'external'])('requires an inspection date for a %s instruction', (type) => {
    const dir = directory();
    const input = join(dir, 'missing-inspection-date.json');
    const output = join(dir, 'missing-inspection-date.docx');
    const payload = baseReport();
    payload.inspection = { type };
    delete payload.dates.inspection;
    json(input, payload);

    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toContain('Confirm inspection date.');
    expect(documentText(output)).toContain('Inspection date Not confirmed');
  });

  it.each([
    ['status', 'completed_sale'],
    ['status', []],
    ['transaction_status', 'observed'],
    ['transaction_status', {}],
  ])('rejects an invalid evidence %s value before writing the report', (field, value) => {
    const dir = directory();
    const input = join(dir, 'invalid-evidence.json');
    const output = join(dir, 'invalid-evidence.docx');
    const payload = baseReport();
    payload.evidence[0][field] = value;
    json(input, payload);

    const result = spawnSync(python, [builder, input, output], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({
      ok: false,
      error: expect.stringContaining(`evidence[0].${field} must be`),
    });
    expect(existsSync(output)).toBe(false);
  });

  it('rejects malformed source URLs and non-Word output paths', () => {
    const dir = directory();
    const input = join(dir, 'bad.json');
    const payload = baseReport();
    payload.evidence[0].source.url = 'file:///private/source';
    json(input, payload);
    const badSource = spawnSync(python, [builder, input, join(dir, 'bad.docx')], { encoding: 'utf8' });
    expect(badSource.status).toBe(2);
    expect(badSource.stderr).toContain('must be HTTP or HTTPS');
    expect(spawnSync(python, [builder, input, join(dir, 'bad.pdf')], { encoding: 'utf8' }).status).toBe(2);
  });

  it('keeps a report draft until assignment and evidence provenance are complete', () => {
    const dir = directory();
    const input = join(dir, 'missing-provenance.json');
    const output = join(dir, 'missing-provenance.docx');
    const payload = baseReport();
    payload.assignment.county = '';
    payload.evidence[0].source = {};
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toEqual(expect.arrayContaining([
      'Confirm assignment county.',
      'Record the source title for evidence item 1.',
      'Record the source date for evidence item 1.',
    ]));
  });

  it('keeps a report draft when its calculation and conclusion currencies differ', () => {
    const dir = directory();
    const calculationInput = join(dir, 'calculation-input.json');
    const calculationOutput = join(dir, 'calculation-output.json');
    json(calculationInput, { currency: 'EUR', operations: [{ id: 'income-check', method: 'income_capitalisation',
      inputs_confirmed: true, net_annual_rent: '62500', yield_percent: '5', evidence_refs: ['sale-1'] }] });
    execFileSync(python, [calculations, calculationInput, '--output', calculationOutput]);
    const reportInput = join(dir, 'currency-mismatch.json');
    const reportOutput = join(dir, 'currency-mismatch.docx');
    const payload = baseReport();
    payload.valuation.currency = 'GBP';
    json(reportInput, payload);
    const result = JSON.parse(execFileSync(python, [builder, reportInput, reportOutput, '--calculations', calculationOutput],
      { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toContain('The calculation schedule currency does not match the valuation conclusion currency.');
  });

  it('returns a structured input error for text that cannot be written to Word XML', () => {
    const dir = directory();
    const input = join(dir, 'invalid-xml-text.json');
    const output = join(dir, 'invalid-xml-text.docx');
    const payload = baseReport();
    payload.sections.location = 'Invalid vertical tab\u000btext';
    json(input, payload);
    const result = spawnSync(python, [builder, input, output], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ ok: false });
    expect(result.stderr).toContain('cannot be written to Word');
    expect(result.stderr).not.toContain('Traceback');
  });

  it('rejects impossible calendar dates and non-ISO confirmation dates', () => {
    const dir = directory();
    const input = join(dir, 'bad-date.json');
    const payload = baseReport();
    payload.dates.inspection = '2026-02-31';
    json(input, payload);
    const badCalendarDate = spawnSync(python, [builder, input, join(dir, 'bad-date.docx')], { encoding: 'utf8' });
    expect(badCalendarDate.status).toBe(2);
    expect(badCalendarDate.stderr).toContain('valid calendar date');

    payload.dates.inspection = '2026-02-28';
    payload.valuation.confirmed_at = '20261003';
    json(input, payload);
    const badConfirmationDate = spawnSync(python, [builder, input, join(dir, 'bad-confirmation.docx')], { encoding: 'utf8' });
    expect(badConfirmationDate.status).toBe(2);
    expect(badConfirmationDate.stderr).toContain('must use YYYY-MM-DD');
  });

  it('keeps a report draft until methodology and material assumptions are professionally confirmed', () => {
    const dir = directory();
    const input = join(dir, 'unconfirmed-method.json');
    const output = join(dir, 'unconfirmed-method.docx');
    const payload = baseReport();
    payload.valuation.methodology_confirmed = false;
    payload.valuation.material_assumptions_confirmed = false;
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('draft');
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('methodology'), expect.stringContaining('material assumptions'),
    ]));
  });

  it('rejects a supplied calculation result that does not match its confirmed inputs', () => {
    const dir = directory();
    const calculationInput = join(dir, 'calculation-input.json');
    const calculationOutput = join(dir, 'calculation-output.json');
    json(calculationInput, { currency: 'EUR', operations: [{ id: 'income', method: 'income_capitalisation',
      inputs_confirmed: true, net_annual_rent: '62500', yield_percent: '5', evidence_refs: ['sale-1'] }] });
    execFileSync(python, [calculations, calculationInput, '--output', calculationOutput]);
    const supplied = JSON.parse(execFileSync(python, ['-c', `import json; print(json.dumps(json.load(open(${JSON.stringify(calculationOutput)}))))`],
      { encoding: 'utf8' }));
    supplied.results[0].result.indicated_value = '9999999.99';
    json(calculationOutput, supplied);
    const reportInput = join(dir, 'report.json');
    json(reportInput, baseReport());
    const failed = spawnSync(python, [builder, reportInput, join(dir, 'report.docx'), '--calculations', calculationOutput],
      { encoding: 'utf8' });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain('do not match recomputed results');
  });

  it('keeps the displayed amount and amount in words aligned after cent rounding', () => {
    const dir = directory();
    const input = join(dir, 'rounding.json');
    const output = join(dir, 'rounding.docx');
    const payload = baseReport();
    payload.valuation.amount = '1250000.995';
    json(input, payload);
    execFileSync(python, [builder, input, output]);
    expect(documentText(output)).toContain('€1,250,001.00 (one million two hundred and fifty thousand and one euro)');
  });

  it('keeps photo captions with bounded images and adds no count-based page breaks', () => {
    const dir = directory();
    const input = join(dir, 'photos.json');
    const output = join(dir, 'photos.docx');
    const photo = join(dir, 'photo.png');
    execFileSync(python, ['-c', `from PIL import Image; Image.new('RGB',(1400,800),'white').save(${JSON.stringify(photo)})`]);
    const payload = baseReport();
    payload.photos = [1, 2, 3].map((number) => ({ path: photo, caption: `Synthetic property view ${number}`,
      alt_text: 'Synthetic property view', source: 'Client-supplied QA image', date: '2026-10-01',
      permission_confirmed: true, identity_confirmed: true, current_relevance_confirmed: true }));
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('final');
    expect(documentText(output)).toContain('Source: Client-supplied QA image | Date: 2026-10-01');
    expect(explicitPageBreaks(output)).toBe(0);
  });

  it('requires a reconciliation when the selected method indication differs from the conclusion', () => {
    const dir = directory();
    const input = join(dir, 'reconciliation.json');
    const draftOutput = join(dir, 'reconciliation-draft.docx');
    const finalOutput = join(dir, 'reconciliation-final.docx');
    const payload = baseReport();
    payload.valuation.amount = '1300000';
    json(input, payload);
    const draft = JSON.parse(execFileSync(python, [builder, input, draftOutput], { encoding: 'utf8' }));
    expect(draft.status).toBe('draft');
    expect(draft.issues).toContain('Reconcile the confirmed valuation amount to the selected method indication.');

    payload.sections.methodology = 'The income approach was selected as the primary method for this assignment.';
    payload.sections.reconciliation = 'The confirmed conclusion reflects a separately reviewed adjustment for lease terms not captured in the deterministic schedule.';
    json(input, payload);
    const final = JSON.parse(execFileSync(python, [builder, input, finalOutput], { encoding: 'utf8' }));
    expect(final.status).toBe('final');
    const content = documentText(finalOutput);
    expect(content).toContain('The income approach was selected as the primary method');
    expect(content).toContain('The confirmed conclusion reflects a separately reviewed adjustment');
  });

  it('humanises comparable statuses and percentage adjustment lists', () => {
    const dir = directory();
    const input = join(dir, 'comparable.json');
    const output = join(dir, 'comparable.docx');
    const payload = baseReport();
    payload.calculations = [{ id: 'comparison', method: 'comparable_analysis', inputs_confirmed: true,
      subject_area: '100', area_unit: 'sqm', selected_rate: '12500', evidence_refs: ['sale-1'],
      comparables: [{ id: 'sale-a', price: '1250000', area: '100', evidence_status: 'completed_sale',
        adjustments_percent: ['0'] }] }];
    payload.professional_review.selected_method_ids = ['comparison'];
    json(input, payload);
    const result = JSON.parse(execFileSync(python, [builder, input, output], { encoding: 'utf8' }));
    expect(result.status).toBe('final');
    const content = documentText(output);
    expect(content).toContain('Completed sale');
    expect(content).toContain('0%');
    expect(content).not.toContain("['0']%");
  });
});

describe('property valuation staged report generation', () => {
  function stage(dir: string, section: string, value: unknown): void {
    const input = join(dir, `${section}-input.json`);
    json(input, value);
    execFileSync(python, [staging, 'put', join(dir, 'staged'), section, input]);
  }

  it('keeps the single-section command initialisation and response contract', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const assignment = join(dir, 'assignment.json');
    json(assignment, baseReport().assignment);
    const beforeInit = spawnSync(python, [staging, 'put', work, 'assignment', assignment], { encoding: 'utf8' });
    expect(beforeInit.status).toBe(2);
    expect(beforeInit.stderr).toContain('work directory has not been initialised');

    execFileSync(python, [staging, 'init', work, '--report-id', 'put-contract-1']);
    const updated = JSON.parse(execFileSync(python, [
      staging, 'put', work, 'assignment', assignment,
    ], { encoding: 'utf8' }));
    expect(updated).toMatchObject({ ok: true, reportId: 'put-contract-1', updatedSection: 'assignment' });
    expect(updated).not.toHaveProperty('updatedSections');
  });

  it('checkpoints the complete example in one pass and builds a draft', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const checkpointed = JSON.parse(execFileSync(python, [
      staging, 'checkpoint', work, stagedExample, '--report-id', 'batch-example-1',
    ], { encoding: 'utf8' }));
    expect(checkpointed).toMatchObject({
      ok: true,
      reportId: 'batch-example-1',
      readyForDraft: true,
    });
    expect(checkpointed.updatedSections).toEqual(expect.arrayContaining([
      'assignment', 'property', 'dates', 'inspection', 'sections', 'private_metadata',
    ]));

    const output = join(dir, 'example.docx');
    const built = JSON.parse(execFileSync(python, [staging, 'build', work, output], { encoding: 'utf8' }));
    expect(built.status).toBe('draft');
    expect(documentText(output)).toContain('1 Example Road, Naas, Co. Kildare');
    expect(documentText(output)).not.toContain('opaque-report-id');
  });

  it('updates a partial batch without dropping previous checkpoints', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const initialInput = join(dir, 'initial.json');
    json(initialInput, { ...baseReport(), private_metadata: { crm: null, source: 'manual intake' } });
    execFileSync(python, [staging, 'checkpoint', work, initialInput, '--report-id', 'batch-resume-1']);

    const correction = join(dir, 'correction.json');
    json(correction, { property: { ...baseReport().property, address: '2 Corrected Square, Dublin' } });
    const corrected = JSON.parse(execFileSync(python, [
      staging, 'checkpoint', work, correction, '--report-id', 'batch-resume-1',
    ], { encoding: 'utf8' }));
    expect(corrected.updatedSections).toEqual(['property']);
    expect(corrected.sections).toEqual(expect.arrayContaining([
      'assignment', 'property', 'dates', 'inspection', 'sections', 'private_metadata',
    ]));

    const output = join(dir, 'corrected.docx');
    execFileSync(python, [staging, 'build', work, output]);
    expect(documentText(output)).toContain('2 Corrected Square, Dublin');
  });

  it('publishes none of a batch when any supplied section is invalid', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const initialInput = join(dir, 'initial.json');
    json(initialInput, baseReport());
    execFileSync(python, [staging, 'checkpoint', work, initialInput, '--report-id', 'batch-atomic-1']);
    const manifestPath = join(work, 'manifest.json');
    const before = readFileSync(manifestPath, 'utf8');

    const invalidInput = join(dir, 'invalid.json');
    json(invalidInput, {
      assignment: { ...baseReport().assignment, client_name: 'Should not publish' },
      property: [],
    });
    const failed = spawnSync(python, [
      staging, 'checkpoint', work, invalidInput, '--report-id', 'batch-atomic-1',
    ], { encoding: 'utf8' });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain('property must be a JSON object');
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
  });

  it('refuses a single put that would exceed the aggregate limit without changing the manifest', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const initialInput = join(dir, 'large-initial.json');
    const padding = 'x'.repeat(498_000);
    json(initialInput, {
      assignment: { padding },
      property: { padding },
      dates: { padding },
      inspection: { padding },
      sections: { padding },
      valuation: { padding },
      professional_review: { padding },
      covering_letter: padding,
      evidence: [padding],
      calculations: [padding],
    });
    execFileSync(python, [staging, 'checkpoint', work, initialInput, '--report-id', 'aggregate-limit-1']);
    const manifestPath = join(work, 'manifest.json');
    const before = readFileSync(manifestPath, 'utf8');
    const oversizedAggregateSection = join(dir, 'limitations.json');
    json(oversizedAggregateSection, ['y'.repeat(400_000)]);

    const failed = spawnSync(python, [
      staging, 'put', work, 'limitations', oversizedAggregateSection,
    ], { encoding: 'utf8' });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain('assembled report input exceeds 5 MiB');
    expect(readFileSync(manifestPath, 'utf8')).toBe(before);
    expect(JSON.parse(execFileSync(python, [staging, 'status', work], { encoding: 'utf8' })).sections)
      .not.toContain('limitations');
  });

  it('checkpoints short sections and builds a report without repeating intake', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const report = baseReport();
    const initial = JSON.parse(execFileSync(python, [staging, 'init', work, '--report-id', 'report-opaque-1'], { encoding: 'utf8' }));
    expect(initial).toMatchObject({ ok: true, readyForDraft: false, reportId: 'report-opaque-1' });
    expect(initial.missingCoreSections).toEqual(['assignment', 'dates', 'inspection', 'property', 'sections']);
    const premature = spawnSync(python, [staging, 'build', work, join(dir, 'premature.docx')], { encoding: 'utf8' });
    expect(premature.status).toBe(2);
    expect(premature.stderr).toContain('checkpoint the core report sections');

    for (const [section, value] of Object.entries(report)) stage(dir, section, value);
    const status = JSON.parse(execFileSync(python, [staging, 'status', work], { encoding: 'utf8' }));
    expect(status).toMatchObject({ ok: true, readyForDraft: true, missingCoreSections: [] });

    const output = join(dir, 'report.docx');
    const built = JSON.parse(execFileSync(python, [staging, 'build', work, output], { encoding: 'utf8' }));
    expect(built).toMatchObject({ ok: true, status: 'final', reportId: 'report-opaque-1' });
    expect(built.output).toBe(output);
    expect(documentText(output)).toContain('€1,250,000.00 (one million two hundred and fifty thousand euro)');

    const manifest = execFileSync(python, ['-c', `print(open(${JSON.stringify(join(work, 'manifest.json'))}).read())`], { encoding: 'utf8' });
    expect(manifest).toContain('report-opaque-1');
    expect(manifest).not.toContain('Example Client Limited');
    expect(manifest).not.toContain('1 Example Square');
  });

  it('serialises concurrent section updates and keeps private provenance out of the report', async () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const report = baseReport();
    execFileSync(python, [staging, 'init', work, '--report-id', 'concurrent-1']);
    for (const [section, value] of Object.entries(report)) {
      if (section !== 'assignment' && section !== 'property') stage(dir, section, value);
    }
    const assignment = join(dir, 'concurrent-assignment.json');
    const property = join(dir, 'concurrent-property.json');
    json(assignment, report.assignment);
    json(property, report.property);
    await Promise.all([
      execute(python, [staging, 'put', work, 'assignment', assignment]),
      execute(python, [staging, 'put', work, 'property', property]),
    ]);
    stage(dir, 'private_metadata', { crm: null, source: 'manual intake', marker: 'PRIVATE-MARKER-DO-NOT-RENDER' });
    const status = JSON.parse(execFileSync(python, [staging, 'status', work], { encoding: 'utf8' }));
    expect(status.sections).toEqual(expect.arrayContaining(['assignment', 'property', 'private_metadata']));
    const output = join(dir, 'concurrent.docx');
    execFileSync(python, [staging, 'build', work, output]);
    expect(documentText(output)).not.toContain('PRIVATE-MARKER-DO-NOT-RENDER');
  });

  it('preserves checkpoints and the last good DOCX when generation must be corrected and retried', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const output = join(dir, 'report.docx');
    const report = baseReport();
    execFileSync(python, [staging, 'init', work, '--report-id', 'retry-1']);
    for (const [section, value] of Object.entries(report)) stage(dir, section, value);
    execFileSync(python, [staging, 'build', work, output]);
    const goodText = documentText(output);

    stage(dir, 'evidence', [{ ...report.evidence[0], status: 'invented-status' }]);
    const failed = spawnSync(python, [staging, 'build', work, output], { encoding: 'utf8' });
    expect(failed.status).toBe(2);
    expect(JSON.parse(failed.stderr)).toMatchObject({ ok: false });
    expect(documentText(output)).toBe(goodText);
    expect(JSON.parse(execFileSync(python, [staging, 'status', work], { encoding: 'utf8' })).sections).toContain('assignment');

    stage(dir, 'evidence', report.evidence);
    const retried = JSON.parse(execFileSync(python, [staging, 'build', work, output], { encoding: 'utf8' }));
    expect(retried.status).toBe('final');
  });

  it('does not let a slow stale build replace a report generated from newer checkpoints', async () => {
    const dir = directory();
    const work = join(dir, 'staged');
    const output = join(dir, 'report.docx');
    const report = baseReport();
    execFileSync(python, [staging, 'init', work, '--report-id', 'stale-build-1']);
    for (const [section, value] of Object.entries(report)) stage(dir, section, value);
    execFileSync(python, [staging, 'build', work, output]);
    const goodText = documentText(output);
    const ready = join(dir, 'build-ready');
    const resume = join(dir, 'build-resume');
    const harness = [
      'import importlib.util, json, pathlib, sys, time',
      `script=pathlib.Path(${JSON.stringify(staging)})`,
      "sys.path.insert(0, str(script.parent))",
      "spec=importlib.util.spec_from_file_location('stage_valuation_report_test', script)",
      'stage=importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(stage)',
      'real_build=stage.build',
      'def paused_build(payload, output, external):',
      ` pathlib.Path(${JSON.stringify(ready)}).write_text('ready')`,
      ` while not pathlib.Path(${JSON.stringify(resume)}).exists(): time.sleep(0.01)`,
      ' return real_build(payload, output, external)',
      'stage.build=paused_build',
      'try:',
      ` result=stage.build_report(pathlib.Path(${JSON.stringify(work)}), pathlib.Path(${JSON.stringify(output)}), None)`,
      ' print(json.dumps(result))',
      'except Exception as error:',
      " print(json.dumps({'ok':False,'error':str(error)}), file=sys.stderr)",
      ' raise SystemExit(2)',
    ].join('\n');
    const child = spawn(python, ['-c', harness], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const completed = new Promise<number | null>(resolvePromise => {
      child.once('close', resolvePromise);
    });
    try {
      await waitForFile(ready);
      stage(dir, 'property', { ...report.property, address: '2 Newer Square, Dublin' });
      writeFileSync(resume, 'resume');
      expect(await completed).toBe(2);
    } finally {
      if (child.exitCode === null) child.kill();
    }
    expect(stderr).toContain('staged report changed while the document was being generated');
    expect(documentText(output)).toBe(goodText);
    const retried = JSON.parse(execFileSync(python, [staging, 'build', work, output], { encoding: 'utf8' }));
    expect(retried.status).toBe('final');
    expect(documentText(output)).toContain('2 Newer Square, Dublin');
  });

  it('rejects malformed section shapes, unsafe text and out-of-band checkpoint edits', () => {
    const dir = directory();
    const work = join(dir, 'staged');
    execFileSync(python, [staging, 'init', work, '--report-id', 'integrity-1']);

    const badShape = join(dir, 'bad-shape.json');
    json(badShape, []);
    expect(spawnSync(python, [staging, 'put', work, 'assignment', badShape], { encoding: 'utf8' }).status).toBe(2);
    const badText = join(dir, 'bad-text.json');
    json(badText, { location: 'bad\u000btext' });
    const invalidXml = spawnSync(python, [staging, 'put', work, 'sections', badText], { encoding: 'utf8' });
    expect(invalidXml.status).toBe(2);
    expect(invalidXml.stderr).toContain('cannot be written to Word');

    stage(dir, 'assignment', baseReport().assignment);
    const manifest = JSON.parse(execFileSync(python, ['-c', `import json; print(json.dumps(json.load(open(${JSON.stringify(join(work, 'manifest.json'))}))))`], { encoding: 'utf8' }));
    const assignmentCheckpoint = join(work, 'sections', `assignment-${manifest.sections.assignment.sha256}.json`);
    writeFileSync(assignmentCheckpoint, '{"changed":true}\n');
    const tampered = spawnSync(python, [staging, 'status', work], { encoding: 'utf8' });
    expect(tampered.status).toBe(2);
    expect(tampered.stderr).toContain('changed outside the staging helper');
  });
});
