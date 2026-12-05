import { useRef, useState } from "react";
import { registerObject, registerText, type PropertyRegisterClient, type RegisterRecord } from "../../adapters/property-register-client.js";
import { formText, Status } from "./internal.js";
import { useRegisterMutation } from "./register-controls.js";

interface InvitationDraft {
  readonly siteId: string;
  readonly email: string;
  readonly invitationId: string;
  readonly token: string;
}

export function LandlordStatementAccess({ operation, tenancy, document, statement }: {
  readonly operation: PropertyRegisterClient;
  readonly tenancy: RegisterRecord;
  readonly document: ReturnType<typeof registerObject>;
  readonly statement: ReturnType<typeof registerObject>;
}) {
  const invite = useRegisterMutation(operation);
  const revoke = useRegisterMutation(operation);
  const draft = useRef<InvitationDraft | undefined>(undefined);
  const [issued, setIssued] = useState<{ code: string; siteId: string; id: string; expiresAt: string }>();
  const [revoked, setRevoked] = useState(false);
  const documentId = registerText(document["id"]);
  const documentDigest = registerText(document["digest"]);
  const documentVersion = document["revision"] ?? document["version"];
  const landlordPartyId = registerText(statement["landlordPartyId"]);
  const matterId = registerText(statement["matterId"]);

  if (!documentId || !documentDigest || typeof documentVersion !== "number" || !landlordPartyId || !matterId
    || statement["tenancyId"] !== tenancy.id || statement["tenancyRevision"] !== tenancy.revision) return null;

  return <details>
    <summary>Website access for this statement</summary>
    <form onSubmit={event => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      invite.run("landlord_statement.portal.invite", async () => {
        const siteId = formText(input, "site").trim();
        const email = formText(input, "email").trim().toLowerCase();
        const previous = draft.current;
        const identity = previous?.siteId === siteId && previous.email === email ? previous : {
          siteId, email, invitationId: crypto.randomUUID(),
          token: Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join(""),
        };
        draft.current = identity;
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity.token)));
        return { siteId, recipientEmail: email, invitationId: identity.invitationId,
          invitationDigest: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
          scope: { documentId, documentVersion, documentDigest, tenancyId: tenancy.id, tenancyRevision: tenancy.revision, matterId, landlordPartyId },
        };
      }, result => {
        const saved = registerObject(result);
        const identity = draft.current;
        const expiresAt = registerText(saved["expiresAt"]);
        if (!identity || saved["invitationId"] !== identity.invitationId || !expiresAt) throw new Error("The CRM returned an invalid landlord invitation.");
        setIssued({ code: `${identity.invitationId}.${identity.token}`, siteId: identity.siteId, id: identity.invitationId, expiresAt });
        setRevoked(false);
        draft.current = undefined;
      }).catch(() => undefined);
    }}>
      <label>Website ID<input name="site" required maxLength={100} /></label>
      <label>Landlord's verified website email<input name="email" type="email" required maxLength={320} /></label>
      <label><input type="checkbox" required />I verified the current sole landlord and website for this exact released statement.</label>
      <button type="submit" disabled={invite.busy}>Generate invitation code</button>
    </form>
    <Status message={invite.failure ?? ""} error={Boolean(invite.failure)} />
    {issued ? <>
      <label>Invitation code<input readOnly value={issued.code} /></label>
      <p>Give the code to the landlord to enter under Landlord statements on the agency website. Claim by {new Date(issued.expiresAt).toLocaleString("en-IE", { timeZone: "Europe/Dublin" })}.</p>
    </> : null}
    <form onSubmit={event => {
      event.preventDefault();
      const input = new FormData(event.currentTarget);
      revoke.run("landlord_statement.portal.revoke", () => ({
        siteId: formText(input, "site").trim(), invitationId: formText(input, "invitationId").trim(),
      }), () => { setIssued(undefined); setRevoked(true); }).catch(() => undefined);
    }}>
      <label>Website ID for revocation<input key={issued?.siteId} name="site" required maxLength={100} defaultValue={issued?.siteId ?? ""} /></label>
      <label>Invitation ID<input key={issued?.id} name="invitationId" required maxLength={36} defaultValue={issued?.id ?? ""} /></label>
      <button type="submit" className="secondary" disabled={revoke.busy}>Revoke website access</button>
    </form>
    <Status message={revoke.failure ?? (revoked ? "Website access revoked." : "")} error={Boolean(revoke.failure)} />
  </details>;
}
