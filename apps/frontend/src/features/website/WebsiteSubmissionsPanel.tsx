import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OfficeClient } from "../../adapters/office-client.js";
import {
  createWebsiteIntakeClient,
  websiteIntakeStatuses,
  type WebsiteIntakeCursor,
  type WebsiteIntakeCapability,
  type WebsiteIntakeItem,
  type WebsiteIntakeClient,
  type WebsiteIntakePrivacyOperation,
  type WebsiteIntakePrivacyReceipt,
  type WebsiteIntakeStatus,
} from "../../adapters/website-intake-client.js";
import type { FeatureProps } from "../../contracts/application.js";
import { errorMessage, StatusNotice } from "../../shared/Status.js";
import { encodeEntityRouteSegment } from "../../contracts/entity-route.js";
import { registerRecordHash } from "../../contracts/property-register-route.js";
import "./website-enquiries.css";

function Status({ message, error = false }: { readonly message: string; readonly error?: boolean }) {
  return <StatusNotice error={error} className={error ? "property-status property-status--error" : "property-status"}>{message}</StatusNotice>;
}

function propertyHash(organisationId: string, propertyId: string): string {
  return `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}/overview`;
}

const requestKindLabels = {
  enquiry: "Enquiry",
  valuation_request: "Valuation request",
  viewing_request: "Viewing request",
} as const;

const statusLabels: Readonly<Record<WebsiteIntakeStatus, string>> = {
  new: "New",
  assigned: "Assigned",
  contacted: "Contacted",
  qualified: "Qualified",
  closed: "Closed",
  spam: "Spam",
};

