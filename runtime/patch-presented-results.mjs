import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

/** Keep exact presentation cards on their immutable Durable Object reference. */
export async function patchPresentedResults(
  clientPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-deliverables/client')),
  serverPath = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-deliverables')),
) {
  const originalClient = await readFile(clientPath, 'utf8');
  let client = originalClient;
  const previewBefore = `onPreview: () => {
\t\t\t\t\t\t\t\topenFile(file.path);
\t\t\t\t\t\t\t},
\t\t\t\t\t\t\tcontextMenuProps: getTriggerProps({`;
  const previewAfter = `onPreview: () => {
\t\t\t\t\t\t\t\tif (file.exact === true) {
\t\t\t\t\t\t\t\t\twindow.open(\`/property-results/event/\${encodeURIComponent(sessionId)}/\${file.seq}/\${file.index}/preview\`, "_blank", "noopener,noreferrer");
\t\t\t\t\t\t\t\t\treturn;
\t\t\t\t\t\t\t\t}
\t\t\t\t\t\t\t\topenFile(file.path);
\t\t\t\t\t\t\t},
\t\t\t\t\t\t\tcontextMenuProps: file.exact === true ? void 0 : getTriggerProps({`;
  const compactPreviewBefore = 'onPreview:()=>{openFile(file.path)},contextMenuProps:getTriggerProps({';
  const compactPreviewAfter = `onPreview:()=>{if(file.exact===true){window.open(\`/property-results/event/\${encodeURIComponent(sessionId)}/\${file.seq}/\${file.index}/preview\`,\`_blank\`,\`noopener,noreferrer\`);return}openFile(file.path)},contextMenuProps:file.exact===true?void 0:getTriggerProps({`;
  const alphaPreviewBefore = 'openFile,contextMenuProps:getTriggerProps({kind:`file`,value:{sessionId,path:file.path}})';
  const alphaPreviewAfter = `openFile,onPreview:()=>{if(file.exact===true){/* dsh-document-preview */if(/\\.(docx|xlsx|pptx|pdf)$/i.test(file.filename||file.path||"")){window.dispatchEvent(new CustomEvent("dsh-office:document-preview",{detail:{source:{owner:"workspace-event",sessionId,eventSeq:file.seq,index:file.index},filename:file.filename||file.path,downloadUrl:\`/property-results/event/\${encodeURIComponent(sessionId)}/\${file.seq}/\${file.index}/preview\`}}));return}window.open(\`/property-results/event/\${encodeURIComponent(sessionId)}/\${file.seq}/\${file.index}/preview\`,\`_blank\`,\`noopener,noreferrer\`);return}openFile(file.path)},contextMenuProps:file.exact===true?void 0:getTriggerProps({kind:\`file\`,value:{sessionId,path:file.path}})`;;
  if (client.includes(alphaPreviewAfter)) { /* already patched */ }
  else if (client.includes(previewBefore)) client = client.replace(previewBefore, previewAfter);
  else if (client.includes(compactPreviewBefore)) client = client.replace(compactPreviewBefore, compactPreviewAfter);
  else if (client.includes(alphaPreviewBefore)) client = client.replace(alphaPreviewBefore, alphaPreviewAfter);
  else if (!client.includes('/* dsh-document-preview */')) throw new Error('Deliverables client changed. Review the immutable presentation preview patch.');

  const availableBefore = 'available: host !== null && host !== "error" && host.available,';
  const availableAfter = 'available: file.exact !== true && host !== null && host !== "error" && host.available,';
  const compactAvailableBefore = 'available:host!==null&&host!==`error`&&host.available,';
  const compactAvailableAfter = 'available:file.exact!==true&&host!==null&&host!==`error`&&host.available,';
  if (client.includes(availableBefore)) client = client.replace(availableBefore, availableAfter);
  else if (client.includes(compactAvailableBefore)) client = client.replace(compactAvailableBefore, compactAvailableAfter);
  else if (!client.includes(availableAfter) && !client.includes(compactAvailableAfter)) throw new Error('Deliverables client changed. Review the immutable native-action patch.');

  const mentionBefore = '...presented.map((file) => file.path)';
  const mentionAfter = '...presented.filter((file) => file.exact !== true).map((file) => file.path)';
  const compactMentionBefore = '...presented.map(file=>file.path)';
  const compactMentionAfter = '...presented.filter(file=>file.exact!==true).map(file=>file.path)';
  if (client.includes(mentionBefore)) client = client.replace(mentionBefore, mentionAfter);
  else if (client.includes(compactMentionBefore)) client = client.replace(compactMentionBefore, compactMentionAfter);
  else if (!client.includes(mentionAfter) && !client.includes(compactMentionAfter)) throw new Error('Deliverables client changed. Review the mutable file-mention fence.');

  const unavailableBefore = 'host !== null && host !== "error" && !host.available && (0, react_jsx_runtime.jsx)("span", {';
  const exactAvailabilityGuard = 'presented.some((file) => file.exact !== true)';
  const unavailableAfter = `${exactAvailabilityGuard} && ${unavailableBefore}`;
  const compactUnavailableBefore = 'host!==null&&host!==`error`&&!host.available&&(0,react_jsx_runtime.jsx)(`span`,{';
  const compactExactAvailabilityGuard = 'presented.some(file=>file.exact!==true)';
  const compactUnavailableAfter = `${compactExactAvailabilityGuard}&&${compactUnavailableBefore}`;
  while (client.includes(`${exactAvailabilityGuard} && ${exactAvailabilityGuard} && `)) {
    client = client.replace(`${exactAvailabilityGuard} && ${exactAvailabilityGuard} && `, `${exactAvailabilityGuard} && `);
  }
  while (client.includes(`${compactExactAvailabilityGuard}&&${compactExactAvailabilityGuard}&&`)) {
    client = client.replace(`${compactExactAvailabilityGuard}&&${compactExactAvailabilityGuard}&&`, `${compactExactAvailabilityGuard}&&`);
  }
  if (client.includes(unavailableAfter)) { /* already patched */ }
  else if (client.includes(unavailableBefore)) client = client.replace(unavailableBefore, unavailableAfter);
  else if (client.includes(compactUnavailableAfter)) { /* already patched */ }
  else if (client.includes(compactUnavailableBefore)) client = client.replace(compactUnavailableBefore, compactUnavailableAfter);
  else throw new Error('Deliverables client changed. Review the exact-preview availability status patch.');
  // Preserve immutable coordinates while routing supported document cards into the shared panel.
  const documentPreview = `/* dsh-document-preview */if (/\\.(docx|xlsx|pptx|pdf)$/i.test(file.filename || file.path || "")) {window.dispatchEvent(new CustomEvent("dsh-office:document-preview", {detail:{source:{owner:"workspace-event",sessionId,eventSeq:file.seq,index:file.index},filename:file.filename || file.path,downloadUrl:\`/property-results/event/\${encodeURIComponent(sessionId)}/\${file.seq}/\${file.index}/preview\`}}));return;}`;
  if (!client.includes('/* dsh-document-preview */')) {
    const open = /window\.open\(`\/property-results\/event\//u;
    const match = open.exec(client);
    if (!match) throw new Error('Deliverables client changed. Review the document preview patch.');
    client = client.slice(0, match.index) + documentPreview + client.slice(match.index);
  }
  new Script(client, { filename: String(clientPath) });
  if (client !== originalClient) await writeFile(clientPath, client);

  const originalServer = await readFile(serverPath, 'utf8');
  let server = originalServer;
  const openBefore = `if (!isPresentedFile(file)) return new Response("Presented file not found in this Session result.", { status: 404 });
\t\trequest.signal.throwIfAborted();`;
  const openAfter = `if (!isPresentedFile(file)) return new Response("Presented file not found in this Session result.", { status: 404 });
\t\tif (file.exact === true) return new Response("Exact presented files open from their immutable private reference.", { status: 409 });
\t\trequest.signal.throwIfAborted();`;
  if (server.includes(openBefore)) server = server.replace(openBefore, openAfter);
  else if (!server.includes(openAfter)) throw new Error('Deliverables server changed. Review the immutable presentation open fence.');
  if (server !== originalServer) await writeFile(serverPath, server);
}
