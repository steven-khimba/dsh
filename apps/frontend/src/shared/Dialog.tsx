import { createContext, useContext, useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { GhostIconButton } from './GhostIconButton.js';
import './dialog.css';

const DialogActivityContext = createContext(true);

export function DialogActivityProvider({ active, children }: { readonly active: boolean; readonly children: ReactNode }) {
  return <DialogActivityContext.Provider value={active}>{children}</DialogActivityContext.Provider>;
}

export interface DialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly busy?: boolean;
  readonly role?: 'dialog' | 'alertdialog';
  readonly closeLabel?: string;
  readonly presentation?: 'confirmation' | 'editor' | undefined;
  readonly className?: string;
}

const dialogFocusSelector = 'a[href], area[href], button, input, select, textarea, iframe, [tabindex], [contenteditable="true"]';

function keepFocusInDialog(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const dialog = event.currentTarget;
  const origin = event.target;
  if (!(origin instanceof Element) || origin.closest('dialog') !== dialog) return;
  const backwards = event.shiftKey;
  window.setTimeout(() => {
    if (!dialog.open || dialog.contains(document.activeElement)) return;
    const targets = Array.from(dialog.querySelectorAll<HTMLElement>(dialogFocusSelector))
      .filter(target => target.tabIndex >= 0 && !target.matches(':disabled') && !target.hidden && target.getClientRects().length > 0);
    (backwards ? targets.at(-1) : targets[0])?.focus({ preventScroll: true });
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }, 0);
}

/** Native modal behaviour supplies Escape; the explicit focus loop also covers WebKit's nested-dialog gaps. */
export function Dialog({ open, title, children, onClose, busy = false, role = 'dialog', closeLabel = `Close ${title}`, presentation = 'confirmation', className }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const heading = useId();
  const active = useContext(DialogActivityContext);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && active && !dialog.open) {
      dialog.showModal();
      // Start with the dialog's context, not its close action or a phone keyboard.
      titleRef.current?.focus({ preventScroll: true });
    }
    if ((!open || !active) && dialog.open) dialog.close();
    return () => { if (dialog.open) dialog.close(); };
  }, [active, open]);
  useEffect(() => {
    if (open && active && ref.current?.open) titleRef.current?.focus({ preventScroll: true });
  }, [active, open, title]);
  return <dialog ref={ref} className={`office-dialog office-dialog--${presentation}${className ? ` ${className}` : ''}`} role={role} aria-labelledby={heading}
    onKeyDown={keepFocusInDialog}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="dialog-heading"><h2 ref={titleRef} id={heading} tabIndex={-1}>{title}</h2>
      <GhostIconButton type="button" icon="close" label={closeLabel} disabled={busy} onClick={onClose} />
    </header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}

export interface ConfirmDialogProps extends Omit<DialogProps, 'children'> {
  readonly children: ReactNode;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
  readonly error?: string;
  readonly destructive?: boolean;
  readonly cancelLabel?: string;
}

export function ConfirmDialog({ confirmLabel, onConfirm, error, destructive = false, cancelLabel = 'Cancel', children, ...props }: ConfirmDialogProps) {
  return <Dialog {...props} role={props.role ?? 'alertdialog'}>
    <div className="dialog-copy">{children}</div>
    {error ? <p className="error-panel" role="alert">{error}</p> : null}
    <div className="actions">
      <button type="button" className="secondary" disabled={props.busy} onClick={props.onClose}>{cancelLabel}</button>
      <button type="button" className={destructive ? 'danger' : undefined} disabled={props.busy} onClick={onConfirm}>{props.busy ? 'Working…' : confirmLabel}</button>
    </div>
  </Dialog>;
}
