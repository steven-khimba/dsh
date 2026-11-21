import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactElement } from 'react';
import './ghost-icon-button.css';

export type GhostIcon =
  | 'add'
  | 'archive'
  | 'list'
  | 'gallery'
  | 'board'
  | 'merge'
  | 'privacy'
  | 'search'
  | 'zoom-in'
  | 'download'
  | 'select-text'
  | 'filter'
  | 'settings'
  | 'chat'
  | 'close'
  | 'remove'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'refresh'
  | 'compose'
  | 'copy'
  | 'edit'
  | 'call'
  | 'more'
  | 'folder'
  | 'unread';

export interface GhostIconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label' | 'children'> {
  readonly icon: GhostIcon;
  readonly label: string;
}

export interface GhostIconLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'aria-label' | 'children'> {
  readonly icon: GhostIcon;
  readonly label: string;
}

function Icon({ name }: { readonly name: GhostIcon }): ReactElement {
  const common = {
    'aria-hidden': true,
    className: 'ghost-icon-button__icon',
    fill: 'none',
    focusable: false,
    stroke: 'currentColor',
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    strokeWidth: 1.8,
    viewBox: '0 0 24 24',
  };

  switch (name) {
    case 'add':
      return <svg {...common}><path d="M12 5v14M5 12h14" /></svg>;
    case 'archive':
      return <svg {...common}><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v12h14V8M9 12h6" /></svg>;
    case 'list':
      return <svg {...common}><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" /><circle cx="4" cy="6" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="18" r="1" /></svg>;
    case 'gallery':
      return <svg {...common}><rect x="4" y="4" width="7" height="7" rx="1" /><rect x="13" y="4" width="7" height="7" rx="1" /><rect x="4" y="13" width="7" height="7" rx="1" /><rect x="13" y="13" width="7" height="7" rx="1" /></svg>;
    case 'board':
      return <svg {...common}><rect x="3.5" y="4" width="7" height="16" rx="1.5" /><rect x="13.5" y="4" width="7" height="16" rx="1.5" /></svg>;
    case 'merge':
      return <svg {...common}><path d="M5 4v4a4 4 0 0 0 4 4h6m-3-3 3 3-3 3M19 4v4a4 4 0 0 1-4 4M12 12v8" /></svg>;
    case 'privacy':
      return <svg {...common}><path d="M12 3 20 6v5c0 5-3.4 8.4-8 10-4.6-1.6-8-5-8-10V6l8-3Z" /><path d="M12 10v4m0 3h.01" /></svg>;
    case 'search':
      return <svg {...common}><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>;
    case 'zoom-in':
      return <svg {...common}><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5M7.5 10.5h6m-3-3v6" /></svg>;
    case 'download':
      return <svg {...common}><path d="M12 3v12m-5-5 5 5 5-5M5 17v4h14v-4" /></svg>;
    case 'select-text':
      return <svg {...common}><path d="M4 8V4h4m8 0h4v4M4 16v4h4m8 0h4v-4M8 10h8m-8 4h6" /></svg>;
    case 'filter':
      return <svg {...common}><path d="M4 6h16M7 12h10M10 18h4" /><circle cx="8" cy="6" r="1.5" fill="currentColor" stroke="none" /><circle cx="15" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="18" r="1.5" fill="currentColor" stroke="none" /></svg>;
    case 'settings':
      return <svg {...common}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z" /></svg>;
    case 'chat':
      return <svg {...common}><path d="M20 11.5a7.5 7.5 0 0 1-8 7.5 9 9 0 0 1-3.4-.7L4 20l1.4-4A7.5 7.5 0 1 1 20 11.5Z" /></svg>;
    case 'close':
      return <svg {...common}><path d="m6 6 12 12M18 6 6 18" /></svg>;
    case 'remove':
      return <svg {...common}><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" /></svg>;
    case 'up':
      return <svg {...common}><path d="m6 15 6-6 6 6" /></svg>;
    case 'down':
      return <svg {...common}><path d="m6 9 6 6 6-6" /></svg>;
    case 'left':
      return <svg {...common}><path d="m15 6-6 6 6 6" /></svg>;
    case 'right':
      return <svg {...common}><path d="m9 6 6 6-6 6" /></svg>;
    case 'refresh':
      return <svg {...common}><path d="M20 6v5h-5M4 18v-5h5m10.1-3A8 8 0 0 0 5.5 6.5L4 8m16 8-1.5 1.5A8 8 0 0 1 4.9 14" /></svg>;
    case 'compose':
      return <svg {...common}><path d="M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7" /><path d="m10 14 1-4 7-7a2.1 2.1 0 0 1 3 3l-7 7-4 1Z" /></svg>;
    case 'copy':
      return <svg {...common}><rect x="8" y="8" width="11" height="11" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></svg>;
    case 'edit':
      return <svg {...common}><path d="M4 20h4l11-11a2.8 2.8 0 0 0-4-4L4 16v4Z" /><path d="m13.5 6.5 4 4" /></svg>;
    case 'call':
      return <svg {...common}><path d="M7.2 3.5 4.5 5.2c-.9.6-1.2 1.8-.8 2.8 2.3 5.8 6.5 10 12.3 12.3 1 .4 2.2.1 2.8-.8l1.7-2.7-4.8-3.1-1.5 1.6c-2.4-1.2-4.3-3.1-5.5-5.5l1.6-1.5-3.1-4.8Z" /></svg>;
    case 'more':
      return <svg {...common}><circle cx="5" cy="12" r="1.25" /><circle cx="12" cy="12" r="1.25" /><circle cx="19" cy="12" r="1.25" /></svg>;
    case 'folder':
      return <svg {...common}><path d="M3 6.5h6l2 2h10v9.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6.5Z" /></svg>;
    case 'unread':
      return <svg {...common}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m4 7 8 6 8-6" /></svg>;
  }
}

export function GhostIconButton({ icon, label, className, type = 'button', ...props }: GhostIconButtonProps): ReactElement {
  return <button
    {...props}
    type={type}
    className={['ghost-icon-button', className].filter(Boolean).join(' ')}
    aria-label={label}
    data-icon={icon}
  >
    <Icon name={icon} />
    <span className="ghost-icon-button__tooltip" aria-hidden="true">{label}</span>
  </button>;
}

export function GhostIconLink({ icon, label, className, ...props }: GhostIconLinkProps): ReactElement {
  return <a
    {...props}
    className={['ghost-icon-button', className].filter(Boolean).join(' ')}
    aria-label={label}
    data-icon={icon}
  >
    <Icon name={icon} />
    <span className="ghost-icon-button__tooltip" aria-hidden="true">{label}</span>
  </a>;
}
