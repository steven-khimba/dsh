import type { OfficeClient } from "./office-client.js";
import { createAuditClient, type AuditCursor, type AuditPage } from "./audit-client.js";
import { propertyDetailsDraftId } from "../contracts/property-drafts.js";
import {
  createDraftController,
  type DraftBase,
  type DraftController,
  type DraftStatus,
} from "./private-drafts.js";

export type PropertySection =
  | "overview"
  | "work"
  | "documents"
  | "marketing"
  | "activity";
export type WorkCollection =
  | "tasks"
  | "enquiries"
  | "viewings"
  | "offers"
  | "transactions"
  | "documents"
  | "activities";
export type JsonRecord = Record<string, unknown>;

export interface PropertyAddress {
  readonly lines: readonly string[];
  readonly localityOrTownland: string | null;
  readonly townOrCity: string | null;
  readonly countyOrRegion: string | null;
  readonly postalCode: string | null;
  readonly countryCode: string;
}

export interface PropertyInstruction {
  readonly id: string;
  readonly revision: number;
  readonly serviceType: string;
  readonly status: string;
  readonly priceDisplay: string | null;
  readonly amountCents: number | null;
  readonly qualifier: string | null;
  readonly rentFrequency: string | null;
  readonly saleMethod: string | null;
  readonly branchLabel: string | null;
  readonly startDate: string | null;
  readonly websiteEnabled: boolean;
  readonly data: JsonRecord;
}

export interface PropertyMapLocation {
  readonly latitude: number;
  readonly longitude: number;
}

export interface PublicPropertyMapLocation extends PropertyMapLocation {
  readonly precision: "exact" | "approximate";
}

export interface PropertyEditorData {
  readonly internalReference: string;
  readonly address: PropertyAddress;
  readonly description: string | null;
  readonly saleMethod: string | null;
  readonly priceOverridden: boolean;
  readonly saleMethodOverridden: boolean;
  /** Imported tour links are evidence only. Staff must explicitly select public tours. */
  readonly sourceVirtualTours: readonly string[];
  readonly agencyVirtualTours: readonly string[];
  /** Canonical CRM coordinates are private evidence until staff explicitly review them. */
  readonly sourceMapLocation: PropertyMapLocation | null;
  /** The currently valid, explicitly reviewed public map claim. */
  readonly publicMapLocation: PublicPropertyMapLocation | null;
  readonly instruction: PropertyInstruction | null;
}

export interface PropertyPhoto {
  readonly url: string;
  readonly roomLabel: string;
  readonly includeInBrochure: boolean;
  readonly brochureEligible: boolean;
  readonly archived: boolean;
}

export interface CatalogueProperty {
  readonly id: string;
  readonly revision: number;
  readonly title: string;
  readonly address: string;
  readonly category: string | null;
  readonly subtype: string | null;
  readonly bedrooms: number | null;
  readonly bathrooms: number | null;
  readonly priceDisplay: string | null;
  readonly marketingType: string | null;
  readonly status: string | null;
  readonly buildingAreaSquareMetres: number | null;
  readonly landAreaSquareMetres: number | null;
  readonly primaryImageUrl: string | null;
  readonly sourceUrl: string | null;
  readonly archivedAt: string | null;
  readonly archiveBlockedReason: string | null | undefined;
  readonly sourceMedia: readonly PropertyPhoto[];
  readonly archivedPhotos: readonly PropertyPhoto[];
  readonly editor: PropertyEditorData | null;
}

export interface CataloguePage {
  readonly properties: readonly CatalogueProperty[];
  readonly next: string | null;
}

export interface PropertyWork {
  readonly property: CatalogueProperty;
  readonly instructions: readonly PropertyInstruction[];
  readonly selectedInstruction: PropertyInstruction | null;
  readonly counts: Readonly<Partial<Record<WorkCollection, number>>>;
}

export interface WorkRecord {
  readonly id: string;
  readonly revision: number;
  readonly kind: string;
  readonly updatedAt: string;
  readonly data: JsonRecord;
}

export interface WorkPage {
  readonly items: readonly WorkRecord[];
  readonly next: string | null;
}

export interface RelationshipRecord {
  readonly relationship: WorkRecord;
  readonly party: {
    readonly id: string;
    readonly name: string;
    readonly archivedAt: string | null;
  };
  readonly target: {
    readonly id: string;
    readonly name: string;
    readonly archivedAt: string | null;
  } | null;
}

