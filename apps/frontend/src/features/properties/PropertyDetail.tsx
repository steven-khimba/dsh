import { PageHeader } from '../../shared/PageHeader.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  PropertySection,
  PropertyWork,
  WorkCollection,
} from "../../adapters/property-client.js";
import { OfficeRequestError } from "../../adapters/office-client.js";
import { createPeopleClient } from "../../adapters/people-client.js";
import { ConfirmDialog, Dialog } from "../../shared/Dialog.js";
import {
  canReviewPropertyMarketing,
  humanise,
  propertyPriceLabel,
  propertyStatusLabel,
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
import { HistoryPanel } from "./HistoryPanel.js";
import { InstructionComposer } from "./InstructionComposer.js";
import { MandatePanel } from "./MandatePanel.js";
import { WorkCollectionPanel } from "./WorkCollectionPanel.js";
import { Composer, LettingComposer, OfferComposer } from "./WorkComposers.js";
import { ViewingComposer } from "./ViewingWorkflow.js";
import { errorMessage, idempotencyKey, Status } from "./internal.js";
import type { PropertiesPageProps } from "./types.js";
import { PropertyRegisterLinks } from "./PropertyRegisters.js";
import { VisibilityBadge } from "../../shared/VisibilityBadge.js";

const sections: readonly PropertySection[] = [
  "overview",
  "work",
  "documents",
  "activity",
];

export function availablePropertySections(profile: {
  readonly crmScope?: string | null;
  readonly estateAgents?: { readonly enabled?: boolean } | null;
}): readonly PropertySection[] {
  if (profile.crmScope === "full") return sections;
  return ["overview"];
}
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

export function formatArea(squareMetres: number, kind: "building" | "land"): string {
  const squareMetreValue = new Intl.NumberFormat("en-IE", {
    maximumFractionDigits: squareMetres < 100 ? 1 : 0,
  }).format(squareMetres);
  if (kind === "land" && squareMetres >= 10_000) {
    const hectares = new Intl.NumberFormat("en-IE", {
      maximumFractionDigits: 2,
    }).format(squareMetres / 10_000);
    return `${hectares} ha · ${squareMetreValue} m²`;
  }
  return `${squareMetreValue} m²`;
}

function Facts({ property }: { readonly property: CatalogueProperty }) {
  const facts: readonly [string, ReactNode][] = [
    ["Marketing", humanise(property.marketingType ?? "Unspecified")],
    ["Type", humanise(property.subtype ?? property.category ?? "Property")],
    ["Bedrooms", property.bedrooms],
    ["Bathrooms", property.bathrooms],
    [
      "Building area",
      property.buildingAreaSquareMetres === null
        ? null
        : formatArea(property.buildingAreaSquareMetres, "building"),
    ],
    [
      "Land area",
      property.landAreaSquareMetres === null
        ? null
        : formatArea(property.landAreaSquareMetres, "land"),
    ],
    ["Internal reference", property.editor?.internalReference],
  ];
  return (
    <dl className="property-facts">
      {facts.flatMap(([term, value]) =>
        value === null || value === undefined || value === ""
          ? []
          : [
              <div key={term} className={term === "Internal reference" ? "property-fact property-fact--internal" : "property-fact"}>
                <dt>{term}</dt>
                <dd>{value}</dd>
              </div>,
            ],
      )}
    </dl>
  );
}

export interface PropertyDetailProps {
  readonly props: PropertiesPageProps;
  readonly route: PropertyRoute;
  readonly client: PropertyClient;
  readonly preview?: CatalogueProperty;
  readonly onDataChanged: () => void;
  readonly onAccessLost: () => void;
}

export function PropertyDetail({
  props,
  route,
  client,
  preview,
  onDataChanged,
  onAccessLost,
}: PropertyDetailProps) {
  const organisationRole = props.profile.organisations.find(item => item.id === route.organisationId)?.role;
  const loadReviewStaff = useCallback((signal: AbortSignal) => createPeopleClient(props.client).staff(signal), [props.client]);
  const canAdministerFullCrm = props.profile.crmScope === "full"
    && (organisationRole === "owner" || organisationRole === "admin");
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
  const [photoSettingsDirty, setPhotoSettingsDirty] = useState(false);
  const [quickAction, setQuickAction] = useState<{ readonly kind: "viewing" | "offer" | "note"; readonly request: number }>();
  const quickActionRequest = useRef(0);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const [failedHeroImage, setFailedHeroImage] = useState<string>();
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
        <PageHeader title="Property details" />
        <button
          type="button"
          data-office-back
          className="text-button"
          onClick={() => {
            props.onNavigate("#properties");
          }}
        >
          ← Back to properties
        </button>
        <header className="property-hero">
          <div>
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
        <PageHeader title={property.title} />
        <button
          type="button"
          data-office-back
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
            {property.address.trim() !== property.title.trim() ? (
              <p>{property.address}</p>
            ) : null}
          </div>
          <div>
            <span>{propertyPriceLabel(property)}</span>
            <strong>{propertyStatusLabel(property)}</strong>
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
  const summary = propertySummary(property);
  const metadata = [
    summary.postalCode,
    route.section === "overview" ? null : humanise(property.subtype ?? property.category ?? "Property"),
  ].filter(Boolean).join(" · ");
  const availableSections = availablePropertySections(props.profile);
  const sectionAvailable = availableSections.includes(route.section);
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
    if (archiveBusy || property.archiveBlockedReason) return;
    setArchiveBusy(true);
    setArchiveError("");
    try {
      await client.mutate(
        "property.archive",
        { id: property.id, expectedRevision: property.revision },
        idempotencyKey("property-archive"),
      );
      setArchiveOpen(false);
      onDataChanged();
      props.onNavigate("#properties");
    } catch (error) {
      setArchiveError(errorMessage(error));
    } finally {
      setArchiveBusy(false);
    }
  };
  const activeCollections =
    !sectionAvailable || route.section === "overview" || route.section === "marketing"
      ? []
      : collections[route.section];
  const workContextOpen = selected !== null;
  const hasPropertyPhotos = Boolean(
    safeHttpsUrl(property.primaryImageUrl) ||
    property.sourceMedia.length ||
    property.archivedPhotos.length,
  );
  const heroCandidate = safeHttpsUrl(property.primaryImageUrl);
  const heroImage = heroCandidate === failedHeroImage ? null : heroCandidate;
  const toolbar = <div className={`property-toolbar${heroImage ? " property-toolbar--overlay" : ""}`}>
    <button type="button" data-office-back className="text-button property-back" aria-label="Back to properties" onClick={() => { props.onNavigate("#properties"); }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
      Properties
    </button>
    {!property.archivedAt && property.archiveBlockedReason !== undefined ? (
      <button type="button" className="property-inline-action" aria-label="Archive property" onClick={() => { setArchiveError(""); setArchiveOpen(true); }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 7h16M9 11h6M6 7l1 13h10l1-13M8 4h8l1 3H7l1-3Z" /></svg>
        Archive
      </button>
    ) : null}
  </div>;
  return (
    <article className="property-detail">
      {heroImage ? <div className="property-hero__media">
        <img className="property-hero__photo" src={heroImage} alt="" onError={() => { setFailedHeroImage(heroImage); }} />
        {toolbar}
      </div> : toolbar}
      <PageHeader title={summary.title} actions={props.onAddTodo ? <GhostIconButton icon="add" label="Add to To-Do" onClick={() => { props.onAddTodo?.({ title: `Follow up on ${summary.title}`, source: { type: 'property', id: property.id } }); }} /> : undefined} />
      {failure ? <Status message={failure} error /> : null}
      <header className="property-hero property-hero--field-notes">
        <div className="property-hero__identity">
          {summary.location ? <p className="property-hero__location">{summary.location}</p> : null}
          {metadata ? <p className="property-hero__metadata">{metadata}</p> : null}
          <div className="property-hero__pricing">
            <span>{propertyPriceLabel(property)}</span>
            <strong>{propertyStatusLabel(property)}</strong>
          </div>
        </div>
      </header>
      {availableSections.length > 1 ? (
        <>
          <label className="property-section-select">
            <span>Property section</span>
            <select value={sectionAvailable ? route.section : "overview"} onChange={(event) => { navigate(event.target.value as PropertySection); }}>
              {availableSections.map((section) => <option value={section} key={section}>{humanise(section)}</option>)}
            </select>
          </label>
          <nav className="property-tabs" aria-label="Property work">
            {availableSections.map((section) => (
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
        </>
      ) : null}
      {props.profile.crmScope === "full" && !property.archivedAt ? (
        <div className="property-quick-actions" aria-label="Quick actions">
          <span>Quick actions</span>
          <button type="button" disabled={!validatedInstruction} onClick={() => { setQuickAction({ kind: "viewing", request: ++quickActionRequest.current }); navigate("work"); }}>Log viewing</button>
          <button type="button" disabled={!validatedInstruction} onClick={() => { setQuickAction({ kind: "offer", request: ++quickActionRequest.current }); navigate("work"); }}>Log offer</button>
          <button type="button" onClick={() => { setQuickAction({ kind: "note", request: ++quickActionRequest.current }); navigate("activity"); }}>Add shared note</button>
        </div>
      ) : null}
      {!sectionAvailable ? <section className="property-panel property-section-unavailable" role="status">
        <h2>{humanise(route.section)} is unavailable</h2>
        <p>This agency’s current CRM connection does not provide this property section.</p>
        <button type="button" className="secondary" onClick={() => { navigate("overview", null); }}>Open overview</button>
      </section> : null}
      {route.section === "work" ? <PropertyRegisterLinks props={props} client={client} property={property} /> : null}
      {work && (route.section === "overview" || route.section === "work" || selected) ? (
        <details className="property-context" open={workContextOpen}>
          <summary>{selected ? `${humanise(selected.serviceType)} · ${humanise(selected.status)}` : "All property work"}</summary>
          <div className="property-section-heading">
            <div>
              <h2>Instruction context</h2>
              <p>
                {selected
                  ? "Work, documents and conversations stay with this instruction."
                  : "Choose an instruction or keep records across the whole property."}
              </p>
            </div>
            <VisibilityBadge visibility="private" />
            {[
              { label: "Ask assistant" },
              { label: "Start valuation", prompt: "/property-valuation" },
            ].map(({ label, prompt }) => (
              <button
                type="button"
                key={label}
                className={prompt ? "secondary" : undefined}
                disabled={Boolean(selected && !validatedInstruction)}
                onClick={() => {
                  props
                    .onLaunch({
                      intent: "property",
                      propertyId: property.id,
                      ...(validatedInstruction
                        ? { instructionId: validatedInstruction.id }
                        : {}),
                      ...(prompt ? { prompt } : {}),
                    })
                    .catch((error: unknown) => {
                      setFailureState({ client, message: errorMessage(error) });
                    });
                }}
              >
                {label}
              </button>
            ))}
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
        </details>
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
      {sectionAvailable && route.section === "overview" ? (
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
              <div className={`property-overview-grid${hasPropertyPhotos ? "" : " property-overview-grid--without-photos"}`}><section className="property-panel property-overview-facts">
                <div className="property-section-heading">
                  <h2>Property facts</h2>
                  <VisibilityBadge visibility="shared" />
                  {property.editor &&
                  !property.archivedAt &&
                  (!selected || validatedInstruction) ? (
                    <button
                      type="button"
                      className="text-button"
                      aria-label="Edit property"
                      onClick={() => {
                        setEditing(true);
                      }}
                    >
                      Edit
                    </button>
                  ) : null}
                </div>
                <Facts property={property} />
              </section>
              <PhotosPanel
                key={`${property.id}-${String(property.revision)}`}
                property={property}
                client={client}
                onDirtyChange={setPhotoSettingsDirty}
                onSaved={(updated) => {
                  updateProperty(updated);
                  refreshData();
                }}
              /></div>
              {!selected || validatedInstruction ? <div className="property-brochure-output">
                <BrochurePanel client={client} property={property} instruction={validatedInstruction}
                  organisationId={route.organisationId} catalogueOnly={props.profile.crmScope !== "full"}
                  photoSettingsDirty={photoSettingsDirty} />
                {canReviewPropertyMarketing(props.profile.crmScope, property) ? <BrochureReviews
                  client={client} property={property} preferredInstruction={validatedInstruction} /> : null}
              </div> : null}
              {props.profile.crmScope === "full" ||
              props.profile.crmPeopleEnabled === true ? (
                <RelationshipsPanel
                  key={property.id}
                  client={client}
                  property={property}
                  readOnly={Boolean(property.archivedAt)}
                />
              ) : null}
              <section className="property-panel property-listing-copy">
                <h2>Listing copy</h2>
                {property.editor?.description ? (
                  <details className="listing-copy">
                    <summary>Read listing copy</summary>
                    {property.editor.description
                      .split(/\r?\n/u)
                      .filter(Boolean)
                      .map((line, index) => (
                        <p key={`${String(index)}-${line.slice(0, 12)}`}>
                          {line}
                        </p>
                      ))}
                  </details>
                ) : <p>No listing copy recorded.</p>}
              </section>
              <HistoryPanel key={`${route.organisationId}:${property.id}:${String(property.revision)}`} client={client} propertyId={property.id} />
            </>
          )}
        </>
      ) : null}
      {sectionAvailable && route.section === "work" ? (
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
            <ViewingComposer
              client={client}
              property={property}
              instruction={validatedInstruction}
              onSaved={refreshData}
              {...quickAction?.kind === "viewing" ? { openRequest: quickAction.request } : {}}
              id="quick-viewing-composer"
            />
          ) : null}
          {validatedInstruction ? (
            <OfferComposer
              client={client}
              propertyId={property.id}
              instruction={validatedInstruction}
              userId={props.profile.user.id}
              onSaved={refreshData}
              {...quickAction?.kind === "offer" ? { openRequest: quickAction.request } : {}}
              id="quick-offer-composer"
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
      {sectionAvailable && route.section === "activity" ? (
        !selected || validatedInstruction ? (
          <Composer
            kind="activity"
            client={client}
            property={property}
            instruction={validatedInstruction}
            onSaved={refreshData}
            {...quickAction?.kind === "note" ? { openRequest: quickAction.request } : {}}
            id="quick-note-composer"
          />
        ) : null
      ) : null}
      {sectionAvailable && route.section === "documents" && validatedInstruction &&
        (validatedInstruction.serviceType === "sale" || validatedInstruction.serviceType === "letting") ? (
          <MandatePanel key={`${route.organisationId}:${validatedInstruction.id}:${String(validatedInstruction.revision)}`}
            client={client} instruction={validatedInstruction} readOnly={Boolean(property.archivedAt)}
            canAttach={canAdministerFullCrm} />
        ) : null}
      {activeCollections.length ? <div className="property-work-collections">
        {activeCollections.map(([collection, heading]) => (
          <WorkCollectionPanel
            key={`${property.id}-${selected?.id ?? "all"}-${collection}-${String(refresh)}`}
            client={client}
            propertyId={property.id}
            propertyTitle={property.title}
            instructionId={selected?.id ?? null}
            instruction={validatedInstruction}
            collection={collection}
            heading={heading}
            onSaved={refreshData}
            canPublishWebsite={canAdministerFullCrm}
            canPreviewRent={canAdministerFullCrm}
            loadReviewStaff={loadReviewStaff}
            {...props.onAddTodo ? { onAddTodo: props.onAddTodo } : {}}
          />
        ))}
      </div> : null}
      {property.archiveBlockedReason ? (
        <Dialog open={archiveOpen} title="Cannot archive property" onClose={() => { setArchiveOpen(false); }}>
          <div className="dialog-copy"><p>{property.archiveBlockedReason}</p></div>
          <div className="actions"><button type="button" onClick={() => { setArchiveOpen(false); }}>OK</button></div>
        </Dialog>
      ) : (
        <ConfirmDialog open={archiveOpen} title="Archive property?" confirmLabel="Archive property" destructive busy={archiveBusy} error={archiveError} onClose={() => { setArchiveOpen(false); }} onConfirm={() => { archive().catch((error: unknown) => { setArchiveError(errorMessage(error)); }); }}>
          <p>This removes the property from the active list. Its history will remain in CRM.</p>
        </ConfirmDialog>
      )}
    </article>
  );
}
