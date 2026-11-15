import type {
  CatalogueProperty,
  JsonRecord,
  PropertyInstruction,
  PropertySection,
  WorkCollection,
  WorkRecord,
} from "../../adapters/property-client.js";
import {
  decodeEntityRouteSegment,
  encodeEntityRouteSegment,
} from "../../contracts/entity-route.js";

const detailRoute = new RegExp(
  "^#properties/([^/]+)/([^/]+)(?:/(overview|work|documents|marketing|activity)(?:/(sources|facts|campaign|video))?)?$",
  "u",
);
const instructionRoute = new RegExp(
  "^#properties/([^/]+)/([^/]+)/instructions/([^/]+)(?:/(overview|work|documents|marketing|activity))?$",
  "u",
);

export interface PropertyRoute {
  readonly organisationId: string;
  readonly propertyId: string;
  readonly instructionId: string | null;
  readonly section: PropertySection;
  readonly marketingTab?: "sources" | "facts" | "campaign" | "video";
}

/** Stable component identity for state that must never cross CRM resources. */
export function propertyResourceKey(route: PropertyRoute): string {
  return JSON.stringify([
    route.organisationId,
    route.propertyId,
    route.instructionId,
  ]);
}

export function parsePropertyRoute(hash: string): PropertyRoute | null {
  const instruction = instructionRoute.exec(hash);
  if (instruction) {
    const organisationId = decodeEntityRouteSegment(instruction[1] ?? "");
    const propertyId = decodeEntityRouteSegment(instruction[2] ?? "");
    const instructionId = decodeEntityRouteSegment(instruction[3] ?? "");
    if (!organisationId || !propertyId || !instructionId) return null;
    return {
      organisationId,
      propertyId,
      instructionId,
      section: (instruction[4] ?? "overview") as PropertySection,
    };
  }
  const detail = detailRoute.exec(hash);
  if (!detail) return null;
  const organisationId = decodeEntityRouteSegment(detail[1] ?? "");
  const propertyId = decodeEntityRouteSegment(detail[2] ?? "");
  if (!organisationId || !propertyId) return null;
  return {
    organisationId,
    propertyId,
    instructionId: null,
    section: (detail[3] ?? "overview") as PropertySection,
    ...(detail[4] ? { marketingTab: detail[4] as "sources" | "facts" | "campaign" | "video" } : {}),
  };
}

export function propertyHash(
  organisationId: string,
  propertyId: string,
  instructionId: string | null = null,
  section: PropertySection = "overview",
): string {
  const base = `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}`;
  return instructionId
    ? `${base}/instructions/${encodeEntityRouteSegment(instructionId)}/${section}`
    : `${base}/${section}`;
}

export function humanise(value: string): string {
  return value
    .replaceAll("_", " ")
    .replace(/^./u, (character) => character.toUpperCase());
}

export function isRemovedFromSourceCatalogue(
  property: Pick<CatalogueProperty, "status">,
): boolean {
  return property.status?.trim().replaceAll("_", " ").toLowerCase()
    === "removed from source catalogue";
}

export function propertyStatusLabel(
  property: Pick<CatalogueProperty, "status" | "marketingType">,
): string {
  return isRemovedFromSourceCatalogue(property)
    ? "Removed from source catalogue"
    : humanise(property.status ?? property.marketingType ?? "Property");
}

export function propertyPriceLabel(
  property: Pick<CatalogueProperty, "status" | "priceDisplay">,
): string {
  return isRemovedFromSourceCatalogue(property)
    ? "Off market"
    : (property.priceDisplay ?? "Price on enquiry");
}

/** Compact presentation only; never used to identify or match CRM records. */
export function propertySummary(property: CatalogueProperty): {
  title: string; location: string; postalCode: string | null;
} {
  const titleParts = property.title.split(",").map(part => part.trim()).filter(Boolean);
  const title = titleParts[0] ?? property.title;
  const address = property.editor?.address;
  const postalCode = address?.postalCode ?? null;
  const parts = [...titleParts.slice(1), ...property.address.split(",")];
  const seen = new Set([title.toLocaleLowerCase(), ...(postalCode ? [postalCode.toLocaleLowerCase()] : [])]);
  const location = parts.map(part => part.trim()).filter(part => {
    const key = part.toLocaleLowerCase().replace(/^co\.?\s+/u, "");
    if (!key || seen.has(key) || (address && key === address.countryCode.toLocaleLowerCase())) return false;
    seen.add(key);
    return true;
  }).join(", ");
  return { title, location, postalCode };
}

