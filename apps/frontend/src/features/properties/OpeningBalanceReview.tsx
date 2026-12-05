import { useCallback, useState } from "react";
import { downloadRegisterFile, registerObject, registerRecords, registerText, type PropertyRegisterClient } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation, useRegisterResource } from "./register-controls.js";

const euro = new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" });
type Row = ReturnType<typeof registerObject>;

export function OpeningBalanceReview(props: { readonly operation: PropertyRegisterClient; readonly userId: string }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => { setOpen(event.currentTarget.open); }}>
    <summary>Review ledger opening balances</summary>
    {open ? <Review {...props} /> : null}
  </details>;
}

function Review({ operation, userId }: { readonly operation: PropertyRegisterClient; readonly userId: string }) {
  const [page, setPage] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const status = registerObject(await operation("ledger.status", {}, { signal }));
    const opening = registerObject(status["opening"]);
    const revision = status["revision"];
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error("The CRM returned an invalid ledger revision.");
    }
    const accounts = registerRecords(status["accounts"]).map(registerObject);
    const active = status["active"] === true;
    if (!registerText(opening["snapshotDigest"])) return { revision, active, accounts };
    const batch = registerObject(await operation("ledger.opening.review", {}, { signal }));
    if (batch["snapshotDigest"] !== opening["snapshotDigest"] || batch["approvedAt"] !== opening["approvedAt"]) {
      throw new Error("The opening batch changed. Reload the review.");
    }
    return { revision, active, accounts, batch };
  }, [operation]);
  const resource = useRegisterResource(load);
  const mutation = useRegisterMutation(operation);
  if (resource.loading) return <Status message="Loading the opening batch…" />;
  if (resource.failure) return <div>
    <Status message={resource.failure} error />
    <button className="secondary" type="button" onClick={resource.refresh}>Reload review</button>
  </div>;
  if (!resource.data) return null;
  const { active, batch, revision, accounts: bankAccounts } = resource.data;
  const accountNames = new Map(bankAccounts.map(account => [registerText(account["id"]), registerText(account["name"])]));
  if (!batch) return <section>
    <Status message="No opening batch has been prepared." />
    {!active && bankAccounts.length ? <PrepareOpeningBatch operation={operation} revision={revision} onPrepared={resource.refresh} /> : null}
    {active || (bankAccounts.length > 0 && bankAccounts.every(account => account["opening_balance_cents"] === 0))
      ? <LedgerActivation key={revision} operation={operation} revision={revision} active={active} refresh={resource.refresh} /> : null}
  </section>;
  const accounts = registerRecords(batch["accounts"]).map(registerObject);
  const allocations = registerRecords(batch["allocations"]).map(registerObject);
  const rentReceivables = (Array.isArray(batch["rentReceivables"])
    ? registerRecords(batch["rentReceivables"]) : []).map(registerObject);
  const rentReceivableScopes = (Array.isArray(batch["rentReceivableScopes"])
    ? registerRecords(batch["rentReceivableScopes"]) : []).map(registerObject);
  const pageSize = 25;
  const printedAmount = (value: unknown) => typeof value === "number" ? euro.format(value / 100) : "Unavailable";
  return <section>
    <h3>Opening position at {registerText(batch["effectiveDate"])}</h3>
    <ul>{accounts.map(account => {
      const accountId = registerText(account["id"]);
      return <li key={accountId}>{accountNames.get(accountId) ?? accountId} · {printedAmount(account["openingBalanceCents"])}</li>;
    })}</ul>
    <h4>Bank and cutover evidence</h4>
    <OpeningEvidence evidence={batch["evidence"]} operation={operation} />
    <h4>Client money allocations</h4>
    <ul>{allocations.slice(page * pageSize, (page + 1) * pageSize).map(allocation => {
      const accountId = registerText(allocation["bankAccountId"]);
      const matter = registerText(allocation["matterId"]);
      return <li key={JSON.stringify([accountId, matter])}>
        {accountNames.get(accountId) ?? accountId} · {matter ?? "Unallocated"} · {printedAmount(allocation["amountCents"])}
        <OpeningEvidence evidence={allocation["evidence"]} operation={operation} />
      </li>;
    })}</ul>
    {allocations.length > pageSize ? <p>
      <button type="button" className="secondary" disabled={page === 0} onClick={() => { setPage(page - 1); }}>Previous allocations</button>
      {" "}{page + 1} of {Math.ceil(allocations.length / pageSize)}{" "}
      <button type="button" className="secondary" disabled={(page + 1) * pageSize >= allocations.length}
        onClick={() => { setPage(page + 1); }}>Next allocations</button>
    </p> : null}
    <h4>Legacy rent receivables</h4>
    {rentReceivableScopes.length ? <ul>{rentReceivableScopes.map(scope => <li key={String(scope["tenancyId"])}>
      Tenancy {registerText(scope["tenancyId"])} reviewed through {registerText(scope["reviewedThrough"])}
      <OpeningEvidence evidence={scope["evidence"]} operation={operation} />
    </li>)}</ul> : <p>No tenancy has reviewed zero-by-omission rent coverage.</p>}
    {rentReceivables.length ? <ul>{rentReceivables.map(receivable => <li key={String(receivable["chargeId"])}>
      {registerText(receivable["periodStart"])} to {registerText(receivable["periodEndExclusive"])} · {printedAmount(receivable["amountDueCents"])} due
      <OpeningEvidence evidence={receivable["evidence"]} operation={operation} />
    </li>)}</ul> : <p>No pre-cutover rent receivables are declared in this batch.</p>}
    {batch["approvedAt"] ? <>
      <Status message="Opening batch approved." />
      <LedgerActivation key={revision} operation={operation} revision={revision} active={active} refresh={resource.refresh} />
    </>
      : batch["preparedBy"] === userId ? <Status message="A different administrator must approve this batch." />
      : <form onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        mutation.run("ledger.opening.approve", () => ({
          expectedRevision: revision, snapshotDigest: batch["snapshotDigest"], reason: formText(form, "reason"),
        }), () => { setPage(0); resource.refresh(); }).catch(() => undefined);
      }}>
        <label><input type="checkbox" required />I checked these allocations and rent receivables against the official books.</label>
        <label>Review note <textarea name="reason" maxLength={1000} required /></label>
        <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
        <button type="submit" disabled={mutation.busy}>Approve opening batch</button>
      </form>}
    {!active ? <details>
      <summary>Replace opening batch</summary>
      <p>A replacement requires fresh approval by a second administrator.</p>
      <PrepareOpeningBatch operation={operation} revision={revision} onPrepared={() => { setPage(0); resource.refresh(); }} />
    </details> : null}
  </section>;
}

