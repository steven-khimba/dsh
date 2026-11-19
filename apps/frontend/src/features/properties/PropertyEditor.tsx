import { useEffect, useMemo, useRef, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  JsonRecord,
  PropertyClient,
  PropertyMapLocation,
  PublicPropertyMapLocation,
} from "../../adapters/property-client.js";
import type {
  DraftController,
  RemoteDraft,
} from "../../adapters/private-drafts.js";
import {
  latestInstructionPrice,
  propertyEditorDraftScope,
  propertyEditVersion,
} from "./model.js";
import { errorMessage, idempotencyKey, Status } from "./internal.js";

type PublicMapSelection = "none" | "approximate" | "exact";
type EditorSection = "details" | "location" | "listing" | "tours" | "review";

interface EditorValues {
  title: string;
  internalReference: string;
  subtype: string;
  bedrooms: string;
  bathrooms: string;
  addressLines: string;
  localityOrTownland: string;
  townOrCity: string;
  countyOrRegion: string;
  postalCode: string;
  countryCode: string;
  buildingArea: string;
  landArea: string;
  saleMethod: string;
  priceDisplay: string;
  status: string;
  marketingType: string;
  amount: string;
  qualifier: string;
  description: string;
  websiteEnabled: string;
  agencyVirtualTours: string;
  publicMapSelection: PublicMapSelection;
}
const editorKeys: readonly (keyof EditorValues)[] = [
  "title",
  "internalReference",
  "subtype",
  "bedrooms",
  "bathrooms",
  "addressLines",
  "localityOrTownland",
  "townOrCity",
  "countyOrRegion",
  "postalCode",
  "countryCode",
  "buildingArea",
  "landArea",
  "saleMethod",
  "priceDisplay",
  "status",
  "marketingType",
  "amount",
  "qualifier",
  "description",
  "websiteEnabled",
  "agencyVirtualTours",
  "publicMapSelection",
];
const editorSectionKeys: Readonly<Record<Exclude<EditorSection, "review">, readonly (keyof EditorValues)[]>> = {
  details: ["title", "internalReference", "subtype", "bedrooms", "bathrooms"],
  location: ["addressLines", "localityOrTownland", "townOrCity", "countyOrRegion", "postalCode", "countryCode", "publicMapSelection"],
  listing: ["buildingArea", "landArea", "saleMethod", "priceDisplay", "status", "marketingType", "amount", "qualifier", "description", "websiteEnabled"],
  tours: ["agencyVirtualTours"],
};
const editorSectionForKey = Object.fromEntries(
  Object.entries(editorSectionKeys).flatMap(([section, keys]) =>
    keys.map((key) => [key, section]),
  ),
) as Readonly<Partial<Record<keyof EditorValues, Exclude<EditorSection, "review">>>>;
function draftEditorValues(
  value: unknown,
  websiteBaseline: string,
  fallbackPublicMapSelection: PublicMapSelection,
): EditorValues | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const values = record["values"];
  if (typeof values !== "object" || values === null || Array.isArray(values))
    return undefined;
  const fields = values as Record<string, unknown>;
  const requiredKeys = editorKeys.filter(
    (key) => key !== "websiteEnabled" && key !== "agencyVirtualTours" && key !== "publicMapSelection",
  );
  if (!requiredKeys.every((key) => typeof fields[key] === "string"))
    return undefined;
  const websiteEnabled =
    fields["websiteEnabled"] === undefined ? websiteBaseline : fields["websiteEnabled"];
  if (websiteEnabled !== "enabled" && websiteEnabled !== "disabled")
    return undefined;
  const agencyVirtualTours = fields["agencyVirtualTours"] ?? "";
  if (typeof agencyVirtualTours !== "string") return undefined;
  const publicMapSelection = fields["publicMapSelection"] ?? fallbackPublicMapSelection;
  if (publicMapSelection !== "none" && publicMapSelection !== "approximate" && publicMapSelection !== "exact")
    return undefined;
  return {
    ...Object.fromEntries(
      requiredKeys.map((key) => [key, fields[key]]),
    ),
    websiteEnabled,
    agencyVirtualTours,
    publicMapSelection,
  } as EditorValues;
}
function editorValues(property: CatalogueProperty): EditorValues {
  const editor = property.editor;
  const price = latestInstructionPrice(editor?.instruction ?? null);
  return {
    title: property.title,
    internalReference: editor?.internalReference ?? "",
    subtype: property.subtype ?? "",
    bedrooms: property.bedrooms === null ? "" : String(property.bedrooms),
    bathrooms: property.bathrooms === null ? "" : String(property.bathrooms),
    addressLines: editor?.address.lines.join("\n") ?? "",
    localityOrTownland: editor?.address.localityOrTownland ?? "",
    townOrCity: editor?.address.townOrCity ?? "",
    countyOrRegion: editor?.address.countyOrRegion ?? "",
    postalCode: editor?.address.postalCode ?? "",
    countryCode: editor?.address.countryCode ?? "IE",
    buildingArea:
      property.buildingAreaSquareMetres === null
        ? ""
        : String(property.buildingAreaSquareMetres),
    landArea:
      property.landAreaSquareMetres === null
        ? ""
        : String(property.landAreaSquareMetres),
    saleMethod: editor?.saleMethod ?? "",
    priceDisplay: property.priceDisplay ?? "",
    status: property.status ?? "",
    marketingType: property.marketingType ?? "",
    amount: price.amountCents === null ? "" : String(price.amountCents / 100),
    qualifier: price.qualifier ?? "",
    description: editor?.description ?? "",
    websiteEnabled: editor?.instruction?.websiteEnabled ? "enabled" : "disabled",
    agencyVirtualTours: editor?.agencyVirtualTours.join("\n") ?? "",
    publicMapSelection: editor?.publicMapLocation?.precision ?? "none",
  };
}
const optionalNumber = (value: string): number | null =>
  value.trim() ? Number(value) : null;

