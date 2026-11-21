import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../adapters/property-client.js";
import { localDateTimeInputIso } from "../../shared/date-time.js";
import { recordMeta, recordTitle, splitIds } from "./model.js";
import { errorMessage, formText, Status } from "./internal.js";
import { DocumentChoices, type DealNamedChoice } from "./DealActions.js";
import { VisibilityBadge } from "../../shared/VisibilityBadge.js";
import { currentDublinDateTimeInput } from "./viewing-workflow.js";
import {
  preparePendingCreate,
  type PendingCreate,
} from "./pending-create.js";

export function Composer({
  kind,
  client,
  property,
  instruction,
  onSaved,
  openRequest,
  id,
}: {
  readonly kind: "task" | "activity";
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly instruction: PropertyInstruction | null;
  readonly onSaved: () => void;
  readonly openRequest?: number;
  readonly id?: string;
}) {
  const [feedback, setFeedback] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (openRequest === undefined || !details.current) return;
    details.current.open = true;
    details.current.querySelector("summary")?.focus({ preventScroll: true });
    details.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [openRequest]);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const dueAt = formText(values, "dueAt");
    const selectedInstruction =
      formText(values, "destination") === "instruction" ? instruction : null;
    const operation = kind === "task" ? "task.create" : "activity.create";
    const input =
      kind === "task"
        ? {
            data: {
              title: formText(values, "title").trim(),
              description: formText(values, "description").trim() || null,
              assignedTo: null,
              dueAt: localDateTimeInputIso(dueAt),
              status: "open",
              linkedRecordKind: selectedInstruction
                ? "instruction"
                : "property",
              linkedRecordId: selectedInstruction?.id ?? property.id,
            },
          }
        : {
            data: {
              type: "saved_note",
              linkedRecordKind: selectedInstruction
                ? "instruction"
                : "property",
              linkedRecordId: selectedInstruction?.id ?? property.id,
              summary: formText(values, "summary").trim(),
              details: {},
              sourceConversationId: null,
              explicitlySaved: true,
            },
          };
    pending.current = preparePendingCreate(
      pending.current,
      kind,
      { operation, input },
      () => input,
    );
    creatingRef.current = true;
    setCreating(true);
    setFeedback("");
    let saved = false;
    try {
      await client.mutate(operation, pending.current.input, pending.current.key);
      pending.current = undefined;
      saved = true;
      form.reset();
      setFeedback(kind === "task" ? "Task created." : "Shared note saved.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (saved) onSaved();
  };
  return (
    <details className="property-composer" ref={details} id={id}>
      <summary>{kind === "task" ? "Create task" : "Save shared note"}</summary>
      <VisibilityBadge visibility="shared" />
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        {kind === "task" ? (
          <>
            <label>
              Title
              <input
                name="title"
                required
                maxLength={300}
                disabled={creating}
              />
            </label>
            <label>
              Description
              <textarea name="description" rows={3} disabled={creating} />
            </label>
            <label>
              Due
              <input name="dueAt" type="datetime-local" disabled={creating} />
            </label>
          </>
        ) : (
          <label>
            Note
            <textarea
              name="summary"
              required
              maxLength={2000}
              rows={4}
              disabled={creating}
            />
          </label>
        )}
        {instruction ? (
          <label>
            Save against
            <select
              name="destination"
              defaultValue="instruction"
              disabled={creating}
            >
              <option value="instruction">Current instruction</option>
              <option value="property">Property-wide</option>
            </select>
          </label>
        ) : null}
        <Status
          message={feedback}
          error={feedback !== "" && !feedback.endsWith(".")}
        />
        <button type="submit" disabled={creating}>
          {creating
            ? kind === "task"
              ? "Creating…"
              : "Saving…"
            : kind === "task"
              ? "Create task"
              : "Save note"}
        </button>
      </form>
    </details>
  );
}

