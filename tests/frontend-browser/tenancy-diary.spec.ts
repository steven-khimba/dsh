import { expect } from "@playwright/test";
import { test } from "./embedded-office.js";
import { fulfilOperation, profile } from "./properties-test-support.js";

test("staff record and close a tenancy repair from the diary", async ({ page }) => {
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
    data: { status: "active", commencementDate: "2026-11-30", collectionMode: "landlord_direct" } };
  const repair = { tenancyId: tenancy.id, expectedTenancyRevision: 2, caseKind: "repair", title: "Back door leak",
    notes: "Check threshold", priority: "urgent", dueDate: "2026-12-03" };
  let revision = 0;
  const data = () => ({
    ...repair, scheduledDate: revision >= 2 ? "2026-12-04" : null,
    status: revision === 1 ? "open" : revision === 2 ? "scheduled" : "completed",
    closure: revision === 3 ? { occurredOn: "2026-12-04", note: "Threshold sealed." } : null,
  });
  const record = () => ({ id: "case-proof", revision, data: data(), diaryStatus: revision === 3 ? "completed" : "overdue" });
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON() as { input?: unknown; idempotencyKey?: string };
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [tenancy], next: null });
    } else if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, tenancy);
    } else if (operation === "managed_tenancy.cases.list") {
      expect(body.input).toEqual({ tenancyId: tenancy.id, limit: 30 });
      await fulfilOperation(route, { records: revision ? [record()] : [], next: null });
    } else if (operation === "managed_tenancy.cases.create") {
      expect(body.input).toEqual(repair);
      expect(body.idempotencyKey).toBeTruthy();
      revision = 1;
      await fulfilOperation(route, record());
    } else if (operation === "managed_tenancy.cases.update") {
      expect(body.idempotencyKey).toBeTruthy();
      expect(body.input).toEqual(revision === 1
        ? { id: "case-proof", expectedRevision: 1, action: "schedule", scheduledDate: "2026-12-04" }
        : { id: "case-proof", expectedRevision: 2, action: "complete", occurredOn: "2026-12-04", note: "Threshold sealed." });
      revision++;
      await fulfilOperation(route, record());
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByRole("link", { name: tenancy.propertyCaption }).click();
  await page.getByText("Repairs and inspections", { exact: true }).click();
  await expect(page.getByText("No cases in this diary.")).toBeVisible();
  await page.getByLabel("Case title").fill(repair.title);
  await page.getByLabel("Priority").selectOption(repair.priority);
  await page.getByLabel("Due date").fill(repair.dueDate);
  await page.getByLabel("Internal case notes").fill(repair.notes);
  await page.getByRole("button", { name: "Open tenancy case" }).click();
  const row = page.getByText(/Back door leak · Repair · Urgent · Overdue/iu);
  await row.click();
  await page.getByLabel("Appointment date").fill("2026-12-04");
  await page.getByRole("button", { name: "Save appointment date" }).click();
  await expect(page.getByText("Loading tenancy diary…")).toBeHidden();
  await row.click();
  await expect(page.getByText("Scheduled", { exact: true })).toBeVisible();
  await page.getByLabel("Outcome date").fill("2026-12-04");
  await page.getByLabel("Outcome note").fill("Threshold sealed.");
  await page.getByRole("button", { name: "Close case" }).click();
  await page.getByText(/Back door leak · Repair · Urgent · Completed/iu).click();
  await expect(page.getByText("Threshold sealed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close case" })).toHaveCount(0);
});

