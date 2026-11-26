import { describe, expect, it } from 'vitest';
import { normaliseEircodeInput } from '../apps/gateway/src/eircode-format.js';

describe('Eircode input format', () => {
  it.each([
    ['W91 YO4D', 'W91Y04D'],
    ['W91 YO40', 'W91Y040'],
    ['w91-y04d', 'W91Y04D'],
    ['D6W X9VX', 'D6WX9VX'],
  ])('normalises %s to %s', (input, expected) => {
    expect(normaliseEircodeInput(input)).toBe(expected);
  });

  it.each(['W910Y04D', 'W91Y04', 'W91 ZZZ9', 'D6X X9VX', '../W91 Y04D', '-W91Y04D'])('rejects %s', input => {
    expect(normaliseEircodeInput(input)).toBeUndefined();
  });
});
