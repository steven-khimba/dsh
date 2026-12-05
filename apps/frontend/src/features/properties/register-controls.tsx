import { useEffect, useMemo, useRef, useState, type SubmitEvent, type ReactNode } from "react";
import type { StaffMember } from "../../adapters/people-client.js";
import type { CatalogueProperty, JsonRecord, PropertyClient } from "../../adapters/property-client.js";
import { createPropertyRegisterCreateRecovery, type PropertyRegisterCreateIdentity } from "../../adapters/property-register-create-recovery.js";
import { errorMessage, Status } from "./internal.js";
import { preparePendingCreate, type PendingCreate } from "./pending-create.js";
import type { PropertyRegisterClient } from "../../adapters/property-register-client.js";

export function RegisterLink({ href, navigate, children }: {
  readonly href: string;
  readonly navigate: (href: string) => void;
  readonly children: ReactNode;
}) {
  return <a href={href} onClick={(event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    navigate(href);
  }}>{children}</a>;
}

export function RegisterNavigation({ active, navigate }: {
  readonly active: "directory" | "prospects" | "valuations" | "tenancies";
  readonly navigate: (href: string) => void;
}) {
  return <nav className="property-register-nav" aria-label="Properties views">
    {([
      ["directory", "#properties", "Directory"],
      ["prospects", "#properties/prospects", "Prospects"],
      ["valuations", "#properties/valuations", "Valuations"],
      ["tenancies", "#properties/tenancies", "Tenancies"],
    ] as const).map(([id, href, label]) =>
      active === id
        ? <span key={id} aria-current="page">{label}</span>
        : <RegisterLink key={id} href={href} navigate={navigate}>{label}</RegisterLink>)}
  </nav>;
}

export function StaffPicker({ label, name, staff, value = "", required = false }: {
  readonly label: string;
  readonly name: string;
  readonly staff: readonly StaffMember[];
  readonly value?: string;
  readonly required?: boolean;
}) {
  const [selected, setSelected] = useState(value);
  return <label>{label}<select name={name} value={selected} required={required} onChange={(event) => { setSelected(event.target.value); }}>
    <option value="">{required ? "Select a team member" : "Unassigned"}</option>
    {selected && !staff.some((member) => member.id === selected) ? <option value={selected}>Previously assigned staff member</option> : null}
    {staff.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
  </select></label>;
}

export function RegisterCreateRecoveryNotice({ pending, busy, discard }: {
  readonly pending: boolean;
  readonly busy: boolean;
  readonly discard: () => void;
}) {
  if (!pending) return null;
  return <div className="property-register-recovery">
    <Status message="An earlier create request may already have succeeded. Re-enter the exact same details to retry it, or check the CRM register before starting another request." />
    <button type="button" className="secondary" disabled={busy} onClick={discard}>I checked CRM — clear saved retry</button>
  </div>;
}

export function RegisterPropertyPicker({ client, name = "propertyId", initial }: {
  readonly client: PropertyClient;
  readonly name?: string;
  readonly initial?: { readonly id: string; readonly address: string };
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(initial);
  const [results, setResults] = useState<readonly CatalogueProperty[]>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { request.current?.abort(); }, []);
  const search = async () => {
    if (!query.trim()) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setFeedback("");
    setResults(undefined);
    try {
      const response = await client.list({ query: query.trim(), limit: 8 }, controller.signal);
      if (!controller.signal.aborted) setResults(response.properties);
    } catch (error) {
      if (!controller.signal.aborted) setFeedback(errorMessage(error));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return <fieldset className="record-choice-field property-register-picker">
    <legend>CRM property</legend>
    {selected ? <div className="property-register-picker-selection">
      <span>{selected.address}</span>
      <button type="button" className="secondary" onClick={() => { setSelected(undefined); }}>Remove link</button>
      <input type="hidden" name={name} value={selected.id} />
    </div> : <>
      <div className="party-choice-search">
        <label>Address, Eircode or reference<input type="search" maxLength={200} value={query} onChange={(event) => {
          request.current?.abort();
          setQuery(event.target.value);
          setResults(undefined);
          setFeedback("");
          setBusy(false);
        }} onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); search().catch(() => undefined); }
        }} /></label>
        <button type="button" className="secondary" disabled={busy || !query.trim()} onClick={() => { search().catch(() => undefined); }}>
          {busy ? "Searching…" : "Search properties"}
        </button>
      </div>
      {results?.length ? <ul className="party-choice-results">{results.map((item) => <li key={item.id}><button type="button" className="secondary" onClick={() => {
        setSelected({ id: item.id, address: item.address || item.title });
        setResults(undefined);
      }}><strong>{item.address || item.title}</strong><small>{[item.editor?.address.postalCode, item.editor?.internalReference || item.id].filter(Boolean).join(" · ")}</small></button></li>)}</ul>
        : results ? <Status message="No properties found. You can continue with supplied details." /> : null}
      {feedback ? <Status message={feedback} error /> : null}
    </>}
  </fieldset>;
}