export interface RelationshipPage {
  readonly records: readonly RelationshipRecord[];
  readonly nextCursor: string | null;
}

export interface PropertyPartyChoice {
  readonly id: string;
  readonly name: string;
  readonly detail?: string;
}

const object = (value: unknown): JsonRecord | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const partyChoiceDetail = (kind: string | null, data: JsonRecord): string | undefined => {
  const kindLabel = kind?.replaceAll("_", " ");
  for (const field of ["emails", "telephones"] as const) {
    const contacts = data[field];
    if (!Array.isArray(contacts)) continue;
    const contactValues = contacts as readonly unknown[];
    const preferred = contactValues.find((value) => object(value)?.["preferred"] === true);
    const contact = object(preferred) ?? object(contactValues[0]);
    const value = text(contact?.["value"]);
    if (value) return kindLabel ? `${kindLabel} · ${value}` : value;
  }
  return kindLabel ?? undefined;
};
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const requiredText = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`The CRM returned an invalid ${name}.`);
  return value;
};
const revision = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new Error("The CRM returned an invalid record revision.");
  return value;
};
const strings = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
const boundedSourceUrls = (value: unknown): readonly string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10)
    throw new Error("The CRM returned invalid source virtual tours.");
  const parsed = value.map((item) => {
    if (typeof item !== "string" || item.length < 1 || item.length > 2_000)
      throw new Error("The CRM returned invalid source virtual tours.");
    try {
      const url = new URL(item);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("The CRM returned invalid source virtual tours.");
    } catch {
      throw new Error("The CRM returned invalid source virtual tours.");
    }
    return item;
  });
  return [...new Set(parsed)];
};
const boundedPublicTourUrls = (value: unknown): readonly string[] => {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 10 ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        !/^https:\/\/www\.youtube\.com\/embed\/[A-Za-z0-9_-]{6,64}$/u.test(
          item,
        ),
    )
  )
    throw new Error("The CRM returned invalid public virtual tours.");
  return [...new Set(value as string[])];
};
const coordinate = (
  value: unknown,
  minimum: number,
  maximum: number,
  name: string,
): number => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  )
    throw new Error(`The CRM returned an invalid ${name}.`);
  return value;
};
function parseMapLocation(
  value: unknown,
  visibility: "source",
): PropertyMapLocation | null;
function parseMapLocation(
  value: unknown,
  visibility: "public",
): PublicPropertyMapLocation | null;
function parseMapLocation(
  value: unknown,
  visibility: "source" | "public",
): PropertyMapLocation | PublicPropertyMapLocation | null {
  if (value === undefined || value === null) return null;
  const location = object(value);
  if (!location)
    throw new Error(`The CRM returned an invalid ${visibility} map location.`);
  const base = {
    latitude: coordinate(
      location["latitude"],
      -90,
      90,
      `${visibility} map latitude`,
    ),
    longitude: coordinate(
      location["longitude"],
      -180,
      180,
      `${visibility} map longitude`,
    ),
  };
  if (visibility === "source") return base;
  const precision = location["precision"];
  if (precision !== "exact" && precision !== "approximate")
    throw new Error("The CRM returned an invalid public map precision.");
  return { ...base, precision };
}

function parseInstruction(value: unknown): PropertyInstruction {
  const item = object(value);
  if (!item) throw new Error("The CRM returned an invalid instruction.");
  const data = object(item["data"]) ?? item;
  const history = Array.isArray(data["priceHistory"])
    ? data["priceHistory"]
    : [];
  const latestPrice = object(history.at(-1)) ?? {};
  return {
    id: requiredText(item["id"], "instruction identifier"),
    revision: revision(item["revision"]),
    serviceType:
      text(item["serviceType"]) ?? text(data["serviceType"]) ?? "instruction",
    status: text(item["status"]) ?? text(data["status"]) ?? "unknown",
    priceDisplay: text(item["priceDisplay"]),
    amountCents:
      number(item["amountCents"]) ?? number(latestPrice["amountCents"]),
    qualifier: text(item["qualifier"]) ?? text(latestPrice["qualifier"]),
    rentFrequency:
      text(item["rentFrequency"]) ?? text(data["rentFrequency"]),
    saleMethod: text(item["saleMethod"]) ?? text(data["saleMethod"]),
    branchLabel: text(item["branchLabel"]) ?? text(data["branchLabel"]),
    startDate: text(item["startDate"]) ?? text(data["startDate"]),
    websiteEnabled: item["websiteEnabled"] === true || data["websiteEnabled"] === true,
    data,
  };
}

