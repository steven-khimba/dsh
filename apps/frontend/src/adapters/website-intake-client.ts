import type { OfficeClient } from "./office-client.js";

export const websiteIntakeStatuses = [
  "new", "assigned", "contacted", "qualified", "closed", "spam",
] as const;

export type WebsiteIntakeStatus = (typeof websiteIntakeStatuses)[number];
export type WebsiteRequestKind = "enquiry" | "valuation_request" | "viewing_request";

export interface WebsiteIntakeCursor {
  readonly updatedAt: string;
  readonly id: string;
}

export interface WebsiteIntakeContact {
  readonly displayName: string | null;
  readonly email: string | null;
  readonly telephone: string | null;
}

export interface WebsiteIntakeItem {
  readonly id: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly receivedAt: string;
  readonly requestKind: WebsiteRequestKind;
  readonly contact: WebsiteIntakeContact | null;
  readonly propertyId: string | null;
  readonly instructionId: string | null;
  readonly assignedAgentId: string | null;
  readonly assignedAgentName: string | null;
  readonly extractedRequest: string | null;
  readonly nextAction: string | null;
  readonly status: WebsiteIntakeStatus;
}

export interface WebsiteIntakePage {
  readonly items: readonly WebsiteIntakeItem[];
  readonly next: WebsiteIntakeCursor | null;
}

export interface WebsiteIntakeCapability {
  readonly revision: number;
  readonly enabled: boolean;
  readonly approvedAt: string | null;
  readonly approvedBy: string | null;
  readonly qualificationRef: string | null;
  readonly inheritedFromFullRelease: boolean;
  readonly privacyReady: boolean;
}

export type WebsiteIntakePrivacyOperation = "export" | "anonymise" | "delete";
export interface WebsiteIntakePrivacyReceipt {
  readonly operationId: string;
  readonly status: string;
  readonly restrictions: readonly { readonly reason: string }[];
  readonly result?: { readonly exportDocuments?: readonly { readonly id: string; readonly filename: string }[] };
}

export interface WebsiteIntakeClient {
  available(signal?: AbortSignal): Promise<boolean>;
  list(input: {
    readonly status?: WebsiteIntakeStatus;
    readonly before?: WebsiteIntakeCursor;
    readonly limit?: number;
  }, signal?: AbortSignal): Promise<WebsiteIntakePage>;
  transition(
    item: Pick<WebsiteIntakeItem, "id" | "revision">,
    status: WebsiteIntakeStatus,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<WebsiteIntakeItem>;
  getCapability(signal?: AbortSignal): Promise<WebsiteIntakeCapability>;
  setCapability(input: {
    readonly enabled: boolean;
    readonly expectedEnabled: boolean;
    readonly expectedRevision: number;
    readonly qualificationRef: string;
  }, idempotencyKey: string, signal?: AbortSignal): Promise<WebsiteIntakeCapability>;
  proposePrivacy(itemId: string, operation: WebsiteIntakePrivacyOperation, reason: string,
    idempotencyKey: string): Promise<{ readonly proposalId: string; readonly expiresAt: string }>;
  confirmPrivacy(proposalId: string, idempotencyKey: string): Promise<WebsiteIntakePrivacyReceipt>;
  privacyStatus(operationId: string): Promise<WebsiteIntakePrivacyReceipt>;
  privacyContent(operationId: string, documentId: string): Promise<{
    readonly filename: string; readonly contentType: string; readonly contentBase64: string;
  }>;
}

type JsonObject = Record<string, unknown>;

const object = (value: unknown): JsonObject | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined;

const nullableText = (value: unknown, field: string): string | null => {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`The CRM returned an invalid ${field}.`);
  return value;
};

const requiredText = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`The CRM returned an invalid ${field}.`);
  return value;
};

const instant = (value: unknown, field: string): string => {
  const result = requiredText(value, field);
  if (!Number.isFinite(Date.parse(result))) throw new Error(`The CRM returned an invalid ${field}.`);
  return result;
};

