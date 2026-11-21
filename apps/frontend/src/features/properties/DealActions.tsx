import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../adapters/property-client.js";
import {
  localDateTimeInputIso,
  localDateTimeInputValue,
} from "../../shared/date-time.js";
import { humanise } from "./model.js";
import {
  errorMessage,
  formText,
  jsonRecord,
  Status,
  stringValue,
} from "./internal.js";
import { preparePendingCreate, type PendingCreate } from "./pending-create.js";

export interface DealNamedChoice {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
}

export interface DealActionChoices {
  readonly people: readonly DealNamedChoice[];
  readonly documents: readonly DealNamedChoice[];
  readonly loading?: boolean;
  readonly failure?: string;
}

const formValues = (values: FormData, name: string): readonly string[] =>
  values.getAll(name).filter((value): value is string => typeof value === "string" && value.length > 0);

export function DocumentChoices({ name, label, choices, defaultIds = [], single = false, disabled = false }: {
  readonly name: string;
  readonly label: string;
  readonly choices: readonly DealNamedChoice[];
  readonly defaultIds?: readonly string[];
  readonly single?: boolean;
  readonly disabled?: boolean;
}) {
  if (single) return <label>{label}<select name={name} defaultValue="" disabled={disabled}><option value="">No document selected</option>{choices.map((choice) => <option value={choice.id} key={choice.id}>{choice.label}{choice.detail ? ` — ${choice.detail}` : ""}</option>)}</select></label>;
  const availableIds = new Set(choices.map((choice) => choice.id));
  const unavailable = defaultIds.filter((id) => !availableIds.has(id));
  return <fieldset className="record-choice-field" disabled={disabled}><legend>{label}</legend>
    {choices.length ? choices.map((choice) => <label className="confirm-field" key={choice.id}><input type="checkbox" name={name} value={choice.id} defaultChecked={defaultIds.includes(choice.id)} /><span><strong>{choice.label}</strong>{choice.detail ? <small>{choice.detail}</small> : null}</span></label>) : <p>No CRM documents are available in this work context.</p>}
    {unavailable.map((id) => <input type="hidden" name={name} value={id} key={id} />)}
    {unavailable.length ? <small>{unavailable.length === 1 ? "One previously linked document is no longer available and will be retained." : `${String(unavailable.length)} previously linked documents are no longer available and will be retained.`}</small> : null}
  </fieldset>;
}

export function PartySearchPicker({ client, label, name, single = false, initial = [] }: {
  readonly client: PropertyClient;
  readonly label: string;
  readonly name: string;
  readonly single?: boolean;
  readonly initial?: readonly DealNamedChoice[];
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly DealNamedChoice[]>([]);
  const [selected, setSelected] = useState<readonly DealNamedChoice[]>(initial);
  const [feedback, setFeedback] = useState("");
  const [searching, setSearching] = useState(false);
  const generation = useRef(0);
  const searchRequest = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => {
    generation.current += 1;
    searchRequest.current?.abort();
  }, []);
  const search = async () => {
    const term = query.trim();
    if (!term || searching) return;
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    const requestGeneration = ++generation.current;
    setSearching(true); setFeedback(""); setResults([]);
    try {
      const found = await client.searchParties(term, controller.signal);
      if (requestGeneration !== generation.current) return;
      setResults(found.filter((choice) => !selected.some((item) => item.id === choice.id)).map((choice) => ({ id: choice.id, label: choice.name, ...(choice.detail ? { detail: choice.detail } : {}) })));
      if (!found.length) setFeedback("No matching People records found.");
    } catch (error) {
      if (requestGeneration === generation.current) setFeedback(errorMessage(error));
    } finally {
      if (requestGeneration === generation.current) setSearching(false);
    }
  };
  return <fieldset className="record-choice-field party-choice-field"><legend>{label}</legend>
    {selected.length ? <ul>{selected.map((choice) => <li key={choice.id}><span><strong>{choice.label}</strong>{choice.detail ? <small>{choice.detail}</small> : null}</span><button type="button" className="secondary" onClick={() => { setSelected((current) => current.filter((item) => item.id !== choice.id)); }}>Remove</button><input type="hidden" name={name} value={choice.id} /></li>)}</ul> : <p>No {label.toLowerCase()} selected.</p>}
    <div className="party-choice-search"><label>Find {label.toLowerCase()}<input type="search" maxLength={200} value={query} onChange={(event) => { generation.current += 1; searchRequest.current?.abort(); setSearching(false); setQuery(event.target.value); setResults([]); setFeedback(""); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); search().catch(() => undefined); } }} /></label><button type="button" className="secondary" disabled={searching || !query.trim()} onClick={() => { search().catch(() => undefined); }}>{searching ? "Searching…" : "Search People"}</button></div>
    {results.length ? <ul className="party-choice-results">{results.map((choice) => <li key={choice.id}><button type="button" className="secondary" onClick={() => { setSelected((current) => single ? [choice] : [...current, choice]); setResults((current) => current.filter((item) => item.id !== choice.id)); }}><strong>{choice.label}</strong>{choice.detail ? <small>{choice.detail}</small> : null}</button></li>)}</ul> : null}
    {feedback ? <Status message={feedback} error={!feedback.startsWith("No matching")} /> : null}
  </fieldset>;
}

