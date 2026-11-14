import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type {
  CatalogueProperty,
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
} from "../../adapters/property-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import "./brochure-actions.css";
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

async function loadArtifact(
  client: PropertyClient,
  brochure: JsonRecord,
  expected: JsonRecord,
): Promise<{
  readonly blob: Blob;
  readonly filename: string;
  readonly kind: string;
}> {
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
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (
    typeof result["bytes"] !== "number" ||
    bytes.byteLength !== result["bytes"]
  )
    throw new Error("The rendered file size is invalid.");
  return {
    blob: new Blob([bytes], {
      type: contentType || "application/octet-stream",
    }),
    filename: brochureString(result, "filename") || "brochure-file",
    kind,
  };
}

type BrochureActionIcon = "open" | "download" | "regenerate";

function BrochureActionGlyph({
  icon,
}: {
  readonly icon: BrochureActionIcon;
}): ReactElement {
  const common = {
    "aria-hidden": true,
    className: "brochure-action__icon",
    fill: "none",
    focusable: false,
    stroke: "currentColor",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    strokeWidth: 1.8,
    viewBox: "0 0 24 24",
  };
  if (icon === "open")
    return (
      <svg {...common}>
        <path d="M14 4h6v6M20 4l-9 9" />
        <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
      </svg>
    );
  if (icon === "download")
    return (
      <svg {...common}>
        <path d="M12 3v12m0 0 4-4m-4 4-4-4" />
        <path d="M5 15v4h14v-4" />
      </svg>
    );
  return (
    <svg {...common}>
      <path d="M20 6v5h-5M4 18v-5h5m10.1-3A8 8 0 0 0 5.5 6.5L4 8m16 8-1.5 1.5A8 8 0 0 1 4.9 14" />
    </svg>
  );
}

