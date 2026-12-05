import { expect } from "@playwright/test";
import { test } from "./embedded-office.js";
import { fulfilOperation, profile } from "./properties-test-support.js";

test("a distinct posting administrator reviews and confirms an exact fixed-fee client-bank record", async ({ page }) => {
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
    data: { status: "active", collectionMode: "agency_managed", lettingTransactionId: "letting-proof" } };
  const document = { id: "fee-transfer-proof", revision: 1, digest: "b".repeat(64), filename: "reviewed-transfer.pdf" };
  const transfer = { transferredAt: "2026-12-03", grossCents: 12_300, reviewedBy: "evidence-reviewer" };
  const exact = { expectedRevision: 7, tenancyId: tenancy.id, expectedTenancyRevision: 2,
    transferEvidenceDocumentId: document.id, expectedTransferEvidenceDocumentVersion: 1,
    expectedTransferEvidenceDocumentDigest: document.digest };
  let confirmed = false;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") await fulfilOperation(route, tenancy);
    else if (operation === "managed_tenancy.accounting_deductions.list") await fulfilOperation(route, {
      statements: [], transfers: [{ document, transfer }], ledgerRevision: confirmed ? 8 : 7,
      clientPartyIds: ["landlord-proof"], authority: { description: "Monthly management fee", grossCents: 12_300,
        vatCents: 2_300, maximumOccurrences: 1 }, postingStatus: "evidence_only_no_ledger_posting",
    });
    else if (operation === "managed_tenancy.accounting_deductions.client_transfer.post") {
      const body = route.request().postDataJSON() as { input?: Record<string, unknown>; idempotencyKey?: string };
      expect(body.idempotencyKey).toBeTruthy();
      if (body.input?.["proposalId"] === "fee-post-proposal") {
        expect(body.input).toEqual({ ...exact, proposalId: "fee-post-proposal" }); confirmed = true;
        await fulfilOperation(route, { journalId: "fee-journal", revision: 8, replayed: false,
          charges: [{ chargeId: "rent-charge", amountCents: 12_300 }], externalMovementInitiated: false, officeLedgerPosted: false });
      } else {
        expect(body.input).toEqual(exact);
        await fulfilOperation(route, { proposalId: "fee-post-proposal", expiresAt: "2026-12-04T20:10:00.000Z",
          preview: { tenancyId: tenancy.id, transferredAt: transfer.transferredAt, grossCents: 12_300,
            netCents: 10_000, vatCents: 2_300, externalMovementInitiated: false, officeLedgerPosted: false } });
      }
    } else await fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Fixed agency fee evidence", { exact: true }).click();
  await expect(page.locator('dt:has-text("Gross fixed fee") + dd')).toContainText("€123.00");
  await page.getByRole("button", { name: "Prepare posting" }).click();
  await expect(page.getByText(/Gross €123\.00 · net €100\.00 · VAT €23\.00/u)).toBeVisible();
  await page.getByRole("button", { name: "Confirm reviewed client-ledger posting" }).click();
  await expect(page.getByText("Client-ledger fee posting recorded.", { exact: true })).toBeVisible();
  expect(confirmed).toBe(true);
});

test("staff record the full protected deposit refund against the reviewed bank debit", async ({ page }) => {
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court", lastOccupiedOn: "2026-12-05",
    data: { status: "active", collectionMode: "agency_managed", lettingTransactionId: "letting-proof" } };
  const bank = { importId: "reviewed-statement", rowId: "refund-debit" };
  const proof = { documentId: "refund-evidence", documentVersion: 1, digest: "refund-evidence-digest" };
  const declaration = "I verified the full deposit was refunded to the entitled tenant and matched the external payment to this debit.";
  const input = { ...bank, expectedRevision: 7, tenancyId: tenancy.id, expectedTenancyRevision: 2,
    receiptJournalId: "protected-receipt", declaration, proof };
  let saved = false;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") await fulfilOperation(route, tenancy);
    else if (operation === "ledger.protected_deposit.refund.options") await fulfilOperation(route, saved
      ? { refundJournalId: "recorded-refund", refundedOn: "2026-12-06" }
      : { revision: 7, receiptJournalId: input.receiptJournalId, amountCents: 80_000,
        debitRows: [{ ...bank, transactionDate: "2026-12-06", amountCents: 80_000, description: "Tenant bank refund" }], nextAfterRowId: null });
    else if (operation === "document.search") await fulfilOperation(route, { documents: [{
      id: proof.documentId, revision: proof.documentVersion, digest: proof.digest, filename: "verified-refund.pdf",
      source: "protected_deposit_refund", accessLevel: "accounting", verificationStatus: "reviewed",
    }] });
    else if (operation === "ledger.protected_deposit.refund") {
      const body = route.request().postDataJSON() as { input?: Record<string, unknown>; idempotencyKey?: string };
      expect(body.idempotencyKey).toBeTruthy();
      if (body.input?.["proposalId"] === "refund-proposal") {
        expect(body.input).toEqual({ ...input, proposalId: "refund-proposal" });
        saved = true;
        await fulfilOperation(route, { journalId: "recorded-refund", externalMovementInitiated: false });
      } else {
        expect(body.input).toEqual(input);
        await fulfilOperation(route, { proposalId: "refund-proposal", preview: { amountCents: 80_000,
          receiptJournalId: input.receiptJournalId, transactionDate: "2026-12-06", externalMovementInitiated: false } });
      }
    } else await fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Record a protected deposit refund", { exact: true }).click();
  await page.getByLabel("Later approved bank debit").selectOption(bank.rowId);
  await page.getByRole("combobox", { name: "Reviewed refund evidence", exact: true }).selectOption(proof.documentId);
  await page.getByRole("checkbox", { name: declaration }).check();
  await page.getByRole("button", { name: "Review deposit refund" }).click();
  await expect(page.getByRole("heading", { name: "Refund of €800.00" })).toBeVisible();
  await page.getByRole("button", { name: "Record reviewed deposit refund" }).click();
  await expect(page.getByText("Protected deposit refund recorded on 2026-12-06.", { exact: true })).toBeVisible();
  expect(saved).toBe(true);
});

