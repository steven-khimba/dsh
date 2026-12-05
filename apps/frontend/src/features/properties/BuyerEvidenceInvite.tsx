import { useRef, useState } from "react";
import { registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation } from "./register-controls.js";

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function BuyerEvidenceInvite({ operation, refresh, request }: {
  readonly operation: PropertyRegisterClient;
  readonly refresh: () => void;
  readonly request: RegisterRecord;
}) {
  const mutation = useRegisterMutation(operation);
  const [code, setCode] = useState("");
  const pending = useRef<{ siteId: string; email: string; token: string } | null>(null);
  const status = registerText(request.data["portalStatus"]);
  const available = status === "not_invited" && request.data["status"] === "open" && !code;
  const canRevoke = Boolean(code) || status === "invited" || status === "active" || status === "expired";
  return <details>
    <summary>Buyer portal access</summary>
    {code ? <label>One-time invitation code
      <input type="text" readOnly value={code} autoComplete="off" onFocus={event => { event.currentTarget.select(); }} />
      <span>Share this code through the buyer’s verified contact channel. The buyer enters it at /account/evidence within 15 minutes.</span>
    </label> : null}
    {available ? <form onSubmit={event => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      const siteId = formText(input, "site");
      const email = formText(input, "recipient").toLowerCase();
      const previous = pending.current;
      const token = previous?.siteId === siteId && previous.email === email ? previous.token
        : hex(crypto.getRandomValues(new Uint8Array(32)));
      pending.current = { siteId, email, token };
      mutation.run("buyer_evidence.portal.invite", async () => ({
        requestId: request.id, expectedRevision: request.revision, siteId, recipientEmail: email,
        invitationDigest: hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))),
      }), () => {
        pending.current = null;
        setCode(`${request.id}.${token}`);
      }).catch(() => undefined);
    }}>
      <fieldset disabled={mutation.busy}>
        <legend>Invite the buyer</legend>
        <label>Agency website ID<input name="site" required maxLength={100} /></label>
        <label>Buyer email on CRM record<input name="recipient" required type="email" maxLength={320} /></label>
        <button type="submit" className="secondary">Create one-time invitation</button>
      </fieldset>
    </form> : null}
    {canRevoke ? <button type="button" className="secondary" disabled={mutation.busy} onClick={() => {
      mutation.run("buyer_evidence.portal.revoke", () => ({ requestId: request.id }), () => {
        setCode("");
        refresh();
      }).catch(() => undefined);
    }}>Revoke buyer portal access</button> : null}
    {!available && !canRevoke ? <Status message={status === "revoked" ? "Buyer access revoked." : "This request is not open for invitations."} /> : null}
    <Status message={mutation.failure ?? ""} error={Boolean(mutation.failure)} />
  </details>;
}
