import type { OfficeClient } from "./office-client.js";

type JsonRecord = Readonly<Record<string, unknown>>;

export function registerObject(value: unknown): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("The CRM returned an invalid register response.");
  return value as JsonRecord;
}

export function registerText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function registerRecords(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error("The CRM returned an invalid register list.");
  return value;
}

export function registerRecord(value: unknown) {
  const entry = registerObject(value);
  const id = registerText(entry["id"]);
  const revision = entry["revision"];
  if (!id || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error("The CRM returned an invalid register identity.");
  return {
    id, revision, updatedAt: registerText(entry["updatedAt"]), data: registerObject(entry["data"]),
    subjectLabel: registerText(entry["subjectLabel"]), clientLabel: registerText(entry["clientLabel"]),
    subjectSnapshot: entry["subjectSnapshot"] ? registerObject(entry["subjectSnapshot"]) : null,
    pendingSubmission: entry["pendingSubmission"] ? registerObject(entry["pendingSubmission"]) : null,
  };
}

export type RegisterRecord = ReturnType<typeof registerRecord>;

export interface RegisterCursor {
  readonly updatedAt: string;
  readonly id: string;
}

export function parseRegisterCursor(value: unknown): RegisterCursor | undefined {
  if (!value) return undefined;
  const cursor = registerObject(value);
  const updatedAt = registerText(cursor["updatedAt"]), id = registerText(cursor["id"]);
  if (!updatedAt || !id) throw new Error("The CRM returned an invalid register cursor.");
  return { updatedAt, id };
}

export function createPropertyRegisterClient(client: OfficeClient) {
  return async (name: string, input: JsonRecord, options: { readonly signal?: AbortSignal; readonly key?: string } = {}) => {
    const result = registerObject(await client.request<unknown>(`/api/crm/operations/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      ...(options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify({ input, ...(options.key ? { idempotencyKey: options.key } : {}) }),
    }));
    if (!Object.hasOwn(result, "result")) throw new Error("The CRM returned an invalid operation response.");
    return result["result"];
  };
}

export type PropertyRegisterClient = ReturnType<typeof createPropertyRegisterClient>;

export async function loadValuationEnquiryPrefill(client: OfficeClient, token: string, signal: AbortSignal) {
  const value = registerObject(await client.request<unknown>(`/api/workspace/valuation-enquiry-prefill/${encodeURIComponent(token)}`, { signal }));
  return {
    address: registerText(value["address"]), eircode: registerText(value["eircode"]), propertyType: registerText(value["propertyType"]),
    purpose: registerText(value["purpose"]), propertyId: registerText(value["propertyId"]),
  };
}

export type ValuationEnquiryPrefill = Awaited<ReturnType<typeof loadValuationEnquiryPrefill>>;

export async function encodeSignedReport(file: File) {
  if (file.size === 0 || file.size > 20 * 1024 * 1024 || !/\.pdf$/iu.test(file.name))
    throw new Error("Choose a signed PDF up to 20 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 32768)
    binary += String.fromCharCode(...bytes.subarray(start, start + 32768));
  return btoa(binary);
}

export function downloadSignedReport(filename: string, base64: string) {
  downloadRegisterFile(filename, base64, "application/pdf");
}

export function downloadRegisterFile(filename: string, base64: string, contentType = "application/octet-stream") {
  const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: contentType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => { URL.revokeObjectURL(url); }, 1_000);
}