test("staff correct a held rent allocation through the reviewed replacement flow", async ({ page }) => {
  const tenancy = { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
    data: { status: "active", collectionMode: "agency_managed", lettingTransactionId: "letting-proof" } };
  const bank = { importId: "bank-source", rowId: "bank-credit" };
  const input = { ...bank, tenancyId: tenancy.id, expectedTenancyRevision: 2, expectedRevision: 6,
    originalJournalId: "initial-allocation", matterId: "rent-matter", chargeIds: ["opening"], correctionDate: "2026-12-05",
    reason: "Only the opening period was included in this receipt." };
  let confirmed = false;
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") await fulfilOperation(route, tenancy);
    else if (operation === "ledger.status") await fulfilOperation(route, { active: true });
    else if (operation === "ledger.client_receipt.sources") await fulfilOperation(route, {
      statements: [{ id: bank.importId, sourceRef: "December statement" }], next: null,
    });
    else if (operation === "ledger.statement.review_queue") await fulfilOperation(route, { imports: [{
      id: bank.importId, review_status: "approved", rows: [{ id: bank.rowId, description: "Tenant transfer",
        transaction_date: "2026-12-04", credit_cents: 200_000, review_status: "approved", posted_journal_id: "held-credit",
        held_allocation_journal_id: confirmed ? "replacement" : "initial-allocation" }],
    }] });
    else if (operation === "ledger.rent_receipt.options") await fulfilOperation(route, { revision: 6,
      receipt: { heldForAllocation: true }, heldAllocation: { journalId: "initial-allocation", allocatedOn: "2026-12-04" },
      charges: [{ id: "opening", periodStart: "2026-12-04", outstandingCents: 30_000 }],
      matters: [{ id: "rent-matter", reference: "Proof Court rent" }],
    });
    else if (operation === "ledger.rent_receipt.correct_held") {
      const body = route.request().postDataJSON() as { input?: Record<string, unknown>; idempotencyKey?: string };
      expect(body.idempotencyKey).toBeTruthy();
      if (body.input?.["proposalId"] === "correction-proposal") {
        expect(body.input).toEqual({ ...input, proposalId: "correction-proposal" });
        confirmed = true;
        await fulfilOperation(route, { journalId: "replacement", reversalJournalId: "reversal", externalMovementInitiated: false });
      } else {
        expect(body.input).toEqual(input);
        await fulfilOperation(route, { proposalId: "correction-proposal", preview: { amountCents: 200_000,
          originalJournalId: "initial-allocation", externalMovementInitiated: false, unallocatedRemainderCents: 170_000,
          charges: [{ chargeId: "opening", allocatedCents: 30_000, periodStart: "2026-12-04" }],
        } });
      }
    } else await fulfilOperation(route, {});
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Allocate a rent receipt", { exact: true }).click();
  await page.getByLabel("Reviewed client bank statement").selectOption(bank.importId);
  await page.getByLabel("Approved receipt").selectOption(bank.rowId);
  await page.getByLabel("Landlord client matter").selectOption("rent-matter");
  await page.getByLabel("Allocate from oldest through").selectOption("opening");
  await page.getByLabel("Correction date").fill("2026-12-05");
  await page.getByLabel("Reason for correction").fill(input.reason);
  await page.getByRole("button", { name: "Review allocation correction" }).click();
  await expect(page.getByRole("heading", { name: "Corrected allocation of €2,000.00" })).toBeVisible();
  await page.getByRole("button", { name: "Record allocation correction" }).click();
  await expect(page.getByText("Receipt allocation corrected.", { exact: true })).toBeVisible();
  expect(confirmed).toBe(true);
});