export function safeHttpsUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function recordTitle(record: WorkRecord): string {
  for (const key of ["title", "subject", "name", "filename", "reference"]) {
    const value = record.data[key];
    if (typeof value === "string" && value) return value;
  }
  return humanise(record.kind);
}

export function recordMeta(record: WorkRecord): string {
  return [
    "status",
    "state",
    "stage",
    "dueAt",
    "dueDate",
    "scheduledAt",
    "viewingAt",
    "contentType",
  ]
    .flatMap((key) =>
      typeof record.data[key] === "string" && record.data[key]
        ? [humanise(record.data[key])]
        : [],
    )
    .join(" · ");
}

const workStatusTransitions: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  task: {
    open: ["in_progress", "completed", "cancelled"],
    in_progress: ["open", "completed", "cancelled"],
    completed: [],
    cancelled: [],
  },
  enquiry: {
    new: ["assigned", "closed", "spam"],
    assigned: ["contacted", "closed", "spam"],
    contacted: ["qualified", "closed", "spam"],
    qualified: ["closed"],
    closed: [],
    spam: [],
  },
  viewing: {
    proposed: ["cancelled"],
    scheduled: ["completed", "no_show"],
    completed: [],
    cancelled: [],
    no_show: [],
  },
};

export function allowedWorkStatusTransitions(
  kind: string,
  status: string,
): readonly string[] {
  return workStatusTransitions[kind]?.[status] ?? [];
}

export function latestInstructionPrice(
  instruction: PropertyInstruction | null,
): { readonly amountCents: number | null; readonly qualifier: string | null } {
  if (!instruction) return { amountCents: null, qualifier: null };
  if (instruction.amountCents !== null || instruction.qualifier !== null)
    return {
      amountCents: instruction.amountCents,
      qualifier: instruction.qualifier,
    };
  const history = instruction.data["priceHistory"];
  const latest: unknown = Array.isArray(history)
    ? (history as unknown[]).at(-1)
    : undefined;
  const price =
    typeof latest === "object" && latest !== null && !Array.isArray(latest)
      ? (latest as JsonRecord)
      : {};
  return {
    amountCents:
      typeof price["amountCents"] === "number" &&
      Number.isSafeInteger(price["amountCents"])
        ? price["amountCents"]
        : null,
    qualifier:
      typeof price["qualifier"] === "string" ? price["qualifier"] : null,
  };
}

export function propertyEditVersion(property: CatalogueProperty): JsonRecord {
  return {
    id: property.id,
    expectedRevision: property.revision,
    ...(property.editor?.instruction
      ? {
          expectedInstruction: {
            id: property.editor.instruction.id,
            revision: property.editor.instruction.revision,
          },
        }
      : {}),
  };
}

export function propertyEditorDraftScope(property: CatalogueProperty): {
  readonly instructionId?: string;
  readonly baseRevision: string;
  readonly legacyBaseRevision?: string;
} {
  const instruction = property.editor?.instruction;
  if (!instruction) {
    return {
      baseRevision: `p:${property.revision.toString(36)}`,
      // The property-only editor previously used this revision format. Expose
      // only the equivalent current revision so stale drafts stay rejected.
      legacyBaseRevision: `${String(property.revision)}:0`,
    };
  }
  return {
    instructionId: instruction.id,
    baseRevision: `p:${property.revision.toString(36)}:i:${String(instruction.id.length)}:${instruction.id}:r:${instruction.revision.toString(36)}`,
  };
}

