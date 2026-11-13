import { useEffect, useState, type ReactNode } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  PropertySection,
  PropertyWork,
  WorkCollection,
} from "../../adapters/property-client.js";
import { OfficeRequestError } from "../../adapters/office-client.js";
import { GhostIconButton } from "../../shared/GhostIconButton.js";
import {
  canLoadPropertySourceMaterials,
  canReviewPropertyMarketing,
  humanise,
  propertyHash,
  propertyResourceKey,
  safeHttpsUrl,
} from "./model.js";
import type { PropertyRoute } from "./model.js";
import { BrochurePanel, BrochureReviews } from "./BrochurePanels.js";
import { PropertyEditor } from "./PropertyEditor.js";
import { PhotosPanel } from "./PhotosPanel.js";
import { RelationshipsPanel } from "./RelationshipsPanel.js";
import { InstructionComposer } from "./InstructionComposer.js";
import { WorkCollectionPanel } from "./WorkCollectionPanel.js";
import { Composer, LettingComposer, OfferComposer } from "./WorkComposers.js";
import { errorMessage, idempotencyKey, Status } from "./internal.js";
import type { PropertiesPageProps } from "./types.js";

const sections: readonly PropertySection[] = [
  "overview",
  "work",
  "documents",
  "marketing",
  "activity",
];
const collections: Readonly<
  Record<
    Exclude<PropertySection, "overview" | "marketing">,
    readonly [WorkCollection, string][]
  >
> = {
  work: [
    ["tasks", "Tasks"],
    ["enquiries", "Enquiries"],
    ["viewings", "Viewings"],
    ["offers", "Offers"],
    ["transactions", "Transaction"],
  ],
  documents: [["documents", "Documents"]],
  activity: [["activities", "Activity"]],
};

function isAccessLoss(error: unknown): boolean {
  return (
    error instanceof OfficeRequestError &&
    ([401, 403].includes(error.status) ||
      error.code === "organisation_changed")
  );
}

function Facts({ property }: { readonly property: CatalogueProperty }) {
  const facts: readonly [string, ReactNode][] = [
    ["Status", humanise(property.status ?? "Unspecified")],
    ["Marketing", humanise(property.marketingType ?? "Unspecified")],
    ["Type", humanise(property.subtype ?? property.category ?? "Property")],
    ["Bedrooms", property.bedrooms],
    ["Bathrooms", property.bathrooms],
    [
      "Building area",
      property.buildingAreaSquareMetres === null
        ? null
        : `${String(property.buildingAreaSquareMetres)} m²`,
    ],
    [
      "Land area",
      property.landAreaSquareMetres === null
        ? null
        : `${String(property.landAreaSquareMetres)} m²`,
    ],
    ["Internal reference", property.editor?.internalReference],
  ];
  return (
    <dl className="property-facts">
      {facts.flatMap(([term, value]) =>
        value === null || value === undefined || value === ""
          ? []
          : [
              <div key={term}>
                <dt>{term}</dt>
                <dd>{value}</dd>
              </div>,
            ],
      )}
    </dl>
  );
}

