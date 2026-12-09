import { describe, expect, it } from 'vitest';
import { collectUnusedExports, exportedNames, ratchetHolds } from '../scripts/check-unused-exports.mjs';

describe('unused-export ratchet', () => {
  it('extracts declared and re-exported names', () => {
    expect(exportedNames(`
      export const alpha = 1;
      export async function beta() { return 1; }
      export class Gamma {}
      export interface Delta { x: number }
      export type Epsilon = string;
      export { zeta, eta as theta, type Iota } from './elsewhere.js';
      const local = 1;
    `)).toEqual(['alpha', 'beta', 'Gamma', 'Delta', 'Epsilon', 'zeta', 'theta', 'Iota']);
  });

  it('counts an export unused only when no other file references it', () => {
    const files = new Map([
      ['a.ts', 'export const used = 1;\nexport const dead = 2;\nconst local = used + dead;'],
      ['b.ts', 'import { used } from "./a.js";\nconsole.log(used);'],
      ['c.test.ts', 'import { dead } from "./a.js";'], // referenced only by excluded path below
    ]);
    const unused = collectUnusedExports(files, ['a.ts']);
    expect(unused.get('a.ts')).toEqual([]);
    const withoutTest = collectUnusedExports(new Map([...files].filter(([path]) => path !== 'c.test.ts')), ['a.ts']);
    expect(withoutTest.get('a.ts')).toEqual(['dead']);
  });

  it('does not count same-file usage as consumption', () => {
    const files = new Map([['a.ts', 'export const onlyLocal = 1;\nconsole.log(onlyLocal);']]);
    expect(collectUnusedExports(files, ['a.ts']).get('a.ts')).toEqual(['onlyLocal']);
  });

  it('holds at or below the baseline and trips above it', () => {
    expect(ratchetHolds(337, 337)).toBe(true);
    expect(ratchetHolds(336, 337)).toBe(true);
    expect(ratchetHolds(338, 337)).toBe(false);
  });
});
