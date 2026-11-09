interface EstateClientContext {
  effect(effect: () => void | (() => void)): void;
  slots: { inject(name: string, effect: () => (() => void)): void; register(options: Record<string, unknown>, component: () => unknown): () => void };
}
(window as unknown as { __ModuleLoader__: { load(module: unknown): void } }).__ModuleLoader__.load({
  id: '@dsh-office/estate-agents',
  factory(require: (id: string) => unknown) {
    const { createElement: h, useEffect } = require('react') as { createElement(type: string, props: unknown, ...children: unknown[]): unknown; useEffect(effect: () => void, dependencies: readonly unknown[]): void };
    return { inject: ['slots'], apply(ctx: EstateClientContext) {
      ctx.effect(() => {
        let disposed = false; const cleanups: (() => void)[] = [];
        void fetch('/office-context').then(response => response.json()).then(context => {
          if (disposed || !context.estateAgents?.enabled) return;
          const target = new URL(context.accountURL); target.hash = 'properties';
          const Icon = () => h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true }, h('path', { d: 'M3 10 12 3l9 7M5 9v12h14V9M9 21v-8h6v8' }));
          const Panel = () => { useEffect(() => { window.location.assign(target.href); }, []); return h('div', { className: 'dsh-office-panel-message' }, h('a', { href: target.href }, 'Open agency properties')); };
          cleanups.push(ctx.slots.register({ name: 'sidebar.panellist', id: 'estate-properties', order: -85, label: () => 'Properties' }, Icon));
          cleanups.push(ctx.slots.register({ name: 'main', key: 'estate-properties' }, Panel));
        }).catch(() => {});
        return () => { disposed = true; for (const cleanup of cleanups) cleanup(); };
      });
    } };
  },
});
