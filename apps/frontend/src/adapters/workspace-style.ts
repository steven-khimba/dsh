/** Scoped to one Cordis plugin lifetime; no React-owned tree is mutated. */
export function installWorkspaceStyle(css: string): () => void {
  const style = document.createElement('style');
  style.dataset['officeWorkspaceStyle'] = '';
  style.textContent = css;
  document.head.append(style);
  return () => { style.remove(); };
}
