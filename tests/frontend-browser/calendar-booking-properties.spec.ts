import {
  expect,
  type Page,
} from "@playwright/test";
import { test } from "./embedded-office.js";
import {
  fulfilOperation,
  instruction,
  instructionEditorProjection,
  instructionRecord,
  profile,
  property,
} from "./properties-test-support.js";

test("creates a proposed open viewing and schedules it only after real calendar confirmation", async ({
  page,
}: {
  page: Page;
}) => {
  const selected = instruction("instruction-viewing");
  const selectedProperty = property("property-viewing", "Viewing property", 5);
  const detail = {
    ...selectedProperty,
    editor: {
      ...selectedProperty.editor,
      instruction: instructionEditorProjection(selected),
    },
  };
  let viewing: Record<string, unknown> | undefined;
  let createInput: Record<string, unknown> | undefined;
  let proposalInput: Record<string, unknown> | undefined;
  let confirmationInput: Record<string, unknown> | undefined;
  const confirmationKeys: string[] = [];
  let connectionStatusRequests = 0;
  let proposalRequests = 0;
  const mockCalendarRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/calendar-mock")) {
      mockCalendarRequests.push(request.url());
    }
  });
  await page.route("**/api/me", (route) => route.fulfill({ json: profile }));
  await page.route("**/api/crm/viewings/*/publication", route => route.fulfill({
    status: 409,
    headers: { "x-office-organisation": "proof-org" },
    json: { error: "This viewing cannot appear on the consumer website." },
  }));
  await page.route("**/api/crm/operations/*", async (route) => {
    const operation = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1) ?? "",
    );
    const body = route.request().postDataJSON() as {
      input?: Record<string, unknown>;
      idempotencyKey?: string;
    };
    if (operation === "property.work.get") {
      await fulfilOperation(route, {
        property: detail,
        instructions: [selected],
        selectedInstruction: selected,
        counts: { viewings: viewing ? 1 : 0 },
      });
      return;
    }
    if (operation === "instruction.get") {
      await fulfilOperation(
        route,
        instructionRecord(selected, selectedProperty.id),
      );
      return;
    }
    if (operation === "property.work.list") {
      const secondViewing = viewing ? {
        id: "viewing-2",
        revision: 1,
        kind: "viewing",
        updatedAt: "2026-11-15T15:01:00.000Z",
        data: {
          title: "Second open viewing",
          status: "proposed",
          startAt: "2026-11-21T10:00:00.000Z",
          endAt: "2026-11-21T10:30:00.000Z",
          groupOrOpenViewing: true,
        },
      } : undefined;
      await fulfilOperation(route, {
        items: body.input?.["collection"] === "viewings" && viewing
          ? [viewing, secondViewing]
          : [],
        next: null,
      });
      return;
    }
    if (operation === "record.create") {
      createInput = body.input;
      const data = body.input?.["data"] as Record<string, unknown>;
      viewing = {
        id: "viewing-1",
        revision: 1,
        kind: "viewing",
        updatedAt: "2026-11-15T15:00:00.000Z",
        data: { ...data, title: "Main open viewing", publicOpenViewing: { published: false, publishedAt: null, publishedBy: null } },
      };
      await fulfilOperation(route, viewing);
      return;
    }
    if (operation === "integration.connection.status") {
      connectionStatusRequests += 1;
      await fulfilOperation(route, { connections: [
        {
          id: "google-connection",
          provider: "google",
          status: "connected",
          capabilities: ["calendar.write"],
          calendarIds: ["primary"],
        },
        {
          id: "google-connection-two",
          provider: "google",
          status: "connected",
          capabilities: ["calendar.write"],
          calendarIds: ["primary"],
        },
      ] });
      return;
    }
    if (operation === "calendar.propose") {
      proposalRequests += 1;
      proposalInput = body.input;
      if (proposalRequests === 1) {
        await route.fulfill({
          status: 503,
          headers: { "x-office-organisation": "proof-org" },
          json: { error: "Calendar proposal temporarily unavailable." },
        });
        return;
      }
      await fulfilOperation(route, {
        proposalId: "calendar-proposal-1",
        expiresAt: "2026-11-15T15:10:00.000Z",
        preview: {
          action: "create",
          organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" },
          title: "Provider-confirmed open viewing",
          location: "Provider-confirmed location",
          start: "2026-11-20T11:00:00.000Z",
          end: "2026-11-20T11:30:00.000Z",
          timezone: "Europe/Dublin",
          attendees: [],
          notificationRecipients: [],
          externalNotifications: false,
          notificationBehaviour: "No external invitations will be sent.",
        },
      });
      return;
    }
    if (operation === "calendar.confirm") {
      confirmationInput = body.input;
      confirmationKeys.push(body.idempotencyKey ?? "");
      if (confirmationKeys.length === 1) {
        await route.fulfill({ status: 503, json: { error: "Response lost; retry confirmation." } });
        return;
      }
      if (viewing) {
        viewing = {
          ...viewing,
          revision: 2,
          data: {
            ...(viewing["data"] as Record<string, unknown>),
            status: "scheduled",
          },
        };
      }
      await fulfilOperation(route, { providerEventId: "provider-event-1" });
      return;
    }
    await fulfilOperation(route, {});
  });

  await page.goto(
    "/account-proof#properties/proof-org/property-viewing/instructions/instruction-viewing/work",
  );
  const composer = page.locator("details.property-composer").filter({
    has: page.getByText("Create open viewing", { exact: true }),
  });
  await page.getByRole("button", { name: "Log viewing" }).click();
  await expect(composer).toHaveAttribute("open", "");
  await composer.locator("summary").click();
  await expect(composer).not.toHaveAttribute("open", "");
  await page.getByRole("button", { name: "Log viewing" }).click();
  await expect(composer).toHaveAttribute("open", "");
  await composer.getByLabel("Starts (Dublin)").fill("2026-11-20T10:00");
  await composer.getByLabel("Ends (Dublin)").fill("2026-11-20T10:30");
  await composer.getByRole("button", { name: "Create proposed viewing" }).click();
  await expect.poll(() => createInput).toMatchObject({
    kind: "viewing",
    data: {
      propertyId: "property-viewing",
      instructionId: "instruction-viewing",
      assignedAgentId: "proof-user",
      startAt: "2026-11-20T10:00:00.000Z",
      endAt: "2026-11-20T10:30:00.000Z",
      timezone: "Europe/Dublin",
      groupOrOpenViewing: true,
      status: "proposed",
    },
  });

  await expect(composer.getByLabel("Organiser calendar").locator("option")).toHaveText([
    "Google · primary · connection google-connection",
    "Google · primary · connection google-connection-two",
  ]);
  expect(connectionStatusRequests).toBe(1);
  await expect(composer.getByText("Calendar proposal temporarily unavailable.")).toBeVisible();
  await page.waitForTimeout(250);
  expect(proposalRequests).toBe(1);
  await composer.getByRole("button", { name: "Try calendar booking again" }).click();
  await expect.poll(() => proposalInput).toMatchObject({
    action: "create",
    appointmentId: "viewing-1",
    organiser: { provider: "google", connectionId: "google-connection", calendarId: "primary" },
    appointmentRevision: 1,
    attendees: [],
  });
  expect(proposalRequests).toBe(2);
  const confirmation = composer.locator(".calendar-confirmation");
  await expect(confirmation.getByRole("heading", { name: "Review & confirm provider event" })).toBeVisible();
  await expect(confirmation.getByText("Google · primary · connection google-connection", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("Provider-confirmed open viewing", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("Provider-confirmed location", { exact: true })).toBeVisible();
  await expect(confirmation.getByText(/20 Nov 2026.*11:00.*Dublin time/u)).toBeVisible();
  await expect(confirmation.getByText(/20 Nov 2026.*11:30.*Dublin time/u)).toBeVisible();
  await expect(confirmation.locator("div").filter({ hasText: "Attendees" })
    .getByText("0", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("0 · None", { exact: true })).toBeVisible();
  await expect(confirmation.getByText("No external invitations will be sent.")).toBeVisible();
  await composer.getByRole("button", { name: "Confirm calendar booking" }).click();
  await expect.poll(() => confirmationInput).toEqual({
    proposalId: "calendar-proposal-1",
  });
  await expect(composer.getByText("Response lost; retry confirmation.")).toBeVisible();
  await composer.getByRole("button", { name: "Confirm calendar booking" }).click();
  const viewingItem = page
    .locator("section.property-panel")
    .filter({ has: page.getByRole("heading", { name: "Viewings" }) })
    .locator("li")
    .filter({ hasText: "Main open viewing" });
  await expect(viewingItem.getByText(/Booked through the CRM calendar workflow/u)).toBeVisible();
  await viewingItem.getByText("Website publication", { exact: true }).click();
  await viewingItem.getByRole("checkbox").check();
  await viewingItem.getByRole("button", { name: "Publish open viewing" }).click();
  await expect(viewingItem.getByRole("alert").filter({
    hasText: "This viewing cannot appear on the consumer website.",
  })).toBeVisible();
  expect(confirmationKeys).toEqual(["viewing-calendar-confirm:calendar-proposal-1", "viewing-calendar-confirm:calendar-proposal-1"]);
  expect(mockCalendarRequests).toEqual([]);
});
