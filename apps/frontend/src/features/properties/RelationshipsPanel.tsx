import { useEffect, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  RelationshipRecord,
} from "../../adapters/property-client.js";
import { localDateInputValue } from "../../shared/date-time.js";
import { humanise, splitIds } from "./model.js";
import {
  errorMessage,
  formText,
  Status,
  stringValue,
} from "./internal.js";
import {
  preparePendingCreate,
  type PendingCreate,
} from "./pending-create.js";

function RelationshipEditor({
  client,
  item,
  onSaved,
  busy,
  acquire,
  release,
}: {
  readonly client: PropertyClient;
  readonly item: RelationshipRecord;
  readonly onSaved: () => void;
  readonly busy: boolean;
  readonly acquire: () => boolean;
  readonly release: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const pending = useRef<PendingCreate | undefined>(undefined);
  const data = item.relationship.data;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRef.current) return;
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
    const input = {
      id: item.relationship.id,
      expectedRevision: item.relationship.revision,
      data: {
        ...data, role, effectiveFrom: from, effectiveTo: to,
        capacity: formText(values, "capacity").trim() || null,
        authorityEvidenceDocumentIds: splitIds(formText(values, "evidence")),
        ownershipShareBasisPoints: ownership ? Math.round(Number(ownership) * 100) : null,
      },
    };
    pending.current = preparePendingCreate(pending.current, "relationship", input, () => input);
    if (!acquire()) return;
    savingRef.current = true;
    setSaving(true);
    setFeedback("");
    let saved = false;
    try {
      await client.mutate("relationship.people.update", pending.current.input, pending.current.key);
      pending.current = undefined;
      setFeedback("Relationship saved.");
      saved = true;
      onSaved();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (!saved) release();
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
        <button type="submit" disabled={saving || busy}>Save relationship</button>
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
  const searchGeneration = useRef(0);
  const [linking, setLinking] = useState(false);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<
    readonly { readonly id: string; readonly name: string }[]
  >([]);
  const [selectedCandidate, setSelectedCandidate] = useState<{
    readonly id: string;
    readonly name: string;
  }>();
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const mutationRef = useRef(new Set<string>());
  const [mutating, setMutating] = useState<ReadonlySet<string>>(new Set());
  const acquire = (id: string) => {
    if (mutationRef.current.has(id)) return false;
    mutationRef.current.add(id);
    setMutating(new Set(mutationRef.current));
    return true;
  };
  const release = (id: string) => {
    mutationRef.current.delete(id);
    setMutating(new Set(mutationRef.current));
  };
  const pendingEnds = useRef(new Map<string, PendingCreate>());
  const awaitingRefresh = useRef(new Map<string, number>());
  const settleRefresh = (records: readonly RelationshipRecord[]) => {
    for (const record of records) {
      const revision = awaitingRefresh.current.get(record.relationship.id);
      if (revision !== undefined && record.relationship.revision > revision) {
        awaitingRefresh.current.delete(record.relationship.id);
        mutationRef.current.delete(record.relationship.id);
      }
    }
    setMutating(new Set(mutationRef.current));
    if (awaitingRefresh.current.size) setFailure("Saved, but the updated relationship has not loaded yet. Retry or load more people.");
  };
  const pendingRelationship = useRef<PendingCreate | undefined>(undefined);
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
        settleRefresh(page.records);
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
      settleRefresh(page.records);
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (generation.current === requestGeneration)
        setFailure(errorMessage(error));
    } finally {
      if (generation.current === requestGeneration) setLoadingMore(false);
    }
  };
  const end = async (item: RelationshipRecord) => {
    const id = item.relationship.id;
    if (!acquire(id)) return;
    const intent = { id, expectedRevision: item.relationship.revision };
    const pending = preparePendingCreate(pendingEnds.current.get(id), "relationship", intent, () => ({
      ...intent, data: { ...item.relationship.data, effectiveTo: localDateInputValue() },
    }));
    pendingEnds.current.set(id, pending);
    setFailure("");
    let saved = false;
    try {
      await client.mutate("relationship.people.update", pending.input, pending.key);
      pendingEnds.current.delete(id);
      saved = true;
      awaitingRefresh.current.set(id, item.relationship.revision);
      load();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      if (!saved) release(id);
    }
  };
  const link = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedCandidate || creatingRef.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const role = formText(values, "role");
    const ownership = formText(values, "ownership");
    if (role !== "owner" && ownership) {
      setFailure("Only an owner relationship can have an ownership share.");
      return;
    }
    const input = {
      data: {
        fromPartyId: selectedCandidate.id,
        targetKind: "property",
        targetId: property.id,
        role,
        effectiveFrom: formText(values, "effectiveFrom") || null,
        effectiveTo: formText(values, "effectiveTo") || null,
        capacity: formText(values, "capacity").trim() || null,
        authorityEvidenceDocumentIds: splitIds(formText(values, "evidence")),
        ownershipShareBasisPoints: ownership
          ? Math.round(Number(ownership) * 100)
          : null,
      },
    };
    pendingRelationship.current = preparePendingCreate(
      pendingRelationship.current,
      "relationship",
      input,
      () => input,
    );
    creatingRef.current = true;
    setCreating(true);
    setFailure("");
    try {
      await client.mutate(
        "relationship.people.create",
        pendingRelationship.current.input,
        pendingRelationship.current.key,
      );
      pendingRelationship.current = undefined;
      setLinking(false);
      setSelectedCandidate(undefined);
      setCandidates([]);
      setQuery("");
      load();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      creatingRef.current = false;
      setCreating(false);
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
              searchGeneration.current += 1;
              setCandidates([]);
              setSelectedCandidate(undefined);
              setQuery("");
            }}
          >
            Link a party
          </button>
        )}
      </div>
      {failure ? <><Status message={failure} error /><button type="button" onClick={load}>Retry loading relationships</button></> : null}
      {linking ? (
        <div className="relationship-search">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const requestGeneration = ++searchGeneration.current;
              setSelectedCandidate(undefined);
              setCandidates([]);
              client
                .searchParties(query)
                .then((results) => {
                  if (searchGeneration.current === requestGeneration)
                    setCandidates(results);
                })
                .catch((error: unknown) => {
                  if (searchGeneration.current === requestGeneration)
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
                disabled={creating}
                onChange={(event) => {
                  searchGeneration.current += 1;
                  setQuery(event.target.value);
                  setCandidates([]);
                  setSelectedCandidate(undefined);
                }}
              />
            </label>
            <button type="submit" disabled={creating}>Search</button>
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
              <button type="submit" disabled={creating}>
                {creating ? "Adding…" : "Add relationship"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={creating}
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
                    onSaved={() => { awaitingRefresh.current.set(item.relationship.id, item.relationship.revision); load(); }}
                    busy={mutating.has(item.relationship.id)}
                    acquire={() => acquire(item.relationship.id)}
                    release={() => { release(item.relationship.id); }}
                  />
                ) : null}
                {!readOnly && !data["effectiveTo"] ? (
                  <button
                    type="button"
                    className="secondary"
                    disabled={mutating.has(item.relationship.id)}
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
