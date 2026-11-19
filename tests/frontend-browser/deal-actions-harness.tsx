import { createRoot } from "react-dom/client";
import type {
  JsonRecord,
  PropertyClient,
  PropertyInstruction,
  WorkRecord,
} from "../../apps/frontend/src/adapters/property-client.js";
import { OfferActions, TransactionActions, type DealActionChoices } from "../../apps/frontend/src/features/properties/DealActions.js";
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
createRoot(root).render(<><OfferActions client={client} record={record} instruction={instruction} choices={choices} onSaved={() => { saved += 1; updateProof(); }} /><TransactionActions client={client} record={transaction} instruction={instruction} choices={choices} onSaved={() => { saved += 1; updateProof(); }} /></>);