export function splitIds(value: string): readonly string[] {
  return [
    ...new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export interface DraftInstructionInput {
  readonly propertyId: string;
  readonly serviceType: string;
  readonly saleMethod: string;
  readonly clientPartyIds: readonly string[];
  readonly assignedAgentId: string;
  readonly branchLabel: string;
  readonly agencyArrangement: string;
  readonly createdAt: string;
}

export function draftInstructionData(input: DraftInstructionInput): JsonRecord {
  return {
    propertyId: input.propertyId,
    serviceType: input.serviceType,
    saleMethod:
      input.serviceType === "letting" ? "not_applicable" : input.saleMethod,
    clientPartyIds: input.clientPartyIds,
    authorisedRepresentativePartyIds: [],
    assignedAgentId: input.assignedAgentId,
    branchLabel: input.branchLabel.trim() || null,
    startDate: null,
    endDate: null,
    agencyArrangement: input.agencyArrangement,
    serviceAgreementVersion: null,
    serviceAgreementDocumentIds: [],
    agreementSignedDates: [],
    agreementDueDate: null,
    advisedValueCents: null,
    valuationDate: null,
    valuationAuthorId: null,
    valuationEvidenceDocumentIds: [],
    priceHistory: [],
    rentFrequency: null,
    amountIncludesTaxesAndCharges: null,
    agreedFeeCents: null,
    feeBasis: null,
    vatTreatment: null,
    outlayCents: null,
    marketingApprovedAt: null,
    marketingApprovedBy: null,
    publicationReferences: [],
    externalOutcome: null,
    status: "draft",
    statusHistory: [
      {
        status: "draft",
        at: input.createdAt,
        by: input.assignedAgentId,
        reason: null,
      },
    ],
  };
}

export function propertyWorkEmptyMessage(
  collection: WorkCollection,
  instructionScoped: boolean,
): string {
  const scope = instructionScoped ? "instruction" : "property";
  switch (collection) {
    case "enquiries":
      return `No enquiries are recorded for this ${scope}.`;
    case "transactions":
      return `No transaction has started for this ${scope}.`;
    case "documents":
      return `No documents have been shared with this ${scope}.`;
    case "activities":
      return `No shared activity has been recorded for this ${scope}.`;
    case "tasks":
      return `No tasks are linked to this ${scope}.`;
    case "viewings":
      return `No viewings are linked to this ${scope}.`;
    case "offers":
      return `No offers are linked to this ${scope}.`;
  }
}

const blockers = (value: unknown): readonly string[] => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return [];
  const candidate = (value as JsonRecord)["blockers"];
  return Array.isArray(candidate)
    ? candidate.filter((item): item is string => typeof item === "string")
    : [];
};

export function needsPropertyMarketingReview(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const instructions = (value as JsonRecord)["instructions"];
  return (
    Array.isArray(instructions) &&
    instructions.some((instruction) =>
      blockers(instruction).includes(
        "Review the current property marketing facts before brochure generation.",
      ),
    )
  );
}

export function needsInstructionMarketingApproval(value: unknown): boolean {
  return blockers(value).some(
    (blocker) =>
      blocker ===
        "Marketing approval is required before brochure generation." ||
      blocker ===
        "Re-approve the current instruction marketing facts before brochure generation.",
  );
}

export function canReviewPropertyMarketing(
  crmScope: "full" | "catalogue_demo" | null | undefined,
  property: Pick<CatalogueProperty, "id" | "archivedAt">,
): boolean {
  return crmScope === "full" && property.id.length > 0 && !property.archivedAt;
}

export function canLoadPropertySourceMaterials(
  property: Pick<CatalogueProperty, "archivedAt">,
  estateEnabled: boolean,
): boolean {
  return estateEnabled && !property.archivedAt;
}

export function isExactMarketingReviewRecord(
  value: unknown,
  expected: {
    readonly id: string;
    readonly revision: number;
    readonly propertyId: string;
  },
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value as JsonRecord;
  const data =
    typeof record["data"] === "object" &&
    record["data"] !== null &&
    !Array.isArray(record["data"])
      ? (record["data"] as JsonRecord)
      : {};
  return (
    record["id"] === expected.id &&
    record["revision"] === expected.revision &&
    data["propertyId"] === expected.propertyId &&
    record["archivedAt"] === null
  );
}