export function normalisePublicVirtualTours(
  value: string,
): readonly string[] | null {
  const lines = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 10) return null;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.length > 2_000) return null;
    const match =
      /^https:\/\/www\.youtube\.com\/embed\/([A-Za-z0-9_-]{6,64})(?:\?rel=0)?$/u.exec(
        line,
      );
    if (!match) return null;
    const videoId = match[1];
    if (videoId === undefined) return null;
    const canonical = `https://www.youtube.com/embed/${videoId}`;
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

const roundPublicMapCoordinate = (value: number): number => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

export function approximatePublicMapLocation(
  source: PropertyMapLocation,
): PropertyMapLocation {
  return {
    latitude: roundPublicMapCoordinate(source.latitude),
    longitude: roundPublicMapCoordinate(source.longitude),
  };
}

function openStreetMapUrl(location: PropertyMapLocation, zoom: number): string {
  const { latitude, longitude } = location;
  return `https://www.openstreetmap.org/?mlat=${String(latitude)}&mlon=${String(longitude)}#map=${String(zoom)}/${String(latitude)}/${String(longitude)}`;
}

export function PropertyEditor({
  property,
  client,
  userId,
  organisationId,
  onSaved,
  onCancel,
}: {
  readonly property: CatalogueProperty;
  readonly client: PropertyClient;
  readonly userId: string;
  readonly organisationId: string;
  readonly onSaved: (property: CatalogueProperty) => void;
  readonly onCancel: () => void;
}) {
  const initial = useMemo(() => editorValues(property), [property]);
  const sourceMapLocation = property.editor?.sourceMapLocation ?? null;
  const approximateMapLocation = sourceMapLocation
    ? approximatePublicMapLocation(sourceMapLocation)
    : null;
  const draftScope = propertyEditorDraftScope(property);
  const baseRevision = draftScope.baseRevision;
  const legacyBaseRevision = draftScope.legacyBaseRevision;
  const [draftMessage, setDraftMessage] = useState("");
  const [conflict, setConflict] = useState<RemoteDraft | null>();
  const controllerRef = useRef<DraftController | undefined>(undefined);
  const [values, setValues] = useState(initial);
  const [draftReady, setDraftReady] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const [aiFeedback, setAiFeedback] = useState("");
  const [suggestion, setSuggestion] = useState<string>();
  const [issues, setIssues] = useState<readonly string[]>([]);
  const [invalidSections, setInvalidSections] = useState<ReadonlySet<EditorSection>>(() => new Set());
  const pending = useRef<{ signature: string; key: string } | undefined>(undefined);
  const changedSections = useMemo(() => {
    const changed = new Set<EditorSection>();
    for (const [section, keys] of Object.entries(editorSectionKeys) as readonly [Exclude<EditorSection, "review">, readonly (keyof EditorValues)[]][]) {
      if (keys.some((key) => values[key] !== initial[key])) changed.add(section);
    }
    if (changed.size) changed.add("review");
    return changed;
  }, [initial, values]);
  useEffect(() => {
    let active = true;
    const controller = client.draft({
      userId,
      organisationId,
      propertyId: property.id,
      ...(draftScope.instructionId
        ? { instructionId: draftScope.instructionId }
        : {}),
      baseRevision,
      onStatus: (status) => {
        setDraftMessage(
          status.state === "saved"
            ? "Private draft synced."
            : status.state === "local"
              ? "Private draft saved on this device."
              : status.state === "conflict"
                ? "This private draft changed elsewhere."
                : status.state === "unavailable"
                  ? "Private draft sync is unavailable."
                  : "",
        );
        if (status.state === "conflict") setConflict(status.current ?? null);
      },
    });
    controllerRef.current = controller;
    controller
      .restore()
      .then((snapshot) => {
        if (!active) return;
        const currentRevision = snapshot?.baseRevision === baseRevision;
        const compatibleLegacyRevision =
          legacyBaseRevision !== undefined &&
          snapshot?.baseRevision === legacyBaseRevision;
        const restored =
          currentRevision || compatibleLegacyRevision
            ? draftEditorValues(snapshot.data, initial.websiteEnabled, initial.publicMapSelection)
            : undefined;
        if (restored) {
          if (compatibleLegacyRevision)
            controller.change({ values: restored }, baseRevision);
          setValues(restored);
        }
        setDraftReady(true);
      })
      .catch(() => {
        if (active) setDraftReady(true);
      });
    return () => {
      active = false;
      if (controllerRef.current === controller)
        controllerRef.current = undefined;
      controller.dispose();
    };
  }, [
    baseRevision,
    client,
    draftScope.instructionId,
    initial.websiteEnabled,
    initial.publicMapSelection,
    legacyBaseRevision,
    organisationId,
    property.id,
    userId,
  ]);
  useEffect(() => {
    if (!draftReady || JSON.stringify(values) === JSON.stringify(initial))
      return;
    controllerRef.current?.change({ values }, baseRevision);
  }, [baseRevision, draftReady, initial, values]);
  const set = (key: keyof EditorValues, value: string) => {
    setValues((current) => ({ ...current, [key]: value }));
    const section = editorSectionForKey[key];
    if (section) setInvalidSections((current) => {
      if (!current.has(section)) return current;
      const next = new Set(current); next.delete(section); return next;
    });
  };
  const input = (
    key: keyof EditorValues,
    label: string,
    options: {
      readonly type?: string;
      readonly required?: boolean;
      readonly min?: string;
      readonly step?: string;
    } = {},
  ) => (
    <label>
      {label}
      <input
        type={options.type ?? "text"}
        required={options.required}
        min={options.min}
        step={options.step}
        value={values[key]}
        onChange={(event) => {
          set(key, event.target.value);
        }}
      />
    </label>
  );
  const assist = async (mode: "consistency" | "polish") => {
    const text = values.description.trim();
    if (!text) {
      setAiFeedback("Add listing copy before using the assistant.");
      return;
    }
    setAiFeedback(
      mode === "polish"
        ? "Preparing a suggestion…"
        : "Checking listing consistency…",
    );
    setSuggestion(undefined);
    setIssues([]);
    const source = propertyEditVersion(property);
    const sections = [{ id: "listing-copy", heading: "Listing copy", text }];
    try {
      const result = await client.mutate<{
        readonly suggestion?: string;
        readonly issues?: readonly string[];
      }>("property.catalogue.assist", {
        ...source,
        mode,
        sections,
        ...(mode === "polish" ? { targetId: "listing-copy" } : {}),
      });
      setSuggestion(result.suggestion);
      setIssues(result.issues ?? []);
      setAiFeedback(
        mode === "polish"
          ? result.suggestion
            ? "Review the suggested copy before using it."
            : "No replacement copy was returned."
          : result.issues?.length
            ? "Review the consistency issues below."
            : "No consistency conflicts were found.",
      );
    } catch (error) {
      setAiFeedback(errorMessage(error));
    }
  };
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const editor = property.editor;
    if (!editor) return;
    const controller = controllerRef.current;
    if (!controller) {
      setFeedback("Private draft recovery is still starting. Try again.");
      return;
    }
    const lines = values.addressLines
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (
      lines.length < 1 ||
      lines.length > 5 ||
      lines.some((line) => line.length > 200)
    ) {
      setFeedback(
        "Enter one to five address lines, each up to 200 characters.",
      );
      setInvalidSections(new Set(["location"]));
      return;
    }
    const changes: JsonRecord = {};
    const changed = (key: string, next: unknown, previous: unknown) => {
      if (JSON.stringify(next) !== JSON.stringify(previous))
        changes[key] = next;
    };
    changed("title", values.title.trim(), property.title);
    changed(
      "internalReference",
      values.internalReference.trim(),
      editor.internalReference,
    );
    changed("subtype", values.subtype.trim() || null, property.subtype);
    if (property.category === "residential") {
      changed("bedrooms", optionalNumber(values.bedrooms), property.bedrooms);
      changed(
        "bathrooms",
        optionalNumber(values.bathrooms),
        property.bathrooms,
      );
    }
    const address = {
      lines,
      localityOrTownland: values.localityOrTownland.trim() || null,
      townOrCity: values.townOrCity.trim() || null,
      countyOrRegion: values.countyOrRegion.trim() || null,
      postalCode: values.postalCode.trim() || null,
      countryCode: values.countryCode.trim().toUpperCase(),
    };
    changed("address", address, editor.address);
    changed(
      "buildingAreaSquareMetres",
      optionalNumber(values.buildingArea),
      property.buildingAreaSquareMetres,
    );
    changed(
      "landAreaSquareMetres",
      optionalNumber(values.landArea),
      property.landAreaSquareMetres,
    );
    changed("saleMethod", values.saleMethod || null, editor.saleMethod);
    changed(
      "description",
      values.description.trim() || null,
      editor.description,
    );
    const agencyVirtualTours = normalisePublicVirtualTours(
      values.agencyVirtualTours,
    );
    if (agencyVirtualTours === null) {
      setFeedback(
        "Enter up to 10 YouTube embed URLs, one per line. Other hosts and URL options are not supported.",
      );
      setInvalidSections(new Set(["tours"]));
      return;
    }
    changed(
      "agencyVirtualTours",
      agencyVirtualTours,
      editor.agencyVirtualTours,
    );
    let publicMapLocation: PublicPropertyMapLocation | null = null;
    if (values.publicMapSelection !== "none") {
      if (!sourceMapLocation) {
        setFeedback(
          "CRM has no canonical coordinates for this property. Choose not to publish a map location.",
        );
        setInvalidSections(new Set(["location"]));
        return;
      }
      publicMapLocation = {
        ...sourceMapLocation,
        precision: values.publicMapSelection,
      };
    }
    changed(
      "publicMapLocation",
      publicMapLocation,
      editor.publicMapLocation,
    );
    if (!editor.instruction) {
      changed(
        "priceDisplay",
        values.priceDisplay.trim() || null,
        property.priceDisplay,
      );
      changed("status", values.status.trim() || null, property.status);
      changed(
        "marketingType",
        values.marketingType || null,
        property.marketingType,
      );
    } else {
      const amount = optionalNumber(values.amount);
      if (amount === null || !Number.isSafeInteger(Math.round(amount * 100))) {
        setFeedback("Enter a valid amount for the current instruction.");
        setInvalidSections(new Set(["listing"]));
        return;
      }
      const instructionPrice = {
        amountCents: Math.round(amount * 100),
        qualifier: values.qualifier.trim() || null,
      };
      changed(
        "instructionPrice",
        instructionPrice,
        latestInstructionPrice(editor.instruction),
      );
      changed(
        "websiteEnabled",
        values.websiteEnabled === "enabled",
        editor.instruction.websiteEnabled,
      );
    }
    if (!Object.keys(changes).length) {
      await controller.discard();
      onCancel();
      return;
    }
    const signature = JSON.stringify(changes);
    if (pending.current?.signature !== signature)
      pending.current = { signature, key: idempotencyKey("property-edit") };
    setSaving(true);
    setFeedback("Saving changes…");
    try {
      const result = await client.mutate<{ readonly property?: unknown }>(
        "property.catalogue.edit",
        { ...propertyEditVersion(property), changes },
        pending.current.key,
      );
      const returned = result.property;
      if (returned === undefined)
        throw new Error("The CRM did not return the updated property.");
      const savedDraft = controller.snapshot();
      const updated = await client.get(property.id);
      await controller.committed(savedDraft);
      onSaved(updated);
    } catch (error) {
      setFeedback(errorMessage(error));
      setSaving(false);
    }
  };
  return (
    <form
      className="property-editor"
      onInvalidCapture={(event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const section = target.closest<HTMLElement>("[data-editor-section]")?.dataset["editorSection"] as EditorSection | undefined;
        if (section) setInvalidSections((current) => new Set([...current, section]));
      }}
      onSubmit={(event) => {
        submit(event).catch((error: unknown) => {
          setFeedback(errorMessage(error));
        });
      }}
    >
      <fieldset disabled={saving || !draftReady} aria-busy={!draftReady}>
        <legend>Edit property</legend>
        {!draftReady ? (
          <Status message="Loading your private draft…" />
        ) : null}
        {draftMessage ? (
          <Status message={draftMessage} error={Boolean(conflict)} />
        ) : null}
        {conflict !== undefined ? (
          <div className="draft-conflict">
            <p>
              A newer private draft exists. Choose which draft to continue with.
            </p>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                controllerRef.current?.resolveConflict(
                  conflict,
                  { values },
                  baseRevision,
                );
                setConflict(undefined);
              }}
            >
              Keep this draft
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                const remote = draftEditorValues(
                  conflict?.data,
                  initial.websiteEnabled,
                  initial.publicMapSelection,
                );
                if (remote) {
                  setValues(remote);
                  controllerRef.current?.resolveConflict(
                    conflict,
                    { values: remote },
                    baseRevision,
                  );
                }
                setConflict(undefined);
              }}
            >
              Use synced draft
            </button>
          </div>
        ) : null}
        <nav className="property-editor__nav" aria-label="Edit property sections">
          {([[
            "details", "Property details",
          ], ["location", "Location"], ["listing", "Listing and pricing"], ["tours", "Virtual tours"], ["review", "Review and save"]] as const).map(([section, label]) => <a href={`#property-editor-${section}`} key={section} data-changed={changedSections.has(section) || undefined} data-error={invalidSections.has(section) || undefined}>
            <span>{label}</span>
            {invalidSections.has(section) ? <small>Error</small> : changedSections.has(section) ? <small>Changed</small> : null}
          </a>)}
        </nav>
        <section className="property-editor__group" data-editor-section="details" aria-labelledby="property-editor-details">
          <h2 id="property-editor-details">Property details</h2>
          <div className="property-form-grid">
            {input("title", "Listing title", { required: true })}
            {input("internalReference", "Internal reference", { required: true })}
            {input("subtype", "Property subtype")}
            {property.category === "residential" ? (
              <>
                {input("bedrooms", "Bedrooms", {
                  type: "number",
                  min: "0",
                  step: "1",
                })}
                {input("bathrooms", "Bathrooms", {
                  type: "number",
                  min: "0",
                  step: "1",
                })}
              </>
            ) : null}
          </div>
        </section>
        <section className="property-editor__group" data-editor-section="location" aria-labelledby="property-editor-location">
          <h2 id="property-editor-location">Location</h2>
          <div className="property-form-grid">
          <label className="wide">
            Street address (one line per row)
            <textarea
              rows={3}
              required
              value={values.addressLines}
              onChange={(event) => {
                set("addressLines", event.target.value);
              }}
            />
          </label>
          {input("localityOrTownland", "Locality or townland")}
          {input("townOrCity", "Town or city")}
          {input("countyOrRegion", "County or region")}
          {input("postalCode", "Eircode or postcode")}
          {input("countryCode", "Country code", { required: true })}
          </div>
          <p className="property-editor__help">
            Canonical coordinates are private source evidence and are never
            published automatically. Inspect both positions, then explicitly
            choose whether the consumer website may use no location, an
            approximate area or the exact pin.
          </p>
          {sourceMapLocation && approximateMapLocation ? (
            <div className="property-map-evidence">
              <strong>Canonical coordinate evidence</strong>
              <dl>
                <div>
                  <dt>Exact source pin</dt>
                  <dd>
                    <span>
                      {sourceMapLocation.latitude},{" "}
                      {sourceMapLocation.longitude}
                    </span>{" "}
                    <a
                      href={openStreetMapUrl(sourceMapLocation, 18)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Inspect exact pin
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </dd>
                </div>
                <div>
                  <dt>Approximate public area</dt>
                  <dd>
                    <span>
                      {approximateMapLocation.latitude.toFixed(2)},{" "}
                      {approximateMapLocation.longitude.toFixed(2)}
                    </span>{" "}
                    <a
                      href={openStreetMapUrl(approximateMapLocation, 14)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Inspect approximate area
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </dd>
                </div>
              </dl>
              <label>
                Public map location
                <select
                  value={values.publicMapSelection}
                  onChange={(event) => {
                    const selection = event.target.value;
                    if (
                      selection === "none" ||
                      selection === "approximate" ||
                      selection === "exact"
                    )
                      set("publicMapSelection", selection);
                  }}
                >
                  <option value="none">Do not publish a map location</option>
                  <option value="approximate">
                    Publish an approximate public area
                  </option>
                  <option value="exact">Publish the exact pin</option>
                </select>
              </label>
              <p className="property-editor__help">
                Approximate publication rounds the canonical coordinates to two
                decimals. It is a less precise area marker, not a privacy
                guarantee. Changing this selection invalidates any earlier
                marketing review for the property.
              </p>
            </div>
          ) : (
            <p>
              CRM has no canonical coordinates for this property, so no public
              map location can be selected.
            </p>
          )}
        </section>
        <section className="property-editor__group" data-editor-section="listing" aria-labelledby="property-editor-listing">
          <h2 id="property-editor-listing">Listing and pricing</h2>
          <div className="property-form-grid">
          {input("buildingArea", "Building area (m²)", {
            type: "number",
            min: "0.01",
            step: "any",
          })}
          {input("landArea", "Land area (m²)", {
            type: "number",
            min: "0.01",
            step: "any",
          })}
          <label>
            Sale method
            <select
              value={values.saleMethod}
              onChange={(event) => {
                set("saleMethod", event.target.value);
              }}
            >
              <option value="">Unspecified</option>
              <option value="private_treaty">Private treaty</option>
              <option value="auction_external">Auction</option>
              <option value="tender_external">Tender</option>
              <option value="not_applicable">Not applicable</option>
            </select>
          </label>
          {property.editor?.instruction ? (
            <>
              {input(
                "amount",
                property.marketingType === "letting"
                  ? "Rent (€)"
                  : "Asking price (€)",
                { type: "number", min: "0", step: "0.01", required: true },
              )}
              {input("qualifier", "Price qualifier")}
              <label>
                Consumer website
                <select
                  value={values.websiteEnabled}
                  onChange={(event) => {
                    set("websiteEnabled", event.target.value);
                  }}
                >
                  <option value="disabled">Not published</option>
                  <option value="enabled">Publish when marketing is approved</option>
                </select>
              </label>
            </>
          ) : (
            <>
              {input("priceDisplay", "Advertised price or rent")}
              {input("status", "Listing status")}
              <label>
                Marketing type
                <select
                  value={values.marketingType}
                  onChange={(event) => {
                    set("marketingType", event.target.value);
                  }}
                >
                  <option value="">Unspecified</option>
                  <option value="sale">Sale</option>
                  <option value="letting">Letting</option>
                </select>
              </label>
            </>
          )}
          <label className="wide">
            Listing copy
            <textarea
              rows={14}
              maxLength={50000}
              value={values.description}
              onChange={(event) => {
                set("description", event.target.value);
              }}
            />
          </label>
          </div>
          <div className="property-assist">
          <button
            type="button"
            className="secondary"
            onClick={() => {
              assist("consistency").catch((error: unknown) => {
                setAiFeedback(errorMessage(error));
              });
            }}
          >
            Check consistency with AI
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              assist("polish").catch((error: unknown) => {
                setAiFeedback(errorMessage(error));
              });
            }}
          >
            Polish copy with AI
          </button>
          {aiFeedback ? <Status message={aiFeedback} /> : null}
          {issues.length ? (
            <ul>
              {issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          ) : null}
          {suggestion ? (
            <div>
              <p>{suggestion}</p>
              <button
                type="button"
                onClick={() => {
                  set("description", suggestion);
                  setSuggestion(undefined);
                  setAiFeedback(
                    "Suggestion added to your private draft. Review it before saving.",
                  );
                }}
              >
                Use suggestion
              </button>
            </div>
          ) : null}
          </div>
        </section>
        <section
          className="property-editor__group"
          data-editor-section="tours"
          aria-labelledby="property-editor-tours"
        >
          <h2 id="property-editor-tours">Virtual tours</h2>
          <p className="property-editor__help">
            Source links are evidence only and are never published
            automatically. Review each destination, then add the exact tours
            that may appear on the consumer website.
          </p>
          {property.editor?.sourceVirtualTours.length ? (
            <div className="property-tour-evidence">
              <strong>Source tour evidence</strong>
              <ul>
                {property.editor.sourceVirtualTours.map((url) => (
                  <li key={url}>
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {url}{" "}
                      <span className="sr-only">(opens in a new tab)</span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p>No source tour links were imported for this property.</p>
          )}
          <label className="wide">
            Public virtual tours (one YouTube embed URL per line)
            <textarea
              rows={Math.max(
                3,
                Math.min(
                  10,
                  values.agencyVirtualTours.split(/\r?\n/u).length + 1,
                ),
              )}
              value={values.agencyVirtualTours}
              placeholder="https://www.youtube.com/embed/video-id"
              onChange={(event) => {
                set("agencyVirtualTours", event.target.value);
              }}
            />
          </label>
        </section>
        <section className="property-editor__group property-editor__review" data-editor-section="review" aria-labelledby="property-editor-review">
          <h2 id="property-editor-review">Review and save</h2>
          <Status message={feedback} error={Boolean(feedback && !saving)} />
          <div className="property-actions">
            <button type="button" data-office-back data-office-back-keep className="secondary" onClick={onCancel}>
              Cancel
            </button>
            <button type="submit">Save changes</button>
          </div>
        </section>
      </fieldset>
    </form>
  );
}
