import { describe, expect, it } from 'vitest';
import { applyDeliverableUx } from '../packages/hosted-office/src/client/deliverable-ux.js';

describe('hosted deliverable presentation', () => {
  it('keeps the native registration lifecycle and all actions while adapting hosted-only guidance', () => {
    const dictionaries = { en: { 'presented.unavailable': 'Desktop unavailable', preview: 'Preview', download: 'Download' }, fr: { preview: 'Aperçu' } };
    let received: unknown;
    let disposed = false;
    const locale = { register(this: unknown, namespace: string, value: unknown) {
      expect(this).toBe(locale);
      expect(namespace).toBe('deliverables');
      received = value;
      return () => { disposed = true; };
    } };
    const context = { locale, effect(this: unknown, fn: () => () => void) { expect(this).toBe(context); fn()(); } };
    applyDeliverableUx(context, { apply(value) {
      const ctx = value as typeof context;
      ctx.effect(() => ctx.locale.register('deliverables', dictionaries));
    } });
    expect(disposed).toBe(true);
    expect(received).toMatchObject({ en: { preview: 'Preview', download: 'Download' }, fr: dictionaries.fr });
    expect((received as typeof dictionaries).en['presented.unavailable']).not.toBe(dictionaries.en['presented.unavailable']);
    expect(dictionaries.en['presented.unavailable']).toBe('Desktop unavailable');
  });
});