function receivedAt(value: string): string {
  return new Intl.DateTimeFormat("en-IE", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function contactName(item: WebsiteIntakeItem): string {
  return item.contact?.displayName ?? item.contact?.email ?? item.contact?.telephone ?? "Contact not supplied";
}

function downloadPrivacyFile(file: { readonly filename: string; readonly contentType: string; readonly contentBase64: string }) {
  const binary = atob(file.contentBase64);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.contentType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.click();
  URL.revokeObjectURL(url);
}

function WebsiteSubmissionPrivacy({ client, item, onChanged }: {
  readonly client: WebsiteIntakeClient;
  readonly item: WebsiteIntakeItem;
  readonly onChanged: () => void;
}) {
  const [operation, setOperation] = useState<WebsiteIntakePrivacyOperation>("export");
  const [reason, setReason] = useState("");
  const [proposal, setProposal] = useState<{ readonly proposalId: string; readonly expiresAt: string }>();
  const [receipt, setReceipt] = useState<WebsiteIntakePrivacyReceipt>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const proposalKey = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined);
  const confirmationKey = useRef<string | undefined>(undefined);
  const propose = async () => {
    const trimmed = reason.trim();
    if (!trimmed) return;
    const signature = JSON.stringify({ id: item.id, operation, reason: trimmed });
    if (proposalKey.current?.signature !== signature) {
      proposalKey.current = { signature, key: `website-intake-privacy-propose:${crypto.randomUUID()}` };
    }
    setBusy(true); setFailure(undefined);
    try {
      setProposal(await client.proposePrivacy(item.id, operation, trimmed, proposalKey.current.key));
      proposalKey.current = undefined;
      confirmationKey.current = undefined;
    } catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const confirm = async () => {
    if (!proposal) return;
    setBusy(true); setFailure(undefined); confirmationKey.current ??= `website-intake-privacy-confirm:${crypto.randomUUID()}`;
    try {
      const value = await client.confirmPrivacy(proposal.proposalId, confirmationKey.current);
      setReceipt(value); setProposal(undefined); confirmationKey.current = undefined; onChanged();
    } catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    if (!receipt) return;
    setBusy(true); setFailure(undefined);
    try { setReceipt(await client.privacyStatus(receipt.operationId)); }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <details className="website-submission-privacy">
    <summary>Privacy</summary>
    {!receipt ? <form onSubmit={(event) => { event.preventDefault(); propose().catch(() => undefined); }}>
      <label>Operation<select value={operation} disabled={busy || proposal !== undefined} onChange={(event) => {
        setOperation(event.target.value as WebsiteIntakePrivacyOperation); setProposal(undefined); proposalKey.current = undefined;
      }}><option value="export">Export personal data</option><option value="anonymise">Anonymise submission</option><option value="delete">Delete submission</option></select></label>
      <label>Reason for the audit record<input value={reason} required maxLength={500} disabled={busy || proposal !== undefined}
        onChange={(event) => { setReason(event.target.value); setProposal(undefined); proposalKey.current = undefined; }} /></label>
      <button type="submit" className="secondary" disabled={busy || proposal !== undefined || reason.trim().length === 0}>Review privacy operation</button>
    </form> : null}
    {proposal ? <div className="website-submission-privacy__review">
      <strong>Confirm {operation === "export" ? "personal data export" : `${operation} request`}</strong>
      <p>{reason.trim()}</p><small>Review expires {receivedAt(proposal.expiresAt)}.</small>
      <div><button type="button" disabled={busy} onClick={() => { confirm().catch(() => undefined); }}>Confirm</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setProposal(undefined); confirmationKey.current = undefined; }}>Cancel</button></div>
    </div> : null}
    {receipt ? <div className="website-submission-privacy__receipt">
      <strong>Privacy operation {receipt.status.replaceAll("_", " ")}</strong>
      {receipt.restrictions.map((restriction, index) => <p key={String(index)}>{restriction.reason}</p>)}
      {receipt.result?.exportDocuments?.map((document) => <button type="button" className="secondary" key={document.id} disabled={busy}
        onClick={() => { client.privacyContent(receipt.operationId, document.id).then(downloadPrivacyFile).catch((error: unknown) => { setFailure(errorMessage(error)); }); }}>
        Download {document.filename}
      </button>)}
      {receipt.status.startsWith("pending_") ? <button type="button" className="secondary" disabled={busy}
        onClick={() => { refresh().catch(() => undefined); }}>Check status</button> : null}
    </div> : null}
    {failure ? <Status message={failure} error /> : null}
  </details>;
}

export function WebsiteSubmissionsPanel({
  client: officeClient,
  organisationId,
  onNavigate,
  refreshToken = 0,
  canManagePrivacy = false,
  canOpenProspects = false,
}: {
  readonly client: OfficeClient;
  readonly organisationId: string;
  readonly onNavigate: FeatureProps["onNavigate"];
  readonly refreshToken?: number;
  readonly canManagePrivacy?: boolean;
  readonly canOpenProspects?: boolean;
}) {
  const client = useMemo(() => createWebsiteIntakeClient(officeClient), [officeClient]);
  const [filter, setFilter] = useState<WebsiteIntakeStatus | "all">("all");
  const [cursors, setCursors] = useState<readonly (WebsiteIntakeCursor | undefined)[]>([]);
  const [before, setBefore] = useState<WebsiteIntakeCursor>();
  const [items, setItems] = useState<readonly WebsiteIntakeItem[]>([]);
  const [next, setNext] = useState<WebsiteIntakeCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [refresh, setRefresh] = useState(0);
  const transitionKeys = useRef(new Map<string, string>());
  const [available, setAvailable] = useState<boolean>();

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      client.available(controller.signal).then(setAvailable).catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(errorMessage(error));
      });
    });
    return () => { active = false; controller.abort(); };
  }, [client, refresh, refreshToken]);

  const load = useCallback((signal?: AbortSignal) => {
    setLoading(true);
    setFailure(undefined);
    return client.list({
      limit: 25,
      ...(filter === "all" ? {} : { status: filter }),
      ...(before ? { before } : {}),
    }, signal).then((page) => {
      setItems(page.items);
      setNext(page.next);
    }).catch((error: unknown) => {
      if (!(signal?.aborted ?? false)) setFailure(errorMessage(error));
    }).finally(() => {
      if (!(signal?.aborted ?? false)) setLoading(false);
    });
  }, [before, client, filter]);

  useEffect(() => {
    if (available !== true) return;
    const controller = new AbortController();
    let active = true;
    queueMicrotask(() => {
      if (active) load(controller.signal).catch(() => undefined);
    });
    return () => { active = false; controller.abort(); };
  }, [available, load, refresh]);

  const transition = async (item: WebsiteIntakeItem, nextStatus: WebsiteIntakeStatus) => {
    if (nextStatus === item.status) return;
    const signature = `${item.id}:${String(item.revision)}:${nextStatus}`;
    const key = transitionKeys.current.get(signature) ?? `website-intake:${crypto.randomUUID()}`;
    transitionKeys.current.set(signature, key);
    setBusy((current) => new Set(current).add(item.id));
    setFailure(undefined);
    setNotice(undefined);
    try {
      const saved = await client.transition(item, nextStatus, key);
      transitionKeys.current.delete(signature);
      setItems((current) => filter !== "all" && saved.status !== filter
        ? current.filter((candidate) => candidate.id !== saved.id)
        : current.map((candidate) => candidate.id === saved.id ? saved : candidate));
      setNotice(`Saved ${contactName(saved)} as ${statusLabels[saved.status].toLowerCase()}.`);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy((current) => {
        const updated = new Set(current);
        updated.delete(item.id);
        return updated;
      });
    }
  };

  return <section className="website-submissions" aria-labelledby="website-submissions-title">
    <header>
      <div>
        <h2 id="website-submissions-title">Website submissions</h2>
        <p>Review enquiries, viewing requests and valuation requests received from the public website.</p>
      </div>
      <label>Show
        <select value={filter} disabled={loading} onChange={(event) => {
          setFilter(event.target.value as WebsiteIntakeStatus | "all");
          setBefore(undefined);
          setCursors([]);
          setNotice(undefined);
        }}>
          <option value="all">All statuses</option>
          {websiteIntakeStatuses.map((value) => <option value={value} key={value}>{statusLabels[value]}</option>)}
        </select>
      </label>
    </header>
    {failure && available !== true ? <><Status message={failure} error /><button type="button" className="secondary"
      onClick={() => { setFailure(undefined); setRefresh((value) => value + 1); }}>Try again</button></> : null}
    {available === false ? <Status message="The website submission inbox is not yet available for this workspace." /> : null}
    {available === undefined && !failure ? <Status message="Checking website submissions…" /> : null}
    {available === true ? <>
    <p className="website-submissions__note">Changing a status records staff triage only. It does not contact the submitter or confirm a viewing or valuation.</p>
    {failure ? <Status message={failure} error /> : null}
    {notice ? <Status message={notice} /> : null}
    {loading && items.length === 0 ? <Status message="Loading website submissions…" /> : null}
    {!loading && items.length === 0 && !failure ? <Status message={`No ${filter === "all" ? "website" : statusLabels[filter].toLowerCase()} submissions found.`} /> : null}
    {items.length > 0 ? <ol className="website-submissions__list">
      {items.map((item) => <li key={item.id} className="website-submissions__item">
        <header className="website-submissions__identity">
          <div><span>{requestKindLabels[item.requestKind]}</span><time dateTime={item.receivedAt}>{receivedAt(item.receivedAt)}</time></div>
          <h3>{contactName(item)}</h3>
          <span className={`website-submissions__status is-${item.status}`}>{statusLabels[item.status]}</span>
        </header>
        <div className="website-submissions__request">
          <p>{item.extractedRequest ?? "No request summary was supplied."}</p>
          {item.nextAction ? <p className="website-submissions__next"><strong>Next step</strong>{item.nextAction}</p> : null}
          {item.contact?.email || item.contact?.telephone ? <p className="website-submissions__contact">
            {[item.contact.email, item.contact.telephone].filter(Boolean).join(" · ")}
          </p> : null}
        </div>
        <div className="website-submissions__actions">
          <span><strong>Assigned to</strong> {item.assignedAgentId === null ? 'Unassigned' : item.assignedAgentName || 'Former staff member'}</span>
          {canOpenProspects && item.requestKind === "valuation_request" ? <a href={registerRecordHash("prospects", organisationId, item.id)} onClick={(event) => {
            event.preventDefault();
            onNavigate(registerRecordHash("prospects", organisationId, item.id));
          }}>Open prospect</a> : item.propertyId ? <a href={propertyHash(organisationId, item.propertyId)} onClick={(event) => {
            event.preventDefault();
            onNavigate(propertyHash(organisationId, item.propertyId ?? ""));
          }}>Open property</a> : <span>No linked property</span>}
          <label>Update status
            <select aria-label={`Status for ${contactName(item)}`} value={item.status} disabled={busy.has(item.id)}
              onChange={(event) => { transition(item, event.target.value as WebsiteIntakeStatus).catch(() => undefined); }}>
              {websiteIntakeStatuses.map((value) => <option value={value} key={value}>{statusLabels[value]}</option>)}
            </select>
          </label>
        </div>
        {canManagePrivacy ? <WebsiteSubmissionPrivacy client={client} item={item}
          onChanged={() => { setRefresh((value) => value + 1); }} /> : null}
      </li>)}
    </ol> : null}
    {items.length > 0 ? <nav className="website-submissions__pagination" aria-label="Website submission pages">
      {cursors.length > 0 ? <button type="button" className="secondary" disabled={loading} onClick={() => {
        setBefore(cursors.at(-1));
        setCursors((current) => current.slice(0, -1));
      }}>Newer</button> : null}
      {next ? <button type="button" className="secondary" disabled={loading} onClick={() => {
        setCursors((current) => [...current, before]);
        setBefore(next);
      }}>Older</button> : null}
      <button type="button" className="text-button" disabled={loading} onClick={() => { setRefresh((value) => value + 1); }}>Refresh</button>
    </nav> : failure ? <button type="button" className="secondary" disabled={loading} onClick={() => { setRefresh((value) => value + 1); }}>Try again</button> : null}
    </> : null}
  </section>;
}

