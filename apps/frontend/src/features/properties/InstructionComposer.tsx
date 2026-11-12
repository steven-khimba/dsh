import { useEffect, useState, type SubmitEvent } from "react";
import type {
  CatalogueProperty,
  PropertyClient,
  RelationshipRecord,
} from "../../adapters/property-client.js";
import { draftInstructionData, humanise } from "./model.js";
import {
  errorMessage,
  formText,
  idempotencyKey,
  Status,
  stringValue,
} from "./internal.js";

export function InstructionComposer({
  client,
  property,
  userId,
  onCreated,
}: {
  readonly client: PropertyClient;
  readonly property: CatalogueProperty;
  readonly userId: string;
  readonly onCreated: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [clients, setClients] = useState<readonly RelationshipRecord[]>([]);
  useEffect(() => {
    if (!open) return;
    client
      .listRelationships(property.id)
      .then((page) => {
        const today = new Date().toISOString().slice(0, 10);
        setClients(
          page.records.filter((item) => {
            const role = item.relationship.data["role"];
            const from = item.relationship.data["effectiveFrom"];
            const to = item.relationship.data["effectiveTo"];
            return (
              ["owner", "seller", "landlord"].includes(
                typeof role === "string" ? role : "",
              ) &&
              !(typeof from === "string" && from > today) &&
              !(typeof to === "string" && to < today)
            );
          }),
        );
      })
      .catch((error: unknown) => {
        setFeedback(errorMessage(error));
      });
  }, [client, open, property.id]);
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const serviceType = formText(values, "serviceType");
    const clientPartyIds = values
      .getAll("clientPartyId")
      .filter((value): value is string => typeof value === "string");
    if (!clientPartyIds.length) {
      setFeedback("Enter at least one current client People ID.");
      return;
    }
    const now = new Date().toISOString();
    const data = draftInstructionData({
      propertyId: property.id,
      serviceType,
      saleMethod: formText(values, "saleMethod"),
      clientPartyIds,
      assignedAgentId: userId,
      branchLabel: formText(values, "branchLabel"),
      agencyArrangement: formText(values, "agencyArrangement"),
      createdAt: now,
    });
    try {
      const created = await client.mutate<{ readonly id?: string }>(
        "record.create",
        { kind: "instruction", data },
        idempotencyKey("instruction"),
      );
      if (!created.id)
        throw new Error("The CRM did not return the new instruction.");
      onCreated(created.id);
    } catch (error) {
      setFeedback(errorMessage(error));
    }
  };
  return (
    <div className="instruction-composer">
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        Create instruction
      </button>
      {open ? (
        <form
          onSubmit={(event) => {
            submit(event).catch((error: unknown) => {
              setFeedback(errorMessage(error));
            });
          }}
        >
          <label>
            Service
            <select name="serviceType" required>
              <option value="">Choose service</option>
              <option value="sale">Sale</option>
              <option value="letting">Letting</option>
            </select>
          </label>
          <label>
            Sale method
            <select name="saleMethod">
              <option value="private_treaty">Private treaty</option>
              <option value="auction_external">External auction</option>
              <option value="tender_external">External tender</option>
            </select>
          </label>
          <label>
            Agency arrangement
            <select name="agencyArrangement" required>
              <option value="sole">Sole agency</option>
              <option value="joint">Joint agency</option>
              <option value="multiple">Multiple agency</option>
            </select>
          </label>
          <fieldset className="instruction-clients">
            <legend>Client</legend>
            {clients.length ? (
              clients.map((item) => (
                <label key={item.relationship.id}>
                  <input
                    type="checkbox"
                    name="clientPartyId"
                    value={item.party.id}
                  />
                  <span>
                    {item.party.name} ·{" "}
                    {humanise(stringValue(item.relationship.data, "role"))}
                  </span>
                </label>
              ))
            ) : (
              <p>Add a current owner, seller or landlord relationship first.</p>
            )}
          </fieldset>
          <label>
            Branch
            <input name="branchLabel" maxLength={2000} />
          </label>
          <Status message={feedback} error={Boolean(feedback)} />
          <button type="submit">Create draft instruction</button>
        </form>
      ) : null}
    </div>
  );
}