function parseEditorInstruction(value: unknown): PropertyInstruction {
  const item = object(value);
  const amount = item?.["amountCents"];
  const qualifier = item?.["qualifier"];
  const rentFrequency = item?.["rentFrequency"];
  if (
    !item ||
    !("amountCents" in item) ||
    !(
      amount === null ||
      (typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0)
    ) ||
    !("qualifier" in item) ||
    !(qualifier === null || typeof qualifier === "string") ||
    !("rentFrequency" in item) ||
    !(
      rentFrequency === null ||
      (typeof rentFrequency === "string" &&
        ["week", "month", "quarter", "year"].includes(rentFrequency))
    ) || typeof item["websiteEnabled"] !== "boolean"
  )
    throw new Error("The CRM returned an invalid instruction editor.");
  return {
    id: requiredText(item["id"], "instruction identifier"),
    revision: revision(item["revision"]),
    serviceType: "instruction",
    status: "unknown",
    priceDisplay: null,
    amountCents: amount,
    qualifier,
    rentFrequency,
    saleMethod: null,
    branchLabel: null,
    startDate: null,
    websiteEnabled: item["websiteEnabled"],
    data: {},
  };
}

function parseAddress(value: unknown): PropertyAddress {
  const address = object(value) ?? {};
  return {
    lines: strings(address["lines"]),
    localityOrTownland: text(address["localityOrTownland"]),
    townOrCity: text(address["townOrCity"]),
    countyOrRegion: text(address["countyOrRegion"]),
    postalCode: text(address["postalCode"]),
    countryCode: text(address["countryCode"]) ?? "IE",
  };
}

export function parseCatalogueProperty(value: unknown): CatalogueProperty {
  const item = object(value);
  if (!item) throw new Error("The CRM returned an invalid property.");
  const editor = object(item["editor"]);
  const instruction =
    editor?.["instruction"] === undefined || editor["instruction"] === null
      ? null
      : parseEditorInstruction(editor["instruction"]);
  const sourceMapLocation = editor
    ? parseMapLocation(editor["sourceMapLocation"], "source")
    : null;
  const publicMapLocation = editor
    ? parseMapLocation(editor["publicMapLocation"], "public")
    : null;
  if (
    publicMapLocation &&
    (!sourceMapLocation ||
      publicMapLocation.latitude !== sourceMapLocation.latitude ||
      publicMapLocation.longitude !== sourceMapLocation.longitude)
  )
    throw new Error(
      "The CRM returned a public map location that does not match its canonical source.",
    );
  const photos = (
    source: unknown,
    archived: boolean,
  ): readonly PropertyPhoto[] =>
    Array.isArray(source)
      ? source.flatMap((value) => {
          const photo = object(value);
          const url = text(photo?.["url"] ?? photo?.["sourceUrl"]);
          if (!photo || !url || photo["kind"] === "link") return [];
          return [
            {
              url,
              roomLabel: text(photo["roomLabel"]) ?? "",
              includeInBrochure: photo["includeInBrochure"] === true,
              brochureEligible: photo["brochureEligible"] !== false,
              archived,
            },
          ];
        })
      : [];
  return {
    id: requiredText(item["id"], "property identifier"),
    revision: revision(item["revision"]),
    title: text(item["title"]) ?? text(item["address"]) ?? "Untitled property",
    address: text(item["address"]) ?? "",
    category: text(item["category"]),
    subtype: text(item["subtype"]),
    bedrooms: number(item["bedrooms"]),
    bathrooms: number(item["bathrooms"]),
    priceDisplay: text(item["priceDisplay"]),
    marketingType: text(item["marketingType"]),
    status: text(item["status"]),
    buildingAreaSquareMetres: number(item["buildingAreaSquareMetres"]),
    landAreaSquareMetres: number(item["landAreaSquareMetres"]),
    primaryImageUrl: text(item["primaryImageUrl"]),
    sourceUrl: text(item["sourceUrl"]),
    archivedAt: text(item["archivedAt"]),
    archiveBlockedReason:
      item["archiveBlockedReason"] === null
        ? null
        : (text(item["archiveBlockedReason"]) ?? undefined),
    sourceMedia: photos(item["sourceMedia"], false),
    archivedPhotos: photos(item["archivedPhotos"], true),
    editor: editor
      ? {
          internalReference: text(editor["internalReference"]) ?? "",
          address: parseAddress(editor["address"]),
          description: text(editor["description"]),
          saleMethod: text(editor["saleMethod"]),
          priceOverridden: editor["priceOverridden"] === true,
          saleMethodOverridden: editor["saleMethodOverridden"] === true,
          sourceVirtualTours: boundedSourceUrls(editor["sourceVirtualTours"]),
          agencyVirtualTours: boundedPublicTourUrls(
            editor["agencyVirtualTours"],
          ),
          sourceMapLocation,
          publicMapLocation,
          instruction,
        }
      : null,
  };
}

