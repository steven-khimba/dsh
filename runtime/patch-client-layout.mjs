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
  const alphaDrawerBefore = 'const drawer=sidebarOccupied&&viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=!sidebarOccupied||(narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0);const drawerOpen=drawer&&!sidebarCollapsed;';
  const alphaDrawerAfter = 'const darwin=document.documentElement.dataset.platform===`darwin`;const drawerBreakpoint=sidebarOccupied&&viewport<768&&!windowsTitlebar;const centeredSidebar=foldedLandscape&&viewport>=768;const sidebarCollapsed=!sidebarOccupied||(narrow?!layoutInfo.narrowExpanded:layoutInfo.sidebar===0);const drawer=drawerBreakpoint;const drawerOpen=drawer&&!sidebarCollapsed;';
  if (bundle.includes(drawerBefore)) bundle = bundle.replace(drawerBefore, drawerAfter);
  else if (bundle.includes(compactDrawerBefore)) bundle = bundle.replace(compactDrawerBefore, compactDrawerAfter);
  else if (bundle.includes(alphaDrawerBefore)) bundle = bundle.replace(alphaDrawerBefore, alphaDrawerAfter);
  else if (!bundle.includes(drawerAfter) && !bundle.includes(compactDrawerAfter) && !bundle.includes(alphaDrawerAfter)) {
    throw new Error('Harness client layout changed. Review the persistent navigation rail patch.');
  }

  const darwinBefore = 'const darwin = document.documentElement.dataset.platform === "darwin";\n\t\t\tconst collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;';
  const darwinAfter = 'const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : 56;';
  const compactDarwinBefore = 'const darwin=document.documentElement.dataset.platform===`darwin`;const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;';
  const compactDarwinAfter = 'const collapsedWidth=drawer||darwin||windowsTitlebar?0:56;';
  const alphaDarwinBefore = 'const darwin=document.documentElement.dataset.platform===`darwin`;const collapsedWidth=!sidebarOccupied||drawer||darwin||windowsTitlebar?0:56;';
  const alphaDarwinAfter = 'const collapsedWidth=!sidebarOccupied||drawer||darwin||windowsTitlebar?0:56;';
  if (bundle.includes(darwinBefore)) bundle = bundle.replace(darwinBefore, darwinAfter);
  else if (bundle.includes(compactDarwinBefore)) bundle = bundle.replace(compactDarwinBefore, compactDarwinAfter);
  else if (bundle.includes(alphaDarwinBefore)) bundle = bundle.replace(alphaDarwinBefore, alphaDarwinAfter);
  else if (!bundle.includes(darwinAfter) && !bundle.includes(compactDarwinAfter) && !bundle.includes(alphaDarwinAfter)) {
    throw new Error('Harness client layout changed. Review the persistent navigation rail patch.');
  }

  // Give the hosted Office client one stable, semantic hook for its property-first
  // split view. The native CSS module class is build-hashed, while this data
  // attribute remains deliberately scoped to the center column only.
  const centerBefore = 'className: AppFrame_module_css_default.centerCol,\n\t\t\t\tinert: props.inert ? "" : void 0,';
  const centerAfter = 'className: AppFrame_module_css_default.centerCol,\n\t\t\t\t"data-center-col": true,\n\t\t\t\tinert: props.inert ? "" : void 0,';
  const compactCenterBefore = 'className:AppFrame_module_css_default.centerCol,inert:props.inert?``:void 0,';
  const compactCenterAfter = 'className:AppFrame_module_css_default.centerCol,"data-center-col":true,inert:props.inert?``:void 0,';
  const alphaCenterBefore = 'className:AppFrame_module_css_default.centerCol,...inertProps(props.inert),';
  const alphaCenterAfter = 'className:AppFrame_module_css_default.centerCol,"data-center-col":true,...inertProps(props.inert),';
  if (bundle.includes(centerBefore)) bundle = bundle.replace(centerBefore, centerAfter);
  else if (bundle.includes(compactCenterBefore)) bundle = bundle.replace(compactCenterBefore, compactCenterAfter);
  else if (bundle.includes(alphaCenterBefore)) bundle = bundle.replace(alphaCenterBefore, alphaCenterAfter);
  else if (!bundle.includes(centerAfter) && !bundle.includes(compactCenterAfter) && !bundle.includes(alphaCenterAfter)) {
    throw new Error('Harness client layout changed. Review the property work split-view hook.');
  }

  // Harness normally replaces the whole main-slot subtree for every panel
  // selection. That tears down an Office iframe (and its loaded account data)
  // on every tab change. Retain only the small, owned panel set after its first
  // visit. Hidden inert panels retain their DOM, component state and account
  // transport; hover and keyboard intent can warm the four read-only panels.
  // Conversation and all non-Office panels keep Harness's normal lifecycle.
  const mainPanelBefore = 'function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);return(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:renderSlot(`main`,{},{entryKey:panelId??`conversation`})})}';
  const mainPanelAfter = 'const DSH_RETAINED_MAIN_PANELS=new Set([`office-today`,`office-todo`,`estate-properties`,`estate-people`,`office-calendar`,`office-settings`,`office-agency-brand`,`office-website`,`dsh-email.workbench`,`schedules`]),DSH_WARM_MAIN_PANELS=new Set([`office-today`,`estate-properties`,`estate-people`,`office-calendar`]);function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);const retained=DSH_RETAINED_MAIN_PANELS.has(panelId);const[visited,setVisited]=(0,react.useState)(()=>retained?[panelId]:[]);(0,react.useLayoutEffect)(()=>{if(retained&&!visited.includes(panelId))setVisited(previous=>previous.includes(panelId)?previous:[...previous,panelId])},[panelId,retained,visited]);(0,react.useEffect)(()=>{const warm=event=>{const id=event.detail;if(typeof id===`string`&&DSH_WARM_MAIN_PANELS.has(id))setVisited(previous=>previous.includes(id)?previous:[...previous,id])};window.addEventListener(`dsh-office:preload-panel`,warm);return()=>window.removeEventListener(`dsh-office:preload-panel`,warm)},[]);const panels=retained&&!visited.includes(panelId)?[...visited,panelId]:visited;return(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[...panels.map(id=>(0,react_jsx_runtime.jsx)(`div`,{hidden:id!==panelId,inert:id===panelId?void 0:``,"aria-hidden":id===panelId?void 0:true,style:id===panelId?{display:`flex`,flex:1,minWidth:0,minHeight:0}:{display:`none`},children:renderSlot(`main`,{},{entryKey:id})},id)),!retained&&renderSlot(`main`,{},{entryKey:panelId??`conversation`})]})})}';
  const previousMainPanelAfter = mainPanelAfter.replace('`office-website`,', '');
  const olderMainPanelAfter = previousMainPanelAfter.replace('`office-today`,`office-todo`,', '`office-today`,');
  if (bundle.includes(mainPanelBefore)) bundle = bundle.replace(mainPanelBefore, mainPanelAfter);
  else if (bundle.includes(previousMainPanelAfter)) bundle = bundle.replace(previousMainPanelAfter, mainPanelAfter);
  else if (bundle.includes(olderMainPanelAfter)) bundle = bundle.replace(olderMainPanelAfter, mainPanelAfter);
  else if (!bundle.includes(mainPanelAfter)) {
    throw new Error('Harness main panel changed. Review the retained Office panel patch.');
  }
  new Script(bundle, { filename: String(path) });
  if (bundle !== original) await writeFile(path, bundle);
}
