import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The container preparation script is a native JavaScript module.
import { patchClientLayout } from '../runtime/patch-client-layout.mjs';

describe('native workspace mobile navigation', () => {
  it('uses an overlay drawer on phones without changing the desktop rail', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-layout-patch-'));
    const path = join(directory, 'client.js');
    await writeFile(path, `function useLayout(viewport, foldedLandscape, layoutInfo) {
\t\t\tconst narrow = viewport < 680;
\t\t\tconst windowsTitlebar = document.documentElement.hasAttribute("data-windows-titlebar");
\t\t\tconst drawer = viewport < 768 && !windowsTitlebar;
\t\t\tconst centeredSidebar = foldedLandscape && viewport >= 768;
\t\t\tconst sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0;
\t\t\tconst drawerOpen = drawer && !sidebarCollapsed;
\t\t\tconst sidebarPreference = sidebarCollapsed ? 0 : layoutInfo.sidebar === 0 ? 280 : layoutInfo.sidebar;
\t\t\tconst darwin = document.documentElement.dataset.platform === "darwin";
\t\t\tconst collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;
\t\t\treturn { drawer, drawerOpen, sidebarPreference, collapsedWidth, centeredSidebar };
    }
    function CenterColumn(props) {
\t\t\treturn jsx("div", {
\t\t\t\tclassName: AppFrame_module_css_default.centerCol,
\t\t\t\tinert: props.inert ? "" : void 0,
\t\t\t\tchildren: props.children
\t\t\t});
    }
    function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);return(0,react_jsx_runtime.jsx)(\`div\`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:renderSlot(\`main\`,{},{entryKey:panelId??\`conversation\`})})}
`);
    try {
      await patchClientLayout(path);
      await patchClientLayout(path);
      execFileSync(process.execPath, ['--check', path], { cwd: process.cwd() });
      const bundle = await readFile(path, 'utf8');
      expect(bundle).toContain('const drawerBreakpoint = viewport < 768 && !windowsTitlebar;');
      expect(bundle).toContain('const drawer = drawerBreakpoint;');
      expect(bundle).toContain('const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;');
      expect(bundle.match(/const darwin = document\.documentElement\.dataset\.platform === "darwin";/gu)).toHaveLength(1);
      expect(bundle).not.toContain('const drawer = drawerBreakpoint && (darwin || !sidebarCollapsed);');
      expect(bundle).toContain('"data-center-col": true');
      expect(bundle).toContain('const DSH_RETAINED_MAIN_PANELS=new Set');
      expect(bundle).toContain('`office-today`,`office-todo`,`estate-properties`,`estate-people`,`office-calendar`,`office-settings`,`office-agency-brand`,`office-website`,`dsh-email.workbench`,`schedules`');
      expect(bundle).toContain('DSH_WARM_MAIN_PANELS=new Set([`office-today`,`estate-properties`,`estate-people`,`office-calendar`])');
      expect(bundle).toContain('window.addEventListener(`dsh-office:preload-panel`,warm)');
      expect(bundle).toContain('hidden:id!==panelId,inert:id===panelId?void 0:``');
      expect(bundle).toContain('style:id===panelId?{display:`flex`,flex:1,minWidth:0,minHeight:0}:{display:`none`}');
      expect(bundle).toContain('entryKey:panelId??`conversation`');
      // Existing installed runtimes may already have the earlier retained-panel
      // patch. Upgrade it without discarding the rest of that patched bundle.
      await writeFile(path, bundle.replace('`office-website`,', ''));
      await patchClientLayout(path);
      expect(await readFile(path, 'utf8')).toBe(bundle);
      await writeFile(path, bundle
        .replace('`office-website`,', '')
        .replace('`office-today`,`office-todo`,', '`office-today`,'));
      await patchClientLayout(path);
      expect(await readFile(path, 'utf8')).toBe(bundle);
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('patches the compact rc.2 client bundle form', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-layout-patch-compact-'));
    const path = join(directory, 'client.js');
    await writeFile(path, 'function frame(viewport,foldedLandscape,layoutInfo,narrow,windowsTitlebar,props){const drawer=viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0;const drawerOpen=drawer&&!sidebarCollapsed;const darwin=document.documentElement.dataset.platform===`darwin`;const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;return {className:AppFrame_module_css_default.centerCol,inert:props.inert?``:void 0,drawer,drawerOpen,centeredSidebar,collapsedWidth}}function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);return(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:renderSlot(`main`,{},{entryKey:panelId??`conversation`})})}');
    try {
      await patchClientLayout(path);
      await patchClientLayout(path);
      execFileSync(process.execPath, ['--check', path]);
      const bundle = await readFile(path, 'utf8');
      expect(bundle).toContain('const drawerBreakpoint=viewport<768&&!windowsTitlebar;');
      expect(bundle).toContain('const drawer=drawerBreakpoint;');
      expect(bundle.match(/const darwin=document\.documentElement\.dataset\.platform===`darwin`;/gu)).toHaveLength(1);
      expect(bundle).toContain('"data-center-col":true');
      expect(bundle).toContain('const DSH_RETAINED_MAIN_PANELS=new Set');
      expect(bundle).toContain('`office-website`');
      expect(bundle).toContain('window.addEventListener(`dsh-office:preload-panel`,warm)');
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('patches the alpha.3 inert helper without weakening the centre-column guard', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-layout-patch-alpha-'));
    const path = join(directory, 'client.js');
    await writeFile(path, 'function frame(viewport,foldedLandscape,layoutInfo,narrow,windowsTitlebar,props){const drawer=viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0;const drawerOpen=drawer&&!sidebarCollapsed;const darwin=document.documentElement.dataset.platform===`darwin`;const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;return {className:AppFrame_module_css_default.centerCol,...inertProps(props.inert),drawer,drawerOpen,centeredSidebar,collapsedWidth}}function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);return(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:renderSlot(`main`,{},{entryKey:panelId??`conversation`})})}');
    try {
      await patchClientLayout(path);
      await patchClientLayout(path);
      execFileSync(process.execPath, ['--check', path]);
      const bundle = await readFile(path, 'utf8');
      expect(bundle).toContain('className:AppFrame_module_css_default.centerCol,"data-center-col":true,...inertProps(props.inert)');
      expect(bundle.match(/"data-center-col":true/gu)).toHaveLength(1);
      expect(bundle).toContain('const DSH_RETAINED_MAIN_PANELS=new Set');
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
