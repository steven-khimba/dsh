import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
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
import { OfferActions, TransactionActions } from "./DealActions.js";
import {
  errorMessage,
  formText,
  idempotencyKey,
  Status,
  stringValue,
} from "./internal.js";
import { isPreviewableDocument, openDocumentPreview } from "../../shared/document-preview.js";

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
  instructionId,
  instruction,
  collection,
  heading,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly propertyId: string;
  readonly instructionId: string | null;
  readonly instruction: PropertyInstruction | null;
  readonly collection: WorkCollection;
  readonly heading: string;
  readonly onSaved: () => void;
}) {
  const [page, setPage] = useState<WorkPage>();
  const [failure, setFailure] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  const canMutate = instructionId === null || instruction !== null;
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
  return (
    <section className="property-panel">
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
                ["proposed", "scheduled"].includes(currentStatus) ? (
                  <small>Calendar booking changes are unavailable here.</small>
                ) : null}
                {record.kind === "offer" && canMutate ? (
                  <OfferActions
                    client={client}
                    record={record}
                    instruction={instruction}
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
                {["sale_transaction", "letting_transaction"].includes(
                  record.kind,
                ) && canMutate ? (
                  <TransactionActions
                    client={client}
                    record={record}
                    instruction={instruction}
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
