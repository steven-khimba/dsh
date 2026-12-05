import { expect } from "@playwright/test";
import { test } from "./embedded-office.js";
import { fulfilOperation, profile } from "./properties-test-support.js";

test("staff reopen rejected transcription, verify corrected rows and separately approve the source statement", async ({ page }) => {
  let uploaded = false;
  let state = "";
  let attested = false;
  let safeguarded = false;
  let returned = false;
  let revision = 2;
  const digest = "a".repeat(43);
  const filename = "january-bank.pdf";
  const document = { id: "statement-pdf", digest, filename, revision: 1, accessLevel: "accounting", contentType: "application/pdf",
    ownerKind: "bank_account", ownerId: "bank", classification: "statement" };
  const manifest = { periodStart: "2026-01-01", periodEnd: "2026-01-31", openingBalanceCents: 0,
    closingBalanceCents: 20_000, completeStatement: true, rows: [{
      transactionDate: "2026-01-09", description: "Account receipt", creditCents: 20_000, runningBalanceCents: 20_000, sourceTransactionId: "bank-1",
    }] };
  const correctedRow = { ...manifest.rows[0], rowId: "bank-row", sourceOrdinal: 0, description: "Account rent receipt" };
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const request = route.request().postDataJSON() as { input?: Record<string, unknown> };
    const input = request.input ?? {};
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "ledger.status") {
      await fulfilOperation(route, { active: true, revision, accounts: [{ id: "bank", name: "Client bank", money_kind: "client" }] });
    } else if (operation === "document.search") {
      await fulfilOperation(route, { documents: uploaded ? [document] : [] });
    } else if (operation === "document.create") {
      expect(input).toMatchObject({ ownerKind: "bank_account", ownerId: "bank", accessLevel: "accounting", classification: "statement" });
      uploaded = true;
      await fulfilOperation(route, { document });
    } else if (operation === "document.content") {
      expect(input).toEqual({ documentId: document.id });
      await fulfilOperation(route, { document, contentBase64: Buffer.from("%PDF synthetic").toString("base64") });
    } else if (operation === "ledger.statement.import") {
      expect(input).toEqual({ ...manifest, expectedRevision: 2, bankAccountId: "bank", documentId: document.id, kind: "pdf", digest, sourceRef: filename });
      state = "pending";
      revision++;
      await fulfilOperation(route, { importId: "import" });
    } else if (operation === "ledger.statement.review_queue") {
      await fulfilOperation(route, { imports: state ? [{
        id: "import", source_ref: filename, document_id: document.id, digest, bank_account_id: "bank", review_status: state,
        attested_at: attested ? "2026-02-01T10:00:00Z" : null, period_start: manifest.periodStart, period_end: manifest.periodEnd,
        complete_statement: 1, opening_balance_cents: 0, closing_balance_cents: 20_000, rows: [{
          id: "bank-row", source_ordinal: 0, transaction_date: "2026-01-09", description: attested ? correctedRow.description : "Account receipt",
          debit_cents: 0, credit_cents: 20_000, running_balance_cents: 20_000, original: manifest.rows[0],
          review_status: state, posted_journal_id: safeguarded ? "held-credit" : null, held_for_allocation: safeguarded && !returned ? 1 : 0,
        }],
      }] : [] });
    } else if (operation === "ledger.statement.reopen_rejected") {
      expect(input).toMatchObject({ expectedRevision: 4, importId: "import", digest, reason: "Correct the transcription." });
      if (input["proposalId"] === "reopen") {
        state = "pending";
        revision++;
        await fulfilOperation(route, { reviewStatus: "pending" });
      } else {
        await fulfilOperation(route, { proposalId: "reopen" });
      }
    } else if (operation === "ledger.statement.correct") {
      expect(input).toMatchObject({ expectedRevision: 5, importId: "import", rows: [correctedRow] });
      if (input["proposalId"] === "attest") {
        attested = true;
        revision++;
        await fulfilOperation(route, { attested: true });
      } else {
        await fulfilOperation(route, { proposalId: "attest" });
      }
    } else if (operation === "ledger.statement.review") {
      const decision = attested ? "approved" : "rejected";
      expect(input).toMatchObject({ expectedRevision: attested ? 6 : 3, importId: "import", decision });
      if (input["proposalId"] === "review") {
        state = decision;
        revision++;
        await fulfilOperation(route, { reviewStatus: decision });
      } else {
        await fulfilOperation(route, { proposalId: "review" });
      }
    } else if (operation === "ledger.client_receipt.sources") {
      const available = input["purpose"] === "return" ? safeguarded && !returned : !safeguarded;
      await fulfilOperation(route, { statements: state === "approved" && available ? [{ id: "import", sourceRef: filename }] : [], next: null });
    } else if (operation === "ledger.client_receipt.safeguard") {
      expect(input).toMatchObject({ expectedRevision: 7, importId: "import", rowId: "bank-row", reason: "Confirm the client's entitlement." });
      if (input["proposalId"] === "hold") {
        safeguarded = true;
        revision++;
        await fulfilOperation(route, { journalId: "held-credit" });
      } else {
        await fulfilOperation(route, { proposalId: "hold", preview: { transactionDate: manifest.rows[0]?.transactionDate, amountCents: 20_000 } });
      }
    } else if (operation === "ledger.client_receipt.return.options") {
      expect(input).toMatchObject({ heldJournalId: "held-credit" });
      await fulfilOperation(route, { revision, debitRows: [{ importId: "february", rowId: "return-debit", transactionDate: "2026-02-01",
        description: "Bank returned the credit", sourceRef: "february-bank.pdf", amountCents: 20_000 }], nextAfterRowId: null });
    } else if (operation === "ledger.client_receipt.return") {
      expect(input).toMatchObject({ expectedRevision: 8, heldJournalId: "held-credit", importId: "february",
        rowId: "return-debit", reason: "Exact later bank debit." });
      if (input["proposalId"] === "return") {
        returned = true;
        revision++;
        await fulfilOperation(route, { reversalJournalId: "return-debit-posted", externalMovementInitiated: false });
      } else {
        await fulfilOperation(route, { proposalId: "return", preview: { transactionDate: "2026-02-01", amountCents: 20_000,
          heldJournalId: "held-credit", externalMovementInitiated: false } });
      }
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByText("Import and review a bank statement", { exact: true }).click();
  await page.getByRole("combobox", { name: "Statement bank account" }).selectOption("bank");
  await page.getByLabel("Bank statement PDF").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: Buffer.from("%PDF synthetic") });
  await page.getByRole("button", { name: "File bank statement" }).click();
  await page.getByRole("combobox", { name: "Source statement" }).selectOption(document.id);
  await page.getByLabel("Statement rows JSON").setInputFiles({
    name: "rows.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(manifest)),
  });
  await page.getByRole("button", { name: "Import rows for review" }).click();
  await expect(page.getByRole("cell", { name: "Account receipt", exact: true })).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download source bank PDF" }).click()]);
  expect(download.suggestedFilename()).toBe(filename);
  await page.getByRole("combobox", { name: "Review decision" }).selectOption("rejected");
  await page.getByLabel("Review note").fill("Description differs from PDF.");
  await page.getByRole("checkbox", { name: /all rows against the bank PDF/u }).check();
  await page.getByRole("button", { name: "Review decision" }).click();
  await page.getByRole("button", { name: "Confirm statement review" }).click();
  await expect(page.getByRole("combobox", { name: "Rejected statement" })).toHaveValue("import");
  await page.getByLabel("Reason for reopening").fill("Correct the transcription.");
  await page.getByRole("button", { name: "Reopen for correction" }).click();
  await page.getByRole("button", { name: "Confirm reopening" }).click();
  const [template] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download correction manifest" }).click()]);
  expect(template.suggestedFilename()).toBe("statement-correction.json");
  await page.getByLabel("Corrected rows JSON").setInputFiles({
    name: "statement-correction.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ importId: "import", ...manifest, rows: [correctedRow] })),
  });
  await expect(page.getByRole("cell", { name: "Account rent receipt", exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Review decision" }).selectOption("approved");
  await page.getByLabel("Review note").fill("Matched to the bank PDF.");
  await page.getByRole("checkbox", { name: /all rows against the bank PDF/u }).check();
  await page.getByRole("button", { name: "Review decision" }).click();
  await page.getByRole("button", { name: "Confirm statement attestation" }).click();
  await expect(page.getByRole("option", { name: "Approve all attested rows" })).toHaveCount(1);
  await page.getByRole("combobox", { name: "Review decision" }).selectOption("approved");
  await page.getByRole("checkbox", { name: /all rows against the bank PDF/u }).check();
  await page.getByRole("button", { name: "Review decision" }).click();
  await page.getByRole("button", { name: "Confirm statement review" }).click();
  await expect(page.getByRole("combobox", { name: "Pending statement review" })).toHaveCount(0);
  await page.getByText("Hold a client receipt pending allocation", { exact: true }).click();
  await page.getByLabel("Approved client statement").selectOption("import");
  await page.getByLabel("Client credit to hold").selectOption("bank-row");
  await page.getByLabel("Why allocation is pending").fill("Confirm the client's entitlement.");
  await page.getByRole("button", { name: "Review client receipt hold" }).click();
  await expect(page.getByText(/€200.00.*Unallocated client money/u)).toBeVisible();
  await page.getByRole("button", { name: "Record unallocated client money" }).click();
  await expect(page.getByLabel("Client credit to hold")).toHaveCount(0);
  expect(safeguarded).toBe(true);
  await page.getByText("Record return of an unallocated client receipt", { exact: true }).click();
  await page.getByLabel("Statement with the original held credit").selectOption("import");
  await page.getByLabel("Original unallocated client receipt").selectOption("held-credit");
  await page.getByLabel("Later approved bank row").selectOption("return-debit");
  await page.getByLabel("Reason for return").fill("Exact later bank debit.");
  await page.getByRole("button", { name: "Review bank return" }).click();
  await page.getByRole("button", { name: "Record reviewed bank return" }).click();
  await expect(page.getByText("The bank return of unallocated client money was recorded.")).toBeVisible();
  expect(returned).toBe(true);
  expect(revision).toBe(9);
});
