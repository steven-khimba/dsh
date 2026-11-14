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
  propertySummary,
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
}: {
  readonly props: PropertiesPageProps;
  readonly route: PropertyRoute;
  readonly client: PropertyClient;
}) {
  const [loaded, setLoaded] = useState<{
    readonly client: PropertyClient;
    readonly property: CatalogueProperty;
    readonly work?: PropertyWork;
  }>();
  const [failureState, setFailureState] = useState<{
    readonly client: PropertyClient;
    readonly message: string;
  }>();
  const [editing, setEditing] = useState(false);
  const [refresh, setRefresh] = useState(0);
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
          setLoaded({ client, work: value, property: value.property });
        } else {
          if (value.id !== route.propertyId)
            throw new Error(
              "The CRM returned details for a different property.",
            );
          setLoaded({ client, property: value });
        }
        setFailureState({ client, message: "" });
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof OfficeRequestError &&
          ([401, 403].includes(error.status) || error.code === "organisation_changed"))
          setLoaded(undefined);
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
  ]);
  const current = loaded?.client === client ? loaded : undefined;
  const failure = failureState?.client === client ? failureState.message : "";
  const property = current?.property;
  const work = current?.work;
  const updateProperty = (updated: CatalogueProperty) => {
    setLoaded((value) => value?.client === client
      ? { ...value, property: updated }
      : { client, property: updated });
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
      </article>
    );
  const selected = work
    ? work.selectedInstruction
    : (property.editor?.instruction ?? null);
  const navigate = (
    section: PropertySection,
    instructionId: string | null = selected?.id ?? null,
  ) => {
    props.onNavigate(
      propertyHash(route.organisationId, property.id, instructionId, section),
    );
  };
  const source = safeHttpsUrl(property.sourceUrl);
  const summary = propertySummary(property);
  const refreshData = () => {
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
      <div className="property-toolbar">
        <button type="button" className="text-button property-back" onClick={() => { props.onNavigate("#properties"); }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
          Properties
        </button>
        {!property.archivedAt && property.archiveBlockedReason !== undefined ? (
          <details className="property-more" onKeyDown={(event) => { if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); } }} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}>
            <summary aria-label="More property actions" title="More property actions">
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>
            </summary>
            <div className="property-more__content">
              <button type="button" className="text-button" disabled={Boolean(property.archiveBlockedReason)} aria-describedby={property.archiveBlockedReason ? "property-archive-reason" : undefined} onClick={() => { archive().catch((error: unknown) => { setFailureState({ client, message: errorMessage(error) }); }); }}>Archive property</button>
              {property.archiveBlockedReason ? <p id="property-archive-reason">{property.archiveBlockedReason}</p> : null}
            </div>
          </details>
        ) : null}
      </div>
      {failure ? <Status message={failure} error /> : null}
      <header className="property-hero property-hero--compact">
        {safeHttpsUrl(property.primaryImageUrl) ? <img className="property-hero__photo" src={safeHttpsUrl(property.primaryImageUrl) ?? undefined} alt="" /> : null}
        <div className="property-hero__identity">
          <h1>{summary.title}</h1>
          {summary.location ? <p className="property-hero__location">{summary.location}</p> : null}
          <p className="property-hero__metadata">{[summary.postalCode, humanise(property.subtype ?? property.category ?? "Property")].filter(Boolean).join(" · ")}</p>
          <div className="property-hero__pricing">
            <span>{property.priceDisplay ?? "Price on enquiry"}</span>
            <strong>{humanise(property.status ?? "Property")}</strong>
          </div>
        </div>
      </header>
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
      {route.section === "marketing" || (props.profile.crmScope !== "full" && route.section === "overview") ? (
        <BrochurePanel
          client={client}
          property={property}
          instruction={selected}
          organisationId={route.organisationId}
          catalogueOnly={props.profile.crmScope !== "full"}
        />
      ) : null}
      {work ? (
        <details className="property-context" open={route.section === "overview" || route.section === "work"}>
          <summary>{selected ? `${humanise(selected.serviceType)} instruction · ${humanise(selected.status)}` : "Property work & instructions"}</summary>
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
              onClick={() => {
                props
                  .onLaunch({
                    intent: "property",
                    propertyId: property.id,
                    ...(selected ? { instructionId: selected.id } : {}),
                  })
                  .catch((error: unknown) => {
                    setFailureState({ client, message: errorMessage(error) });
                  });
              }}
            >
              Ask assistant
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                props
                  .onLinkChat({
                    propertyId: property.id,
                    ...(selected ? { instructionId: selected.id } : {}),
                  })
                  .catch((error: unknown) => {
                    setFailureState({ client, message: errorMessage(error) });
                  });
              }}
            >
              Link existing private chat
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
              props.onNavigate(
                propertyHash(route.organisationId, property.id, id),
              );
            }}
          />
        </details>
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
                  {property.editor && !property.archivedAt ? (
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
              <RelationshipsPanel
                key={property.id}
                client={client}
                property={property}
                readOnly={Boolean(property.archivedAt)}
              />
            </>
          )}
        </>
      ) : null}
      {route.section === "work" ? (
        <>
          <Composer
            kind="task"
            client={client}
            property={property}
            instruction={selected}
            onSaved={refreshData}
          />
          {selected ? (
            <OfferComposer
              client={client}
              instruction={selected}
              userId={props.profile.user.id}
              onSaved={refreshData}
            />
          ) : null}
          {selected ? (
            <LettingComposer
              client={client}
              instruction={selected}
              onSaved={refreshData}
            />
          ) : null}
        </>
      ) : null}
      {route.section === "activity" ? (
        <Composer
          kind="activity"
          client={client}
          property={property}
          instruction={selected}
          onSaved={refreshData}
        />
      ) : null}
      {activeCollections.map(([collection, heading]) => (
        <WorkCollectionPanel
          key={`${property.id}-${selected?.id ?? "all"}-${collection}-${String(refresh)}`}
          client={client}
          propertyId={property.id}
          instructionId={selected?.id ?? null}
          instruction={selected}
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
            <details className="property-marketing-workflow"><summary>Sources, facts & campaigns</summary>{props.renderMarketing?.()}</details>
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
            <BrochureReviews
              client={client}
              property={property}
              preferredInstruction={selected}
            />
          ) : null}
        </>
      ) : null}
    </article>
  );
}
