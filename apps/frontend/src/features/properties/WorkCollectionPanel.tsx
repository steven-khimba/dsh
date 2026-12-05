import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type { FeatureProps } from "../../contracts/application.js";
import type { StaffMember } from "../../adapters/people-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import type {
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
  WorkCollection,
  WorkPage,
  WorkRecord,
} from "../../adapters/property-client.js";
import {
  localDateTimeInputIso,
  localDateTimeInputValue,
} from "../../shared/date-time.js";
import {
  allowedWorkStatusTransitions,
  humanise,
  propertyWorkEmptyMessage,
  recordMeta,
  recordTitle,
} from "./model.js";
import { OfferActions, TransactionActions, type DealActionChoices } from "./DealActions.js";
import {
  errorMessage,
  formText,
  idempotencyKey,
  jsonRecord,
  Status,
  stringValue,
} from "./internal.js";
import { isPreviewableDocument, openDocumentPreview } from "../../shared/document-preview.js";
import { BuyerEvidencePanel } from "./BuyerEvidencePanel.js";
import { TenancyHandover } from "./TenancyHandover.js";
import { RentSchedulePreview } from "./RentSchedulePreview.js";
import { ViewingCalendarActions } from "./ViewingWorkflow.js";
import {
  loadViewingCalendarOptions,
  type ViewingCalendarOption,
} from "./viewing-workflow.js";

export function viewingPublicationInput(record: WorkRecord, published: boolean): JsonRecord {
  return {
    id: record.id,
    expectedRevision: record.revision,
    published,
    ...(published ? { confirmedOpenToPublic: true } : {}),
  };
}