export function OfferActions({
  client,
  record,
  instruction,
  choices,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly instruction: PropertyInstruction | null;
  readonly choices?: DealActionChoices;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const state = stringValue(record.data, "state");
  const run = async (operation: string, input: JsonRecord) => {
    if (inFlight.current) return;
    inFlight.current = true;
    pending.current = preparePendingCreate(
      pending.current,
      "offer",
      { operation, input },
      () => input,
    );
    const request = pending.current;
    setBusy(true);
    try {
      await client.mutate(operation, request.input, request.key);
      pending.current = undefined;
      setFeedback("Offer updated.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const nextStates: Readonly<Record<string, readonly string[]>> = {
    received: ["communicated", "withdrawn", "expired"],
    communicated: [
      "accepted",
      "rejected",
      "withdrawn",
      "expired",
      "superseded",
    ],
  };
  const clientIds = [
    instruction?.data["clientPartyIds"],
    instruction?.data["authorisedRepresentativePartyIds"],
  ].flatMap((value) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [],
  );
  const clientChoices = choices?.people.filter((choice) => clientIds.includes(choice.id)) ?? [];
  const missingClientCount = new Set(clientIds.filter((id) => !clientChoices.some((choice) => choice.id === id))).size;
  const documentChoices = choices?.documents ?? [];
  const amendments = record.data["amendments"];
  const latestAmendment: unknown = Array.isArray(amendments)
    ? (amendments as unknown[]).at(-1)
    : undefined;
  const latest = jsonRecord(latestAmendment);
  const terms = Object.keys(latest).length
    ? jsonRecord(latest["revised"])
    : jsonRecord(record.data["original"]);
  const amountCents =
    typeof terms["amountCents"] === "number" ? terms["amountCents"] : 0;
  const termsConditions = Array.isArray(terms["conditions"])
    ? terms["conditions"].filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const termsEvidence = Array.isArray(terms["evidenceDocumentIds"])
    ? terms["evidenceDocumentIds"].filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  return (
    <details className="record-actions">
      <summary>Manage offer</summary>
      <Status
        message={feedback}
        error={Boolean(feedback && !feedback.endsWith("updated."))}
      />
      {choices?.loading ? <Status message="Loading named People and document choices…" /> : null}
      {choices?.failure ? <Status message={choices.failure} error /> : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const selected = values
            .getAll("clientPartyId")
            .filter((value): value is string => typeof value === "string");
          if (!selected.length) {
            setFeedback(
              "Select at least one notified client or representative.",
            );
            return;
          }
          run("offer.notify_client", {
            id: record.id,
            expectedRevision: record.revision,
            clientPartyIds: selected,
            evidenceDocumentId: formText(values, "evidence") || null,
            response: formText(values, "response") || null,
          }).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <h3>Record client notification</h3>
        {clientChoices.map((choice) => (
          <label className="confirm-field" key={choice.id}>
            <input type="checkbox" name="clientPartyId" value={choice.id} />
            <span><strong>{choice.label}</strong>{choice.detail ? <small>{choice.detail}</small> : null}</span>
          </label>
        ))}
        {!clientChoices.length && !choices?.loading ? <p>No named clients or representatives are available in the current property relationships.</p> : null}
        {missingClientCount ? <small>{missingClientCount === 1 ? "One instruction contact is no longer available in the property relationships." : `${String(missingClientCount)} instruction contacts are no longer available in the property relationships.`}</small> : null}
        <label>
          Client response
          <textarea name="response" rows={2} />
        </label>
        <DocumentChoices name="evidence" label="Evidence document" choices={documentChoices} single />
        <label className="confirm-field">
          <input type="checkbox" required />I confirm the selected client was
          notified outside CRM.
        </label>
        <button type="submit" disabled={busy}>Record notification</button>
      </form>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          run("offer.acknowledge", {
            id: record.id,
            expectedRevision: record.revision,
            evidenceDocumentId: formText(values, "evidence") || null,
          }).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <h3>Record written acknowledgement</h3>
        <DocumentChoices name="evidence" label="Evidence document" choices={documentChoices} single />
        <label className="confirm-field">
          <input type="checkbox" required />I confirm a written acknowledgement
          was sent.
        </label>
        <button type="submit" disabled={busy}>Record acknowledgement</button>
      </form>
      {["received", "communicated"].includes(state) ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const originalExpiresAt =
              typeof terms["expiresAt"] === "string"
                ? terms["expiresAt"]
                : null;
            let expiresAt: string | null;
            try {
              expiresAt = localDateTimeInputIso(
                formText(values, "expiresAt"),
                originalExpiresAt,
              );
            } catch (error) {
              setFeedback(errorMessage(error));
              return;
            }
            run("offer.amend", {
              id: record.id,
              expectedRevision: record.revision,
              amendment: {
                amountCents: Math.round(
                  Number(formText(values, "amount")) * 100,
                ),
                conditions: formText(values, "conditions")
                  .split(/\r?\n/u)
                  .map((value) => value.trim())
                  .filter(Boolean),
                expiresAt,
                evidenceDocumentIds: formValues(values, "evidence"),
              },
              reason: formText(values, "reason") || null,
            }).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>Record amended terms</h3>
          <label>
            Revised amount (€)
            <input
              name="amount"
              type="number"
              min="0"
              step="0.01"
              required
              defaultValue={String(amountCents / 100)}
            />
          </label>
          <label>
            Conditions
            <textarea
              name="conditions"
              rows={2}
              defaultValue={termsConditions.join("\n")}
            />
          </label>
          <label>
            Expires
            <input
              name="expiresAt"
              type="datetime-local"
              defaultValue={localDateTimeInputValue(
                typeof terms["expiresAt"] === "string"
                  ? terms["expiresAt"]
                  : null,
              )}
            />
          </label>
          <DocumentChoices name="evidence" label="Evidence documents" choices={documentChoices} defaultIds={termsEvidence} />
          <label>
            Reason
            <textarea name="reason" rows={2} />
          </label>
          <label className="confirm-field">
            <input type="checkbox" required />I confirm these revised terms were
            received.
          </label>
          <button type="submit" disabled={busy}>Record amendment</button>
        </form>
      ) : null}
      {nextStates[state]?.length ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            run("offer.transition", {
              id: record.id,
              expectedRevision: record.revision,
              state: formText(values, "state"),
              reason: formText(values, "reason") || null,
            }).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>Change offer state</h3>
          <label>
            New state
            <select name="state">
              {nextStates[state].map((value) => (
                <option value={value} key={value}>
                  {humanise(value)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Reason or context
            <textarea name="reason" rows={2} />
          </label>
          <label className="confirm-field">
            <input type="checkbox" required />I confirm notification and
            acknowledgement records are complete.
          </label>
          <button type="submit" disabled={busy}>Change state</button>
        </form>
      ) : null}
      {state === "accepted" && instruction?.serviceType === "sale" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            run("sale.start", {
              instructionId: instruction.id,
              instructionExpectedRevision: instruction.revision,
              acceptedOfferId: record.id,
              acceptedOfferExpectedRevision: record.revision,
              sellerSolicitorPartyIds: formValues(values, "sellerSolicitors"),
              buyerSolicitorPartyIds: formValues(values, "buyerSolicitors"),
              depositExpectedCents: formText(values, "deposit")
                ? Math.round(Number(formText(values, "deposit")) * 100)
                : null,
              financeStatus: formText(values, "finance") || null,
              chainStatus: formText(values, "chain") || null,
              targetClosingDate: formText(values, "target") || null,
            }).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>Start sale transaction</h3>
          <label>
            Expected deposit (€)
            <input name="deposit" type="number" min="0" step="0.01" />
          </label>
          <label>
            Target closing date
            <input name="target" type="date" />
          </label>
          <label>
            Finance status
            <input name="finance" />
          </label>
          <label>
            Chain status
            <input name="chain" />
          </label>
          <PartySearchPicker client={client} label="Seller solicitor" name="sellerSolicitors" />
          <PartySearchPicker client={client} label="Buyer solicitor" name="buyerSolicitors" />
          <label className="confirm-field">
            <input type="checkbox" required />I confirm this accepted offer
            should open the sale transaction.
          </label>
          <button type="submit" disabled={busy}>Start sale transaction</button>
        </form>
      ) : null}
    </details>
  );
}

export function TransactionActions({
  client,
  record,
  instruction,
  choices: namedChoices,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly instruction: PropertyInstruction | null;
  readonly choices?: DealActionChoices;
  readonly onSaved: () => void;
}) {
  const sale = record.kind === "sale_transaction";
  const current = stringValue(record.data, "stage");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const paths: Readonly<Record<string, readonly string[]>> = sale
    ? {
        sale_agreed: ["contracts_issued"],
        contracts_issued: ["contracts_signed"],
        contracts_signed: ["closing_scheduled"],
        closing_scheduled: ["completed"],
      }
    : {
        application: ["checks", "withdrawn", "rejected"],
        checks: ["approved", "withdrawn", "rejected"],
        approved: ["agreement_signed", "withdrawn", "rejected"],
        agreement_signed: ["commenced", "withdrawn"],
      };
  const choices = paths[current] ?? [];
  if (!choices.length) return null;
  const run = async (operation: string, input: JsonRecord) => {
    if (inFlight.current) return;
    inFlight.current = true;
    pending.current = preparePendingCreate(
      pending.current,
      sale ? "sale" : "letting",
      { operation, input },
      () => input,
    );
    const request = pending.current;
    setBusy(true);
    try {
      await client.mutate(operation, request.input, request.key);
      // The mutation is known to have committed. Clear its retry identity before
      // refresh/navigation callbacks, which may fail independently.
      pending.current = undefined;
      setFeedback("Transaction updated.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const stage = formText(values, "stage");
    const evidence = formValues(values, "evidence");
    const target = formText(values, "target") || null;
    const actual = formText(values, "actual") || null;
    const signed = formText(values, "signed") || null;
    const term = formText(values, "term").trim() || null;
    if (sale && stage === "closing_scheduled" && !target) {
      setFeedback("Enter the target closing date.");
      return;
    }
    if (sale && stage === "completed" && (!actual || !evidence.length)) {
      setFeedback("Completion requires the actual closing date and evidence.");
      return;
    }
    if (
      !sale &&
      ["agreement_signed", "commenced"].includes(stage) &&
      (!signed || !term)
    ) {
      setFeedback("A signed agreement requires its date and term information.");
      return;
    }
    if (!sale && stage === "commenced" && (!target || !evidence.length)) {
      setFeedback("Commencement requires its date and handover evidence.");
      return;
    }
    const input = sale
      ? {
          id: record.id,
          expectedRevision: record.revision,
          stage,
          targetClosingDate: target,
          actualClosingDate: actual,
          completionEvidenceDocumentIds: evidence,
        }
      : {
          id: record.id,
          expectedRevision: record.revision,
          stage,
          intendedCommencementDate: target,
          agreementSignedDate: signed,
          termDescription: term,
          handoverEvidenceDocumentIds: evidence,
        };
    await run(sale ? "sale.progress" : "letting.progress", input);
  };
  return (
    <details className="record-actions">
      <summary>Progress transaction</summary>
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <label>
          Next stage
          <select name="stage">
            {choices.map((value) => (
              <option key={value} value={value}>
                {humanise(value)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {sale ? "Target closing date" : "Intended commencement date"}
          <input
            type="date"
            name="target"
            defaultValue={stringValue(
              record.data,
              sale ? "targetClosingDate" : "intendedCommencementDate",
            )}
          />
        </label>
        {sale ? (
          <label>
            Actual closing date
            <input
              type="date"
              name="actual"
              defaultValue={stringValue(record.data, "actualClosingDate")}
            />
          </label>
        ) : (
          <>
            <label>
              Agreement signed date
              <input
                type="date"
                name="signed"
                defaultValue={stringValue(record.data, "agreementSignedDate")}
              />
            </label>
            <label>
              Term information
              <input
                name="term"
                defaultValue={stringValue(record.data, "termDescription")}
              />
            </label>
          </>
        )}
        <DocumentChoices name="evidence" label={`${sale ? "Completion" : "Handover"} evidence documents`} choices={namedChoices?.documents ?? []} />
        <label className="confirm-field">
          <input type="checkbox" required />I confirm these dates, stage and
          evidence references are accurate.
        </label>
        <Status
          message={feedback}
          error={Boolean(feedback && !feedback.endsWith("updated."))}
        />
        <button type="submit" disabled={busy}>Save transaction progress</button>
      </form>
      {sale && current !== "completed" && instruction ? (
        <form
          className="danger"
          onSubmit={(event) => {
            event.preventDefault();
            const reason = formText(
              new FormData(event.currentTarget),
              "reason",
            ).trim();
            run("sale.fall_through", {
              id: record.id,
              expectedRevision: record.revision,
              instructionExpectedRevision: instruction.revision,
              reason,
            }).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>Sale fell through</h3>
          <label>
            Reason
            <textarea name="reason" required maxLength={2000} />
          </label>
          <label className="confirm-field">
            <input type="checkbox" required />I confirm this instruction should
            return to marketing.
          </label>
          <button type="submit" className="secondary" disabled={busy}>
            Record fall-through
          </button>
        </form>
      ) : null}
    </details>
  );
}
