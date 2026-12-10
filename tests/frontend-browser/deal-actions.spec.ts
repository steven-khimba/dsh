import { expect, test, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";

interface Call {
  readonly operation: string;
  readonly input: Record<string, unknown>;
  readonly key?: string;
}

const calls = async (page: Page): Promise<Call[]> => JSON.parse(
  await page.evaluate(() => document.documentElement.dataset.dealCalls ?? "[]"),
) as Call[];

async function openSale(page: Page): Promise<Locator> {
  await page.goto("/deal-actions-proof");
  await page.getByText("Manage offer", { exact: true }).click();
  return page.getByRole("button", { name: "Start sale transaction" });
}

test("sale start serialises rapid submits and reuses the exact uncertain request", async ({ page }) => {
  const submit = await openSale(page);
  await page.getByLabel("Expected deposit (€)").fill("45000");
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });

  await expect.poll(async () => (await calls(page)).length).toBe(1);
  await expect(submit).toBeDisabled();
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleFailure(): void } }).dealActionsProof.settleFailure());
  await expect(page.getByText("Connection outcome unknown.", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();

  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(2);
  const attempted = await calls(page);
  expect(attempted[1]).toEqual(attempted[0]);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.dealSaved)).toBe("1");
});

test("changing sale terms after a failure creates a fresh request identity", async ({ page }) => {
  const submit = await openSale(page);
  const deposit = page.getByLabel("Expected deposit (€)");
  await deposit.fill("45000");
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(1);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleFailure(): void } }).dealActionsProof.settleFailure());
  await expect(submit).toBeEnabled();

  await deposit.fill("50000");
  await submit.click();
  await expect.poll(async () => (await calls(page)).length).toBe(2);
  const attempted = await calls(page);
  expect(attempted[1]?.key).not.toBe(attempted[0]?.key);
  expect(attempted[1]?.input).not.toEqual(attempted[0]?.input);
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
});

test("deal actions show CRM names while submitting the selected People and document IDs", async ({ page }) => {
  const submit = await openSale(page);
  await expect(page.getByText("Ada Seller", { exact: true })).toBeVisible();
  await expect(page.getByText("seller-1", { exact: true })).toHaveCount(0);
  await expect(page.getByText("document-1", { exact: true })).toHaveCount(0);

  const seller = page.getByRole("group", { name: "Seller solicitor" });
  await seller.getByLabel("Find seller solicitor").fill("seller firm");
  await seller.getByRole("button", { name: "Search People" }).click();
  await seller.getByRole("button", { name: "Seller Legal" }).click();
  const buyer = page.getByRole("group", { name: "Buyer solicitor" });
  await buyer.getByLabel("Find buyer solicitor").fill("buyer firm");
  await buyer.getByRole("button", { name: "Search People" }).click();
  await buyer.getByRole("button", { name: "Buyer Legal" }).click();
  await page.getByLabel(/I confirm this accepted offer/u).check();
  await submit.click();

  await expect.poll(async () => (await calls(page)).length).toBe(1);
  const attempted = await calls(page);
  expect(attempted[0]?.input).toMatchObject({
    sellerSolicitorPartyIds: ["seller-solicitor-1"],
    buyerSolicitorPartyIds: ["buyer-solicitor-1"],
  });
  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSuccess(): void } }).dealActionsProof.settleSuccess());
});

test("changing a solicitor query can search again while the earlier request is pending", async ({ page }) => {
  await openSale(page);
  const seller = page.getByRole("group", { name: "Seller solicitor" });
  await seller.getByLabel("Find seller solicitor").fill("slow firm");
  await seller.getByRole("button", { name: "Search People" }).click();
  await expect(seller.getByRole("button", { name: "Searching…" })).toBeDisabled();

  await seller.getByLabel("Find seller solicitor").fill("seller firm");
  await expect(seller.getByRole("button", { name: "Search People" })).toBeEnabled();
  await seller.getByRole("button", { name: "Search People" }).click();
  await expect(seller.getByRole("button", { name: /Seller Legal/u })).toContainText("seller@example.test");

  await page.evaluate(() => (window as unknown as { dealActionsProof: { settleSlowSearch(): void } }).dealActionsProof.settleSlowSearch());
  await expect(seller.getByText("Stale Legal", { exact: true })).toHaveCount(0);
});

test("rent schedule preview sends the letting revision and renders full periods", async ({ page }) => {
  await page.goto("/deal-actions-proof");
  await page.getByText("Preview rent schedule", { exact: true }).click();
  await page.getByLabel("Number of periods").fill("1");
  await page.getByRole("button", { name: "Preview periods" }).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  const row = page.getByRole("row").filter({ hasText: "2026-02-28" });
  await expect(row).toContainText("2026-01-31");
  await expect(row).toContainText("€1,200.00");
  expect(await calls(page)).toEqual([{
    operation: "managed_tenancy.rent_schedule.preview",
    input: { transactionId: "letting-1", expectedRevision: 4, firstPeriodStart: "2026-01-31", periodCount: 1 },
  }]);
});

