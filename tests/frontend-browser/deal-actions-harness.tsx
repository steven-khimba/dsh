import { createRoot } from "react-dom/client";
import type {
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../apps/frontend/src/adapters/property-client.js";
import { OfferActions, TransactionActions, type DealActionChoices } from "../../apps/frontend/src/features/properties/DealActions.js";
import { BuyerEvidencePanel } from "../../apps/frontend/src/features/properties/BuyerEvidencePanel.js";
import { RentSchedulePreview } from "../../apps/frontend/src/features/properties/RentSchedulePreview.js";
import "../../apps/frontend/src/features/properties/properties.css";

interface Call {
  readonly operation: string;
  readonly input: JsonRecord;
  readonly key: string | undefined;
}

interface Settlement {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
}

const calls: Call[] = [];
const settlements: Settlement[] = [];
let resolveSlowSearch: ((value: readonly { readonly id: string; readonly name: string; readonly detail?: string }[]) => void) | undefined;
let saved = 0;
const buyerEvidence: Array<{ id: string; revision: number; data: JsonRecord }> = [];
const reviewMode = new URLSearchParams(location.search).get("review");
const portalRequestId = "72e9a1a0-b6c1-416e-8b48-10226b160a6f";
const reviewerId = "94f05fb5-cb4a-4f69-ad80-4c7a8df66912";
const taskId = "e186fe1c-72fc-4060-88b6-9d156ce881e8";
const documentId = "ad851a76-8c4a-4e51-98e1-4c88afd0eb38";
let reviewExpiry = reviewMode === "member" ? "2026-12-08T12:00:00.000Z" : null;
if (reviewMode && reviewMode !== "joint") buyerEvidence.push({ id: reviewMode === "portal" ? portalRequestId : "buyer-evidence-1", revision: 2, data: {
  purpose: "financial_readiness", expiresAt: "2026-12-30T12:00:00.000Z", status: "open",
  ...(reviewMode === "portal" ? { portalStatus: "not_invited", buyerPartyKind: "person" } : {}),
  items: [{ item: "proof_of_funds", receivedAt: "2026-12-04T12:00:00.000Z" }],
} });
const updateProof = () => {
  document.documentElement.dataset.dealCalls = JSON.stringify(calls);
  document.documentElement.dataset.dealSaved = String(saved);
};
const client = {
  searchParties(query: string) {
    if (query.toLowerCase().includes("slow")) {
      return new Promise<readonly { readonly id: string; readonly name: string; readonly detail?: string }[]>((resolve) => {
        resolveSlowSearch = resolve;
      });
    }
    return Promise.resolve(query.toLowerCase().includes("buyer")
      ? [{ id: "buyer-solicitor-1", name: "Buyer Legal", detail: "organisation · buyer@example.test" }]
      : [{ id: "seller-solicitor-1", name: "Seller Legal", detail: "organisation · seller@example.test" }]);
  },
  mutate(operation: string, input: JsonRecord, key?: string) {
    calls.push({ operation, input, key });
    updateProof();
    if (operation === "buyer_evidence.request.list") return Promise.resolve({ records: buyerEvidence, next: null,
      ...(reviewMode === "joint" ? { contextBuyerKind: "party_group", memberChoices: [
        { id: "ada", name: "Ada Buyer" }, { id: "ben", name: "Ben Buyer" },
      ] } : {}) });
    if (operation === "buyer_evidence.portal.invite" || operation === "buyer_evidence.portal.revoke") {
      const current = buyerEvidence.find(entry => entry.id === portalRequestId);
      if (!current) return Promise.reject(new Error("Buyer portal proof request is missing."));
      const invited = operation === "buyer_evidence.portal.invite";
      current.data = { ...current.data, portalStatus: invited ? "invited" : "revoked" };
      return Promise.resolve(invited ? { expiresAt: "2026-12-04T12:15:00.000Z" } : { revoked: true });
    }
    if (operation === "buyer_evidence.request.create") {
      const row = { id: "buyer-evidence-1", revision: 1, data: {
        purpose: input["purpose"], expiresAt: input["expiresAt"], status: "open",
        ...(reviewMode === "joint" ? { buyerLabel: input["memberPersonId"] === "ada" ? "Ada Buyer" : "Ben Buyer" } : {}),
        items: [{ item: "proof_of_funds", receivedAt: null }],
      } };
      buyerEvidence.push(row);
      return Promise.resolve(row);
    }
    if (operation === "buyer_evidence.review.list") return Promise.resolve({
      canDecide: reviewMode === "member" && !buyerEvidence[0]?.data["decision"],
      documents: [{
      item: "proof_of_funds", filename: "synthetic-proof.txt", documentId,
      grants: reviewExpiry ? [{ taskId, expiresAt: reviewExpiry, ...(reviewMode === "admin" ? { reviewerId } : {}) }] : [],
    }] });
    if (operation === "buyer_evidence.review.assign") {
      reviewExpiry = typeof input["expiresAt"] === "string" ? input["expiresAt"] : null;
      return Promise.resolve({ taskId });
    }
    if (operation === "buyer_evidence.review.revoke") {
      reviewExpiry = null;
      return Promise.resolve({ revoked: true });
    }
    if (operation === "buyer_evidence.review.decide" && reviewMode === "member") {
      const request = buyerEvidence[0];
      if (!request) throw new Error("Missing synthetic review request.");
      const decided = { ...request, revision: request.revision + 1, data: { ...request.data, decision: {
        outcome: input["outcome"], reviewDueOn: input["reviewDueOn"], madeAt: "2026-12-04T10:00:00.000Z",
      } } };
      buyerEvidence[0] = decided;
      return Promise.resolve(decided);
    }
    if (operation === "document.content" && reviewMode === "member" && input["taskId"] === taskId && input["documentId"] === documentId) {
      return Promise.resolve({ contentBase64: btoa("Synthetic evidence") });
    }
    if (operation === "managed_tenancy.rent_schedule.preview") {
      return Promise.resolve({ periods: [{ start: "2026-01-31", endExclusive: "2026-02-28", rentCents: 120000 }] });
    }
    return new Promise((resolve, reject) => {
      settlements.push({ resolve, reject });
    });
  },
} as unknown as PropertyClient;

const record: WorkRecord = {
  id: "offer-1",
  revision: 3,
  kind: "offer",
  updatedAt: "2026-11-12T12:00:00.000Z",
  data: { state: "accepted", original: { amountCents: 450_000_00 } },
};
const instruction: PropertyInstruction = {
  id: "instruction-1",
  revision: 7,
  serviceType: "sale",
  status: "agreed",
  priceDisplay: "€450,000",
  amountCents: 450_000_00,
  qualifier: null,
  rentFrequency: null,
  saleMethod: "private_treaty",
  branchLabel: null,
  startDate: null,
  websiteEnabled: false,
  data: { clientPartyIds: ["seller-1"] },
};
const choices: DealActionChoices = {
  people: [{ id: "seller-1", label: "Ada Seller", detail: "Seller" }],
  documents: [{ id: "document-1", label: "Signed contract.pdf", detail: "Shared document" }],
};
const transaction: WorkRecord = {
  id: "sale-1",
  revision: 2,
  kind: "sale_transaction",
  updatedAt: "2026-11-12T12:30:00.000Z",
  data: { stage: "closing_scheduled", targetClosingDate: "2026-12-01" },
};

const proof = {
  settleSuccess() { settlements.shift()?.resolve({ id: "transaction-1" }); },
  settleFailure() { settlements.shift()?.reject(new Error("Connection outcome unknown.")); },
  settleSlowSearch() { resolveSlowSearch?.([{ id: "stale-solicitor", name: "Stale Legal" }]); },
};
(window as unknown as { dealActionsProof: typeof proof }).dealActionsProof = proof;
updateProof();

const root = document.querySelector("#root");
if (!(root instanceof HTMLElement)) throw new Error("Deal actions proof root is missing.");
createRoot(root).render(<><OfferActions client={client} record={record} instruction={instruction} choices={choices} onSaved={() => { saved += 1; updateProof(); }} /><TransactionActions client={client} record={transaction} instruction={instruction} choices={choices} onSaved={() => { saved += 1; updateProof(); }} />
  <BuyerEvidencePanel client={client} record={record} administrator={reviewMode !== "member"}
    loadStaff={async () => [{ id: reviewerId, name: "Alex Reviewer", email: "alex@example.test", phone: null, roles: ["member"] }]} />
  <RentSchedulePreview client={client} record={{
    id: "letting-1", kind: "letting_transaction", revision: 4, updatedAt: transaction.updatedAt,
    data: { stage: "commenced", intendedCommencementDate: "2026-01-31" },
  }} />
</>);
