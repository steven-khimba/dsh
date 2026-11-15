import type { ReactNode } from 'react';
import './page-header.css';

/** A page title shares the mobile shell's leading row with its drawer control. */
export function PageHeader({ title, description, actions, children, id, className = '', mobileShellTitle = false }: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly id?: string;
  readonly className?: string;
  /** The persistent mobile shell already displays this directory title. */
  readonly mobileShellTitle?: boolean;
}) {
  return <header className={`office-page-header ${mobileShellTitle ? 'office-page-header--mobile-shell-title' : ''} ${className}`.trim()}>
    <div className="office-page-header__heading">
      <h1 id={id}>{title}</h1>
      {description ? <p className="office-page-header__description">{description}</p> : null}
      {children}
    </div>
    {actions ? <div className="office-page-header__actions">{actions}</div> : null}
  </header>;
}
