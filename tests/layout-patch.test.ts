import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

describe('native workspace mobile navigation', () => {
  it('uses an overlay drawer on phones without changing the desktop rail', async () => {
    const patch = "import {patchClientLayout} from './runtime/patch-client-layout.mjs'; await patchClientLayout(); await patchClientLayout();";
    execFileSync(process.execPath, ['--input-type=module', '--eval', patch], { cwd: process.cwd() });
    const path = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-layout/client');
    const bundle = await readFile(path, 'utf8');
    expect(bundle).toContain('const drawerBreakpoint = viewport < 768 && !windowsTitlebar;');
    expect(bundle).toContain('const drawer = drawerBreakpoint;');
    expect(bundle).toContain('const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;');
    expect(bundle).not.toContain('const drawer = drawerBreakpoint && (darwin || !sidebarCollapsed);');
  });
});