export function ViewingPublicationActions({ client, record, onSaved }: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [feedbackError, setFeedbackError] = useState(false);
  const [busy, setBusy] = useState(false);
  const publication = jsonRecord(record.data["publicOpenViewing"]);
  const published = publication["published"] === true;
  const publishableShape = record.data["groupOrOpenViewing"] === true
    && stringValue(record.data, "status") === "scheduled";
  if (!published && !publishableShape) return null;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const publishedValue = !published;
    const values = new FormData(event.currentTarget);
    if (publishedValue && values.get("confirmedOpenToPublic") !== "yes") {
      setFeedbackError(true);
      setFeedback("Confirm that anyone may attend without a private invitation.");
      return;
    }
    setBusy(true); setFeedback(""); setFeedbackError(false);
    try {
      await client.setViewingPublication(record.id, viewingPublicationInput(record, publishedValue),
        idempotencyKey("viewing-publication"));
      setFeedback(publishedValue ? "Open viewing published." : "Open viewing removed from the website.");
      onSaved();
    } catch (error) {
      setFeedbackError(true);
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return <details className="record-actions">
    <summary>Website publication</summary>
    <form onSubmit={(event) => { submit(event).catch((error: unknown) => {
      setFeedbackError(true); setFeedback(errorMessage(error));
    }); }}>
      <p>{published
        ? "This open viewing is published on the consumer website. Removing it takes effect through the CRM catalogue."
        : "Publish the scheduled open viewing on the consumer website. CRM will verify the future time and current public listing before enabling it."}</p>
      <label className="confirm-field">
        <input type="checkbox" name={published ? undefined : "confirmedOpenToPublic"}
          value={published ? undefined : "yes"} required disabled={busy} />
        {published
          ? "I confirm this open viewing should no longer appear on the website."
          : "Anyone may attend this viewing without a private invitation."}
      </label>
      {feedback ? <Status message={feedback} error={feedbackError} /> : null}
      <button type="submit" disabled={busy}>{busy ? "Applying…" : published ? "Remove from website" : "Publish open viewing"}</button>
    </form>
  </details>;
}

function TaskEditor({
  client,
  record,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly record: WorkRecord;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const due = formText(values, "dueAt");
    try {
      const dueAt = localDateTimeInputIso(
        due,
        stringValue(record.data, "dueAt"),
      );
      await client.mutate(
        "task.update",
        {
          id: record.id,
          expectedRevision: record.revision,
          data: {
            ...record.data,
            title: formText(values, "title").trim(),
            description: formText(values, "description").trim() || null,
            dueAt,
          },
        },
        idempotencyKey("task"),
      );
      setFeedback("Task saved.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  return (
    <details className="record-actions">
      <summary>Edit task</summary>
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <label>
          Task
          <input
            name="title"
            required
            maxLength={300}
            defaultValue={stringValue(record.data, "title")}
          />
        </label>
        <label>
          Details
          <textarea
            name="description"
            rows={2}
            maxLength={2000}
            defaultValue={stringValue(record.data, "description")}
          />
        </label>
        <label>
          Due
          <input
            name="dueAt"
            type="datetime-local"
            defaultValue={localDateTimeInputValue(
              stringValue(record.data, "dueAt"),
            )}
          />
        </label>
        <Status
          message={feedback}
          error={Boolean(feedback && !feedback.endsWith("saved."))}
        />
        <button type="submit">Save changes</button>
      </form>
    </details>
  );
}

export function WorkCollectionPanel({
  client,
  propertyId,
  propertyTitle,
  instructionId,
  instruction,
  collection,
  heading,
  onSaved,
  canPublishWebsite = false,
  canPreviewRent = false,
  loadReviewStaff,
  onAddTodo,
}: {
  readonly client: PropertyClient;
  readonly propertyId: string;
  readonly propertyTitle: string;
  readonly instructionId: string | null;
  readonly instruction: PropertyInstruction | null;
  readonly collection: WorkCollection;
  readonly heading: string;
  readonly onSaved: () => void;
  readonly canPublishWebsite?: boolean;
  readonly canPreviewRent?: boolean;
  readonly loadReviewStaff?: (signal: AbortSignal) => Promise<readonly StaffMember[]>;
  readonly onAddTodo?: FeatureProps["onAddTodo"];
}) {
  const [page, setPage] = useState<WorkPage>();
  const [failure, setFailure] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const choiceScope = `${propertyId}\u0000${instructionId ?? ""}\u0000${collection}`;
  const [dealChoiceState, setDealChoiceState] = useState<{
    readonly scope: string;
    readonly choices: DealActionChoices;
  }>();
  const generation = useRef(0);
  const canMutate = instructionId === null || instruction !== null;
  const calendarScope = `${propertyId}\u0000${instructionId ?? ""}`;
  const hasProposedOpenViewing = collection === "viewings" && Boolean(page?.items.some(
    record => record.kind === "viewing"
      && record.data["groupOrOpenViewing"] === true
      && stringValue(record.data, "status") === "proposed",
  ));
  const [calendarChoices, setCalendarChoices] = useState<{
    readonly scope: string;
    readonly options?: readonly ViewingCalendarOption[];
    readonly failure?: string;
  }>();
  const currentCalendarChoices = calendarChoices?.scope === calendarScope
    ? calendarChoices
    : undefined;
  const load = () => {
    const requestGeneration = ++generation.current;
    setFailure("");
    setLoadingMore(false);
    client
      .listWork(propertyId, collection, instructionId ?? undefined)
      .then((value) => {
        if (generation.current === requestGeneration) setPage(value);
      })
      .catch((error: unknown) => {
        if (generation.current === requestGeneration)
          setFailure(errorMessage(error));
      });
  };
  const loadMore = async () => {
    if (!page?.next || loadingMore) return;
    const cursor = page.next;
    const requestGeneration = generation.current;
    setLoadingMore(true);
    setFailure("");
    try {
      const next = await client.listWork(
        propertyId,
        collection,
        instructionId ?? undefined,
        cursor,
      );
      if (generation.current !== requestGeneration) return;
      setPage((current) =>
        current?.next === cursor
          ? { items: [...current.items, ...next.items], next: next.next }
          : current,
      );
    } catch (error) {
      if (generation.current === requestGeneration)
        setFailure(errorMessage(error));
    } finally {
      if (generation.current === requestGeneration) setLoadingMore(false);
    }
  };
  useEffect(() => {
    const requestGeneration = ++generation.current;
    client
      .listWork(propertyId, collection, instructionId ?? undefined)
      .then((value) => {
        if (generation.current === requestGeneration) setPage(value);
      })
      .catch((error: unknown) => {
        if (generation.current === requestGeneration)
          setFailure(errorMessage(error));
      });
    return () => {
      generation.current += 1;
    };
  }, [client, propertyId, instructionId, collection]);
  useEffect(() => {
    if (collection !== "offers" && collection !== "transactions") return;
    let active = true;
    const controller = new AbortController();
    const load = async (): Promise<DealActionChoices> => {
      const relationships = [] as Awaited<ReturnType<PropertyClient["listRelationships"]>>["records"][number][];
      const relationshipCursors = new Set<string>();
      let relationshipCursor: string | undefined;
      do {
        const next = await client.listRelationships(propertyId, relationshipCursor, controller.signal);
        if (controller.signal.aborted) return { people: [], documents: [] };
        relationships.push(...next.records);
        relationshipCursor = next.nextCursor ?? undefined;
        if (relationshipCursor) {
          if (relationshipCursors.has(relationshipCursor)) throw new Error("The CRM repeated a relationship page cursor.");
          relationshipCursors.add(relationshipCursor);
        }
      } while (relationshipCursor);
      const clientPartyIds = Array.isArray(instruction?.data["clientPartyIds"])
        ? instruction.data["clientPartyIds"].filter((value): value is string => typeof value === "string")
        : [];
      const representativePartyIds = Array.isArray(instruction?.data["authorisedRepresentativePartyIds"])
        ? instruction.data["authorisedRepresentativePartyIds"].filter((value): value is string => typeof value === "string")
        : [];
      const instructionPartyIds = [...new Set([...clientPartyIds, ...representativePartyIds])];
      const relationshipPartyIds = new Set(relationships.map((item) => item.party.id));
      const resolved = await client.resolveParties(
        instructionPartyIds.filter((id) => !relationshipPartyIds.has(id)),
        controller.signal,
      );
      const documents: WorkRecord[] = [];
      const documentCursors = new Set<string>();
      let documentCursor: string | undefined;
      do {
        const next = await client.listWork(propertyId, "documents", instructionId ?? undefined, documentCursor, controller.signal);
        documents.push(...next.items.filter((item) => item.kind === "document"));
        documentCursor = next.next ?? undefined;
        if (documentCursor) {
          if (documentCursors.has(documentCursor)) throw new Error("The CRM repeated a document page cursor.");
          documentCursors.add(documentCursor);
        }
      } while (documentCursor);
      const instructionRole = (id: string): string | undefined => {
        const roles = [
          ...(clientPartyIds.includes(id) ? ["Client"] : []),
          ...(representativePartyIds.includes(id) ? ["Authorised representative"] : []),
        ];
        return roles.length ? roles.join(" · ") : undefined;
      };
      const people = [
        ...relationships.filter((item) => !item.party.archivedAt).map((item) => ({
          id: item.party.id,
          label: item.party.name,
          detail: instructionRole(item.party.id) ?? humanise(stringValue(item.relationship.data, "role")),
        })),
        ...resolved.map((item) => {
          const detail = instructionRole(item.id) ?? item.detail;
          return { id: item.id, label: item.name, ...(detail ? { detail } : {}) };
        }),
      ].filter((choice, index, all) => all.findIndex((candidate) => candidate.id === choice.id) === index);
      return {
        people,
        documents: documents.map((item) => ({
          id: item.id,
          label: typeof item.data["filename"] === "string" ? item.data["filename"] : recordTitle(item),
          detail: recordMeta(item),
        })),
      };
    };
    load().then((choices) => {
      if (active) setDealChoiceState({ scope: choiceScope, choices });
    }).catch((error: unknown) => {
      if (active) setDealChoiceState({ scope: choiceScope, choices: { people: [], documents: [], failure: errorMessage(error) } });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [choiceScope, client, collection, instruction, instructionId, propertyId]);
  useEffect(() => {
    if (!hasProposedOpenViewing) return;
    let active = true;
    loadViewingCalendarOptions(client)
      .then(options => {
        if (active) setCalendarChoices({
          scope: calendarScope,
          options,
        });
      })
      .catch((error: unknown) => {
        if (active) setCalendarChoices({
          scope: calendarScope,
          options: [],
          failure: errorMessage(error),
        });
      });
    return () => { active = false; };
  }, [calendarScope, client, hasProposedOpenViewing]);
  const transition = async (record: WorkRecord, status: string) => {
    try {
      await client.mutate(
        `${record.kind}.transition`,
        {
          id: record.id,
          expectedRevision: record.revision,
          status,
        },
        idempotencyKey(record.kind),
      );
      load();
    } catch (error) {
      setFailure(errorMessage(error));
    }
  };
  const dealChoices = dealChoiceState?.scope === choiceScope
    ? dealChoiceState.choices
    : { people: [], documents: [], loading: true };
  return (
    <section className={`property-panel property-work-collection${page?.items.length === 0 ? " is-empty" : ""}`}>
      <h2>{heading}</h2>
      {failure ? <Status message={failure} error /> : null}
      {!page ? (
        failure ? null : (
          <Status message={`Loading ${heading.toLowerCase()}…`} />
        )
      ) : page.items.length === 0 ? (
        <p>{propertyWorkEmptyMessage(collection, Boolean(instructionId))}</p>
      ) : (
        <>
          <ul className="work-records">
          {page.items.map((record) => {
            const currentStatus = stringValue(record.data, "status");
            const nextStatuses = allowedWorkStatusTransitions(
              record.kind,
              currentStatus,
            );
            const documentFilename = typeof record.data["filename"] === "string" ? record.data["filename"] : recordTitle(record);
            const documentContentType = typeof record.data["contentType"] === "string" ? record.data["contentType"] : "";
            return (
              <li key={record.id}>
                <span>
                  {record.kind === "document" && isPreviewableDocument(documentContentType, documentFilename) ? <button type="button" className="text-button" onClick={() => { openDocumentPreview({ source: { owner: "crm", documentId: record.id }, filename: documentFilename, contentType: documentContentType }); }}>{recordTitle(record)}</button> : <strong>{recordTitle(record)}</strong>}
                  <small>{recordMeta(record)}</small>
                </span>
                {onAddTodo && (record.kind === "task" || record.kind === "enquiry") ? <GhostIconButton icon="add" label={`Add ${recordTitle(record)} to To-Do`} onClick={() => { onAddTodo({ title: recordTitle(record), source: { type: record.kind === "task" ? "crm_task" : "enquiry", id: record.id, parentId: propertyId } }); }} /> : null}
                {onAddTodo && record.kind === "document" ? <GhostIconButton icon="add" label={`Add ${recordTitle(record)} to To-Do`} onClick={() => { onAddTodo({ title: `Follow up on ${recordTitle(record)}`, source: { type: "file", id: record.id, parentId: `crm:${propertyId}` } }); }} /> : null}
                {canMutate && nextStatuses.length ? (
                  <select
                    aria-label={`Status for ${recordTitle(record)}`}
                    value={currentStatus}
                    onChange={(event) => {
                      transition(record, event.target.value).catch(
                        (error: unknown) => {
                          setFailure(errorMessage(error));
                        },
                      );
                    }}
                  >
                    <option value={currentStatus}>
                      {humanise(currentStatus)}
                    </option>
                    {nextStatuses.map((status) => (
                      <option value={status} key={status}>
                        {humanise(status)}
                      </option>
                    ))}
                  </select>
                ) : null}
                {record.kind === "viewing" &&
                currentStatus === "proposed" &&
                record.data["groupOrOpenViewing"] === true &&
                canMutate ? (
                  <ViewingCalendarActions
                    client={client}
                    record={record}
                    propertyTitle={propertyTitle}
                    {...(currentCalendarChoices?.options
                      ? { options: currentCalendarChoices.options }
                      : {})}
                    {...(currentCalendarChoices?.failure
                      ? { optionsFailure: currentCalendarChoices.failure }
                      : {})}
                    onSaved={() => { load(); onSaved(); }}
                  />
                ) : null}
                {record.kind === "viewing" && currentStatus === "scheduled" ? (
                  <small>
                    Booked through the CRM calendar workflow. Rescheduling and
                    cancellation are not yet exposed here.
                  </small>
                ) : null}
                {record.kind === "viewing" && canPublishWebsite ? (
                  <ViewingPublicationActions client={client} record={record} onSaved={() => { load(); onSaved(); }} />
                ) : null}
                {record.kind === "offer" && instruction?.serviceType === "sale"
                  && ["received", "communicated", "accepted"].includes(stringValue(record.data, "state")) ? (
                  <BuyerEvidencePanel key={record.revision} client={client} record={record} administrator={canPreviewRent}
                    {...loadReviewStaff ? { loadStaff: loadReviewStaff } : {}} />
                ) : null}
                {record.kind === "offer" && canMutate ? (
                  <OfferActions
                    client={client}
                    record={record}
                    instruction={instruction}
                    choices={dealChoices}
                    onSaved={() => {
                      load();
                      onSaved();
                    }}
                  />
                ) : null}
                {record.kind === "task" && canMutate ? (
                  <TaskEditor
                    client={client}
                    record={record}
                    onSaved={() => {
                      load();
                      onSaved();
                    }}
                  />
                ) : null}
                {canPreviewRent && record.kind === "letting_transaction" && record.data["stage"] === "commenced" ? (
                  <div key={record.revision}>
                    <TenancyHandover client={client} record={record} />
                    <RentSchedulePreview client={client} record={record} />
                  </div>
                ) : null}
                {["sale_transaction", "letting_transaction"].includes(
                  record.kind,
                ) && canMutate ? (
                  <TransactionActions
                    client={client}
                    record={record}
                    instruction={instruction}
                    choices={dealChoices}
                    onSaved={() => {
                      load();
                      onSaved();
                    }}
                  />
                ) : null}
              </li>
            );
          })}
          </ul>
          {page.next ? (
            <button
              type="button"
              className="secondary"
              disabled={loadingMore}
              onClick={() => {
                loadMore().catch((error: unknown) => {
                  setFailure(errorMessage(error));
                });
              }}
            >
              {loadingMore ? "Loading…" : `Load more ${heading.toLowerCase()}`}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