const status = (value: unknown): WebsiteIntakeStatus => {
  if (!websiteIntakeStatuses.includes(value as WebsiteIntakeStatus))
    throw new Error("The CRM returned an invalid website submission status.");
  return value as WebsiteIntakeStatus;
};

const requestKind = (value: unknown): WebsiteRequestKind => {
  if (value !== "enquiry" && value !== "valuation_request" && value !== "viewing_request")
    throw new Error("The CRM returned an invalid website request type.");
  return value;
};

function contact(value: unknown): WebsiteIntakeContact | null {
  if (value === null) return null;
  const item = object(value);
  if (!item) throw new Error("The CRM returned invalid website contact details.");
  return {
    displayName: nullableText(item["displayName"], "website contact name"),
    email: nullableText(item["email"], "website contact email"),
    telephone: nullableText(item["telephone"], "website contact telephone"),
  };
}

function intakeItem(value: unknown): WebsiteIntakeItem {
  const item = object(value);
  if (!item) throw new Error("The CRM returned an invalid website submission.");
  const revision = item["revision"];
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1)
    throw new Error("The CRM returned an invalid website submission revision.");
  return {
    id: requiredText(item["id"], "website submission identifier"),
    revision,
    updatedAt: instant(item["updatedAt"], "website submission update time"),
    receivedAt: instant(item["receivedAt"], "website submission received time"),
    requestKind: requestKind(item["requestKind"]),
    contact: contact(item["contact"]),
    propertyId: nullableText(item["propertyId"], "website submission property"),
    instructionId: nullableText(item["instructionId"], "website submission instruction"),
    assignedAgentId: nullableText(item["assignedAgentId"] ?? null, "website submission assignee"),
    assignedAgentName: nullableText(item["assignedAgentName"] ?? null, "website submission assignee name"),
    extractedRequest: nullableText(item["extractedRequest"], "website submission request"),
    nextAction: nullableText(item["nextAction"], "website submission next action"),
    status: status(item["status"]),
  };
}

function cursor(value: unknown): WebsiteIntakeCursor | null {
  if (value === null) return null;
  const item = object(value);
  if (!item) throw new Error("The CRM returned an invalid website submission cursor.");
  return {
    updatedAt: instant(item["updatedAt"], "website submission cursor time"),
    id: requiredText(item["id"], "website submission cursor identifier"),
  };
}

function capability(value: unknown): WebsiteIntakeCapability {
  const item = object(value);
  if (!item || typeof item["enabled"] !== "boolean"
    || typeof item["inheritedFromFullRelease"] !== "boolean" || typeof item["privacyReady"] !== "boolean"
    || typeof item["revision"] !== "number" || !Number.isInteger(item["revision"]) || item["revision"] < 0)
    throw new Error("The CRM returned an invalid website submission capability.");
  return {
    revision: item["revision"],
    enabled: item["enabled"],
    approvedAt: nullableText(item["approvedAt"], "website submission approval time"),
    approvedBy: nullableText(item["approvedBy"], "website submission approver"),
    qualificationRef: nullableText(item["qualificationRef"], "website submission approval reference"),
    inheritedFromFullRelease: item["inheritedFromFullRelease"],
    privacyReady: item["privacyReady"],
  };
}

function privacyReceipt(value: unknown): WebsiteIntakePrivacyReceipt {
  const item = object(value);
  if (!item || typeof item["operationId"] !== "string" || typeof item["status"] !== "string"
    || !["completed", "restricted", "pending_purge"].includes(item["status"])
    || !Array.isArray(item["restrictions"]))
    throw new Error("The CRM returned an invalid website privacy receipt.");
  const restrictions = item["restrictions"].map((value) => {
    const restriction = object(value);
    if (!restriction || typeof restriction["reason"] !== "string")
      throw new Error("The CRM returned an invalid website privacy restriction.");
    return { reason: restriction["reason"] };
  });
  const result = object(item["result"]);
  const documents = Array.isArray(result?.["exportDocuments"])
    ? result["exportDocuments"].map((value) => {
      const file = object(value);
      if (!file || typeof file["id"] !== "string" || typeof file["filename"] !== "string")
        throw new Error("The CRM returned an invalid website privacy export.");
      return { id: file["id"], filename: file["filename"] };
    }) : undefined;
  return { operationId: item["operationId"], status: item["status"], restrictions,
    ...(documents ? { result: { exportDocuments: documents } } : {}) };
}