test("staff can open and activate a tenancy from the Properties register", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  let activated = false;
  const tenancy = () => ({
    id: "tenancy-proof", revision: activated ? 2 : 1, propertyCaption: "Proof Court",
    data: {
      propertyId: "proof-property", status: activated ? "active" : "draft", commencementDate: "2026-11-30",
      agreedRentCents: 150_000, rentFrequency: "month", collectionMode: "landlord_direct",
    },
  });
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [tenancy()], next: null });
    } else if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, tenancy());
    } else if (operation === "managed_tenancy.activate") {
      const body = route.request().postDataJSON() as { input?: unknown; idempotencyKey?: string };
      expect(body.input).toEqual({ id: "tenancy-proof", expectedRevision: 1,
        authorityDeclaration: "I verified that the signed landlord mandate authorises ongoing management and the selected rent collection arrangement." });
      expect(body.idempotencyKey).toBeTruthy();
      activated = true;
      await fulfilOperation(route, tenancy());
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByRole("link", { name: "Proof Court" }).click();
  await expect(page.getByRole("heading", { name: "Proof Court" })).toBeVisible();
  await expect(page.getByText("€1,500.00 month")).toBeVisible();
  await page.getByRole("checkbox", { name: /signed landlord mandate/u }).check();
  await page.getByRole("button", { name: "Activate tenancy" }).click();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
});

test("opening review submits the approved batch identity and the ledger revision", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  let approvedAt: string | null = null;
  const snapshotDigest = "a".repeat(64);
  const accounts = [{ id: "client-bank", moneyKind: "client", openingBalanceCents: 500_000 }];
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "ledger.status") {
      await fulfilOperation(route, { revision: approvedAt ? 9 : 8,
        accounts: [{ id: "client-bank", name: "Client bank" }], opening: { snapshotDigest, approvedAt } });
    } else if (operation === "ledger.opening.review") {
      await fulfilOperation(route, { snapshotDigest, approvedAt, accounts, preparedBy: "another-admin",
        effectiveDate: "2026-11-30", allocations: [{ bankAccountId: "client-bank", kind: "matter", matterId: "rent-1", amountCents: 500_000 }] });
    } else if (operation === "ledger.opening.approve") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toEqual({ expectedRevision: 8, snapshotDigest, reason: "Matched to the official books." });
      approvedAt = "2026-12-01T10:00:00Z";
      await fulfilOperation(route, { approvedAt });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByText("Review ledger opening balances", { exact: true }).click();
  await expect(page.getByText("Client bank · €5,000.00")).toBeVisible();
  await page.getByRole("checkbox", { name: /official books/u }).check();
  await page.getByLabel("Review note").fill("Matched to the official books.");
  await page.getByRole("button", { name: "Approve opening batch" }).click();
  await expect(page.getByText("Opening batch approved.")).toBeVisible();
});

test("staff prepare a non-zero opening manifest and activate its independently approved batch", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  const digest = "a".repeat(64);
  const batchDigest = "b".repeat(64);
  const proof = { source: "bank_statement", sourceRef: "Official opening statement", digest,
    documentId: "bank-document", documentVersion: 2, verified: true };
  const manifest = { effectiveDate: "2026-12-01", evidence: [proof], allocations: [
    { kind: "unallocated", bankAccountId: "client-bank", amountCents: 1_000_000, evidence: [proof] },
  ], rentReceivableScopes: [{ tenancyId: "tenancy-proof", tenancyRevision: 2, matterId: "matter-proof",
    bankAccountId: "client-bank", reviewedThrough: "2026-12-01",
    evidence: [{ ...proof, source: "legacy_rent_receivable" }] }],
  rentReceivables: [{ chargeId: "tenancy-proof:rent:12", chargeRevision: 1, tenancyId: "tenancy-proof",
    tenancyRevision: 2, matterId: "matter-proof", bankAccountId: "client-bank", periodStart: "2026-10-01",
    periodEndExclusive: "2026-11-01", dueDate: "2026-10-01", originalChargeCents: 120_000,
    amountDueCents: 45_000, evidence: [{ ...proof, source: "legacy_rent_receivable" }] }] };
  let revision = 5;
  const approvedAt = "2026-12-01T10:00:00Z";
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON() as { input?: unknown };
    if (operation === "managed_tenancy.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "ledger.status") {
      await fulfilOperation(route, { revision, active: revision === 8,
        accounts: [{ id: "client-bank", name: "Client bank", opening_balance_cents: 1_000_000 }],
        opening: revision > 5 ? { snapshotDigest: batchDigest, approvedAt } : {} });
    } else if (operation === "ledger.opening.prepare") {
      expect(body.input).toEqual({ ...manifest, expectedRevision: 5 });
      revision = 7; // A second administrator approves through the same independent workflow.
      await fulfilOperation(route, { snapshotDigest: batchDigest });
    } else if (operation === "ledger.opening.review") {
      await fulfilOperation(route, { ...manifest, snapshotDigest: batchDigest, approvedAt,
        accounts: [{ id: "client-bank", openingBalanceCents: 1_000_000 }] });
    } else if (operation === "document.content") {
      expect(body.input).toEqual({ documentId: "bank-document" });
      await fulfilOperation(route, { document: { id: "bank-document", revision: 2, digest, filename: "opening.pdf" },
        contentBase64: Buffer.from("%PDF-proof").toString("base64") });
    } else if (operation === "ledger.activate") {
      if ((body.input as { proposalId?: string }).proposalId) {
        expect(body.input).toEqual({ expectedRevision: 7, proposalId: "activation-proposal" });
        revision = 8;
        await fulfilOperation(route, { active: true });
      } else {
        expect(body.input).toEqual({ expectedRevision: 7 });
        await fulfilOperation(route, { proposalId: "activation-proposal" });
      }
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies");
  await page.getByText("Review ledger opening balances", { exact: true }).click();
  await page.getByLabel("Reconciled opening manifest").setInputFiles({
    name: "opening.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(manifest)),
  });
  await page.getByRole("button", { name: "Prepare opening batch" }).click();
  await expect(page.getByText("Client bank · €10,000.00", { exact: true })).toBeVisible();
  await expect(page.getByText(/2026-10-01 to 2026-11-01 · €450\.00 due/u)).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Official opening statement · version 2" }).first().click();
  expect((await download).suggestedFilename()).toBe("opening.pdf");
  await page.getByRole("button", { name: "Review ledger activation" }).click();
  expect(revision).toBe(7);
  await page.getByRole("button", { name: "Confirm ledger activation" }).click();
  await expect(page.getByText("Supporting ledger is active.")).toBeVisible();
});