function OpeningEvidence({ evidence, operation }: { readonly evidence: unknown; readonly operation: PropertyRegisterClient }) {
  const download = useRegisterMutation(operation);
  if (!Array.isArray(evidence) || !evidence.length) return null;
  return <>
    <ul>{evidence.map(registerObject).map(proof => <li key={JSON.stringify([proof["documentId"], proof["documentVersion"], proof["source"]])}>
      <button type="button" className="secondary" disabled={download.busy} onClick={() => {
        download.run("document.content", () => ({ documentId: proof["documentId"] }), result => {
          const response = registerObject(result);
          const metadata = registerObject(response["document"]);
          const filename = registerText(metadata["filename"]);
          const bytes = registerText(response["contentBase64"]);
          if (!filename || !bytes || metadata["id"] !== proof["documentId"] || metadata["revision"] !== proof["documentVersion"]
            || metadata["digest"] !== proof["digest"]) {
            throw new Error("The evidence does not match the reviewed document version.");
          }
          downloadRegisterFile(filename, bytes);
        }).catch(() => undefined);
      }}>{registerText(proof["sourceRef"]) ?? "Open evidence"} · version {String(proof["documentVersion"])}</button>
    </li>)}</ul>
    <Status message={download.failure ?? ""} error={Boolean(download.failure)} />
  </>;
}

function PrepareOpeningBatch({ operation, revision, onPrepared }: {
  readonly operation: PropertyRegisterClient;
  readonly revision: number;
  readonly onPrepared: () => void;
}) {
  const mutation = useRegisterMutation(operation);
  return <form onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    mutation.run("ledger.opening.prepare", async () => {
      const file = form.get("manifest");
      if (!(file instanceof File) || file.size === 0 || file.size > 5 * 1024 * 1024)
        throw new Error("Choose an opening manifest up to 5 MB.");
      const manifest: Row = registerObject(JSON.parse(await file.text()) as unknown);
      if (Object.keys(manifest).some(key => !["effectiveDate", "allocations", "rentReceivableScopes", "rentReceivables", "evidence"].includes(key)))
        throw new Error("The opening manifest may contain effectiveDate, allocations, rentReceivableScopes, rentReceivables and evidence only.");
      return { ...manifest, expectedRevision: revision };
    }, onPrepared).catch(() => undefined);
  }}>
    <label>Reconciled opening manifest <input type="file" name="manifest" accept=".json,application/json" required disabled={mutation.busy} /></label>
    <p>Use the manifest from the official books, including the cutover date, client-money allocations, exact legacy rent receivables and reviewed CRM evidence references.</p>
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
    <button type="submit" className="secondary" disabled={mutation.busy}>Prepare opening batch</button>
  </form>;
}

function LedgerActivation({ operation, revision, active, refresh }: {
  readonly operation: PropertyRegisterClient;
  readonly revision: number;
  readonly active: boolean;
  readonly refresh: () => void;
}) {
  const [proposalId, setProposalId] = useState<string>();
  const mutation = useRegisterMutation(operation);
  if (active) return <Status message="Supporting ledger is active." />;
  return <>
    <button type="button" className="secondary" disabled={mutation.busy} onClick={() => {
      mutation.run("ledger.activate", () => ({ expectedRevision: revision, ...(proposalId ? { proposalId } : {}) }), result => {
        if (proposalId) { refresh(); return; }
        const id = registerText(registerObject(result)["proposalId"]);
        if (!id) throw new Error("The CRM did not return an opening activation proposal.");
        setProposalId(id);
      }).catch(() => undefined);
    }}>{proposalId ? "Confirm ledger activation" : "Review ledger activation"}</button>
    {proposalId ? <button type="button" className="secondary" disabled={mutation.busy} onClick={() => { setProposalId(undefined); }}>Cancel activation</button> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </>;
}