test("an administrator assigns a scheduled inspection for the iPhone field view", async ({ page }) => {
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
    data: { status: "active", commencementDate: "2026-11-30", collectionMode: "landlord_direct" } };
  let inspectorId: string | null = null;
  const visit = () => ({
    id: "inspection-proof", revision: inspectorId ? 3 : 2, diaryStatus: "upcoming",
    data: { caseKind: "inspection", title: "Routine visit", status: "scheduled", priority: "routine",
      dueDate: "2026-12-05", scheduledDate: "2026-12-04", assignedInspectorId: inspectorId },
  });
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/staff", route => route.fulfill({
    headers: { "x-office-organisation": "proof-org" },
    json: { staff: [{ id: "inspector", name: "Alex Murphy", email: null, phone: null, roles: ["member"] }] },
  }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [tenancy], next: null });
    } else if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, tenancy);
    } else if (operation === "managed_tenancy.cases.list") {
      await fulfilOperation(route, { records: [visit()], next: null });
    } else if (operation === "managed_tenancy.cases.assign_inspector") {
      const body = route.request().postDataJSON() as { input?: unknown; idempotencyKey?: string };
      expect(body.input).toEqual({ id: "inspection-proof", expectedRevision: 2, inspectorId: "inspector" });
      expect(body.idempotencyKey).toBeTruthy();
      inspectorId = "inspector";
      await fulfilOperation(route, visit());
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByRole("link", { name: tenancy.propertyCaption }).click();
  await page.getByText("Repairs and inspections", { exact: true }).click();
  const row = page.getByText(/Routine visit · Inspection · Routine · Upcoming/iu);
  await row.click();
  await page.getByRole("combobox", { name: "Inspector", exact: true }).selectOption("inspector", { timeout: 5000 });
  const updatedDiary = page.waitForResponse(response => response.url().endsWith("/managed_tenancy.cases.list") && response.ok());
  await page.getByRole("button", { name: "Save inspector" }).click();
  await updatedDiary;
  await expect(page.getByText("Loading tenancy diary…")).toBeHidden();
  await row.click();
  await expect(page.getByText("Assigned inspector", { exact: true })).toBeVisible();
  await expect(page.getByRole("definition").filter({ hasText: "Alex Murphy" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Outcome", exact: true })).toHaveValue("cancel");
});

test("occupation evidence is selectable from the next search page or immediately after filing", async ({ page }) => {
  const lettingId = "letting-proof";
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
    data: { status: "active", commencementDate: "2026-11-30", collectionMode: "landlord_direct", lettingTransactionId: lettingId } };
  const scope = { ownerKind: "letting_transaction", ownerId: lettingId, classification: "correspondence" };
  const evidence = { ...scope, id: "older-receipt", filename: "older-evidence.pdf", accessLevel: "restricted",
    verificationStatus: "reviewed", revision: 1, digest: "a".repeat(43) };
  const filed = { ...evidence, id: "filed-receipt", filename: "new-evidence.pdf" };
  let loadedNextPage = false;
  let recorded = false;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const { input } = route.request().postDataJSON() as { input?: Record<string, unknown> };
    if (operation === "managed_tenancy.list") await fulfilOperation(route, { records: [tenancy], next: null });
    else if (operation === "managed_tenancy.get") await fulfilOperation(route, tenancy);
    else if (operation === "managed_tenancy.occupation.get_end") {
      expect(input).toEqual({ tenancyId: tenancy.id, includeRecoveryStatus: true });
      await fulfilOperation(route, recorded ? { id: "occupation-proof", lastOccupiedOn: "2026-12-03" }
        : { recoveryStatus: "review_current_evidence" });
    }
    else if (operation === "document.search") {
      if (input?.["cursor"] === "first-page-cursor") {
        loadedNextPage = true;
        expect(input).toEqual({ ...scope, limit: 100, cursor: "first-page-cursor" });
        await fulfilOperation(route, { documents: [evidence] });
      } else {
        expect(input).toEqual({ ...scope, limit: 100 });
        await fulfilOperation(route, { documents: [{ ...evidence, accessLevel: "normal" }], nextCursor: "first-page-cursor" });
      }
    } else if (operation === "document.create") {
      expect(input).toMatchObject({ ...scope, accessLevel: "restricted", verificationStatus: "reviewed" });
      await fulfilOperation(route, { document: filed });
    } else if (operation === "managed_tenancy.occupation.record_end") {
      expect(input).toMatchObject({ tenancyId: tenancy.id, lastOccupiedOn: "2026-12-03", route: "documented_check_out",
        reconciliationDeclaration: "I rechecked the same occupation end against the current evidence and verified the original date and outcome.",
        evidence: { documentId: filed.id, documentVersion: filed.revision, documentDigest: filed.digest, receivedOn: "2026-12-04" } });
      recorded = true;
      await fulfilOperation(route, { id: "occupation-proof", lastOccupiedOn: "2026-12-03" });
    } else await fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByRole("link", { name: tenancy.propertyCaption }).click();
  await page.getByText("Record end of occupation", { exact: true }).click();
  await expect(page.getByText(/Tenant access is already disabled/u)).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Reviewed check-out evidence" })).toHaveCount(0);
  await page.getByRole("button", { name: "Load more filed evidence" }).click();
  const selection = page.getByRole("combobox", { name: "Reviewed check-out evidence" });
  await selection.selectOption(evidence.id);
  await page.getByText("File reviewed check-out evidence", { exact: true }).click();
  await page.getByLabel("Check-out evidence PDF").setInputFiles({ name: filed.filename, mimeType: "application/pdf", buffer: Buffer.from("%PDF synthetic") });
  await page.getByRole("checkbox", { name: /document supports the date occupation ended/u }).check();
  await page.getByRole("button", { name: "File check-out evidence" }).click();
  await selection.selectOption(filed.id);
  expect(loadedNextPage).toBe(true);
  await page.getByLabel("Last day occupied").fill("2026-12-03");
  await page.getByLabel("Recorded outcome").selectOption("documented_check_out");
  await page.getByLabel("Evidence received on").fill("2026-12-04");
  await page.getByRole("checkbox", { name: /I verified that occupation ended/u }).check();
  await page.getByRole("checkbox", { name: /I rechecked the same occupation end/u }).check();
  await page.getByRole("button", { name: "Reconcile occupation end" }).click();
  await expect(page.getByText(/Occupation ended on 2026-12-03/u)).toBeVisible();
});
