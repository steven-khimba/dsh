import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createOfficeClient } from '../../apps/frontend/src/adapters/office-client.js';
import { TodoCaptureDialog } from '../../apps/frontend/src/features/todo-capture/TodoCaptureDialog.js';
import '../../apps/frontend/public/paper-tokens.css';
import '../../apps/frontend/src/styles.css';

const client = createOfficeClient({ organisationId: 'proof-org' });
function CaptureProof() {
  const [open, setOpen] = useState(true);
  return <><button onClick={() => { setOpen(true); }}>Open capture</button>{open ? <TodoCaptureDialog identity={{ userId: 'proof-user', organisationId: 'proof-org', workspaceId: 'proof-workspace' }} client={client} input={{ title: 'Call vendor', source: { type: 'property', id: 'property-1' } }} onClose={() => { setOpen(false); }} onSaved={() => { setOpen(false); }} /> : null}</>;
}
const root = document.querySelector('#root');
if (!(root instanceof HTMLElement)) throw new Error('Missing capture proof root');
createRoot(root).render(<CaptureProof />);