function parseWorkRecord(value: unknown): WorkRecord {
  const item = object(value);
  if (!item) throw new Error("The CRM returned an invalid work record.");
  return {
    id: requiredText(item["id"], "record identifier"),
    revision: revision(item["revision"]),
    kind: text(item["kind"]) ?? "record",
    updatedAt: requiredText(item["updatedAt"], "record update timestamp"),
    data: object(item["data"]) ?? {},
  };
}

function parseCounterpart(value: unknown): RelationshipRecord["party"] {
  const item = object(value);
  if (!item)
    throw new Error("The CRM returned an invalid relationship record.");
  return {
    id: requiredText(item["id"], "counterpart identifier"),
    name: text(item["name"]) ?? "Untitled record",
    archivedAt: text(item["archivedAt"]),
  };
}

export interface PropertyClient {
  list(input: {
    readonly query?: string;
    readonly archivedOnly?: boolean;
    readonly after?: string;
    readonly limit: number;
  }, signal?: AbortSignal): Promise<CataloguePage>;
  get(propertyId: string): Promise<CatalogueProperty>;
  getWork(propertyId: string, instructionId?: string): Promise<PropertyWork>;
  prefetch(
    propertyId: string,
    includeWork: boolean,
    instructionId?: string,
  ): void;
  cancelPrefetches(): void;
  history(propertyId: string, before?: AuditCursor, signal?: AbortSignal): Promise<AuditPage>;
  loadSelectedInstruction(
    propertyId: string,
    instruction: PropertyInstruction,
    signal?: AbortSignal,
  ): Promise<PropertyInstruction>;
  listWork(
    propertyId: string,
    collection: WorkCollection,
    instructionId?: string,
    after?: string,
    signal?: AbortSignal,
  ): Promise<WorkPage>;
  listRelationships(
    propertyId: string,
    after?: string,
    signal?: AbortSignal,
  ): Promise<RelationshipPage>;
  searchParties(
    query: string,
    signal?: AbortSignal,
  ): Promise<readonly PropertyPartyChoice[]>;
  resolveParties(ids: readonly string[], signal?: AbortSignal): Promise<readonly PropertyPartyChoice[]>;
  mutate<T = unknown>(
    operation: string,
    input: JsonRecord,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<T>;
  draft(input: {
    readonly userId: string;
    readonly organisationId: string;
    readonly propertyId: string;
    readonly instructionId?: string;
    readonly baseRevision: DraftBase;
    readonly onStatus: (status: DraftStatus) => void;
  }): DraftController;
  createBrochure(
    propertyId: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown>;
  propertyReview(
    propertyId: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown>;
  berReview(
    propertyId: string,
    berId: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown>;
  instructionMarketingApproval(
    propertyId: string,
    instructionId: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown>;
  setViewingPublication(
    viewingId: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown>;
}

export function createPropertyClient(client: OfficeClient): PropertyClient {
  const audit = createAuditClient(client);
  const operation = async (
    name: string,
    input: JsonRecord,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const body = await client.request<unknown>(
      `/api/crm/operations/${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          input,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      },
    );
    const envelope = object(body);
    if (!envelope || !("result" in envelope))
      throw new Error("The CRM returned an invalid operation response.");
    return envelope["result"];
  };

  type PrefetchedValue = CatalogueProperty | PropertyWork;
  interface PrefetchEntry {
    readonly controller: AbortController;
    readonly promise: Promise<PrefetchedValue>;
    readonly expiresAt: number;
  }
  const prefetched = new Map<string, PrefetchEntry>();
  const inFlight = new Map<string, Promise<PrefetchedValue>>();
  const inFlightControllers = new Map<string, AbortController>();
  let activePrefetches = 0;
  const catalogueKey = (propertyId: string) => `catalogue:${propertyId}`;
  const workKey = (propertyId: string, instructionId?: string) =>
    `work:${propertyId}:${instructionId ?? ""}`;
  const clearPrefetches = () => {
    for (const controller of inFlightControllers.values()) controller.abort();
    prefetched.clear();
    inFlight.clear();
    inFlightControllers.clear();
  };
  const trackFlight = (
    key: string,
    controller: AbortController,
    promise: Promise<PrefetchedValue>,
  ) => {
    inFlight.set(key, promise);
    inFlightControllers.set(key, controller);
    promise.finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
      if (inFlightControllers.get(key) === controller)
        inFlightControllers.delete(key);
    }).catch(() => undefined);
  };
  const discardFlight = (key: string, controller: AbortController) => {
    if (inFlightControllers.get(key) === controller) {
      inFlight.delete(key);
      inFlightControllers.delete(key);
    }
    controller.abort();
  };
  const remember = (
    key: string,
    load: (signal: AbortSignal) => Promise<PrefetchedValue>,
  ) => {
    const existing = prefetched.get(key);
    if (existing) {
      if (existing.expiresAt <= Date.now()) {
        prefetched.delete(key);
        discardFlight(key, existing.controller);
      } else {
        prefetched.delete(key);
        prefetched.set(key, existing);
        return;
      }
    }
    if (activePrefetches >= 2) return;
    if (inFlight.has(key)) return;
    const controller = new AbortController();
    activePrefetches += 1;
    const promise = load(controller.signal).finally(() => {
      activePrefetches -= 1;
    });
    const entry = {
      controller,
      promise,
      expiresAt: Date.now() + 15_000,
    };
    trackFlight(key, controller, promise);
    prefetched.set(key, entry);
    promise.catch(() => {
      if (prefetched.get(key) === entry) prefetched.delete(key);
    });
    while (prefetched.size > 8) {
      const oldest = prefetched.entries().next().value;
      if (!oldest) break;
      prefetched.delete(oldest[0]);
      discardFlight(oldest[0], oldest[1].controller);
    }
  };
  const consume = <T extends PrefetchedValue>(
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const entry = prefetched.get(key);
    if (entry) {
      prefetched.delete(key);
      if (entry.expiresAt > Date.now()) return entry.promise as Promise<T>;
      discardFlight(key, entry.controller);
    }
    const existing = inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const controller = new AbortController();
    const promise = load(controller.signal);
    trackFlight(key, controller, promise);
    return promise;
  };
  const loadCatalogue = async (
    propertyId: string,
    signal?: AbortSignal,
  ): Promise<CatalogueProperty> => {
    const result = object(
      await operation(
        "property.catalogue.get",
        {
          id: propertyId,
          includeArchivedPhotos: true,
          includeEditor: true,
        },
        undefined,
        signal,
      ),
    );
    if (!result || result["property"] === undefined)
      throw new Error("The CRM returned no property details.");
    const property = parseCatalogueProperty(result["property"]);
    if (property.id !== propertyId)
      throw new Error("The CRM returned details for a different property.");
    return property;
  };
  const loadWork = async (
    propertyId: string,
    instructionId?: string,
    signal?: AbortSignal,
  ): Promise<PropertyWork> => {
    const result = object(
      await operation(
        "property.work.get",
        { propertyId, ...(instructionId ? { instructionId } : {}) },
        undefined,
        signal,
      ),
    );
    if (!result || result["property"] === undefined)
      throw new Error("The CRM returned no property work.");
    const property = parseCatalogueProperty(result["property"]);
    if (property.id !== propertyId)
      throw new Error("The CRM returned property work for a different record.");
    const instructions = Array.isArray(result["instructions"])
      ? result["instructions"].map(parseInstruction)
      : [];
    const selected =
      result["selectedInstruction"] === null ||
      result["selectedInstruction"] === undefined
        ? null
        : parseInstruction(result["selectedInstruction"]);
    if (instructionId && selected?.id !== instructionId)
      throw new Error("The CRM returned property work for a different instruction.");
    const countsValue = object(result["counts"]) ?? {};
    const counts: Partial<Record<WorkCollection, number>> = {};
    for (const collection of [
      "tasks",
      "enquiries",
      "viewings",
      "offers",
      "transactions",
      "documents",
      "activities",
    ] as const) {
      const count = number(countsValue[collection]);
      if (count !== null) counts[collection] = count;
    }
    return { property, instructions, selectedInstruction: selected, counts };
  };
  return {
    async list(input, signal) {
      const result = object(
        await operation("property.catalogue.list", input, undefined, signal),
      );
      if (!result || !Array.isArray(result["properties"]))
        throw new Error("The CRM returned an invalid property catalogue.");
      return {
        properties: result["properties"].map(parseCatalogueProperty),
        next: text(result["next"]),
      };
    },
    async get(propertyId) {
      return consume(catalogueKey(propertyId), (signal) =>
        loadCatalogue(propertyId, signal),
      );
    },
    async getWork(propertyId, instructionId) {
      return consume(workKey(propertyId, instructionId), (signal) =>
        loadWork(propertyId, instructionId, signal),
      );
    },
    prefetch(propertyId, includeWork, instructionId) {
      if (includeWork) {
        remember(workKey(propertyId, instructionId), (signal) =>
          loadWork(propertyId, instructionId, signal),
        );
      } else {
        remember(catalogueKey(propertyId), (signal) =>
          loadCatalogue(propertyId, signal),
        );
      }
    },
    cancelPrefetches: clearPrefetches,
    async history(propertyId, before, signal) { return audit.recordHistory("property", propertyId, before, signal); },
    async loadSelectedInstruction(propertyId, instruction, signal) {
      const fullValue = object(
        await operation(
          "instruction.get",
          { id: instruction.id },
          undefined,
          signal,
        ),
      );
      if (
        !fullValue ||
        fullValue["kind"] !== "instruction" ||
        fullValue["id"] !== instruction.id ||
        fullValue["archivedAt"] !== null ||
        fullValue["revision"] !== instruction.revision
      )
        throw new Error("The CRM returned an invalid selected instruction.");
      const full = parseInstruction(fullValue);
      const clientPartyIds = full.data["clientPartyIds"];
      const representativePartyIds =
        full.data["authorisedRepresentativePartyIds"];
      if (
        full.data["propertyId"] !== propertyId ||
        !Array.isArray(clientPartyIds) ||
        !clientPartyIds.every((value) => typeof value === "string") ||
        !Array.isArray(representativePartyIds) ||
        !representativePartyIds.every((value) => typeof value === "string")
      )
        throw new Error("The CRM returned invalid selected instruction details.");
      return { ...instruction, ...full, priceDisplay: instruction.priceDisplay };
    },
    async listWork(propertyId, collection, instructionId, after, signal) {
      const result = object(
        await operation("property.work.list", {
          propertyId,
          collection,
          limit: 50,
          ...(instructionId ? { instructionId } : {}),
          ...(after ? { after } : {}),
        }, undefined, signal),
      );
      if (!result || !Array.isArray(result["items"]))
        throw new Error("The CRM returned invalid property work.");
      return {
        items: result["items"].map(parseWorkRecord),
        next: text(result["next"]),
      };
    },
    async listRelationships(propertyId, after, signal) {
      const result = object(
        await operation("relationship.listFor", {
          kind: "property",
          id: propertyId,
          limit: 100,
          ...(after ? { after } : {}),
        }, undefined, signal),
      );
      if (!result || !Array.isArray(result["records"]))
        throw new Error("The CRM returned invalid property relationships.");
      return {
        records: result["records"].map((value) => {
          const item = object(value);
          if (!item)
            throw new Error("The CRM returned an invalid relationship.");
          return {
            relationship: parseWorkRecord(item["relationship"]),
            party: parseCounterpart(item["party"]),
            target:
              item["target"] === undefined || item["target"] === null
                ? null
                : parseCounterpart(item["target"]),
          };
        }),
        nextCursor: text(result["nextCursor"]),
      };
    },
    async searchParties(query, signal) {
      const result = await operation("party.search", { query, limit: 20 }, undefined, signal);
      if (!Array.isArray(result))
        throw new Error("The CRM returned invalid People search results.");
      return result.map((value) => {
        const item = object(value);
        if (!item) throw new Error("The CRM returned an invalid Person.");
        const data = object(item["data"]) ?? item;
        const kind = text(item["kind"]);
        const detail = partyChoiceDetail(kind, data);
        return {
          id: requiredText(item["id"], "Person identifier"),
          name:
            text(data["displayName"]) ??
            text(data["legalName"]) ??
            text(data["name"]) ??
            "Unnamed party",
          ...(detail ? { detail } : {}),
        };
      });
    },
    async resolveParties(ids, signal) {
      const unique = [...new Set(ids)];
      const resolved: PropertyPartyChoice[] = [];
      const batchSize = 10;
      for (let offset = 0; offset < unique.length; offset += batchSize) {
        signal?.throwIfAborted();
        const settled = await Promise.allSettled(
          unique.slice(offset, offset + batchSize).map(async (id): Promise<PropertyPartyChoice> => {
            const result = object(await operation("party.detail.get", { id }, undefined, signal));
            const record = object(result?.["record"]);
            if (!record || record["id"] !== id)
              throw new Error("The CRM returned an invalid People record.");
            const data = object(record["data"]) ?? record;
            const kind = text(record["kind"]);
            const detail = partyChoiceDetail(kind, data);
            return {
              id,
              name: text(record["name"]) ?? text(data["displayName"]) ?? text(data["legalName"]) ?? "Unnamed party",
              ...(detail ? { detail } : {}),
            };
          }),
        );
        signal?.throwIfAborted();
        resolved.push(...settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []));
      }
      return resolved;
    },
    async mutate<T>(
      name: string,
      input: JsonRecord,
      idempotencyKey?: string,
      signal?: AbortSignal,
    ): Promise<T> {
      clearPrefetches();
      return (await operation(name, input, idempotencyKey, signal)) as T;
    },
    draft(input) {
      // CRM instruction record IDs are globally unique. Keep the property as
      // resourceId for authorisation while using the instruction ID to isolate
      // drafts without exceeding the gateway's 200-character draft-ID limit.
      const draftId = propertyDetailsDraftId(input.propertyId, input.instructionId);
      return createDraftController({
        request: (path, options) =>
          client.request<unknown>(path, {
            ...(options.method ? { method: options.method } : {}),
            ...(options.headers ? { headers: options.headers } : {}),
            ...(options.body ? { body: options.body } : {}),
          }),
        identity: {
          userId: input.userId,
          organisationId: input.organisationId,
        },
        id: draftId,
        kind: "property-details",
        resourceId: input.propertyId,
        baseRevision: input.baseRevision,
        onStatus: input.onStatus,
      });
    },
    async createBrochure(propertyId, input, idempotencyKey) {
      clearPrefetches();
      const body = await client.request<unknown>(
        `/api/crm/properties/${encodeURIComponent(propertyId)}/brochures`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input, idempotencyKey }),
        },
      );
      const envelope = object(body);
      if (!envelope || !("result" in envelope))
        throw new Error("The CRM returned an invalid brochure response.");
      return envelope["result"];
    },
    async propertyReview(propertyId, input, idempotencyKey) {
      return await propertyWorkflow(
        `/api/crm/properties/${encodeURIComponent(propertyId)}/marketing-review`,
        input,
        idempotencyKey,
      );
    },
    async berReview(propertyId, berId, input, idempotencyKey) {
      return await propertyWorkflow(
        `/api/crm/properties/${encodeURIComponent(propertyId)}/bers/${encodeURIComponent(berId)}/review`,
        input,
        idempotencyKey,
      );
    },
    async instructionMarketingApproval(
      propertyId,
      instructionId,
      input,
      idempotencyKey,
    ) {
      return await propertyWorkflow(
        `/api/crm/properties/${encodeURIComponent(propertyId)}/instructions/${encodeURIComponent(instructionId)}/marketing-approval`,
        input,
        idempotencyKey,
      );
    },
    async setViewingPublication(viewingId, input, idempotencyKey) {
      return await propertyWorkflow(
        `/api/crm/viewings/${encodeURIComponent(viewingId)}/publication`,
        input,
        idempotencyKey,
      );
    },
  };

  async function propertyWorkflow(
    path: string,
    input: JsonRecord,
    idempotencyKey: string,
  ): Promise<unknown> {
    clearPrefetches();
    const body = await client.request<unknown>(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input, idempotencyKey }),
    });
    const envelope = object(body);
    if (!envelope || !("result" in envelope))
      throw new Error(
        "The CRM returned an invalid property workflow response.",
      );
    return envelope["result"];
  }
}
