import { useCallback, useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../adapters/property-client.js";
import { errorMessage, formText, idempotencyKey, Status } from "./internal.js";
import { VisibilityBadge } from "../../shared/VisibilityBadge.js";
import {
  preparePendingCreate,
  type PendingCreate,
} from "./pending-create.js";
import {
  dublinDateTimeIso,
  dublinEndDateTimeInput,
  formatDublinInstant,
  createdViewingRecord,
  loadViewingCalendarOptions,
  proposedOpenViewingInput,
  viewingCalendarProposal,
  viewingCalendarProposalInput,
  type ViewingCalendarOption,
  type ViewingCalendarProposal,
} from "./viewing-workflow.js";

export function ViewingComposer({
  client,
  property,
  instruction,
  onSaved,
  openRequest,
  id,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly instruction: PropertyInstruction;
  readonly onSaved: () => void;
  readonly openRequest?: number;
  readonly id?: string;
}) {
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState(false);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const details = useRef<HTMLDetailsElement>(null);
  const [calendarOptions, setCalendarOptions] = useState<readonly ViewingCalendarOption[]>();
  const [calendarFailure, setCalendarFailure] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [createdViewing, setCreatedViewing] = useState<WorkRecord>();
  const [proposal, setProposal] = useState<ViewingCalendarProposal>();
  const proposedViewing = useRef<string | undefined>(undefined);
  const [calendarBusy, setCalendarBusy] = useState(false);
  const calendarBusyRef = useRef(false);
  useEffect(() => {
    if (openRequest === undefined || !details.current) return;
    details.current.open = true;
    details.current.querySelector("summary")?.focus({ preventScroll: true });
    details.current.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [openRequest]);
  useEffect(() => {
    let active = true;
    loadViewingCalendarOptions(client)
      .then(options => {
        if (active) setCalendarOptions(options);
      })
      .catch((cause: unknown) => {
        if (active) {
          setCalendarOptions([]);
          setCalendarFailure(errorMessage(cause));
        }
      });
    return () => { active = false; };
  }, [client]);
  const propose = useCallback(async (record: WorkRecord, index: number) => {
    const option = calendarOptions?.[index];
    if (!option || calendarBusyRef.current) return;
    calendarBusyRef.current = true;
    setCalendarBusy(true);
    setError(false);
    setFeedback("");
    try {
      const value = await client.mutate(
        "calendar.propose",
        viewingCalendarProposalInput(record, option, property.title),
        idempotencyKey("viewing-calendar-propose"),
      );
      setProposal(viewingCalendarProposal(value, option));
      setFeedback("Calendar booking proposal checked. Review and confirm the provider event below.");
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
    } finally {
      calendarBusyRef.current = false;
      setCalendarBusy(false);
    }
  }, [calendarOptions, client, property.title]);
  useEffect(() => {
    if (
      !createdViewing ||
      !calendarOptions?.length ||
      proposedViewing.current === createdViewing.id
    ) return;
    proposedViewing.current = createdViewing.id;
    propose(createdViewing, selectedIndex).catch((cause: unknown) => {
      setError(true);
      setFeedback(errorMessage(cause));
    });
  }, [calendarOptions, createdViewing, propose, selectedIndex]);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    let input;
    try {
      input = proposedOpenViewingInput({
        propertyId: property.id,
        instruction,
        startAt: dublinDateTimeIso(formText(values, "startAt")),
        endAt: dublinDateTimeIso(formText(values, "endAt")),
        location: formText(values, "location"),
      });
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
      return;
    }
    pending.current = preparePendingCreate(
      pending.current,
      "viewing",
      { operation: "record.create", input },
      () => input,
    );
    creatingRef.current = true;
    setCreating(true);
    setError(false);
    setFeedback("");
    try {
      const value = await client.mutate(
        "record.create",
        pending.current.input,
        pending.current.key,
      );
      const record = createdViewingRecord(value, pending.current.input);
      pending.current = undefined;
      form.reset();
      setCreatedViewing(record);
      setProposal(undefined);
      proposedViewing.current = undefined;
      setFeedback("Open viewing recorded. Preparing its CRM calendar proposal…");
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };
  const confirm = async () => {
    if (!proposal || calendarBusy) return;
    setCalendarBusy(true);
    setError(false);
    setFeedback("");
    try {
      await client.mutate(
        "calendar.confirm",
        { proposalId: proposal.proposalId },
        `viewing-calendar-confirm:${proposal.proposalId}`,
      );
      setProposal(undefined);
      setCreatedViewing(undefined);
      setFeedback("Calendar booking confirmed. The viewing is now scheduled in CRM.");
      onSaved();
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
    } finally {
      setCalendarBusy(false);
    }
  };
  return (
    <details className="property-composer" ref={details} id={id}>
      <summary>Create open viewing</summary>
      <VisibilityBadge visibility="shared" />
      {createdViewing ? (
        <div className="viewing-inline-calendar">
          <p>
            The shared viewing is saved. No provider event is created until you
            review and confirm it below.
          </p>
          {calendarOptions === undefined ? <Status message="Loading CRM calendar choices…" /> : null}
          {calendarFailure ? <Status message={calendarFailure} error /> : null}
          {calendarOptions?.length === 0 && !calendarFailure ? (
            <p>No CRM-designated writable calendar is available. The viewing remains saved; schedule it later from its row.</p>
          ) : null}
          {calendarOptions && calendarOptions.length > 0 ? (
            <label>
              Organiser calendar
              <select
                value={selectedIndex}
                disabled={calendarBusy || Boolean(proposal)}
                onChange={event => {
                  const index = Number(event.target.value);
                  setSelectedIndex(index);
                  setProposal(undefined);
                  proposedViewing.current = createdViewing.id;
                  propose(createdViewing, index).catch((cause: unknown) => {
                    setError(true);
                    setFeedback(errorMessage(cause));
                  });
                }}
              >
                {calendarOptions.map((option, index) => (
                  <option value={index} key={`${option.connectionId}:${option.calendarId}`}>{option.label}</option>
                ))}
              </select>
            </label>
          ) : null}
          {proposal ? (
            <div className="calendar-confirmation">
              <h3>Review &amp; confirm provider event</h3>
              <dl>
                <div><dt>Calendar</dt><dd>{optionLabel(proposal.preview.organiser)}</dd></div>
                <div><dt>Title</dt><dd>{proposal.preview.title}</dd></div>
                <div><dt>Location</dt><dd>{proposal.preview.location ?? "Not specified"}</dd></div>
                <div><dt>Starts</dt><dd>{formatDublinInstant(proposal.preview.start)}</dd></div>
                <div><dt>Ends</dt><dd>{formatDublinInstant(proposal.preview.end)}</dd></div>
                <div><dt>Attendees</dt><dd>{proposal.preview.attendeeCount}</dd></div>
                <div><dt>Notification recipients</dt><dd>{proposal.preview.notificationRecipients.length === 0 ? "0 · None" : `${String(proposal.preview.notificationRecipients.length)} · ${proposal.preview.notificationRecipients.join(", ")}`}</dd></div>
                <div><dt>Notifications</dt><dd>{proposal.preview.notificationBehaviour}</dd></div>
                <div><dt>Proposal expires</dt><dd>{formatDublinInstant(proposal.expiresAt)}</dd></div>
              </dl>
              <button type="button" disabled={calendarBusy} onClick={() => { confirm().catch((cause: unknown) => { setError(true); setFeedback(errorMessage(cause)); }); }}>
                {calendarBusy ? "Confirming…" : "Confirm calendar booking"}
              </button>
            </div>
          ) : null}
          {error && !proposal && calendarOptions && calendarOptions.length > 0 ? (
            <button
              type="button"
              disabled={calendarBusy}
              onClick={() => {
                proposedViewing.current = createdViewing.id;
                propose(createdViewing, selectedIndex).catch((cause: unknown) => {
                  setError(true);
                  setFeedback(errorMessage(cause));
                });
              }}
            >
              {calendarBusy ? "Checking calendar booking…" : "Try calendar booking again"}
            </button>
          ) : null}
          <button
            type="button"
            className="secondary"
            disabled={calendarBusy}
            onClick={() => {
              setCreatedViewing(undefined);
              setProposal(undefined);
              proposedViewing.current = undefined;
              setError(false);
              setFeedback("Viewing saved. Calendar booking can be completed later from its viewing row.");
              onSaved();
            }}
          >
            Skip calendar booking for now
          </button>
          <Status message={feedback} error={error} />
        </div>
      ) : (
      <form
        onSubmit={(event) => {
          submit(event).catch((cause: unknown) => {
            setError(true);
            setFeedback(errorMessage(cause));
          });
        }}
      >
        <p>
          Creates a proposed group/open viewing for {property.title} and the
          selected {instruction.serviceType} instruction. Times are Dublin time.
          This does not publish the viewing on the consumer website.
        </p>
        <div className="property-composer__dates">
          <label>
            Starts (Dublin)
            <input
              name="startAt"
              type="datetime-local"
              required
              disabled={creating}
              onChange={event => {
                const end = event.currentTarget.form?.elements.namedItem("endAt");
                if (!(end instanceof HTMLInputElement) || end.value) return;
                try { end.value = dublinEndDateTimeInput(event.currentTarget.value); }
                catch { end.value = ""; }
              }}
            />
          </label>
          <label>
            Ends (Dublin)
            <input name="endAt" type="datetime-local" required disabled={creating} />
          </label>
        </div>
        <label>
          Location
          <input
            name="location"
            maxLength={2000}
            defaultValue={property.address}
            disabled={creating}
          />
        </label>
        <Status message={feedback} error={error} />
        <button type="submit" disabled={creating}>
          {creating ? "Creating…" : "Create proposed viewing"}
        </button>
      </form>
      )}
    </details>
  );
}

function optionLabel(option: ViewingCalendarOption): string {
  return option.label;
}

export function ViewingCalendarActions({
  client,
  record,
  propertyTitle,
  options,
  optionsFailure,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly propertyTitle: string;
  readonly options?: readonly ViewingCalendarOption[];
  readonly optionsFailure?: string;
  readonly onSaved: () => void;
}) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [proposal, setProposal] = useState<ViewingCalendarProposal>();
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const propose = async () => {
    const option = options?.[selectedIndex];
    if (!option || busy) return;
    setBusy(true);
    setError(false);
    setFeedback("");
    try {
      const value = await client.mutate(
        "calendar.propose",
        viewingCalendarProposalInput(record, option, propertyTitle),
        idempotencyKey("viewing-calendar-propose"),
      );
      setProposal(viewingCalendarProposal(value, option));
      setFeedback("Calendar booking proposal checked. Confirm it to create the provider event.");
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const confirm = async () => {
    if (!proposal || busy) return;
    setBusy(true);
    setError(false);
    setFeedback("");
    try {
      await client.mutate(
        "calendar.confirm",
        { proposalId: proposal.proposalId },
        `viewing-calendar-confirm:${proposal.proposalId}`,
      );
      setProposal(undefined);
      setFeedback("Calendar booking confirmed. The viewing is now scheduled in CRM.");
      onSaved();
    } catch (cause) {
      setError(true);
      setFeedback(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="record-actions">
      <summary>Schedule in connected calendar</summary>
      {options === undefined ? <Status message="Loading CRM calendar choices…" /> : null}
      {optionsFailure ? <Status message={optionsFailure} error /> : null}
      {options?.length === 0 && !optionsFailure ? (
        <p>
          No CRM-designated writable calendar is available to you. An
          administrator must configure a real provider calendar before this
          viewing can be scheduled.
        </p>
      ) : null}
      {options && options.length > 0 ? (
        <>
          <label>
            Organiser calendar
            <select
              value={selectedIndex}
              disabled={busy || Boolean(proposal)}
              onChange={(event) => {
                setSelectedIndex(Number(event.target.value));
                setProposal(undefined);
              }}
            >
              {options.map((option, index) => (
                <option value={index} key={`${option.connectionId}:${option.calendarId}`}>
                  {optionLabel(option)}
                </option>
              ))}
            </select>
          </label>
          {proposal ? (
            <div className="calendar-confirmation">
              <h3>Review provider event</h3>
              <dl>
                <div><dt>Calendar</dt><dd>{optionLabel(proposal.preview.organiser)}</dd></div>
                <div><dt>Title</dt><dd>{proposal.preview.title}</dd></div>
                <div><dt>Location</dt><dd>{proposal.preview.location ?? "Not specified"}</dd></div>
                <div><dt>Starts</dt><dd>{formatDublinInstant(proposal.preview.start)}</dd></div>
                <div><dt>Ends</dt><dd>{formatDublinInstant(proposal.preview.end)}</dd></div>
                <div><dt>Attendees</dt><dd>{proposal.preview.attendeeCount}</dd></div>
                <div>
                  <dt>Notification recipients</dt>
                  <dd>
                    {proposal.preview.notificationRecipients.length === 0
                      ? "0 · None"
                      : `${String(proposal.preview.notificationRecipients.length)} · ${proposal.preview.notificationRecipients.join(", ")}`}
                  </dd>
                </div>
                <div>
                  <dt>Notification effect</dt>
                  <dd>{proposal.preview.notificationBehaviour}</dd>
                </div>
                <div><dt>Proposal expires</dt><dd>{formatDublinInstant(proposal.expiresAt)}</dd></div>
              </dl>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  confirm().catch((cause: unknown) => {
                    setError(true);
                    setFeedback(errorMessage(cause));
                  });
                }}
              >
                {busy ? "Confirming…" : "Confirm calendar booking"}
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                propose().catch((cause: unknown) => {
                  setError(true);
                  setFeedback(errorMessage(cause));
                });
              }}
            >
              {busy ? "Checking…" : "Review calendar booking"}
            </button>
          )}
        </>
      ) : null}
      <Status message={feedback} error={error} />
    </details>
  );
}