test("staff review the exact rent periods before generating charges", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  let generated = false;
  const signedChange = { id: "variation-proof", revision: 1, effectiveOn: "2026-11-30" };
  const charge = { periodStart: "2026-11-30", periodEndExclusive: "2026-12-30", dueDate: "2026-11-30",
    amountCents: 150_000, leaseChange: { ...signedChange, termEndExclusive: null } };
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
        data: { status: "active", commencementDate: "2026-11-30", agreedRentCents: 150_000,
          rentFrequency: "month", collectionMode: "agency_managed" } });
    } else if (operation === "managed_tenancy.rent_charges.list") {
      await fulfilOperation(route, { records: generated ? [{ id: "rent-1", revision: 1, data: charge }] : [], next: null });
    } else if (operation === "managed_tenancy.rent_charges.preview") {
      await fulfilOperation(route, { periods: [{ ...charge, existingChargeId: null }], reviewedLeaseChanges: [signedChange] });
    } else if (operation === "managed_tenancy.rent_charges.generate") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toMatchObject({ tenancyId: "tenancy-proof", expectedTenancyRevision: 2,
        firstFullPeriodStart: "2026-11-30", openingProrationCents: null, fullPeriodCount: 1, dueTiming: "period_start",
        reviewedLeaseChanges: [signedChange] });
      generated = true;
      await fulfilOperation(route, { records: [{ id: "rent-1", revision: 1, data: charge }], createdCount: 1 });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Rent charges", { exact: true }).click();
  await page.getByLabel("Total full periods to generate").fill("1");
  await page.getByLabel("Rent due at").selectOption("period_start");
  await page.getByRole("button", { name: "Review charge dates and amounts" }).click();
  await expect(page.getByText(/2026-11-30 · €1,500\.00/u)).toBeVisible();
  await expect(page.getByText(/Signed change effective 2026-11-30/u)).toBeVisible();
  expect(generated).toBe(false);
  await page.getByRole("checkbox", { name: /opening proration/u }).check();
  await page.getByRole("button", { name: "Generate rent charges" }).click();
  await expect(page.getByRole("cell", { name: "€1,500.00" })).toBeVisible();
});

