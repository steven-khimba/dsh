import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import { createSettingsClient, type OfficeMember } from '../../adapters/settings-client.js';
import { loadWebsiteRouting, saveWebsiteRouting, type WebsiteAssignees, type WebsiteRequestKind, type WebsiteRouting } from '../../adapters/website-routing-client.js';
import { errorMessage } from '../../shared/Status.js';
import './website-enquiries.css';

const requestKinds: readonly { readonly kind: WebsiteRequestKind; readonly label: string; readonly description: string }[] = [
  { kind: 'enquiry', label: 'Property enquiries', description: 'General questions sent from a property page.' },
  { kind: 'valuation_request', label: 'Valuation requests', description: 'Requests from owners considering a sale or letting.' },
  { kind: 'viewing_request', label: 'Viewing requests', description: 'Requests to arrange a property viewing.' },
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
  const changed = state !== undefined && assignees !== undefined
    && JSON.stringify(state.assignees) !== JSON.stringify(assignees);
  return <section className="property-catalogue-admin website-routing"><header><h2>Request assignment</h2>
    <p>Choose who receives each type of new website request. This does not change requests already received.</p></header>
    {failure ? <div><p role="alert" className="property-error">{failure}</p>{!state ? <button type="button" onClick={() => { setFailure(undefined); setBusy(true); setRetry(value => value + 1); }}>Try again</button> : null}</div> : null}
    {busy && !state ? <p role="status">Loading request settings…</p> : null}
    {state && assignees ? <form onSubmit={submit}><div className="website-routing__list">{requestKinds.map(({ kind, label, description }) => <label key={kind} className="website-routing__row">
      <span><strong>{label}</strong><small>{description}</small></span>
      <select aria-label={`Assignee for ${label}`} value={assignees[kind] ?? ''} disabled={busy} onChange={event => {
        const value = event.currentTarget.value; setAssignees(current => current ? { ...current, [kind]: value || null } : current); setSaved(false);
      }}><option value="">Unassigned</option>
        {assignees[kind] && !members.some(member => member.id === assignees[kind]) ? <option value={assignees[kind] ?? ''}>Former or inactive staff member</option> : null}
        {members.map(member => <option key={member.id} value={member.id}>{member.name || member.email}</option>)}
      </select></label>)}</div>
      <div className="website-routing__footer"><button type="submit" disabled={busy || !changed}>{busy ? 'Saving…' : 'Save assignments'}</button>
        {saved ? <p role="status">Request assignments saved.</p> : changed ? <p>Changes have not been saved.</p> : <p>Assignments are up to date.</p>}</div>
    </form> : null}
  </section>;
}
