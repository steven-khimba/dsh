import { describe, expect, it, vi } from "vitest";
import type { OfficeClient } from "../apps/frontend/src/adapters/office-client.js";
import { createWebsiteIntakeClient } from "../apps/frontend/src/adapters/website-intake-client.js";

const item = {
  id: "enquiry-1",
  revision: 2,
  updatedAt: "2026-11-16T10:00:00.000Z",
  receivedAt: "2026-11-16T09:55:00.000Z",
  requestKind: "viewing_request",
  contact: { displayName: "Aoife Byrne", email: "aoife@example.test", telephone: "+353 1 555 0100" },
  propertyId: "property-1",
  instructionId: "instruction-1",
  assignedAgentId: null,
  assignedAgentName: null,
  extractedRequest: "Viewing requested. Preferred time: Friday afternoon.",
  nextAction: "Review website viewing request for instruction-1",
  status: "new",
} as const;

function office(response: unknown) {
  const request = vi.fn(async (_path: string, _init?: RequestInit) => response);
  return {
    client: { request: request as OfficeClient["request"], cancelPending: vi.fn(), dispose: vi.fn() },
    request,
  };
}

describe("website intake client", () => {
  it("reads only the bounded website intake projection and cursor", async () => {
    const next = { updatedAt: "2026-11-15T10:00:00.000Z", id: "enquiry-0" };
    const { client, request } = office({ result: { items: [item], next } });
    await expect(createWebsiteIntakeClient(client).list({ status: "new", limit: 25 }))
      .resolves.toEqual({ items: [item], next });
    expect(request).toHaveBeenCalledWith("/api/crm/website-intake-submissions/list", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ input: { status: "new", limit: 25 } }),
    }));
  });

  it("accepts older CRM responses that do not include an assignee", async () => {
    const { assignedAgentId: _assignedAgentId, assignedAgentName: _assignedAgentName, ...legacyItem } = item;
    const { client } = office({ result: { items: [legacyItem], next: null } });
    await expect(createWebsiteIntakeClient(client).list({ limit: 25 }))
      .resolves.toEqual({ items: [item], next: null });
  });

  it("preserves the bounded assignee display name supplied for the inbox", async () => {
    const assigned = { ...item, assignedAgentId: "staff-1", assignedAgentName: "Aisling Byrne", status: "assigned" };
    const { client } = office({ result: { items: [assigned], next: null } });
    await expect(createWebsiteIntakeClient(client).list({ limit: 25 })).resolves.toEqual({ items: [assigned], next: null });
  });

  it("uses revision and the caller-retained idempotency key for triage", async () => {
    const saved = { ...item, revision: 3, status: "assigned" };
    const { client, request } = office({ result: saved });
    await expect(createWebsiteIntakeClient(client).transition(item, "assigned", "website-intake:stable-key"))
      .resolves.toEqual(saved);
    expect(request).toHaveBeenCalledWith("/api/crm/website-intake-submissions/enquiry-1/status", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        input: { id: "enquiry-1", expectedRevision: 2, status: "assigned" },
        idempotencyKey: "website-intake:stable-key",
      }),
    }));
  });

  it("fails closed when CRM returns fields outside the intake contract", async () => {
    const { client } = office({ result: { items: [{ ...item, requestKind: "callback" }], next: null } });
    await expect(createWebsiteIntakeClient(client).list({ limit: 25 }))
      .rejects.toThrow("invalid website request type");
  });

  it("sends the capability revision fence through the confirmed dedicated workflow", async () => {
    const result = { revision: 4, enabled: true, approvedAt: "2026-11-16T10:00:00.000Z", approvedBy: "owner-1",
      qualificationRef: "owner approval", inheritedFromFullRelease: false, privacyReady: true };
    const { client, request } = office({ result });
    await expect(createWebsiteIntakeClient(client).setCapability({
      enabled: true, expectedEnabled: false, expectedRevision: 3, qualificationRef: "owner approval",
    }, "website-intake-capability:new-action")).resolves.toEqual(result);
    expect(request).toHaveBeenCalledWith("/api/crm/website-intake-capability", expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({
        input: { enabled: true, expectedEnabled: false, expectedRevision: 3, qualificationRef: "owner approval" },
        idempotencyKey: "website-intake-capability:new-action",
        confirmed: true,
      }),
    }));
  });

  it("uses the dedicated reviewed website-enquiry privacy workflow", async () => {
    const request = vi.fn(async (path: string) => path.endsWith("privacy-proposals")
      ? { result: { proposalId: "proposal-1", expiresAt: "2026-11-16T11:00:00.000Z" } }
      : { result: { operationId: "privacy-1", status: "completed", restrictions: [] } });
    const client = { request: request as OfficeClient["request"], cancelPending: vi.fn(), dispose: vi.fn() };
    const website = createWebsiteIntakeClient(client);
    await expect(website.proposePrivacy("enquiry-1", "export", "Customer request", "privacy:proposal"))
      .resolves.toMatchObject({ proposalId: "proposal-1" });
    await expect(website.confirmPrivacy("proposal-1", "privacy:confirm"))
      .resolves.toEqual({ operationId: "privacy-1", status: "completed", restrictions: [] });
    expect(request.mock.calls[0]?.[0]).toBe("/api/crm/website-intake-submissions/enquiry-1/privacy-proposals");
    expect(request.mock.calls[1]?.[0]).toBe("/api/crm/website-intake-privacy/proposal-1/confirm");
  });

  it("rejects unknown privacy states and missing restriction evidence", async () => {
    const { client } = office({ result: { operationId: "privacy-1", status: "done" } });
    await expect(createWebsiteIntakeClient(client).privacyStatus("privacy-1"))
      .rejects.toThrow("invalid website privacy receipt");
  });
});
