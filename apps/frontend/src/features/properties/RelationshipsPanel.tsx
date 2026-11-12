import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  RelationshipRecord,
} from "../../adapters/property-client.js";
import { humanise, splitIds } from "./model.js";
import {
  errorMessage,
  formText,
  idempotencyKey,
  Status,
  stringValue,
} from "./internal.js";

function RelationshipEditor({
  client,
  item,
  onSaved,
}: {
  readonly client: PropertyClient;
  readonly item: RelationshipRecord;
  readonly onSaved: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const data = item.relationship.data;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const role = formText(values, "role");
    const ownership = formText(values, "ownership");
    const from = formText(values, "effectiveFrom") || null;
    const to = formText(values, "effectiveTo") || null;
    if (from && to && to < from) {
      setFeedback("Effective end cannot be before the start date.");
      return;
    }
    if (role !== "owner" && ownership) {
      setFeedback("Only an owner relationship can have an ownership share.");
      return;
    }
    try {
      await client.mutate(
        "relationship.people.update",
        {
          id: item.relationship.id,
          expectedRevision: item.relationship.revision,
          data: {
            ...data,
            role,
            effectiveFrom: from,
            effectiveTo: to,
            capacity: formText(values, "capacity").trim() || null,
            authorityEvidenceDocumentIds: splitIds(
              formText(values, "evidence"),
            ),
            ownershipShareBasisPoints: ownership
              ? Math.round(Number(ownership) * 100)
              : null,
          },
        },
        idempotencyKey("relationship"),
      );
      setFeedback("Relationship saved.");
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  const evidence = Array.isArray(data["authorityEvidenceDocumentIds"])
    ? data["authorityEvidenceDocumentIds"].filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  return (
    <details className="record-actions">
      <summary>Edit</summary>
      <form
        onSubmit={(event) => {
          submit(event).catch((error: unknown) => {
            setFeedback(errorMessage(error));
          });
        }}
      >
        <label>
          Role
          <select name="role" required defaultValue={stringValue(data, "role")}>
            <option value="owner">Owner</option>
            <option value="landlord">Landlord</option>
            <option value="occupier">Occupier</option>
            <option value="tenant">Tenant</option>
            <option value="applicant">Applicant</option>
          </select>
        </label>
        <label>
          Effective from
          <input
            type="date"
            name="effectiveFrom"
            defaultValue={stringValue(data, "effectiveFrom")}
          />
        </label>
        <label>
          Effective to
          <input
            type="date"
            name="effectiveTo"
            defaultValue={stringValue(data, "effectiveTo")}
          />
        </label>
        <label>
          Ownership share (%)
          <input
            type="number"
            min="0"
            max="100"
            step="0.01"
            name="ownership"
            defaultValue={
              typeof data["ownershipShareBasisPoints"] === "number"
                ? String(data["ownershipShareBasisPoints"] / 100)
                : ""
            }
          />
        </label>
        <label>
          Capacity or context
          <input name="capacity" defaultValue={stringValue(data, "capacity")} />
        </label>
        <label>
          Authority evidence document IDs
          <input name="evidence" defaultValue={evidence.join(", ")} />
        </label>
        <Status
          message={feedback}
          error={Boolean(feedback && !feedback.endsWith("saved."))}
        />
        <button type="submit">Save relationship</button>
      </form>
    </details>
  );
}

export function RelationshipsPanel({
  client,
  property,
  readOnly,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly readOnly: boolean;
}) {
  const [records, setRecords] = useState<readonly RelationshipRecord[]>();
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const generation = useRef(0);
  const [linking, setLinking] = useState(false);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<
    readonly { readonly id: string; readonly name: string }[]
  >([]);
  const [selectedCandidate, setSelectedCandidate] = useState<{
    readonly id: string;
    readonly name: string;
  }>();
  const load = () => {
    const requestGeneration = ++generation.current;
    setFailure("");
    setLoadingMore(false);
    client
      .listRelationships(property.id)
      .then((page) => {
        if (generation.current !== requestGeneration) return;
        setRecords(page.records);
        setNextCursor(page.nextCursor);
      })
      .catch((error: unknown) => {
        if (generation.current === requestGeneration)
          setFailure(errorMessage(error));
      });
  };
  useEffect(() => {
    const requestGeneration = ++generation.current;
    client
      .listRelationships(property.id)
      .then((page) => {
        if (generation.current !== requestGeneration) return;
        setRecords(page.records);
        setNextCursor(page.nextCursor);
      })
      .catch((error: unknown) => {
        if (generation.current === requestGeneration)
          setFailure(errorMessage(error));
      });
    return () => {
      generation.current += 1;
    };
  }, [client, property.id]);
  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const cursor = nextCursor;
    const requestGeneration = generation.current;
    setLoadingMore(true);
    setFailure("");
    try {
      const page = await client.listRelationships(property.id, cursor);
      if (generation.current !== requestGeneration) return;
      setRecords((current) => [...(current ?? []), ...page.records]);
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (generation.current === requestGeneration)
        setFailure(errorMessage(error));
    } finally {
      if (generation.current === requestGeneration) setLoadingMore(false);
    }
  };
  const end = async (item: RelationshipRecord) => {
    const data = {
      ...item.relationship.data,
      effectiveTo: new Date().toISOString().slice(0, 10),
    };
    try {
      await client.mutate(
        "relationship.people.update",
        {
          id: item.relationship.id,
          expectedRevision: item.relationship.revision,
          data,
        },
        idempotencyKey("relationship"),
      );
      load();
    } catch (error) {
      setFailure(errorMessage(error));
    }
  };
  const link = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedCandidate) return;
    const values = new FormData(event.currentTarget);
    const role = formText(values, "role");
    const ownership = formText(values, "ownership");
    if (role !== "owner" && ownership) {
      setFailure("Only an owner relationship can have an ownership share.");
      return;
    }
    try {
      await client.mutate(
        "relationship.people.create",
        {
          data: {
            fromPartyId: selectedCandidate.id,
            targetKind: "property",
            targetId: property.id,
            role,
            effectiveFrom: formText(values, "effectiveFrom") || null,
            effectiveTo: formText(values, "effectiveTo") || null,
            capacity: formText(values, "capacity").trim() || null,
            authorityEvidenceDocumentIds: splitIds(
              formText(values, "evidence"),
            ),
            ownershipShareBasisPoints: ownership
              ? Math.round(Number(ownership) * 100)
              : null,
          },
        },
        idempotencyKey("relationship"),
      );
      setLinking(false);
      setSelectedCandidate(undefined);
      load();
    } catch (error) {
      setFailure(errorMessage(error));
    }
  };
  return (
    <section className="property-panel">
      <div className="property-section-heading">
        <div>
          <h2>People</h2>
          <p>
            Owners, applicants and other people connected with this property.
          </p>
        </div>
        {readOnly ? null : (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setLinking((value) => !value);
            }}
          >
            Link a party
          </button>
        )}
      </div>
      {failure ? <Status message={failure} error /> : null}
      {linking ? (
        <div className="relationship-search">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              client
                .searchParties(query)
                .then(setCandidates)
                .catch((error: unknown) => {
                  setFailure(errorMessage(error));
                });
            }}
          >
            <label>
              Search People
              <input
                type="search"
                required
                maxLength={200}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
            </label>
            <button type="submit">Search</button>
          </form>
          {selectedCandidate ? (
            <form
              className="relationship-editor"
              onSubmit={(event) => {
                link(event).catch((error: unknown) => {
                  setFailure(errorMessage(error));
                });
              }}
            >
              <strong>Linking {selectedCandidate.name}</strong>
              <label>
                Role
                <select name="role" required defaultValue="">
                  <option value="">Choose a role</option>
                  <option value="owner">Owner</option>
                  <option value="landlord">Landlord</option>
                  <option value="occupier">Occupier</option>
                  <option value="tenant">Tenant</option>
                  <option value="applicant">Applicant</option>
                </select>
              </label>
              <label>
                Effective from
                <input type="date" name="effectiveFrom" />
              </label>
              <label>
                Effective to
                <input type="date" name="effectiveTo" />
              </label>
              <label>
                Ownership share (%)
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  name="ownership"
                />
              </label>
              <label>
                Capacity or context
                <input name="capacity" />
              </label>
              <label>
                Authority evidence document IDs
                <input name="evidence" />
              </label>
              <button type="submit">Add relationship</button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setSelectedCandidate(undefined);
                }}
              >
                Cancel
              </button>
            </form>
          ) : (
            candidates.map((candidate) => (
              <button
                type="button"
                className="secondary relationship-candidate"
                key={candidate.id}
                onClick={() => {
                  setSelectedCandidate(candidate);
                }}
              >
                {candidate.name}
              </button>
            ))
          )}
        </div>
      ) : null}
      {records === undefined ? (
        failure ? null : (
          <Status message="Loading relationships…" />
        )
      ) : records.length === 0 ? (
        <p>No people are linked to this property yet.</p>
      ) : (
        <>
          <ul className="relationship-list">
          {records.map((item) => {
            const data = item.relationship.data;
            return (
              <li key={item.relationship.id}>
                <span>
                  <strong>{item.party.name}</strong>
                  <small>
                    {humanise(stringValue(data, "role") || "Relationship")}
                    {typeof data["ownershipShareBasisPoints"] === "number"
                      ? ` · ${String(data["ownershipShareBasisPoints"] / 100)}% ownership`
                      : ""}
                  </small>
                </span>
                {!readOnly ? (
                  <RelationshipEditor
                    client={client}
                    item={item}
                    onSaved={load}
                  />
                ) : null}
                {!readOnly && !data["effectiveTo"] ? (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => {
                      end(item).catch((error: unknown) => {
                        setFailure(errorMessage(error));
                      });
                    }}
                  >
                    End
                  </button>
                ) : null}
              </li>
            );
          })}
          </ul>
          {nextCursor ? (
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
              {loadingMore ? "Loading…" : "Load more people"}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
