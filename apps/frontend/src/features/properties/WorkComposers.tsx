import { useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  PropertyInstruction,
} from "../../adapters/property-client.js";
import { localDateTimeInputIso } from "../../shared/date-time.js";
import { splitIds } from "./model.js";
import { errorMessage, formText, idempotencyKey, Status } from "./internal.js";

export function Composer({
  kind,
  client,
  property,
  instruction,
  onSaved,
}: {
  readonly kind: "task" | "activity";
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly instruction: PropertyInstruction | null;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const dueAt = formText(values, "dueAt");
    const selectedInstruction =
      formText(values, "destination") === "instruction" ? instruction : null;
    try {
      if (kind === "task")
        await client.mutate(
          "task.create",
          {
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
          },
          idempotencyKey("task"),
        );
      else
        await client.mutate(
          "activity.create",
          {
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
          },
          idempotencyKey("activity"),
        );
      form.reset();
      setFeedback(kind === "task" ? "Task created." : "Shared note saved.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  return (
    <details className="property-composer">
      <summary>{kind === "task" ? "Create task" : "Save shared note"}</summary>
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
              <input name="title" required maxLength={300} />
            </label>
            <label>
              Description
              <textarea name="description" rows={3} />
            </label>
            <label>
              Due
              <input name="dueAt" type="datetime-local" />
            </label>
          </>
        ) : (
          <label>
            Note
            <textarea name="summary" required maxLength={2000} rows={4} />
          </label>
        )}
        {instruction ? (
          <label>
            Save against
            <select name="destination" defaultValue="instruction">
              <option value="instruction">Current instruction</option>
              <option value="property">Property-wide</option>
            </select>
          </label>
        ) : null}
        <Status
          message={feedback}
          error={feedback !== "" && !feedback.endsWith(".")}
        />
        <button type="submit">
          {kind === "task" ? "Create task" : "Save note"}
        </button>
      </form>
    </details>
  );
}

export function OfferComposer({
  client,
  instruction,
  userId,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly instruction: PropertyInstruction;
  readonly userId: string;
  readonly onSaved: () => void;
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
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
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
        evidenceDocumentIds: splitIds(formText(values, "evidence")),
      },
      amendments: [],
      writtenAcknowledgements: [],
      clientNotifications: [],
      state: "received",
      stateHistory: [
        { state: "received", at: receivedAt, by: userId, reason: null },
      ],
    };
    try {
      await client.mutate("offer.create", { data }, idempotencyKey("offer"));
      form.reset();
      setParty(undefined);
      setFeedback("Offer recorded.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  if (instruction.serviceType !== "sale") return null;
  return (
    <details className="property-composer">
      <summary>Record offer</summary>
      <div className="party-search">
        <label>
          Offering party
          <input
            type="search"
            maxLength={200}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
        </label>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            client
              .searchParties(query)
              .then(setParties)
              .catch((error: unknown) => {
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
          <input name="amount" type="number" min="0" step="0.01" required />
        </label>
        <label>
          Received at
          <input name="receivedAt" type="datetime-local" required />
        </label>
        <label>
          Channel
          <input name="channel" required maxLength={100} />
        </label>
        <label>
          Expires
          <input name="expiresAt" type="datetime-local" />
        </label>
        <label>
          Conditions
          <textarea name="conditions" rows={3} />
        </label>
        <label>
          Evidence document IDs
          <input name="evidence" />
        </label>
        <label className="confirm-field">
          <input type="checkbox" required />I confirm this offer and its terms
          were received from the selected party.
        </label>
        <Status
          message={
            party ? `Offering party: ${party.name}. ${feedback}` : feedback
          }
          error={Boolean(feedback && !feedback.endsWith("recorded."))}
        />
        <button type="submit">Record offer</button>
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
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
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
    try {
      await client.mutate(
        "letting.start",
        {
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
        },
        idempotencyKey("letting"),
      );
      form.reset();
      setFeedback("Letting transaction started.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    }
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
          <input name="landlords" required />
        </label>
        <label>
          Tenant People IDs
          <input name="tenants" required />
        </label>
        <label>
          Guarantor People IDs
          <input name="guarantors" />
        </label>
        <label>
          Agreed rent (€)
          <input name="rent" type="number" min="0" step="0.01" required />
        </label>
        <label>
          Rent frequency
          <select
            name="frequency"
            defaultValue={instruction.rentFrequency ?? "month"}
          >
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
            <option value="quarter">Quarterly</option>
            <option value="year">Annually</option>
          </select>
        </label>
        <label>
          Deposit (€)
          <input name="deposit" type="number" min="0" step="0.01" />
        </label>
        <label>
          Intended commencement
          <input name="commencement" type="date" />
        </label>
        <label>
          Term information
          <input name="term" maxLength={2000} />
        </label>
        <label className="confirm-field">
          <input type="checkbox" required />I confirm the parties and agreed
          terms are accurate.
        </label>
        <Status
          message={feedback}
          error={Boolean(feedback && !feedback.endsWith("started."))}
        />
        <button type="submit">Start letting transaction</button>
      </form>
    </details>
  );
}
