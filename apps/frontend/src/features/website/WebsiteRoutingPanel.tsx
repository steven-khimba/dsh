import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import { createSettingsClient, type OfficeMember } from '../../adapters/settings-client.js';
import { loadWebsiteRouting, saveWebsiteRouting, type WebsiteAssignees, type WebsiteRequestKind, type WebsiteRouting } from '../../adapters/website-routing-client.js';
import { errorMessage } from '../../shared/Status.js';

const requestKinds: readonly { readonly kind: WebsiteRequestKind; readonly label: string }[] = [
  { kind: 'enquiry', label: 'Property enquiries' }, { kind: 'valuation_request', label: 'Valuation requests' },
  { kind: 'viewing_request', label: 'Viewing requests' },
];

export function WebsiteRoutingPanel({ client, organisationId }: { readonly client: OfficeClient; readonly organisationId: string }) {
  const [state, setState] = useState<WebsiteRouting>();
  const [retry, setRetry] = useState(0);
  const [assignees, setAssignees] = useState<WebsiteAssignees>();
  const [members, setMembers] = useState<readonly OfficeMember[]>([]);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [saved, setSaved] = useState(false);
  const operation = useRef<{ signature: string; key: string } | undefined>(undefined);
  useEffect(() => {
    let active = true;
    Promise.all([loadWebsiteRouting(client), createSettingsClient(client).listMembers(organisationId)])
      .then(([routing, people]) => { if (active) { setState(routing); setAssignees(routing.assignees); setMembers(people.filter(member => member.status === 'active')); } })
      .catch((error: unknown) => { if (active) setFailure(errorMessage(error)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [client, organisationId, retry]);
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!state || !assignees || busy) return;
    const signature = JSON.stringify([state.siteId, state.revision, assignees]);
    if (operation.current?.signature !== signature) operation.current = { signature, key: `website-routing:${crypto.randomUUID()}` };
    setBusy(true); setFailure(undefined); setSaved(false);
    saveWebsiteRouting(client, state, assignees, operation.current.key)
      .then(next => { setState(next); setAssignees(next.assignees); operation.current = undefined; setSaved(true); })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  return <section className="property-catalogue-admin"><h2>Request assignment</h2>
    <p>Choose who receives each new website request. Existing requests are unchanged.</p>
    {failure ? <div><p role="alert" className="property-error">{failure}</p>{!state ? <button type="button" onClick={() => { setFailure(undefined); setBusy(true); setRetry(value => value + 1); }}>Try again</button> : null}</div> : null}
    {busy && !state ? <p role="status">Loading request settings…</p> : null}
    {state && assignees ? <form onSubmit={submit}>{requestKinds.map(({ kind, label }) => <label key={kind}>{label}
      <select value={assignees[kind] ?? ''} disabled={busy} onChange={event => {
        const value = event.currentTarget.value; setAssignees(current => current ? { ...current, [kind]: value || null } : current); setSaved(false);
      }}><option value="">Unassigned</option>
        {assignees[kind] && !members.some(member => member.id === assignees[kind]) ? <option value={assignees[kind] ?? ''}>Former or inactive staff member</option> : null}
        {members.map(member => <option key={member.id} value={member.id}>{member.name || member.email}</option>)}
      </select></label>)}
      <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save request assignment'}</button>
      {saved ? <p role="status">Request assignment saved.</p> : null}
    </form> : null}
  </section>;
}
