import { Fragment, useState } from 'react';
import type { EmailFolder, EmailFolderOperation, EmailFolderPreview } from '../../adapters/email-client.js';
import { ConfirmDialog, Dialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import type { EmailController } from './controller.js';

const protectedFolder = /^(INBOX|Sent|Sent Messages|Sent Items|Deleted Messages|Deleted Items|Drafts|Junk|Trash|Archive|All Mail)$/iu;

export const isManagedSystemFolder = (folder: EmailFolder) => Boolean(folder.specialUse) || protectedFolder.test(folder.path);

export function MailFoldersDialog(props: {
  readonly account: string;
  readonly folders: readonly EmailFolder[];
  readonly controller: EmailController;
  readonly onClose: () => void;
  readonly onChanged: () => Promise<void>;
}) {
  const [newName, setNewName] = useState('');
  const [renamePath, setRenamePath] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [preview, setPreview] = useState<EmailFolderPreview>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  const run = async (operation: () => Promise<void>) => {
    if (working) return;
    setWorking(true); setError('');
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Folder action failed.'); }
    finally { setWorking(false); }
  };
  const create = async () => {
    const path = newName.trim();
    if (!path) return;
    await props.controller.createFolder(props.account, path);
    setNewName('');
    await props.onChanged();
  };
  const rename = async () => {
    const newPath = renameValue.trim();
    if (!renamePath || !newPath) return;
    await props.controller.renameFolder(props.account, renamePath, newPath);
    setRenamePath(''); setRenameValue('');
    await props.onChanged();
  };
  const request = async (path: string, operation: EmailFolderOperation) => {
    setPreview(await props.controller.previewFolder(props.account, path, operation));
  };
  const confirm = async () => {
    if (!preview) return;
    await props.controller.confirmFolder(preview.account, preview.path, preview.operation, preview.receipt);
    setPreview(undefined);
    await props.onChanged();
  };

  const confirmTitle = preview?.operation === 'purge' ? `Empty ${preview.path}?` : `Delete ${preview?.path ?? 'folder'}?`;
  return <Fragment>
    <Dialog open title="Manage folders" closeLabel="Close folder manager" busy={working} onClose={props.onClose}>
      <div className="email-folder-dialog">
        <p>Manage custom IMAP folders. Empty requires preview and confirmation, affects reviewed messages only, and requires UIDPLUS (up to 2,000 messages). Only empty folders can be deleted. Permanent deletion cannot be undone.</p>
        {!preview && error ? <p className="email-alert error" role="alert">{error}</p> : null}
        <label>New folder<div className="email-inline"><input value={newName} placeholder="e.g. Tenders" onChange={event => { setNewName(event.target.value); }} disabled={working} /><button type="button" className="primary" disabled={working || !newName.trim()} onClick={() => { run(create).catch(() => undefined); }}>Create</button></div></label>
        <ul className="email-folder-list">{props.folders.map(item => <li key={item.path}>
          {renamePath === item.path ? <><input aria-label={`New name for ${item.path}`} value={renameValue} onChange={event => { setRenameValue(event.target.value); }} disabled={working} /><div className="email-actions"><button type="button" className="primary" disabled={working || !renameValue.trim()} onClick={() => { run(rename).catch(() => undefined); }}>Save</button><button type="button" disabled={working} onClick={() => { setRenamePath(''); setRenameValue(''); }}>Cancel</button></div></>
            : <><span title={item.path}>{item.path}</span>{isManagedSystemFolder(item) ? <small>System folder</small> : <div className="email-actions"><GhostIconButton type="button" icon="edit" label={`Rename folder ${item.path}`} disabled={working} onClick={() => { setRenamePath(item.path); setRenameValue(item.path); }} /><button type="button" disabled={working} onClick={() => { run(() => request(item.path, 'purge')).catch(() => undefined); }}>Empty</button><button type="button" className="danger" disabled={working} onClick={() => { run(() => request(item.path, 'delete')).catch(() => undefined); }}>Delete</button></div>}</>}
        </li>)}</ul>
      </div>
    </Dialog>
    <ConfirmDialog open={preview !== undefined} title={confirmTitle} confirmLabel={preview?.operation === 'purge' ? 'Confirm empty' : 'Confirm delete'} cancelLabel="Cancel" destructive busy={working} {...error ? { error } : {}}
      onClose={() => { setPreview(undefined); setError(''); }} onConfirm={() => { run(confirm).catch(() => undefined); }}>
      {preview ? <><p>{preview.account} · {preview.path} · {preview.count} messages</p><p>{preview.operation === 'purge' ? 'Empty permanently deletes every reviewed message in this folder.' : 'Delete removes the folder and its messages forever.'} This cannot be undone.</p></> : null}
    </ConfirmDialog>
  </Fragment>;
}