test("staff prepare only the server-scoped gross rent distribution without sending money", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
        data: { status: "active", commencementDate: "2026-11-30", agreedRentCents: 120_000,
          rentFrequency: "month", collectionMode: "agency_managed", lettingTransactionId: "letting-proof" } });
    } else if (operation === "managed_tenancy.rent_charges.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "ledger.rent_distribution.options") {
      await fulfilOperation(route, { revision: 9, tenancyId: "tenancy-proof", tenancyRevision: 2,
        supportedPolicy: { feeCents: 0, withholdingCents: 0, ownershipShareBasisPoints: 10_000 },
        limitations: { soleLandlordOnly: true, externalBankExecutionOnly: true },
        matters: [{ id: "matter-proof", reference: "PROOF-COURT" }], bankAccounts: [{ id: "bank-proof", name: "Client Account" }],
        authorisationEvidence: [{ documentId: "authority-proof", documentVersion: 1, digest: "authority-digest",
          source: "reviewed_management_authority", sourceRef: "authority.pdf", verified: true,
          ownerKind: "letting_transaction", ownerId: "letting-proof", filename: "authority.pdf", verificationStatus: "reviewed" }],
        paymentEvidence: [], approvalProposals: [], approvedDistributions: [], unreconciledPayments: [] });
    } else if (operation === "ledger.rent_distribution.prepare") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toEqual({ expectedRevision: 9, expectedTenancyRevision: 2, tenancyId: "tenancy-proof",
        matterId: "matter-proof", bankAccountId: "bank-proof",
        policy: { feeCents: 0, ownershipShareBasisPoints: 10_000 },
        authorisationEvidence: { documentId: "authority-proof", documentVersion: 1, digest: "authority-digest",
          source: "reviewed_management_authority", sourceRef: "authority.pdf", verified: true } });
      await fulfilOperation(route, { proposalId: "distribution-proposal", expiresAt: "2026-12-05T12:00:00.000Z",
        bankPaymentInitiated: false, preview: { amountCents: 120_000, grossAmountCents: 120_000,
          withholdingCents: 0, preparedBy: profile.user.id } });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Approve and record a rent distribution", { exact: true }).click();
  await page.getByLabel("Landlord client matter").selectOption("matter-proof");
  await page.getByLabel("Client bank account").selectOption("bank-proof");
  await page.getByLabel("Reviewed management authority").selectOption("authority-proof");
  await page.getByRole("button", { name: "Prepare distribution" }).click();
  await expect(page.getByRole("heading", { name: "Prepared net payment: €1,200.00" })).toBeVisible();
  await expect(page.getByText("Gross rent €1,200.00 · withholding €0.00.")).toBeVisible();
  await expect(page.getByText("DSH records the approval and an external bank payment. It never sends money.")).toBeVisible();
});

