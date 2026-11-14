// Navigation glyphs adapted from Lucide (ISC): /office-assets/lucide-license.txt
interface EstateClientContext {
  effect(effect: () => void | (() => void)): void;
  slots: { inject(name: string, effect: () => (() => void)): void; register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void };
}
(window as unknown as { __ModuleLoader__: { load(module: unknown): void } }).__ModuleLoader__.load({
  id: '@dsh-office/estate-agents',
  factory(require: (id: string) => unknown) {
    const { createElement: h } = require('react') as { createElement(type: string, props: unknown, ...children: unknown[]): unknown };
    return { inject: ['slots'], apply(ctx: EstateClientContext) {
      ctx.effect(() => {
        let disposed = false; const cleanups: (() => void)[] = [];
        void fetch('/office-context').then(response => response.json()).then((context: unknown) => {
          if (disposed || !context || typeof context !== 'object' || !('estateAgents' in context)) return;
          const estateAgents = context.estateAgents;
          if (!estateAgents || typeof estateAgents !== 'object' || !('enabled' in estateAgents) || estateAgents.enabled !== true) return;
          const Icon = ({ size = 20 }: Record<string, unknown>) => h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', focusable: 'false', style: { flexShrink: 0 }, 'aria-hidden': true }, h('path', { d: 'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8 M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }));
          cleanups.push(ctx.slots.register({ name: 'sidebar.panellist', id: 'estate-properties', order: -85, label: () => 'Properties' }, Icon));
        }).catch(() => {});
        return () => { disposed = true; for (const cleanup of cleanups) cleanup(); };
      });
    } };
  },
});
