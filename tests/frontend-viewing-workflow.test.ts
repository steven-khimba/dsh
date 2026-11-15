import { describe, expect, it } from "vitest";
import type { PropertyInstruction, WorkRecord } from "../apps/frontend/src/adapters/property-client.js";
import { dublinDateTimeIso, proposedOpenViewingInput, viewingCalendarOptions, viewingCalendarProposal,
  viewingCalendarProposalInput } from "../apps/frontend/src/features/properties/viewing-workflow.js";

const instruction: PropertyInstruction = { id: "instruction-1", revision: 4, serviceType: "sale", status: "marketing",
  priceDisplay: "€500,000", amountCents: 50_000_000, qualifier: null, rentFrequency: null,
  saleMethod: "private_treaty", branchLabel: "Maynooth", startDate: "2026-11-01", websiteEnabled: true,
  data: { assignedAgentId: "staff-1" } };

describe("open-viewing workflow", () => {
  it("converts explicit Dublin wall times without using the browser timezone", () => {
    expect(dublinDateTimeIso("2026-01-15T10:30")).toBe("2026-01-15T10:30:00.000Z");
    expect(dublinDateTimeIso("2026-07-15T10:30")).toBe("2026-07-15T09:30:00.000Z");
    expect(() => dublinDateTimeIso("2026-03-29T01:30")).toThrow("does not exist in Dublin");
    expect(() => dublinDateTimeIso("2026-10-25T01:30")).toThrow("occurs twice in Dublin");
  });
  it("creates only a proposed group/open CRM viewing for the selected instruction", () => {
    expect(proposedOpenViewingInput({ propertyId: "property-1", instruction,
      startAt: "2026-11-20T10:00:00.000Z", endAt: "2026-11-20T10:30:00.000Z", location: "  1 Main Street  " }))
      .toEqual({ kind: "viewing", data: { propertyId: "property-1", instructionId: "instruction-1",
        assignedAgentId: "staff-1", startAt: "2026-11-20T10:00:00.000Z", endAt: "2026-11-20T10:30:00.000Z",
        timezone: "Europe/Dublin", location: "1 Main Street", groupOrOpenViewing: true, attendees: [],
        followUp: null, status: "proposed" } });
    expect(() => proposedOpenViewingInput({ propertyId: "property-1", instruction,
      startAt: "2026-11-20T10:30:00.000Z", endAt: "2026-11-20T10:00:00.000Z", location: "" })).toThrow("end must be after");
  });
  it("offers only real writable CRM-designated calendars available to the actor", () => {
    expect(viewingCalendarOptions({ connections: [
      { id: "google-1", provider: "google", status: "connected", capabilities: ["calendar.write"], calendarIds: ["primary"] },
      { id: "outlook-1", provider: "microsoft", status: "needs_auth", capabilities: ["calendar.write"], calendarIds: ["shared"] },
      { id: "google-read", provider: "google", status: "connected", capabilities: ["calendar.read"], calendarIds: ["primary"] },
    ] })).toEqual([{ connectionId: "google-1", provider: "google", calendarId: "primary" }]);
  });
  it("binds the proposal to the viewing revision and validates the authoritative preview", () => {
    const record: WorkRecord = { id: "viewing-1", revision: 3, kind: "viewing", updatedAt: "2026-11-15T12:00:00.000Z",
      data: { status: "proposed", startAt: "2026-11-20T10:00:00.000Z", endAt: "2026-11-20T10:30:00.000Z", location: "1 Main Street" } };
    const organiser = { connectionId: "google-1", provider: "google" as const, calendarId: "primary" };
    expect(viewingCalendarProposalInput(record, organiser, "1 Main Street")).toEqual({ action: "create",
      appointmentId: "viewing-1", organiser: { provider: "google", connectionId: "google-1", calendarId: "primary" },
      title: "Open viewing — 1 Main Street", location: "1 Main Street", start: "2026-11-20T10:00:00.000Z",
      end: "2026-11-20T10:30:00.000Z", timezone: "Europe/Dublin", attendees: [], appointmentRevision: 3,
      participantRevisions: {} });
    const preview = { action: "create", organiser, title: "Authoritative provider title", location: "Provider location",
      start: "2026-11-20T11:00:00.000Z", end: "2026-11-20T11:30:00.000Z", timezone: "Europe/Dublin",
      attendees: [], notificationRecipients: [], externalNotifications: false,
      notificationBehaviour: "No external invitations will be sent." };
    expect(viewingCalendarProposal({ proposalId: "proposal-1", expiresAt: "2026-11-15T12:10:00.000Z", preview }, organiser))
      .toMatchObject({ proposalId: "proposal-1", preview: { organiser, title: "Authoritative provider title", attendeeCount: 0 } });
    expect(() => viewingCalendarProposal({ proposalId: "proposal-2", expiresAt: "2026-11-15T12:10:00.000Z",
      preview: { ...preview, organiser: { provider: "microsoft", connectionId: "other", calendarId: "shared" } } }, organiser))
      .toThrow("invalid calendar proposal");
    expect(() => viewingCalendarProposal({ proposalId: "proposal-3", expiresAt: "2026-11-15T12:10:00.000Z",
      preview: { ...preview, attendees: [{ email: "guest@example.test" }], notificationRecipients: ["guest@example.test"],
        externalNotifications: true } }, organiser)).toThrow("invitation recipients");
  });
});
