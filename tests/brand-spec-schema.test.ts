import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import brandSpecSchema from '../runtime/estate/brand-spec.schema.json' with { type: 'json' };

const ajv = new Ajv2020({ allErrors: true });
ajv.addSchema(brandSpecSchema);

const schemaId = brandSpecSchema.$id;
const validateLayout = ajv.compile({ $ref: `${schemaId}#/$defs/layout` });
const validateBrochureLayout = ajv.compile({ $ref: `${schemaId}#/$defs/brochureLayout` });
const standard = { width: 420, height: 297, unit: 'mm', orientation: 'landscape', heroRatio: 0.5 };
const editorial = { width: 210, height: 297, unit: 'mm', orientation: 'portrait', heroRatio: 0.5, template: 'editorial-a4' };

describe('estate brand layout schema', () => {
  it('keeps standard and brochure layouts on the same bounds and required fields', () => {
    expect(validateLayout(standard)).toBe(true);
    expect(validateBrochureLayout(standard)).toBe(true);

    for (const invalid of [
      { ...standard, width: 0 },
      { ...standard, height: 10001 },
      { ...standard, unit: 'cm' },
      { ...standard, orientation: 'diagonal' },
      { ...standard, heroRatio: 0.81 },
      { width: 420, height: 297, unit: 'mm', orientation: 'landscape' },
    ]) {
      expect(validateLayout(invalid)).toBe(false);
      expect(validateBrochureLayout(invalid)).toBe(false);
    }
  });

  it('keeps both variants strict while allowing the brochure-only template field', () => {
    expect(validateLayout({ ...standard, unexpected: true })).toBe(false);
    expect(validateBrochureLayout({ ...standard, unexpected: true })).toBe(false);
    expect(validateLayout(editorial)).toBe(false);
    expect(validateBrochureLayout(editorial)).toBe(true);
    expect(validateBrochureLayout({ ...standard, template: 'standard' })).toBe(false);
  });

  it('requires exact A4 portrait dimensions when the editorial template is selected', () => {
    for (const invalid of [
      { ...editorial, width: 211 },
      { ...editorial, height: 296 },
      { ...editorial, unit: 'px' },
      { ...editorial, orientation: 'landscape' },
    ]) expect(validateBrochureLayout(invalid)).toBe(false);
  });
});
