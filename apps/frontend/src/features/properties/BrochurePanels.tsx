import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CatalogueProperty,
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
} from "../../adapters/property-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import {
  humanise,
  isExactMarketingReviewRecord,
  needsInstructionMarketingApproval,
  needsPropertyMarketingReview,
} from "./model.js";
import {
  errorMessage,
  idempotencyKey,
  jsonRecord,
  Status,
} from "./internal.js";

const brochureRecord = (value: unknown): JsonRecord => jsonRecord(value);
const brochureString = (value: JsonRecord, key: string): string =>
  typeof value[key] === "string" ? value[key] : "";
const displayPrimitive = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" ? String(value) : "–";
export function BrochurePanel({
  client,
  property,
  instruction,
  organisationId,
  catalogueOnly,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly instruction: PropertyInstruction | null;
  readonly organisationId: string;
  readonly catalogueOnly: boolean;
}) {
  const [brochures, setBrochures] = useState<readonly JsonRecord[]>([]);
  const [next, setNext] = useState<string>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [approvalReview, setApprovalReview] = useState<{
    readonly proposalId: string;
    readonly expiresAt: string;
    readonly revision: string;
    readonly digests: readonly string[];
  }>();
  const pendingCreate = useRef<{
    readonly signature: string;
    readonly key: string;
  } | undefined>(undefined);
  useEffect(() => {
    let active = true;
    client
      .mutate("brochure.list", { propertyId: property.id, limit: 20 })
      .then((value) => {
        if (!active) return;
        const page = brochureRecord(value);
        setBrochures(
          Array.isArray(page["brochures"])
            ? page["brochures"].map(brochureRecord)
            : [],
        );
        setNext(typeof page["next"] === "string" ? page["next"] : undefined);
      })
      .catch((error: unknown) => {
        if (active) setFeedback(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [client, property.id, refresh]);
  const latest = brochures[0];
  const latestStatus = latest ? brochureString(latest, "status") : "";
  useEffect(() => {
    if (!latest || !["queued", "rendering"].includes(latestStatus)) return;
    const timer = setTimeout(() => {
      client
        .mutate("brochure.get", { id: brochureString(latest, "id") })
        .then(() => {
          setRefresh((value) => value + 1);
        })
        .catch((error: unknown) => {
          setFeedback(errorMessage(error));
        });
    }, 5000);
    return () => {
      clearTimeout(timer);
    };
  }, [client, latest, latestStatus]);
  const generate = async () => {
    setBusy(true);
    setFeedback("Preparing the brochure…");
    try {
      const raw = await client.mutate("brochure.options", {
        propertyId: property.id,
        limit: 50,
      });
      const options = brochureRecord(raw);
      if (options["propertyRevision"] !== property.revision)
        throw new Error(
          "The property changed. Reopen it before generating a brochure.",
        );
      const instructions = Array.isArray(options["instructions"])
        ? options["instructions"].map(brochureRecord)
        : [];
      const selected =
        instructions.find(
          (item) =>
            brochureString(item, "id") === instruction?.id &&
            (!Array.isArray(item["blockers"]) || item["blockers"].length === 0),
        ) ??
        instructions.find(
          (item) =>
            !Array.isArray(item["blockers"]) || item["blockers"].length === 0,
        );
      if (!selected)
        throw new Error(
          "This property needs an approved marketing instruction before its brochure can be generated.",
        );
      const latestSnapshot = brochureRecord(latest?.["snapshot"]);
      const snapshotAssets = Array.isArray(latestSnapshot["assets"])
        ? latestSnapshot["assets"].map(brochureRecord)
        : [];
      const availableAssets = Array.isArray(selected["assets"])
        ? new Set(
            selected["assets"]
              .map(brochureRecord)
              .map((item) => brochureString(item, "id")),
          )
        : new Set<string>();
      const documentIds = snapshotAssets
        .map((item) => brochureString(item, "documentId"))
        .filter((id) => availableAssets.has(id));
      const latestId = latest ? brochureString(latest, "id") : "";
      const input = {
        instructionId: brochureString(selected, "id"),
        expectedInstructionRevision: selected["revision"],
        expectedPropertyRevision: property.revision,
        documentIds,
        generation: latestId
          ? { kind: "regenerate", expectedLatestId: latestId }
          : { kind: "initial" },
      };
      const signature = JSON.stringify(input);
      if (pendingCreate.current?.signature !== signature)
        pendingCreate.current = {
          signature,
          key: idempotencyKey("brochure-create"),
        };
      await client.createBrochure(
        property.id,
        input,
        pendingCreate.current.key,
      );
      pendingCreate.current = undefined;
      setFeedback("");
      setRefresh((value) => value + 1);
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const artifact = async (brochure: JsonRecord, expected: JsonRecord) => {
    setFeedback("Loading rendered file…");
    try {
      const result = brochureRecord(
        await client.mutate("brochure.artifact", {
          brochureId: brochureString(brochure, "id"),
          artifactId: brochureString(expected, "id"),
        }),
      );
      for (const key of [
        "id",
        "kind",
        "filename",
        "contentType",
        "bytes",
        "digest",
      ] as const)
        if (result[key] !== expected[key])
          throw new Error("The rendered file metadata is invalid.");
      const contentType = brochureString(result, "contentType");
      const kind = brochureString(result, "kind");
      const permitted =
        (kind === "preview" && contentType === "image/png") ||
        (["brochure", "window_card"].includes(kind) &&
          contentType === "application/pdf") ||
        [
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "image/png",
          "application/json",
          "text/plain",
        ].includes(contentType);
      if (!permitted)
        throw new Error("The rendered file type is not permitted.");
      const encoded = brochureString(result, "contentBase64");
      const binary = atob(encoded);
      const bytes = Uint8Array.from(binary, (character) =>
        character.charCodeAt(0),
      );
      if (
        typeof result["bytes"] !== "number" ||
        bytes.byteLength !== result["bytes"]
      )
        throw new Error("The rendered file size is invalid.");
      const url = URL.createObjectURL(
        new Blob([bytes], { type: contentType || "application/octet-stream" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener noreferrer";
      if (kind === "preview") link.target = "_blank";
      else
        link.download = brochureString(result, "filename") || "brochure-file";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 60_000);
      setFeedback("");
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  const prepareApproval = async (brochure: JsonRecord) => {
    setBusy(true);
    try {
      const proposal = brochureRecord(
        await client.mutate(
          "brochure.approval.propose",
          {
            id: brochureString(brochure, "id"),
            expectedRevision: brochure["revision"],
          },
          idempotencyKey("brochure-approval-propose"),
        ),
      );
      const proposalId = brochureString(proposal, "proposalId");
      if (!proposalId)
        throw new Error("The CRM returned an invalid approval proposal.");
      const inspected = brochureRecord(
        await client.mutate("proposal.inspect", { proposalId }),
      );
      const payload = brochureRecord(inspected["payload"]);
      const digests = Array.isArray(payload["artifactDigests"])
        ? payload["artifactDigests"].filter(
            (value): value is string => typeof value === "string",
          )
        : [];
      setApprovalReview({
        proposalId,
        expiresAt: brochureString(proposal, "expiresAt"),
        revision: displayPrimitive(payload["revision"] ?? brochure["revision"]),
        digests,
      });
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const confirmApproval = async () => {
    if (
      !approvalReview ||
      !confirm(
        "Approve this exact rendered brochure and make its available artefacts downloadable?",
      )
    )
      return;
    setBusy(true);
    try {
      const proposalId = approvalReview.proposalId;
      const digest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(proposalId),
        ),
      );
      const key = `brochure-approve:${[...digest]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, 48)}`;
      await client.mutate("brochure.approve", { proposalId }, key);
      setApprovalReview(undefined);
      setFeedback("Brochure approved.");
      setRefresh((value) => value + 1);
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const loadOlder = async () => {
    if (!next) return;
    try {
      const page = brochureRecord(
        await client.mutate("brochure.list", {
          propertyId: property.id,
          before: next,
          limit: 20,
        }),
      );
      setBrochures((current) => [
        ...current,
        ...(Array.isArray(page["brochures"])
          ? page["brochures"].map(brochureRecord)
          : []),
      ]);
      setNext(typeof page["next"] === "string" ? page["next"] : undefined);
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  const query = new URLSearchParams({ workspace: organisationId });
  if (instruction) query.set("instructionId", instruction.id);
  return (
    <section className="property-panel brochure-panel">
      <div className="property-section-heading">
        <div>
          <h2>PDF brochure</h2>
          <p>Drafts use selected photos in their saved order.</p>
        </div>
        {!catalogueOnly && !property.archivedAt ? (
          <button
            type="button"
            disabled={busy || ["queued", "rendering"].includes(latestStatus)}
            onClick={() => {
              generate().catch((error: unknown) => {
                setFeedback(errorMessage(error));
              });
            }}
          >
            {latest ? "Regenerate" : "Generate agency PDF"}
          </button>
        ) : null}
      </div>
      <a
        className="button secondary"
        href={`/api/crm/properties/${encodeURIComponent(property.id)}/draft-pdf?${query.toString()}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        Preview draft PDF
      </a>
      {feedback ? (
        <Status
          message={feedback}
          error={
            !feedback.endsWith("approved.") &&
            !feedback.includes("Preparing") &&
            !feedback.includes("Loading")
          }
        />
      ) : null}
      {approvalReview ? (
        <section className="brochure-approval">
          <h3>Approval review</h3>
          <p>
            Approval is bound to brochure revision {approvalReview.revision},{" "}
            {String(approvalReview.digests.length)} rendered artefact digest
            {approvalReview.digests.length === 1 ? "" : "s"}
            {approvalReview.expiresAt
              ? `, and expires ${new Date(approvalReview.expiresAt).toLocaleString("en-IE")}`
              : ""}
            .
          </p>
          {approvalReview.digests.length ? (
            <details>
              <summary>Bound artefact digests</summary>
              <pre>{approvalReview.digests.join("\n")}</pre>
            </details>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              confirmApproval().catch((error: unknown) => {
                setFeedback(errorMessage(error));
              });
            }}
          >
            Approve brochure
          </button>
        </section>
      ) : null}
      <div className="brochure-history">
        {brochures.map((brochure, index) => {
          const artifacts = Array.isArray(brochure["artifacts"])
            ? brochure["artifacts"]
                .map(brochureRecord)
                .filter((item) => item["available"] === true)
            : [];
          return (
            <article key={brochureString(brochure, "id")}>
              <h3>
                Brochure ·{" "}
                {humanise(brochureString(brochure, "status") || "unknown")}
              </h3>
              <small>
                Revision {displayPrimitive(brochure["revision"])} · property{" "}
                {displayPrimitive(brochure["propertyRevision"])}
              </small>
              {Array.isArray(brochure["issues"]) &&
              brochure["issues"].length ? (
                <ul>
                  {brochure["issues"].map((issue, issueIndex) => {
                    const item = brochureRecord(issue);
                    return (
                      <li
                        key={`${String(issueIndex)}-${brochureString(item, "code")}`}
                      >
                        {brochureString(item, "message") ||
                          brochureString(item, "code")}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              <div className="property-actions">
                {artifacts.map((item) => (
                  <button
                    type="button"
                    className="secondary"
                    key={brochureString(item, "id")}
                    onClick={() => {
                      artifact(brochure, item).catch((error: unknown) => {
                        setFeedback(errorMessage(error));
                      });
                    }}
                  >
                    {brochureString(item, "kind") === "preview"
                      ? "Open cover image"
                      : `Download ${brochureString(item, "filename")}`}
                  </button>
                ))}
                {!catalogueOnly &&
                brochureString(brochure, "status") === "ready" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      prepareApproval(brochure).catch((error: unknown) => {
                        setFeedback(errorMessage(error));
                      });
                    }}
                  >
                    Review approval
                  </button>
                ) : null}
                {index === 0 &&
                ["queued", "rendering"].includes(
                  brochureString(brochure, "status"),
                ) ? (
                  <GhostIconButton
                    type="button"
                    icon="refresh"
                    label="Check brochure render status"
                    onClick={() => {
                      setRefresh((value) => value + 1);
                    }}
                  />
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
      {next ? (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            loadOlder().catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          Older brochures
        </button>
      ) : null}
    </section>
  );
}

export function BrochureReviews({
  client,
  property,
  preferredInstruction,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly preferredInstruction: PropertyInstruction | null;
}) {
  const [options, setOptions] = useState<JsonRecord>();
  const [feedback, setFeedback] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [canonicalProperty, setCanonicalProperty] = useState<JsonRecord>();
  const [canonicalBer, setCanonicalBer] = useState<JsonRecord>();
  const [canonicalInstructions, setCanonicalInstructions] = useState<
    Readonly<Record<string, JsonRecord>>
  >({});
  useEffect(() => {
    let active = true;
    client
      .mutate("brochure.options", {
        propertyId: property.id,
        limit: 50,
      })
      .then((value) => {
        if (active) setOptions(brochureRecord(value));
      })
      .catch((error: unknown) => {
        if (active) setFeedback(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [client, property.id, refresh]);
  const reviewState = useMemo(() => {
    const source = options ?? {};
    const instructions = Array.isArray(source["instructions"])
      ? source["instructions"].map(brochureRecord)
      : [];
    const selected =
      instructions.find(
        (item) => brochureString(item, "id") === preferredInstruction?.id,
      ) ?? instructions[0];
    const propertyReviewNeeded = needsPropertyMarketingReview({ instructions });
    const berReview = brochureRecord(source["berReview"]);
    const berNeeded =
      Object.keys(berReview).length > 0 && berReview["reviewed"] !== true;
    const instructionReview = instructions.filter(
      needsInstructionMarketingApproval,
    );
    return {
      selected,
      propertyReviewNeeded,
      berReview,
      berNeeded,
      instructionReview,
    };
  }, [options, preferredInstruction?.id]);
  const {
    selected,
    propertyReviewNeeded,
    berReview,
    berNeeded,
    instructionReview,
  } = reviewState;
  useEffect(() => {
    let active = true;
    const tasks: Promise<void>[] = [];
    if (!options) return;
    if (propertyReviewNeeded)
      tasks.push(
        client.mutate("property.get", { id: property.id }).then((value) => {
          if (!active) return;
          const record = brochureRecord(value);
          if (
            brochureString(record, "id") !== property.id ||
            record["revision"] !== options["propertyRevision"] ||
            record["archivedAt"]
          )
            throw new Error(
              "The property facts changed. Reopen this property before reviewing them.",
            );
          setCanonicalProperty(record);
        }),
      );
    if (berNeeded)
      tasks.push(
        client
          .mutate("ber.get", { id: brochureString(berReview, "id") })
          .then((value) => {
            if (!active) return;
            const record = brochureRecord(value);
            if (
              !isExactMarketingReviewRecord(record, {
                id: brochureString(berReview, "id"),
                revision: Number(berReview["revision"]),
                propertyId: property.id,
              })
            )
              throw new Error(
                "The BER facts changed. Reopen this property before reviewing them.",
              );
            setCanonicalBer(record);
          }),
      );
    for (const item of instructionReview)
      tasks.push(
        client
          .mutate("instruction.get", { id: brochureString(item, "id") })
          .then((value) => {
            if (!active) return;
            const record = brochureRecord(value);
            const id = brochureString(item, "id");
            if (
              !isExactMarketingReviewRecord(record, {
                id,
                revision: Number(item["revision"]),
                propertyId: property.id,
              })
            )
              throw new Error(
                "The instruction facts changed. Reopen this property before reviewing them.",
              );
            setCanonicalInstructions((current) => ({
              ...current,
              [id]: record,
            }));
          }),
      );
    Promise.all(tasks).catch((error: unknown) => {
      if (active) setFeedback(errorMessage(error));
    });
    return () => {
      active = false;
    };
  }, [
    berNeeded,
    berReview,
    client,
    instructionReview,
    options,
    property.id,
    propertyReviewNeeded,
  ]);
  if (!options)
    return feedback ? (
      <Status message={feedback} error />
    ) : (
      <Status message="Checking brochure fact reviews…" />
    );
  if (!propertyReviewNeeded && !berNeeded && !instructionReview.length)
    return null;
  const complete = async (action: () => Promise<unknown>, message: string) => {
    setFeedback("Recording review…");
    try {
      await action();
      setFeedback(message);
      setRefresh((value) => value + 1);
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  return (
    <section className="property-panel">
      <h2>Brochure fact review</h2>
      <p>
        Each confirmation is bound to the exact CRM record and revision shown.
      </p>
      {propertyReviewNeeded &&
      selected &&
      canonicalProperty !== undefined &&
      canonicalProperty["revision"] === options["propertyRevision"] ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            complete(
              () =>
                client.propertyReview(
                  property.id,
                  {
                    id: property.id,
                    expectedRevision: options["propertyRevision"],
                    instructionId: brochureString(selected, "id"),
                    expectedInstructionRevision: selected["revision"],
                  },
                  idempotencyKey("property-review"),
                ),
              "Property facts reviewed.",
            ).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>Property marketing facts</h3>
          <p>
            {property.title} · property revision{" "}
            {String(options["propertyRevision"])}
          </p>
          <pre className="review-facts">
            {JSON.stringify(canonicalProperty["data"], null, 2)}
          </pre>
          <label className="confirm-field">
            <input type="checkbox" required />I have reviewed the current
            property facts for brochure use.
          </label>
          <button type="submit">Confirm property facts reviewed</button>
        </form>
      ) : null}
      {berNeeded &&
      canonicalBer !== undefined &&
      canonicalBer["revision"] === berReview["revision"] ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            complete(
              () =>
                client.berReview(
                  property.id,
                  brochureString(berReview, "id"),
                  {
                    propertyId: property.id,
                    expectedPropertyRevision: options["propertyRevision"],
                    id: brochureString(berReview, "id"),
                    expectedRevision: berReview["revision"],
                  },
                  idempotencyKey("ber-review"),
                ),
              "BER facts reviewed.",
            ).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <h3>BER record</h3>
          <p>BER revision {String(berReview["revision"])}</p>
          <pre className="review-facts">
            {JSON.stringify(canonicalBer["data"], null, 2)}
          </pre>
          <label className="confirm-field">
            <input type="checkbox" required />I have checked the current BER
            facts against its evidence.
          </label>
          <button type="submit">Confirm BER reviewed</button>
        </form>
      ) : null}
      {instructionReview
        .filter((item) => {
          const record = canonicalInstructions[brochureString(item, "id")];
          return record?.["revision"] === item["revision"];
        })
        .map((item) => (
          <form
            key={brochureString(item, "id")}
            onSubmit={(event) => {
              event.preventDefault();
              complete(
                () =>
                  client.instructionMarketingApproval(
                    property.id,
                    brochureString(item, "id"),
                    {
                      propertyId: property.id,
                      expectedPropertyRevision: options["propertyRevision"],
                      id: brochureString(item, "id"),
                      expectedRevision: item["revision"],
                    },
                    idempotencyKey("instruction-marketing"),
                  ),
                "Instruction marketing approved.",
              ).catch((error: unknown) => {
                setFeedback(errorMessage(error));
              });
            }}
          >
            <h3>Instruction marketing facts</h3>
            <p>
              {humanise(brochureString(item, "serviceType"))} · revision{" "}
              {String(item["revision"])}
            </p>
            <pre className="review-facts">
              {JSON.stringify(
                canonicalInstructions[brochureString(item, "id")]?.["data"],
                null,
                2,
              )}
            </pre>
            <label className="confirm-field">
              <input type="checkbox" required />I have reviewed the current
              instruction facts for publication.
            </label>
            <button type="submit">Approve instruction marketing</button>
          </form>
        ))}
      {feedback ? (
        <Status
          message={feedback}
          error={!feedback.endsWith(".") || feedback.includes("Recording")}
        />
      ) : null}
    </section>
  );
}