test("staff review Irish NLWT and record and reconcile an external Revenue remittance", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  let treatmentRecorded = false, remittanceRecorded = false, reconciled = false;
  const proof = { documentId: "tax-proof", documentVersion: 1, digest: "tax-proof-digest", filename: "revenue-review.pdf",
    verificationStatus: "reviewed", ownerKind: "letting_transaction", ownerId: "letting-proof" };
  const treatment = { tenancyId: "tenancy-proof", tenancyRevision: 2, landlordPartyId: "landlord-proof",
    regime: "nlwt_collection_agent", effectiveFrom: "2026-11-01", taxType: "income_tax",
    reviewedEvidence: { documentId: "tax-proof", version: 1, digest: "tax-proof-digest" },
    reviewedAt: "2026-12-05T10:00:00.000Z", reviewedBy: profile.user.id,
    revenueMatterId: "nlwt-revenue-liability", ledgerRevision: 10 };
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON() as { input?: Record<string, unknown> };
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court", data: {
        status: "active", commencementDate: "2026-11-30", agreedRentCents: 120_000, rentFrequency: "month",
        collectionMode: "agency_managed", lettingTransactionId: "letting-proof",
      } });
    } else if (operation === "managed_tenancy.rent_charges.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "ledger.nlwt.options") {
      await fulfilOperation(route, { revision: treatmentRecorded ? 10 : 9, tenancyId: "tenancy-proof", tenancyRevision: 2,
        landlordPartyId: "landlord-proof", treatment: treatmentRecorded ? treatment : null,
        supportedRegimes: ["resident_landlord", "nlwt_collection_agent", "chargeable_collection_agent", "tenant_direct"],
        nlwtRateBasisPoints: 2_000, roundingPolicy: "exact_cents_only", evidenceDocuments: [proof],
        externalMovementInitiated: false });
    } else if (operation === "ledger.nlwt.treatment.review") {
      expect(body.input).toMatchObject({ expectedRevision: 9, expectedTenancyRevision: 2, tenancyId: "tenancy-proof",
        regime: "nlwt_collection_agent", effectiveFrom: "2026-11-01", taxType: "income_tax",
        reason: "Reviewed Revenue status and identifiers" });
      if (body.input?.["proposalId"]) {
        treatmentRecorded = true;
        await fulfilOperation(route, { treatment, revision: 10, externalMovementInitiated: false });
      } else await fulfilOperation(route, { proposalId: "tax-treatment-proposal", preview: { ...treatment,
        externalMovementInitiated: false } });
    } else if (operation === "ledger.nlwt.remittance.options") {
      await fulfilOperation(route, { revision: remittanceRecorded ? 11 : treatmentRecorded ? 10 : 9,
        tenancyId: "tenancy-proof", tenancyRevision: 2,
        outstandingWithholdings: treatmentRecorded && !remittanceRecorded ? [{ withholdingJournalId: "withholding-1",
          withholdingDate: "2026-11-30", remittanceDueBy: "2026-12-01",
          landlordMatterId: "matter-proof", revenueMatterId: "nlwt-revenue-liability",
          bankAccountId: "bank-proof", grossRentCents: 120_000, amountCents: 24_000, rateBasisPoints: 2_000,
          charges: [{ chargeId: "rent-1", grossCents: 120_000, withheldCents: 24_000 }] }] : [],
        acknowledgementDocuments: [proof], unreconciledRemittances: remittanceRecorded && !reconciled ? [{
          remittanceJournalId: "remittance-1", withholdingJournalId: "withholding-1", paymentDate: "2026-12-05",
          amountCents: 24_000, revenueReference: "RN-1003", bankAccountId: "bank-proof", debitRows: [{
            importId: "statement-1", rowId: "revenue-debit", transactionDate: "2026-12-05",
            description: "Revenue NLWT", amountCents: 24_000, sourceRef: "december.pdf",
          }] }] : [], externalMovementInitiated: false });
    } else if (operation === "ledger.nlwt.remittance.record") {
      expect(body.input).toMatchObject({ expectedRevision: 10, withholdingJournalId: "withholding-1",
        paymentDate: "2026-12-05", revenueReference: "RN-1003" });
      if (body.input?.["proposalId"]) {
        remittanceRecorded = true;
        await fulfilOperation(route, { remittanceJournalId: "remittance-1", amountCents: 24_000,
          revenueReference: "RN-1003", revision: 11, externalMovementInitiated: false });
      } else await fulfilOperation(route, { proposalId: "remittance-proposal", preview: { withholdingJournalId: "withholding-1",
        amountCents: 24_000, paymentDate: "2026-12-05", revenueReference: "RN-1003", externalMovementInitiated: false } });
    } else if (operation === "ledger.nlwt.remittance.reconcile") {
      expect(body.input).toMatchObject({ expectedRevision: 11, remittanceJournalId: "remittance-1",
        importId: "statement-1", rowId: "revenue-debit" });
      if (body.input?.["proposalId"]) {
        reconciled = true;
        await fulfilOperation(route, { remittanceJournalId: "remittance-1", revision: 12 });
      } else await fulfilOperation(route, { proposalId: "reconcile-proposal", preview: {
        remittanceJournalId: "remittance-1", importId: "statement-1", rowId: "revenue-debit" } });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Review landlord tax and NLWT", { exact: true }).click();
  await page.getByLabel("Reviewed regime").selectOption("nlwt_collection_agent");
  await page.getByLabel("Reviewed Revenue tax type").selectOption("income_tax");
  await page.getByLabel("Effective from").fill("2026-11-01");
  await page.getByLabel("Reviewed accounting evidence").selectOption("tax-proof");
  await page.getByLabel("Review reason").fill("Reviewed Revenue status and identifiers");
  await page.getByRole("button", { name: "Review treatment" }).click();
  await page.getByRole("button", { name: "Confirm reviewed treatment" }).click();
  await expect(page.getByText("Landlord tax treatment recorded.")).toBeVisible();
  await expect(page.getByLabel("Withholding liability")).toContainText("Revenue due by 2026-12-01");
  await page.getByLabel("Withholding liability").selectOption("withholding-1");
  await page.getByLabel("Revenue payment date").fill("2026-12-05");
  await page.getByLabel("Rental Notification or Revenue reference").fill("RN-1003");
  await page.getByLabel("Reviewed Revenue acknowledgement").selectOption("tax-proof");
  await page.getByRole("button", { name: "Review recorded remittance" }).click();
  await page.getByRole("button", { name: "Confirm recorded remittance" }).click();
  await expect(page.getByText("External NLWT remittance recorded.")).toBeVisible();
  await page.getByLabel("Recorded remittance").selectOption("remittance-1");
  await page.getByLabel("Exact approved bank debit").selectOption("revenue-debit");
  await page.getByRole("button", { name: "Review statement match" }).click();
  await page.getByRole("button", { name: "Confirm statement match" }).click();
  await expect(page.getByText("NLWT remittance matched to the bank statement.")).toBeVisible();
  expect(reconciled).toBe(true);
});