export function OfferComposer({
  client,
  propertyId,
  instruction,
  userId,
  onSaved,
  openRequest,
  id,
}: {
  readonly client: PropertyClient;
  readonly propertyId: string;
  readonly instruction: PropertyInstruction;
  readonly userId: string;
  readonly onSaved: () => void;
  readonly openRequest?: number;
  readonly id?: string;
}) {
  const [query, setQuery] = useState("");
  const [parties, setParties] = useState<
    readonly { readonly id: string; readonly name: string }[]
  >([]);
  const [party, setParty] = useState<{
    readonly id: string;
    readonly name: string;
  }>();
  const [feedback, setFeedback] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (openRequest === undefined || !details.current) return;
    details.current.open = true;
    details.current.querySelector("summary")?.focus({ preventScroll: true });
    details.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [openRequest]);
  const searchGeneration = useRef(0);
  const documentScope = `${propertyId}\u0000${instruction.id}`;
  const [documentState, setDocumentState] = useState<{
    readonly scope: string;
    readonly choices: readonly DealNamedChoice[];
    readonly failure?: string;
  }>();
  useEffect(() => {
    if (instruction.serviceType !== "sale") return;
    let active = true;
    const controller = new AbortController();
    const load = async (): Promise<readonly DealNamedChoice[]> => {
      const documents: WorkRecord[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const next = await client.listWork(
          propertyId,
          "documents",
          instruction.id,
          cursor,
          controller.signal,
        );
        if (!active) return [];
        documents.push(...next.items.filter((item) => item.kind === "document"));
        cursor = next.next ?? undefined;
        if (cursor) {
          if (cursors.has(cursor)) throw new Error("The CRM repeated a document page cursor.");
          cursors.add(cursor);
        }
      } while (cursor);
      return documents.map((item) => ({
        id: item.id,
        label: typeof item.data["filename"] === "string" ? item.data["filename"] : recordTitle(item),
        detail: recordMeta(item),
      }));
    };
    load().then((choices) => {
      if (active) setDocumentState({ scope: documentScope, choices });
    }).catch((error: unknown) => {
      if (active) setDocumentState({ scope: documentScope, choices: [], failure: errorMessage(error) });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [client, documentScope, instruction.id, instruction.serviceType, propertyId]);
  const documentChoices = documentState?.scope === documentScope
    ? documentState.choices
    : [];
  const documentFailure = documentState?.scope === documentScope
    ? documentState.failure
    : undefined;
  const documentsLoading = documentState?.scope !== documentScope;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    const form = event.currentTarget;
    if (!party) {
      setFeedback("Search for and select the offering party.");
      return;
    }
    const values = new FormData(form);
    const amount = Number(formText(values, "amount"));
    if (!Number.isFinite(amount) || amount < 0) {
      setFeedback("Enter a valid offer amount.");
      return;
    }
    let receivedAt: string | null;
    let expiresAt: string | null;
    try {
      receivedAt = localDateTimeInputIso(formText(values, "receivedAt"));
      expiresAt = localDateTimeInputIso(formText(values, "expiresAt"));
    } catch (error) {
      setFeedback(errorMessage(error));
      return;
    }
    if (!receivedAt) {
      setFeedback("Enter when the offer was received.");
      return;
    }
    const data = {
      instructionId: instruction.id,
      offeringPartyId: party.id,
      receivedAt,
      receivedChannel: formText(values, "channel").trim(),
      receivingStaffId: userId,
      original: {
        amountCents: Math.round(amount * 100),
        conditions: formText(values, "conditions")
          .split(/\r?\n/u)
          .map((value) => value.trim())
          .filter(Boolean),
        expiresAt,
        recordedAt: receivedAt,
        recordedBy: userId,
        evidenceDocumentIds: values
          .getAll("evidence")
          .filter((value): value is string => typeof value === "string" && value.length > 0),
      },
      amendments: [],
      writtenAcknowledgements: [],
      clientNotifications: [],
      state: "received",
      stateHistory: [
        { state: "received", at: receivedAt, by: userId, reason: null },
      ],
    };
    const input = { data };
    pending.current = preparePendingCreate(
      pending.current,
      "offer",
      input,
      () => input,
    );
    creatingRef.current = true;
    setCreating(true);
    setFeedback("");
    let saved = false;
    try {
      await client.mutate(
        "offer.create",
        pending.current.input,
        pending.current.key,
      );
      pending.current = undefined;
      saved = true;
      form.reset();
      setParty(undefined);
      setParties([]);
      setQuery("");
      searchGeneration.current += 1;
      setFeedback("Offer recorded.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (saved) onSaved();
  };
  if (instruction.serviceType !== "sale") return null;
  return (
    <details className="property-composer" ref={details} id={id}>
      <summary>Record offer</summary>
      <VisibilityBadge visibility="shared" />
      <div className="party-search">
        <label>
          Offering party
          <input
            type="search"
            maxLength={200}
            value={query}
            disabled={creating}
            onChange={(event) => {
              searchGeneration.current += 1;
              setQuery(event.target.value);
              setParties([]);
              setParty(undefined);
            }}
          />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={creating}
          onClick={() => {
            const requestGeneration = ++searchGeneration.current;
            setParties([]);
            setParty(undefined);
            client
              .searchParties(query)
              .then((results) => {
                if (searchGeneration.current === requestGeneration)
                  setParties(results);
              })
              .catch((error: unknown) => {
                if (searchGeneration.current === requestGeneration)
                  setFeedback(errorMessage(error));
              });
          }}
        >
          Search People
        </button>
        {parties.map((candidate) => (
          <button
            type="button"
            className="secondary"
            aria-pressed={candidate.id === party?.id}
            key={candidate.id}
            disabled={creating}
            onClick={() => {
              setParty(candidate);
            }}
          >
            {candidate.name}
          </button>
        ))}
      </div>
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <label>
          Amount (€)
          <input
            name="amount"
            type="number"
            min="0"
            step="0.01"
            required
            disabled={creating}
          />
        </label>
        <label>
          Received at
          <input
            name="receivedAt"
            type="datetime-local"
            required
            defaultValue={currentDublinDateTimeInput()}
            disabled={creating}
          />
        </label>
        <label>
          Channel
          <select name="channel" defaultValue="Phone" required disabled={creating}>
            <option value="Phone">Phone</option>
            <option value="In person">In person</option>
            <option value="Email">Email</option>
            <option value="Online">Online</option>
          </select>
        </label>
        <label>
          Expires
          <input name="expiresAt" type="datetime-local" disabled={creating} />
        </label>
        <label>
          Conditions
          <textarea name="conditions" rows={3} disabled={creating} />
        </label>
        {documentsLoading ? <Status message="Loading named evidence documents…" /> : null}
        {documentFailure ? <Status message={documentFailure} error /> : null}
        <DocumentChoices
          name="evidence"
          label="Evidence documents"
          choices={documentChoices}
          disabled={creating}
        />
        <label className="confirm-field">
          <input type="checkbox" required disabled={creating} />I confirm this
          offer and its terms were received from the selected party.
        </label>
        <Status
          message={
            party ? `Offering party: ${party.name}. ${feedback}` : feedback
          }
          error={Boolean(feedback && !feedback.endsWith("recorded."))}
        />
        <button type="submit" disabled={creating}>
          {creating ? "Recording…" : "Record offer"}
        </button>
      </form>
    </details>
  );
}

export function LettingComposer({
  client,
  instruction,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly instruction: PropertyInstruction;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const rent = Number(formText(values, "rent"));
    const landlords = splitIds(formText(values, "landlords"));
    const tenants = splitIds(formText(values, "tenants"));
    if (!landlords.length || !tenants.length || !Number.isFinite(rent)) {
      setFeedback(
        "Enter at least one landlord and tenant People ID and a valid agreed rent.",
      );
      return;
    }
    const input = {
      instructionId: instruction.id,
      instructionExpectedRevision: instruction.revision,
      acceptedOfferId: null,
      acceptedOfferExpectedRevision: null,
      landlordPartyIds: landlords,
      tenantPartyIds: tenants,
      guarantorPartyIds: splitIds(formText(values, "guarantors")),
      agreedRentCents: Math.round(rent * 100),
      rentFrequency: formText(values, "frequency"),
      depositCents: formText(values, "deposit")
        ? Math.round(Number(formText(values, "deposit")) * 100)
        : null,
      intendedCommencementDate: formText(values, "commencement") || null,
      termDescription: formText(values, "term").trim() || null,
      commercialTerms: null,
    };
    pending.current = preparePendingCreate(
      pending.current,
      "letting",
      input,
      () => input,
    );
    creatingRef.current = true;
    setCreating(true);
    setFeedback("");
    let saved = false;
    try {
      await client.mutate(
        "letting.start",
        pending.current.input,
        pending.current.key,
      );
      pending.current = undefined;
      saved = true;
      form.reset();
      setFeedback("Letting transaction started.");
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (saved) onSaved();
  };
  if (instruction.serviceType !== "letting") return null;
  return (
    <details className="property-composer">
      <summary>Start letting transaction</summary>
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <label>
          Landlord People IDs
          <input name="landlords" required disabled={creating} />
        </label>
        <label>
          Tenant People IDs
          <input name="tenants" required disabled={creating} />
        </label>
        <label>
          Guarantor People IDs
          <input name="guarantors" disabled={creating} />
        </label>
        <label>
          Agreed rent (€)
          <input
            name="rent"
            type="number"
            min="0"
            step="0.01"
            required
            disabled={creating}
          />
        </label>
        <label>
          Rent frequency
          <select
            name="frequency"
            defaultValue={instruction.rentFrequency ?? "month"}
            disabled={creating}
          >
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
            <option value="quarter">Quarterly</option>
            <option value="year">Annually</option>
          </select>
        </label>
        <label>
          Deposit (€)
          <input
            name="deposit"
            type="number"
            min="0"
            step="0.01"
            disabled={creating}
          />
        </label>
        <label>
          Intended commencement
          <input name="commencement" type="date" disabled={creating} />
        </label>
        <label>
          Term information
          <input name="term" maxLength={2000} disabled={creating} />
        </label>
        <label className="confirm-field">
          <input type="checkbox" required disabled={creating} />I confirm the
          parties and agreed terms are accurate.
        </label>
        <Status
          message={feedback}
          error={Boolean(feedback && !feedback.endsWith("started."))}
        />
        <button type="submit" disabled={creating}>
          {creating ? "Starting…" : "Start letting transaction"}
        </button>
      </form>
    </details>
  );
}