test("staff record a financial evidence request against the current offer", async ({ page }) => {
  await page.goto("/deal-actions-proof");
  await page.getByText("Buyer evidence", { exact: true }).click();
  await page.getByRole("checkbox", { name: /proof of funds/iu }).check();
  await page.getByLabel("Request expires").fill("2026-12-30T12:00");
  await page.getByRole("button", { name: "Record evidence request" }).click();
  await expect(page.getByText(/proof of funds · outstanding/iu)).toBeVisible();
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.request.create")).toMatchObject({
    input: { contextKind: "offer", contextId: "offer-1", expectedContextRevision: 3,
      purpose: "financial_readiness", requestedItems: ["proof_of_funds"] },
  });
});

test("staff select the individual joint buyer for a private evidence request", async ({ page }) => {
  await page.goto("/deal-actions-proof?review=joint");
  await page.getByText("Buyer evidence", { exact: true }).click();
  await page.getByRole("combobox", { name: "Buyer group member" }).selectOption({ label: "Ada Buyer" });
  await page.getByRole("checkbox", { name: /proof of funds/iu }).check();
  await page.getByLabel("Request expires").fill("2026-12-30T12:00");
  await page.getByRole("button", { name: "Record evidence request" }).click();
  await expect(page.getByRole("heading", { name: "Financial readiness · Ada Buyer" })).toBeVisible();
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.request.create")).toMatchObject({
    input: { contextKind: "offer", contextId: "offer-1", memberPersonId: "ada", requestedItems: ["proof_of_funds"] },
  });
});

test("administrators assign and revoke a named evidence reviewer", async ({ page }) => {
  await page.goto("/deal-actions-proof?review=admin");
  await page.getByText("Buyer evidence", { exact: true }).click();
  await page.getByText("Review access", { exact: true }).click();
  await page.getByRole("combobox", { name: "Reviewer", exact: true }).selectOption({ label: "Alex Reviewer" });
  await page.getByLabel("Review access expires").fill("2026-12-08T12:00");
  await page.getByRole("button", { name: "Grant review access" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Alex Reviewer" })).toBeVisible();
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.review.assign")).toMatchObject({
    input: { id: "buyer-evidence-1", expectedRevision: 2, item: "proof_of_funds", reviewerId: "94f05fb5-cb4a-4f69-ad80-4c7a8df66912" },
  });
  await page.getByRole("button", { name: "Revoke review access" }).click();
  await expect(page.getByText("No reviewer is assigned.", { exact: true })).toBeVisible();
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.review.revoke")).toMatchObject({
    input: { id: "buyer-evidence-1", documentId: "ad851a76-8c4a-4e51-98e1-4c88afd0eb38", taskId: "e186fe1c-72fc-4060-88b6-9d156ce881e8" },
  });
});

test("staff create a single-use portal invitation without sending its raw code to CRM", async ({ page }) => {
  await page.goto("/deal-actions-proof?review=portal");
  await page.getByText("Buyer evidence", { exact: true }).click();
  await page.getByText("Buyer portal access", { exact: true }).click();
  await page.getByLabel("Agency website ID").fill("proof-website");
  await page.getByLabel("Buyer email on CRM record").fill("buyer@example.test");
  await page.getByRole("button", { name: "Create one-time invitation" }).click();
  const field = page.getByRole("textbox", { name: /One-time invitation code/u });
  await expect(field).toBeVisible();
  const value = await field.inputValue();
  const [requestId, code] = value.split(".");
  expect(requestId).toBe("72e9a1a0-b6c1-416e-8b48-10226b160a6f");
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.portal.invite")).toMatchObject({
    input: { requestId, siteId: "proof-website", recipientEmail: "buyer@example.test",
      invitationDigest: createHash("sha256").update(code ?? "").digest("hex") },
  });
  expect(JSON.stringify(await calls(page))).not.toContain(value);
  await page.getByRole("button", { name: "Revoke buyer portal access" }).click();
  await expect(field).toHaveCount(0);
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.portal.revoke")).toMatchObject({ input: { requestId } });
});

test("a named member downloads through the assigned task and records a separate review outcome", async ({ page }) => {
  await page.goto("/deal-actions-proof?review=member");
  await page.getByText("Buyer evidence", { exact: true }).click();
  await page.getByText("Evidence assigned to me", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Grant review access" })).toHaveCount(0);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download evidence" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("synthetic-proof.txt");
  expect((await calls(page)).find(call => call.operation === "document.content")).toMatchObject({
    input: { documentId: "ad851a76-8c4a-4e51-98e1-4c88afd0eb38", taskId: "e186fe1c-72fc-4060-88b6-9d156ce881e8" },
  });
  await page.getByRole("combobox", { name: "Outcome", exact: true }).selectOption("follow_up_required");
  await page.getByLabel("Next review date").fill("2026-12-07");
  await page.getByRole("checkbox", { name: /I reviewed the current evidence/u }).check();
  await page.getByRole("button", { name: "Save review outcome" }).click();
  await expect(page.getByText(/Follow up required · reviewed 2026-12-04 · next review 2026-12-07/iu)).toBeVisible();
  expect((await calls(page)).find(call => call.operation === "buyer_evidence.review.decide")).toMatchObject({
    input: { id: "buyer-evidence-1", expectedRevision: 2, outcome: "follow_up_required", reviewDueOn: "2026-12-07" },
  });
});
