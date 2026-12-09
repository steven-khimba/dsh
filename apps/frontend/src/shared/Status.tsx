import type { ReactNode } from 'react';

export function ErrorNotice({ message }: { readonly message: string }) {
  return <p className="error-panel" role="alert">{message}</p>;
}

/** Single status/error notice: failures are assertive, updates are polite. */
export function StatusNotice({ children, error = false, className }: {
  readonly children?: ReactNode; readonly error?: boolean; readonly className?: string;
}) {
  if (!children) return null;
  return <p className={className ?? 'error-panel'} role={error ? 'alert' : 'status'}>{children}</p>;
}

export function errorMessage(error: unknown, fallback = 'The request could not be completed. Please try again.'): string {
  return error instanceof Error ? error.message : fallback;
}