function BrochureActionButton({
  icon,
  label,
  disabled,
  onClick,
}: {
  readonly icon: BrochureActionIcon;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}): ReactElement {
  return (
    <button
      type="button"
      className="brochure-action"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <BrochureActionGlyph icon={icon} />
    </button>
  );
}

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
  const [resolvedListKey, setResolvedListKey] = useState("");
  const [resolvedArtifactKey, setResolvedArtifactKey] = useState("");
  const [draftRefresh, setDraftRefresh] = useState(0);
  const [preferDraft, setPreferDraft] = useState(false);
  const [publishedPdf, setPublishedPdf] = useState<{
    readonly url: string;
    readonly filename: string;
    readonly brochureId: string;
    readonly artifactId: string;
    readonly requestKey: string;
  }>();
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
  const listKey = `${property.id}:${String(refresh)}`;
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
        setResolvedListKey(listKey);
      })
      .catch((error: unknown) => {
        if (active) {
          setBrochures([]);
          setNext(undefined);
          setFeedback(errorMessage(error));
          setResolvedListKey(listKey);
        }
      });
    return () => {
      active = false;
    };
  }, [client, listKey, property.id, refresh]);
  const latest = instruction
    ? brochures.find((brochure) => {
        const snapshot = brochureRecord(brochure["snapshot"]);
        const source = brochureRecord(snapshot["source"]);
        return brochureString(source, "instructionId") === instruction.id;
      })
    : brochures[0];
  const latestStatus = latest ? brochureString(latest, "status") : "";
  const latestArtifacts = Array.isArray(latest?.["artifacts"])
    ? latest["artifacts"]
        .map(brochureRecord)
        .filter((item) => item["available"] === true)
    : [];
  const latestPdf = latestArtifacts.find(
    (item) =>
      brochureString(item, "kind") === "brochure" &&
      brochureString(item, "contentType") === "application/pdf",
  );
  const latestId = latest ? brochureString(latest, "id") : "";
  const latestPdfId = latestPdf ? brochureString(latestPdf, "id") : "";
  const artifactKey = `${listKey}:${latestId}:${latestPdfId}`;
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    if (!latest || !latestPdf) return;
    loadArtifact(client, latest, latestPdf)
      .then((result) => {
        if (!active) return;
        url = URL.createObjectURL(result.blob);
        setPublishedPdf({
          url,
          filename: result.filename,
          brochureId: brochureString(latest, "id"),
          artifactId: brochureString(latestPdf, "id"),
          requestKey: artifactKey,
        });
        setResolvedArtifactKey(artifactKey);
      })
      .catch((error: unknown) => {
        if (active) {
          setFeedback(errorMessage(error));
          setResolvedArtifactKey(artifactKey);
        }
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifactKey, client, latest, latestPdf]);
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
      setDraftRefresh((value) => value + 1);
      setRefresh((value) => value + 1);
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const artifact = async (
    brochure: JsonRecord,
    expected: JsonRecord,
    open = false,
  ) => {
    setFeedback("Loading rendered file…");
    try {
      const result = await loadArtifact(client, brochure, expected);
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener noreferrer";
      if (open || result.kind === "preview") link.target = "_blank";
      else link.download = result.filename;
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
  const draftPdfUrl = `/api/crm/properties/${encodeURIComponent(property.id)}/draft-pdf?${query.toString()}`;
  const previewQuery = new URLSearchParams(query);
  previewQuery.set("preview", String(draftRefresh));
  const previewUrl = `/api/crm/properties/${encodeURIComponent(property.id)}/draft-pdf?${previewQuery.toString()}#toolbar=0&navpanes=0&view=FitH`;
  const generating = ["queued", "rendering"].includes(latestStatus);
  const listPending = resolvedListKey !== listKey;
  const artifactPending =
    !listPending && Boolean(latestPdf) && resolvedArtifactKey !== artifactKey;
  const pdfPending = !preferDraft && (listPending || artifactPending);
  const activePdf =
    !pdfPending &&
    !preferDraft &&
    publishedPdf?.brochureId === latestId &&
    publishedPdf.artifactId === latestPdfId &&
    publishedPdf.requestKey === artifactKey
      ? publishedPdf
      : undefined;
  const inlinePdfUrl = activePdf
    ? `${activePdf.url}#toolbar=0&navpanes=0&view=FitH`
    : previewUrl;
  return (
    <section className="property-panel brochure-panel">
      <div className="property-section-heading">
        <div>
          <h2>Brochure</h2>
          <p>Property PDF</p>
        </div>
        <div
          className="brochure-actions"
          role="group"
          aria-label="Brochure actions"
        >
          {pdfPending ? (
            <BrochureActionButton
              icon="open"
              label="Open brochure"
              disabled
              onClick={() => undefined}
            />
          ) : (
            <a
              className="brochure-action"
              href={activePdf?.url ?? previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open brochure"
              title="Open brochure"
            >
              <BrochureActionGlyph icon="open" />
            </a>
          )}
          {pdfPending ? (
            <BrochureActionButton
              icon="download"
              label="Download brochure"
              disabled
              onClick={() => undefined}
            />
          ) : (
            <a
              className="brochure-action"
              href={activePdf?.url ?? draftPdfUrl}
              download={activePdf?.filename ?? "property-brochure.pdf"}
              aria-label="Download brochure"
              title="Download brochure"
            >
              <BrochureActionGlyph icon="download" />
            </a>
          )}
          <BrochureActionButton
            icon="regenerate"
            label="Regenerate brochure"
            disabled={Boolean(property.archivedAt) || busy || generating}
            onClick={() => {
              if (catalogueOnly) {
                setPreferDraft(true);
                setDraftRefresh((value) => value + 1);
                return;
              }
              generate().catch((error: unknown) => {
                setFeedback(errorMessage(error));
              });
            }}
          />
        </div>
      </div>
      {pdfPending ? (
        <Status message="Loading brochure…" />
      ) : (
        <iframe
          key={inlinePdfUrl}
          className="brochure-preview"
          src={inlinePdfUrl}
          title={`Brochure preview for ${property.title}`}
        />
      )}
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
      <details className="brochure-history-details">
        <summary>
          Brochure history{brochures.length ? ` (${String(brochures.length)})` : ""}
        </summary>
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
      </details>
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