test("staff reproduce and download exact frozen landlord statement files", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  const statementDocumentId = "11111111-1111-4111-8111-111111111111";
  let finishExport: (() => void) | undefined;
  const deferredExport = new Promise<void>(resolve => { finishExport = resolve; });
  let exportRequests = 0;
  const statement = { matterId: "matter-proof", periodStart: "2026-11-01", periodEnd: "2026-11-30",
    openingBalanceCents: 1_000_000, totals: { netRentAllocatedCents: 120_000,
      protectedDepositBalanceCents: 80_000, netRentDistributedCents: 120_000,
      distributableRentCents: 0, closingBalanceCents: 1_080_000 } };
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON() as { input?: Record<string, unknown> };
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
        data: { status: "active", commencementDate: "2026-11-01", agreedRentCents: 120_000,
          rentFrequency: "month", collectionMode: "agency_managed", lettingTransactionId: "letting-proof" } });
    } else if (operation === "managed_tenancy.rent_charges.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "landlord_statement.context") {
      await fulfilOperation(route, { depositCents: 80_000, portalAccessEnabled: false, matters: [], reconciliations: [],
        released: [{ id: statementDocumentId, filename: "landlord-statement-2026-11.json" },
          { id: "22222222-2222-4222-8222-222222222222", filename: "landlord-statement-2026-12.json" }] });
    } else if (operation === "landlord_statement.get") {
      const documentId = body.input?.["documentId"];
      expect([statementDocumentId, "22222222-2222-4222-8222-222222222222"]).toContain(documentId);
      await fulfilOperation(route, { document: { id: documentId, revision: 1, digest: "statement-digest",
        filename: documentId === statementDocumentId ? "landlord-statement-2026-11.json" : "landlord-statement-2026-12.json" }, statement });
    } else if (operation === "landlord_statement.export") {
      expect(body.input).toEqual({ documentId: statementDocumentId });
      exportRequests += 1;
      if (exportRequests === 2) await deferredExport;
      await fulfilOperation(route, { statementDocumentId, statementDocumentVersion: 1, statementDocumentDigest: "statement-digest",
        pdfDocument: { id: "pdf-export" }, csvDocument: { id: "csv-export" } });
    } else if (operation === "document.content") {
      const documentId = body.input?.["documentId"];
      const pdf = documentId === "pdf-export";
      expect(["pdf-export", "csv-export"]).toContain(documentId);
      await fulfilOperation(route, { document: { id: documentId,
        filename: pdf ? "landlord-statement.pdf" : "landlord-statement.csv",
        contentType: pdf ? "application/pdf" : "text/csv" },
      contentBase64: Buffer.from(pdf ? "%PDF-1.4 synthetic" : "row_kind,amount_cents\r\n").toString("base64") });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Release a landlord statement", { exact: true }).click();
  await page.getByRole("button", { name: "Open landlord-statement-2026-11.json" }).click();
  await page.getByRole("button", { name: "Reproduce PDF and CSV" }).click();
  await expect(page.getByText("The exact frozen PDF and CSV are ready.")).toBeVisible();
  const pdfDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download frozen PDF" }).click();
  expect((await pdfDownload).suggestedFilename()).toBe("landlord-statement.pdf");
  const csvDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download frozen CSV" }).click();
  expect((await csvDownload).suggestedFilename()).toBe("landlord-statement.csv");
  const reproduce = page.getByRole("button", { name: "Reproduce PDF and CSV" });
  await reproduce.click();
  await expect(reproduce).toBeDisabled();
  try {
    await page.getByRole("button", { name: "Open landlord-statement-2026-12.json" }).click();
    await expect(page.getByText("The exact frozen PDF and CSV are ready.")).toBeHidden();
  } finally {
    finishExport?.();
  }
  await expect(reproduce).toBeEnabled();
  await expect(page.getByRole("button", { name: "Download frozen PDF" })).toBeHidden();
});

test("staff file an external RTB notice acknowledgement against a reviewed copy deadline", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  const notice = { id: "notice-pdf", revision: 1, digest: "notice-digest", filename: "served-notice.pdf",
    source: "rtb_external_notice_copy", accessLevel: "restricted", verificationStatus: "reviewed" };
  const acknowledgement = { ...notice, id: "ack-pdf", digest: "ack-digest", filename: "official-acknowledgement.pdf",
    source: "rtb_external_notice_acknowledgement" };
  const clock = { id: "saved-clock", createdAt: "2026-12-01T10:00:00Z", result: { kind: "termination_copy",
    tenantReceivedOn: "2026-11-30", deadlineOn: "2026-12-07", meaning: "rtb_copy_deadline" } };
  const pending = { id: "notice-pack", revision: 1, kind: "termination_copy", tenantReceivedOn: "2026-11-30", deadlineOn: "2026-12-07",
    notice: { documentId: notice.id, documentVersion: notice.revision, documentDigest: notice.digest, receivedOn: "2026-12-01" },
    receiptStatus: "awaiting_acknowledgement" };
  let saved: { readonly id: string; readonly revision: number } | undefined;
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court", propertyCategory: "residential", propertyCountryCode: "IE",
        data: { status: "active", commencementDate: "2026-11-30", agreedRentCents: 150_000,
          rentFrequency: "month", collectionMode: "landlord_direct" } });
    } else if (operation === "managed_tenancy.rtb.deadline.context") {
      await fulfilOperation(route, { transactionId: "letting-proof", tenants: [{ id: "tenant-1", label: "Tenant" }] });
    } else if (operation === "managed_tenancy.rtb.deadline.list") {
      await fulfilOperation(route, { records: [clock], next: null });
    } else if (operation === "document.search") {
      await fulfilOperation(route, { documents: [notice, acknowledgement], nextCursor: null });
    } else if (operation === "document.content") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toEqual({ documentId: notice.id });
      await fulfilOperation(route, { document: notice, contentBase64: "JVBERi0=" });
    } else if (operation === "managed_tenancy.rtb.notice_pack.list") {
      await fulfilOperation(route, { records: saved ? [saved] : [], next: null });
    } else if (operation === "managed_tenancy.rtb.notice_pack.record") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toMatchObject({ tenancyId: "tenancy-proof", expectedTenancyRevision: 2, deadlineDraftId: clock.id, notice: pending.notice });
      saved = pending;
      await fulfilOperation(route, saved);
    } else if (operation === "managed_tenancy.rtb.notice_pack.acknowledge") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toMatchObject({ id: pending.id, expectedRevision: 1,
        filing: { filedOn: "2026-12-01", receivedByRtbOn: "2026-12-02", filingReference: "RTB-REF-23",
          acknowledgement: { documentId: acknowledgement.id, documentVersion: 1, documentDigest: acknowledgement.digest, receivedOn: "2026-12-04" } } });
      const acknowledged = { ...pending, revision: 2, filingReference: "RTB-REF-23", filedOn: "2026-12-01", receivedByRtbOn: "2026-12-02",
        acknowledgedOn: "2026-12-04", receiptStatus: "received_within_window" };
      saved = acknowledged;
      await fulfilOperation(route, acknowledged);
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Residential notice deadlines", { exact: true }).click();
  await page.getByText("RTB notice filing packs", { exact: true }).click();
  await page.getByLabel("Saved RTB copy deadline").selectOption(clock.id);
  await page.getByLabel("Served notice PDF").selectOption(notice.id);
  await page.getByLabel("Date the copy was reviewed").fill("2026-12-01");
  await page.getByRole("checkbox", { name: /exact notice received/u }).check();
  await page.getByRole("button", { name: "Save RTB notice pack" }).click();
  await page.getByText("Termination notice · RTB deadline 2026-12-07", { exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download reviewed notice" }).click();
  expect((await download).suggestedFilename()).toBe(notice.filename);
  await page.getByLabel("External submission date").fill("2026-12-01");
  await page.getByLabel("RTB effective receipt date").fill("2026-12-02");
  await page.getByLabel("RTB filing reference").fill("RTB-REF-23");
  await page.getByLabel("RTB acknowledgement PDF").selectOption(acknowledgement.id);
  await page.getByLabel("Acknowledgement received date").fill("2026-12-04");
  await page.getByRole("checkbox", { name: /checked the external submission/u }).check();
  await page.getByRole("button", { name: "Record external RTB acknowledgement" }).click();
  await expect(page.getByText(/received the copy within the recorded window/u)).toBeVisible();
  await expect(page.getByText("RTB-REF-23")).toBeVisible();
});