export function PropertyDetail({
  props,
  route,
  client,
  preview,
  onDataChanged,
  onAccessLost,
}: {
  readonly props: PropertiesPageProps;
  readonly route: PropertyRoute;
  readonly client: PropertyClient;
  readonly preview?: CatalogueProperty;
  readonly onDataChanged: () => void;
  readonly onAccessLost: () => void;
}) {
  const [loaded, setLoaded] = useState<{
    readonly client: PropertyClient;
    readonly property: CatalogueProperty;
    readonly work?: PropertyWork;
    readonly authoritative: boolean;
  } | undefined>(() => preview
    ? { client, property: preview, authoritative: false }
    : undefined);
  const [failureState, setFailureState] = useState<{
    readonly client: PropertyClient;
    readonly message: string;
  }>();
  const [editing, setEditing] = useState(false);
  const [showBrochure, setShowBrochure] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [instructionState, setInstructionState] = useState<{
    readonly key: string;
    readonly value?: PropertyWork["selectedInstruction"];
    readonly failure?: string;
  }>();
  useEffect(() => {
    let active = true;
    const request =
      props.profile.crmScope === "full"
        ? client.getWork(route.propertyId, route.instructionId ?? undefined)
        : client.get(route.propertyId);
    request
      .then((value) => {
        if (!active) return;
        if ("property" in value) {
          if (
            value.property.id !== route.propertyId ||
            (route.instructionId !== null &&
              value.selectedInstruction?.id !== route.instructionId)
          )
            throw new Error(
              "The CRM returned property work for a different record.",
            );
          setLoaded({
            client,
            work: value,
            property: value.property,
            authoritative: true,
          });
        } else {
          if (value.id !== route.propertyId)
            throw new Error(
              "The CRM returned details for a different property.",
            );
          setLoaded({ client, property: value, authoritative: true });
        }
        setFailureState({ client, message: "" });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLoaded((current) =>
          current?.client === client && !current.authoritative
            ? undefined
            : current,
        );
        if (isAccessLoss(error)) {
          setLoaded(undefined);
          onAccessLost();
        }
        setFailureState({ client, message: errorMessage(error) });
      });
    return () => {
      active = false;
    };
  }, [
    client,
    route.propertyId,
    route.instructionId,
    props.profile.crmScope,
    refresh,
    onAccessLost,
  ]);
  const current = loaded?.client === client ? loaded : undefined;
  const failure = failureState?.client === client ? failureState.message : "";
  const property = current?.property;
  const work = current?.work;
  const selected = work
    ? work.selectedInstruction
    : (property?.editor?.instruction ?? null);
  const instructionKey =
    current?.authoritative && selected
      ? JSON.stringify([current.property.id, selected.id, selected.revision])
      : null;
  const actionInstruction =
    instructionState?.key === instructionKey
      ? instructionState.value
      : undefined;
  const instructionFailure =
    instructionState?.key === instructionKey
      ? (instructionState.failure ?? "")
      : "";
  const requiresInstructionHydration = props.profile.crmScope === "full";
  const validatedInstruction = selected
    ? requiresInstructionHydration
      ? (actionInstruction ?? null)
      : selected
    : null;
  useEffect(() => {
    if (
      !requiresInstructionHydration ||
      !instructionKey ||
      !current?.authoritative ||
      !selected
    )
      return;
    const controller = new AbortController();
    client
      .loadSelectedInstruction(current.property.id, selected, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted)
          setInstructionState({ key: instructionKey, value });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          if (isAccessLoss(error)) {
            setLoaded(undefined);
            setFailureState({ client, message: errorMessage(error) });
            onAccessLost();
          }
          setInstructionState({
            key: instructionKey,
            failure: errorMessage(error),
          });
        }
      });
    return () => {
      controller.abort();
    };
  }, [
    client,
    current,
    instructionKey,
    onAccessLost,
    requiresInstructionHydration,
    selected,
  ]);
  const updateProperty = (updated: CatalogueProperty) => {
    setLoaded((value) => value?.client === client
      ? { ...value, property: updated, authoritative: true }
      : { client, property: updated, authoritative: true });
  };
  if (!property)
    return (
      <article className="property-detail" aria-busy={!failure}>
        <button
          type="button"
          className="text-button"
          onClick={() => {
            props.onNavigate("#properties");
          }}
        >
          ← Back to properties
        </button>
        <header className="property-hero">
          <div>
            <p className="eyebrow">Properties</p>
            <h1>Property details</h1>
            <Status
              message={failure || "Loading property work…"}
              error={Boolean(failure)}
            />
          </div>
        </header>
        {failure ? (
          <button type="button" className="secondary" onClick={() => {
            setFailureState({ client, message: "" });
            setRefresh((value) => value + 1);
          }}>Try again</button>
        ) : null}
      </article>
    );
  if (!current.authoritative)
    return (
      <article className="property-detail" aria-busy="true">
        <button
          type="button"
          className="text-button"
          onClick={() => {
            props.onNavigate("#properties");
          }}
        >
          ← Back to properties
        </button>
        <header className="property-hero">
          <div>
            <p className="eyebrow">
              {humanise(property.subtype ?? property.category ?? "Property")}
            </p>
            <h1>{property.title}</h1>
            {property.address.trim() !== property.title.trim() ? (
              <p>{property.address}</p>
            ) : null}
          </div>
          <div>
            <span>{property.priceDisplay ?? "Price on enquiry"}</span>
            <strong>{humanise(property.status ?? "Property")}</strong>
          </div>
        </header>
        <Status message="Retrieving the latest property details…" />
        <section className="property-panel">
          <h2>Property facts</h2>
          <Facts property={property} />
        </section>
      </article>
    );
  const navigate = (
    section: PropertySection,
    instructionId: string | null = selected?.id ?? null,
  ) => {
    props.onNavigate(
      propertyHash(route.organisationId, property.id, instructionId, section),
    );
  };
  const source = safeHttpsUrl(property.sourceUrl);
  const refreshData = () => {
    onDataChanged();
    setFailureState({ client, message: "" });
    setRefresh((value) => value + 1);
  };
  const retryInstructionControls = () => {
    setInstructionState(undefined);
    setFailureState({ client, message: "" });
    setRefresh((value) => value + 1);
  };
  const archive = async () => {
    if (!confirm("Archive this property? Its history will remain in CRM."))
      return;
    try {
      await client.mutate(
        "property.archive",
        { id: property.id, expectedRevision: property.revision },
        idempotencyKey("property-archive"),
      );
      refreshData();
    } catch (error) {
      setFailureState({ client, message: errorMessage(error) });
    }
  };
  const activeCollections =
    route.section === "overview" || route.section === "marketing"
      ? []
      : collections[route.section];
  return (
    <article className="property-detail">
      <button
        type="button"
        className="text-button"
        onClick={() => {
          props.onNavigate("#properties");
        }}
      >
        ← Back to properties
      </button>
      {failure ? <Status message={failure} error /> : null}
      <header className="property-hero">
        <div>
          <p className="eyebrow">
            {humanise(property.subtype ?? property.category ?? "Property")}
          </p>
          <h1>{property.title}</h1>
          {property.address.trim() !== property.title.trim() ? <p>{property.address}</p> : null}
        </div>
        <div>
          <span>{property.priceDisplay ?? "Price on enquiry"}</span>
          <strong>{humanise(property.status ?? "Property")}</strong>
          {!property.archivedAt ? (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setShowBrochure((value) => !value);
              }}
            >
              PDF brochure
            </button>
          ) : null}
        </div>
      </header>
      {work ? (
        <section className="property-context">
          <div className="property-section-heading">
            <div>
              <h2>{selected ? "Current instruction" : "Property work"}</h2>
              <p>
                {selected
                  ? "Work, documents and conversations stay with this instruction."
                  : "Choose an instruction or work across the property."}
              </p>
            </div>
            <button
              type="button"
              disabled={Boolean(selected && !validatedInstruction)}
              onClick={() => {
                props
                  .onLaunch({
                    intent: "property",
                    propertyId: property.id,
                    ...(validatedInstruction
                      ? { instructionId: validatedInstruction.id }
                      : {}),
                  })
                  .catch((error: unknown) => {
                    setFailureState({ client, message: errorMessage(error) });
                  });
              }}
            >
              Ask assistant
            </button>
          </div>
          {work.instructions.length ? (
            <label>
              Instruction
              <select
                value={selected?.id ?? ""}
                onChange={(event) => {
                  navigate("overview", event.target.value || null);
                }}
              >
                <option value="">All property work</option>
                {work.instructions.map((instruction) => (
                  <option value={instruction.id} key={instruction.id}>
                    {humanise(instruction.serviceType)} ·{" "}
                    {humanise(instruction.status)} ·{" "}
                    {instruction.priceDisplay ?? "No price"}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>No sale or letting instruction is recorded yet.</p>
          )}
          {selected ? (
            <dl className="property-facts">
              <div>
                <dt>Service</dt>
                <dd>{humanise(selected.serviceType)}</dd>
              </div>
              <div>
                <dt>Status</dt>
                <dd>{humanise(selected.status)}</dd>
              </div>
              {selected.priceDisplay ? (
                <div>
                  <dt>Price</dt>
                  <dd>{selected.priceDisplay}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          <InstructionComposer
            client={client}
            property={property}
            userId={props.profile.user.id}
            onCreated={(id) => {
              onDataChanged();
              props.onNavigate(
                propertyHash(route.organisationId, property.id, id),
              );
            }}
          />
        </section>
      ) : null}
      {selected && !validatedInstruction && !instructionFailure ? (
        <Status message="Loading instruction controls…" />
      ) : null}
      {instructionFailure ? (
        <div>
          <Status message={instructionFailure} error />
          <button
            type="button"
            className="secondary"
            onClick={retryInstructionControls}
          >
            Retry instruction controls
          </button>
        </div>
      ) : null}
      {work ||
      (!property.archivedAt &&
        property.archiveBlockedReason !== undefined) ? (
        <details className="property-panel property-more-actions">
          <summary>More actions</summary>
          <div className="property-actions">
            {work ? (
              <button
                type="button"
                className="secondary"
                disabled={Boolean(selected && !validatedInstruction)}
                onClick={() => {
                  props
                    .onLinkChat({
                      propertyId: property.id,
                      ...(validatedInstruction
                        ? { instructionId: validatedInstruction.id }
                        : {}),
                    })
                    .catch((error: unknown) => {
                      setFailureState({
                        client,
                        message: errorMessage(error),
                      });
                    });
                }}
              >
                Link existing private chat
              </button>
            ) : null}
            {!property.archivedAt &&
            property.archiveBlockedReason !== undefined ? (
              <span>
                <button
                  type="button"
                  className="secondary"
                  disabled={Boolean(property.archiveBlockedReason)}
                  onClick={() => {
                    archive().catch((error: unknown) => {
                      setFailureState({
                        client,
                        message: errorMessage(error),
                      });
                    });
                  }}
                >
                  Archive property
                </button>
                {property.archiveBlockedReason ? (
                  <small>{property.archiveBlockedReason}</small>
                ) : null}
              </span>
            ) : null}
          </div>
        </details>
      ) : null}
      <nav className="property-tabs" aria-label="Property work">
        {sections.map((section) => (
          <button
            type="button"
            key={section}
            aria-current={route.section === section ? "page" : undefined}
            onClick={() => {
              navigate(section);
            }}
          >
            {humanise(section)}
            {work
              ? Object.entries(work.counts)
                  .filter(([key]) =>
                    section === "work"
                      ? [
                          "tasks",
                          "enquiries",
                          "viewings",
                          "offers",
                          "transactions",
                        ].includes(key)
                      : section === "documents"
                        ? key === "documents"
                        : section === "activity"
                          ? key === "activities"
                          : false,
                  )
                  .reduce((total, [, count]) => total + count, 0) || ""
              : ""}
          </button>
        ))}
      </nav>
      {route.section !== "marketing" &&
      (showBrochure ||
        (props.profile.crmScope !== "full" && route.section === "overview")) &&
      (!selected || validatedInstruction) ? (
        <BrochurePanel
          client={client}
          property={property}
          instruction={validatedInstruction}
          organisationId={route.organisationId}
          catalogueOnly={props.profile.crmScope !== "full"}
        />
      ) : null}
      {route.section === "overview" ? (
        <>
          {editing && property.editor ? (
            <PropertyEditor
              key={propertyResourceKey({
                organisationId: route.organisationId,
                propertyId: property.id,
                instructionId: selected?.id ?? null,
                section: route.section,
              })}
              property={property}
              client={client}
              userId={props.profile.user.id}
              organisationId={route.organisationId}
              onSaved={(updated) => {
                updateProperty(updated);
                setEditing(false);
                refreshData();
              }}
              onCancel={() => {
                setEditing(false);
              }}
            />
          ) : (
            <>
              <section className="property-panel">
                <div className="property-section-heading">
                  <h2>Property facts</h2>
                  {property.editor &&
                  !property.archivedAt &&
                  (!selected || validatedInstruction) ? (
                    <GhostIconButton
                      type="button"
                      icon="edit"
                      label="Edit property"
                      onClick={() => {
                        setEditing(true);
                      }}
                    />
                  ) : null}
                </div>
                <Facts property={property} />
                {property.editor?.description ? (
                  <div className="listing-copy">
                    <h3>Listing copy</h3>
                    {property.editor.description
                      .split(/\r?\n/u)
                      .filter(Boolean)
                      .map((line, index) => (
                        <p key={`${String(index)}-${line.slice(0, 12)}`}>
                          {line}
                        </p>
                      ))}
                  </div>
                ) : (
                  <p>No listing copy recorded.</p>
                )}
                <div className="property-actions">
                  {source ? (
                    <a
                      className="button secondary"
                      href={source}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open source listing
                    </a>
                  ) : null}
                </div>
              </section>
              <PhotosPanel
                key={`${property.id}-${String(property.revision)}`}
                property={property}
                client={client}
                onSaved={(updated) => {
                  updateProperty(updated);
                  refreshData();
                }}
              />
              {props.profile.crmScope === "full" ||
              props.profile.crmPeopleEnabled === true ? (
                <RelationshipsPanel
                  key={property.id}
                  client={client}
                  property={property}
                  readOnly={Boolean(property.archivedAt)}
                />
              ) : null}
            </>
          )}
        </>
      ) : null}
      {route.section === "work" ? (
        <>
          {!selected || validatedInstruction ? (
            <Composer
              kind="task"
              client={client}
              property={property}
              instruction={validatedInstruction}
              onSaved={refreshData}
            />
          ) : null}
          {validatedInstruction ? (
            <OfferComposer
              client={client}
              instruction={validatedInstruction}
              userId={props.profile.user.id}
              onSaved={refreshData}
            />
          ) : null}
          {validatedInstruction ? (
            <LettingComposer
              client={client}
              instruction={validatedInstruction}
              onSaved={refreshData}
            />
          ) : null}
        </>
      ) : null}
      {route.section === "activity" ? (
        !selected || validatedInstruction ? (
          <Composer
            kind="activity"
            client={client}
            property={property}
            instruction={validatedInstruction}
            onSaved={refreshData}
          />
        ) : null
      ) : null}
      {activeCollections.map(([collection, heading]) => (
        <WorkCollectionPanel
          key={`${property.id}-${selected?.id ?? "all"}-${collection}-${String(refresh)}`}
          client={client}
          propertyId={property.id}
          instructionId={selected?.id ?? null}
          instruction={validatedInstruction}
          collection={collection}
          heading={heading}
          onSaved={refreshData}
        />
      ))}
      {route.section === "marketing" ? (
        <>
          {canLoadPropertySourceMaterials(
            property,
            props.profile.estateAgents?.enabled === true,
          ) ? (
            props.renderMarketing?.()
          ) : property.archivedAt ? (
            <section className="property-panel">
              <h2>Property marketing</h2>
              <p>
                This archived property is read-only. Its source-material
                workflow is no longer loaded.
              </p>
            </section>
          ) : null}
          {canReviewPropertyMarketing(props.profile.crmScope, property) ? (
            !selected || validatedInstruction ? (
              <BrochureReviews
                client={client}
                property={property}
                preferredInstruction={validatedInstruction}
              />
            ) : null
          ) : null}
          {!selected || validatedInstruction ? (
            <BrochurePanel
              client={client}
              property={property}
              instruction={validatedInstruction}
              organisationId={route.organisationId}
              catalogueOnly={props.profile.crmScope !== "full"}
            />
          ) : null}
        </>
      ) : null}
    </article>
  );
}
