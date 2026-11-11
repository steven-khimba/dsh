const paths = {
  edit: 'm16 3 5 5-12 12-6 1 1-6Z M14 5l5 5',
  previous: 'm14 6-6 6 6 6',
  next: 'm10 6 6 6-6 6',
  remove: 'm6 6 12 12 M6 18 18 6',
  refresh: 'M20 7v5h-5 M20 12a8 8 0 1 0-2 6 M20 7v5',
  copy: 'M9 9h11v11H9z M15 5V3H3v12h2',
  download: 'M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5',
  search: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  pause: 'M8 5v14 M16 5v14',
  resume: 'm8 4 12 8-12 8Z',
  external: 'M14 4h6v6 M20 4 11 13 M18 13v7H4V6h7',
  retry: 'M20 7v5h-5 M20 12a8 8 0 1 0-2 6',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
};

export function ghostIcon(icon) {
  if (!Object.hasOwn(paths, icon)) throw new Error('Unknown action icon');
  return `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[icon]}"/></svg>`;
}

/** Preserve the existing button, listeners and disabled state. */
export function setGhostIcon(button, icon, label) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  if (!Object.hasOwn(paths, icon)) throw new Error('Unknown action icon');
  for (const [name, value] of Object.entries({
    'aria-hidden': 'true', focusable: 'false', viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) svg.setAttribute(name, value);
  path.setAttribute('d', paths[icon]);
  svg.append(path);
  button.replaceChildren(svg);
  button.classList.add('icon-button');
  button.setAttribute('aria-label', label);
  return button;
}

/** Tooltips work with both pointer and keyboard, and Escape dismisses them. */
export function bindGhostIconTooltips(root) {
  const reset = event => {
    event.target.closest?.('.icon-button')?.removeAttribute('data-tooltip-dismissed');
  };
  root.addEventListener('pointerover', reset);
  root.addEventListener('focusin', reset);
  root.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    root.querySelectorAll('.icon-button').forEach(button => button.setAttribute('data-tooltip-dismissed', ''));
  });
}