/** Retain the exact mutation identity while the user retries the same submission. */
export function useRegisterMutation(operation: PropertyRegisterClient, createRecovery?: PropertyRegisterCreateIdentity) {
  const [state, setState] = useState<{ readonly busy: boolean; readonly failure?: string }>({ busy: false });
  const [recoveryPending, setRecoveryPending] = useState(false);
  const receipt = useRef<PendingCreate | undefined>(undefined);
  const active = useRef<AbortController | undefined>(undefined);
  const recoveryOperation = createRecovery?.operation;
  const recoveryOrganisationId = createRecovery?.organisationId;
  const recoveryUserId = createRecovery?.userId;
  const recovery = useMemo(() => recoveryOperation && recoveryOrganisationId && recoveryUserId
    ? createPropertyRegisterCreateRecovery({ operation: recoveryOperation, organisationId: recoveryOrganisationId, userId: recoveryUserId })
    : undefined, [recoveryOperation, recoveryOrganisationId, recoveryUserId]);
  useEffect(() => () => { active.current?.abort(); active.current = undefined; }, []);
  useEffect(() => {
    let current = true;
    receipt.current = undefined;
    queueMicrotask(() => {
      if (!current) return;
      if (!recovery) { setRecoveryPending(false); return; }
      try { setRecoveryPending(recovery.inspect().state !== "none"); }
      catch (error) {
        setRecoveryPending(true);
        setState({ busy: false, failure: errorMessage(error) });
      }
    });
    return () => { current = false; };
  }, [recovery]);
  const run = async (name: string, submit: () => Promise<JsonRecord> | JsonRecord, onSuccess: (value: unknown) => void) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ busy: true });
    try {
      const input = await submit();
      controller.signal.throwIfAborted();
      if (recovery && name !== recoveryOperation) throw new Error("The CRM create recovery scope does not match this operation.");
      const intent = preparePendingCreate(receipt.current, name, input, () => input);
      receipt.current = intent;
      const persistent = recovery ? await recovery.reserve(intent.input) : undefined;
      const result = await operation(name, intent.input, { key: persistent?.key ?? intent.key, signal: controller.signal });
      if (!controller.signal.aborted) {
        onSuccess(result);
        let clearFailure: string | undefined;
        if (recovery && persistent) {
          try { recovery.confirm(persistent.key); setRecoveryPending(false); }
          catch { clearFailure = "The CRM record was saved, but this tab could not clear its retry marker. Check the register before creating another record."; }
        }
        receipt.current = undefined;
        setState({ busy: false, ...(clearFailure ? { failure: clearFailure } : {}) });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (recovery) {
          try { setRecoveryPending(recovery.inspect().state !== "none"); }
          catch { setRecoveryPending(true); }
        }
        setState({ busy: false, failure: errorMessage(error) });
      }
    } finally {
      if (active.current === controller) active.current = undefined;
    }
  };
  const discardRecovery = () => {
    if (!recovery || active.current) return;
    try {
      recovery.discard();
      receipt.current = undefined;
      setRecoveryPending(false);
      setState({ busy: false });
    } catch (error) { setState({ busy: false, failure: errorMessage(error) }); }
  };
  return { ...state, recoveryPending, discardRecovery, run };
}

export function submitRegisterFilters(event: SubmitEvent<HTMLFormElement>, onFilter: (input: FormData) => void) {
  event.preventDefault();
  onFilter(new FormData(event.currentTarget));
}

export function useRegisterResource<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ readonly read: typeof read; readonly attempt: number; readonly value?: T; readonly failure?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    read(controller.signal).then((value) => {
      if (!controller.signal.aborted) setState({ read, attempt, value });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setState({ read, attempt, failure: errorMessage(error) });
    });
    return () => { controller.abort(); };
  }, [attempt, read]);
  const current = state?.read === read && state.attempt === attempt ? state : undefined;
  return { data: current?.value, failure: current?.failure, loading: current === undefined, refresh: () => { setAttempt((value) => value + 1); } };
}