export function WebsiteIntakeCapabilityPanel({
  client: officeClient,
  onChanged,
  peopleEnabled,
}: {
  readonly client: OfficeClient;
  readonly onChanged: () => void;
  readonly peopleEnabled: boolean;
}) {
  const client = useMemo(() => createWebsiteIntakeClient(officeClient), [officeClient]);
  const [capability, setCapability] = useState<WebsiteIntakeCapability>();
  const [qualificationRef, setQualificationRef] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const actionKey = useRef<{ readonly signature: string; readonly key: string } | undefined>(undefined);
  const load = useCallback(async (signal?: AbortSignal) => {
    const current = await client.getCapability(signal);
    setCapability(current);
    return current;
  }, [client]);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    queueMicrotask(() => {
      if (active) load(controller.signal).catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(errorMessage(error));
      });
    });
    return () => { active = false; controller.abort(); };
  }, [load]);
  const change = async () => {
    if (!capability || !confirmed || qualificationRef.trim().length === 0) return;
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    const enabled = !capability.enabled;
    const signature = JSON.stringify({ revision: capability.revision, enabled, qualificationRef: qualificationRef.trim() });
    if (actionKey.current?.signature !== signature) {
      actionKey.current = { signature, key: `website-intake-capability:${crypto.randomUUID()}` };
    }
    try {
      await client.setCapability({
        enabled,
        expectedEnabled: capability.enabled,
        expectedRevision: capability.revision,
        qualificationRef: qualificationRef.trim(),
      }, actionKey.current.key);
      const current = await load();
      actionKey.current = undefined;
      setQualificationRef("");
      setConfirmed(false);
      setNotice(current.enabled ? "Online website submissions enabled." : "Online website submissions disabled.");
      onChanged();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return <section className="website-intake-capability" aria-labelledby="website-intake-capability-title">
    <div className="website-intake-capability__heading"><div><h2 id="website-intake-capability-title">Submission form settings</h2>
      <p>Control whether public website forms can create new requests.</p></div>
      {capability ? <span className={`website-intake-capability__state${capability.enabled ? ' is-enabled' : ''}`}>{capability.enabled ? 'Forms enabled' : 'Forms disabled'}</span> : null}</div>
    {!peopleEnabled ? <Status message="People access must be approved before online submissions can be enabled, because submissions contain personal contact details. Existing public collection can still be disabled." /> : null}
    {!capability && !failure ? <Status message="Checking online submission access…" /> : null}
    {failure ? <Status message={failure} error /> : null}
    {notice ? <Status message={notice} /> : null}
    {capability ? <>
      {!capability.privacyReady ? <Status message="Website enquiry privacy handling is not ready, so new online submissions cannot be enabled." error /> : null}
      {capability.inheritedFromFullRelease ? <p>This access is inherited from the agency’s full CRM release.</p> : <form onSubmit={(event) => { event.preventDefault(); change().catch(() => undefined); }}>
        <label>{capability.enabled ? "Revocation reference" : "Approval reference"}
          <input value={qualificationRef} maxLength={500} required disabled={busy}
            onChange={(event) => { setQualificationRef(event.target.value); setConfirmed(false); }} />
        </label>
        <label className="website-intake-capability__confirmation"><input type="checkbox" checked={confirmed} disabled={busy}
          onChange={(event) => { setConfirmed(event.target.checked); }} />
          <span>I confirm that I am {capability.enabled ? "disabling new public submissions" : "enabling public forms to write enquiries into this agency’s CRM"}.</span>
        </label>
        <button type="submit" disabled={busy || !confirmed || qualificationRef.trim().length === 0
          || !capability.enabled && (!peopleEnabled || !capability.privacyReady)}>
          {busy ? "Saving…" : capability.enabled ? "Disable online submissions" : "Enable online submissions"}
        </button>
      </form>}
    </> : null}
  </section>;
}