test("staff confirm tenancy financial closure only after a refreshed zero balance review", async ({ page }) => {
  await page.route("**/api/me", route => route.fulfill({ json: profile }));
  const proof = { occupationEndId: "occupation-proof", occupationEndRevision: 1, lastOccupiedOn: "2026-11-29",
    ledgerRevision: 14, chargeCount: 1, clientScopes: [{ matterId: "client-matter", bankAccountId: "client-bank" }],
    reconciliations: [{ id: "reconciliation-proof", bankAccountId: "client-bank", periodEnd: "2026-12-03" }] };
  let reconciled = false;
  let closed = false;
  await page.route("**/api/crm/operations/*", async route => {
    const operation = new URL(route.request().url()).pathname.split("/").at(-1);
    if (operation === "managed_tenancy.get") {
      await fulfilOperation(route, { id: "tenancy-proof", revision: 2, propertyCaption: "Proof Court",
        propertyCategory: "residential", propertyCountryCode: "IE",
        data: { status: "active", commencementDate: "2026-10-30", agreedRentCents: 150_000,
          rentFrequency: "month", collectionMode: "agency_managed" } });
    } else if (operation === "managed_tenancy.rent_charges.list") {
      await fulfilOperation(route, { records: [], next: null });
    } else if (operation === "managed_tenancy.financial_close.review") {
      await fulfilOperation(route, closed ? { state: "closed", closure: { id: "closure-proof", proof, closedAt: "2026-12-04T20:00:00Z" } }
        : reconciled ? { state: "ready", proof, blockers: [] }
        : { state: "blocked", proof: null, blockers: ["Reconcile remaining tenancy movements."] });
    } else if (operation === "managed_tenancy.financial_close.confirm") {
      const body = route.request().postDataJSON() as { input?: unknown };
      expect(body.input).toMatchObject({ tenancyId: "tenancy-proof", expectedTenancyRevision: 2, expectedProof: proof });
      closed = true;
      await fulfilOperation(route, { id: "closure-proof", proof, closedAt: "2026-12-04T20:00:00Z" });
    } else {
      await fulfilOperation(route, {});
    }
  });
  await page.goto("/account-proof#properties/tenancies/proof-org/tenancy-proof");
  await page.getByText("Financial closure", { exact: true }).click();
  await expect(page.getByText("Reconcile remaining tenancy movements.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm financial closure" })).toHaveCount(0);
  reconciled = true;
  await page.getByRole("button", { name: "Refresh financial review" }).click();
  await expect(page.getByText(/reconciliation-proof/u)).toBeVisible();
  await page.getByRole("checkbox", { name: /final reconciliations and zero balances/u }).check();
  await page.getByRole("button", { name: "Confirm financial closure" }).click();
  await expect(page.getByText("Financial closure recorded on 2026-12-04.")).toBeVisible();
});
