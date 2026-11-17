import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const python = process.env.DSH_PRIMARY_RUNTIME
  ? join(process.env.DSH_PRIMARY_RUNTIME, 'dependencies/python/bin/python3')
  : 'python3';
const calculations = resolve('packages/estate-agents/skills/property-valuation/scripts/valuation_calculations.py');
const builder = resolve('packages/estate-agents/skills/property-valuation/scripts/build_valuation_report.py');
const temporary: string[] = [];

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'valuation-report-test-'));
  temporary.push(path);
  return path;
}

function json(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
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
      qualifications: 'Registered valuer', confirmed_at: '2026-10-03' },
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
});

describe('property valuation Word report builder', () => {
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
