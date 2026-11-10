import { readFile, writeFile } from 'node:fs/promises';

// Harness has no profile setting for its mobile drawer. Show the native rail
// when the drawer is closed and reserve its grid track when the drawer opens.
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
        'const drawer = drawerBreakpoint && (darwin || !sidebarCollapsed);',
        'const drawerOpen = drawer && !sidebarCollapsed;',
      ].join('\n\t\t\t'),
    ],
    [
      'const darwin = document.documentElement.dataset.platform === "darwin";\n\t\t\tconst collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;',
      'const collapsedWidth = darwin || windowsTitlebar ? 0 : 56;',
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
