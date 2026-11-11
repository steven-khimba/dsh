import { readFile, writeFile } from 'node:fs/promises';

// Keep the desktop rail, but use the native overlay drawer on narrow screens so
// the account panel retains the full viewport width.
export async function patchClientLayout() {
  const path = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-layout/client'));
  const original = await readFile(path, 'utf8');
  let bundle = original;
  const edits = [
    [
      'const drawer = viewport < 768 && !windowsTitlebar;',
      'const drawerBreakpoint = viewport < 768 && !windowsTitlebar;',
    ],
    [
      'const drawerOpen = drawer && !sidebarCollapsed;',
      [
        'const darwin = document.documentElement.dataset.platform === "darwin";',
        'const drawer = drawerBreakpoint;',
        'const drawerOpen = drawer && !sidebarCollapsed;',
      ].join('\n\t\t\t'),
    ],
    [
      'const darwin = document.documentElement.dataset.platform === "darwin";\n\t\t\tconst collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;',
      'const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;',
    ],
  ];
  for (const [before, after] of edits) {
    if (bundle.includes(after)) continue;
    if (bundle.indexOf(before) < 0 || bundle.indexOf(before) !== bundle.lastIndexOf(before)) {
      throw new Error('Harness client layout changed. Review the persistent navigation rail patch.');
    }
    bundle = bundle.replace(before, after);
  }
  if (bundle !== original) await writeFile(path, bundle);
}
