import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

// Keep the desktop rail, but use the native overlay drawer on narrow screens so
// the account panel retains the full viewport width.
export async function patchClientLayout(path = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-layout/client'))) {
  const original = await readFile(path, 'utf8');
  let bundle = original;
  const drawerBefore = [
    'const drawer = viewport < 768 && !windowsTitlebar;',
    'const centeredSidebar = foldedLandscape && viewport >= 768;',
    'const sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0;',
    'const drawerOpen = drawer && !sidebarCollapsed;',
  ].join('\n\t\t\t');
  const drawerAfter = [
    'const drawerBreakpoint = viewport < 768 && !windowsTitlebar;',
    'const centeredSidebar = foldedLandscape && viewport >= 768;',
    'const sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0;',
    'const darwin = document.documentElement.dataset.platform === "darwin";',
    'const drawer = drawerBreakpoint;',
    'const drawerOpen = drawer && !sidebarCollapsed;',
  ].join('\n\t\t\t');
  const compactDrawerBefore = 'const drawer=viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0;const drawerOpen=drawer&&!sidebarCollapsed;';
  const compactDrawerAfter = 'const drawerBreakpoint=viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0;const darwin=document.documentElement.dataset.platform===`darwin`;const drawer=drawerBreakpoint;const drawerOpen=drawer&&!sidebarCollapsed;';
  if (bundle.includes(drawerBefore)) bundle = bundle.replace(drawerBefore, drawerAfter);
  else if (bundle.includes(compactDrawerBefore)) bundle = bundle.replace(compactDrawerBefore, compactDrawerAfter);
  else if (!bundle.includes(drawerAfter) && !bundle.includes(compactDrawerAfter)) {
    throw new Error('Harness client layout changed. Review the persistent navigation rail patch.');
  }

  const darwinBefore = 'const darwin = document.documentElement.dataset.platform === "darwin";\n\t\t\tconst collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;';
  const darwinAfter = 'const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;';
  const compactDarwinBefore = 'const darwin=document.documentElement.dataset.platform===`darwin`;const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;';
  const compactDarwinAfter = 'const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;';
  if (bundle.includes(darwinBefore)) bundle = bundle.replace(darwinBefore, darwinAfter);
  else if (bundle.includes(compactDarwinBefore)) bundle = bundle.replace(compactDarwinBefore, compactDarwinAfter);
  else if (!bundle.includes(darwinAfter) && !bundle.includes(compactDarwinAfter)) {
    throw new Error('Harness client layout changed. Review the persistent navigation rail patch.');
  }

  // Give the hosted Office client one stable, semantic hook for its property-first
  // split view. The native CSS module class is build-hashed, while this data
  // attribute remains deliberately scoped to the center column only.
  const centerBefore = 'className: AppFrame_module_css_default.centerCol,\n\t\t\t\tinert: props.inert ? "" : void 0,';
  const centerAfter = 'className: AppFrame_module_css_default.centerCol,\n\t\t\t\t"data-center-col": true,\n\t\t\t\tinert: props.inert ? "" : void 0,';
  const compactCenterBefore = 'className:AppFrame_module_css_default.centerCol,inert:props.inert?``:void 0,';
  const compactCenterAfter = 'className:AppFrame_module_css_default.centerCol,"data-center-col":true,inert:props.inert?``:void 0,';
  if (bundle.includes(centerBefore)) bundle = bundle.replace(centerBefore, centerAfter);
  else if (bundle.includes(compactCenterBefore)) bundle = bundle.replace(compactCenterBefore, compactCenterAfter);
  else if (!bundle.includes(centerAfter) && !bundle.includes(compactCenterAfter)) {
    throw new Error('Harness client layout changed. Review the property work split-view hook.');
  }
  new Script(bundle, { filename: String(path) });
  if (bundle !== original) await writeFile(path, bundle);
}
