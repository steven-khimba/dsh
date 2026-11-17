import { useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import { createTodoClient, type TodoSource } from '../../adapters/todo-client.js';
import { Dialog } from '../../shared/Dialog.js';

export interface TodoCaptureInput { readonly title: string; readonly source?: TodoSource }

export function TodoCaptureDialog({ input, client, onClose, onSaved }: {
  readonly input: TodoCaptureInput;
  readonly client: OfficeClient;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const [title, setTitle] = useState(input.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const receipt = useRef<{ title: string; id: string } | undefined>(undefined);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !title.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const savedTitle = title.trim();
      if (!receipt.current || receipt.current.title !== savedTitle) receipt.current = { title: savedTitle, id: crypto.randomUUID() };
      await createTodoClient(client).create(savedTitle, input.source ? [input.source] : [], receipt.current.id);
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not add this to To-Do.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return <Dialog open title="Add to To-Do" presentation="editor" busy={busy} onClose={onClose}>
    <form onSubmit={event => { submit(event).catch(() => undefined); }}>
      <label>To-do<input required maxLength={200} value={title} onChange={event => { setTitle(event.currentTarget.value); }} /></label>
      {input.source ? <p>Linked to this {input.source.type.replaceAll('_', ' ')}.</p> : null}
      {error ? <p className="error-panel" role="alert">{error}</p> : null}
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" disabled={busy || !title.trim()}>{busy ? 'Adding…' : 'Add to To-Do'}</button></div>
    </form>
  </Dialog>;
}