export function createWebsiteIntakeClient(client: OfficeClient): WebsiteIntakeClient {
  const operation = async (
    path: string,
    input: JsonObject,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const response = await client.request<unknown>(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input, ...(idempotencyKey ? { idempotencyKey } : {}) }),
      ...(signal ? { signal } : {}),
    });
    const envelope = object(response);
    if (!envelope || !("result" in envelope))
      throw new Error("The CRM returned an invalid website submission response.");
    return envelope["result"];
  };

  return {
    async available(signal) {
      const result = object(await client.request<unknown>('/api/crm/website-intake-availability', {
        ...(signal ? { signal } : {}),
      }));
      if (!result || typeof result["enabled"] !== "boolean")
        throw new Error("The CRM returned invalid website submission availability.");
      return result["enabled"];
    },
    async list(input, signal) {
      const result = object(await operation("/api/crm/website-intake-submissions/list", { ...input }, undefined, signal));
      if (!result || !Array.isArray(result["items"]))
        throw new Error("The CRM returned an invalid website submission list.");
      return { items: result["items"].map(intakeItem), next: cursor(result["next"]) };
    },
    async transition(item, nextStatus, idempotencyKey, signal) {
      return intakeItem(await operation(`/api/crm/website-intake-submissions/${encodeURIComponent(item.id)}/status`, {
        id: item.id,
        expectedRevision: item.revision,
        status: nextStatus,
      }, idempotencyKey, signal));
    },
    async getCapability(signal) {
      const result = object(await client.request<unknown>('/api/crm/website-intake-capability', {
        ...(signal ? { signal } : {}),
      }));
      if (!result || !("result" in result))
        throw new Error("The CRM returned an invalid website submission capability response.");
      return capability(result["result"]);
    },
    async setCapability(input, idempotencyKey, signal) {
      const response = object(await client.request<unknown>('/api/crm/website-intake-capability', {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input, idempotencyKey, confirmed: true }),
        ...(signal ? { signal } : {}),
      }));
      if (!response || !("result" in response))
        throw new Error("The CRM returned an invalid website submission capability response.");
      return capability(response["result"]);
    },
    async proposePrivacy(itemId, privacyOperation, reason, idempotencyKey) {
      const response = object(await client.request<unknown>(
        `/api/crm/website-intake-submissions/${encodeURIComponent(itemId)}/privacy-proposals`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: { id: itemId, operation: privacyOperation, reason }, idempotencyKey }),
        }));
      const result = object(response?.["result"]);
      if (!result || typeof result["proposalId"] !== "string" || typeof result["expiresAt"] !== "string")
        throw new Error("The CRM returned an invalid website privacy proposal.");
      return { proposalId: result["proposalId"], expiresAt: result["expiresAt"] };
    },
    async confirmPrivacy(proposalId, idempotencyKey) {
      const response = object(await client.request<unknown>(
        `/api/crm/website-intake-privacy/${encodeURIComponent(proposalId)}/confirm`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: { proposalId }, idempotencyKey }),
        }));
      return privacyReceipt(response?.["result"]);
    },
    async privacyStatus(operationId) {
      const response = object(await client.request<unknown>(
        `/api/crm/website-intake-privacy/${encodeURIComponent(operationId)}/status`));
      return privacyReceipt(response?.["result"]);
    },
    async privacyContent(operationId, documentId) {
      const response = object(await client.request<unknown>(
        `/api/crm/website-intake-privacy/${encodeURIComponent(operationId)}/documents/${encodeURIComponent(documentId)}`));
      const result = object(response?.["result"]);
      const document = object(result?.["document"]);
      if (!result || !document || typeof document["filename"] !== "string"
        || typeof document["contentType"] !== "string" || typeof result["contentBase64"] !== "string")
        throw new Error("The CRM returned an invalid website privacy document.");
      return { filename: document["filename"], contentType: document["contentType"], contentBase64: result["contentBase64"] };
    },
  };
}
