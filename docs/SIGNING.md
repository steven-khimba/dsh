# Document signing (SignuDoc)

DSH Office can send a PDF from a private workspace to SignuDoc for
signature. A person asks in chat, for example *"Send Steven the NDA for
signing"*; the assistant finds the document and recipient, and the person
answers a **Send** card before anything leaves the workspace.

SignuDoc is an independent, MIT-licensed e-signature application deployed to
your own account ([signudoc.app](https://signudoc.app/)). It is not
affiliated with DocuSign.

## What the person sees

1. They name the document and recipient, or ask the assistant to find them.
2. The assistant calls `signudoc_send`, which shows a card naming the
   document, every recipient address and the expiry.
3. Only **Send** creates the envelope and emails the signing link. Cancel,
   closing the card or a timeout sends nothing.
4. The chat reports the envelope id, status and the recipients' state. Ask
   *"did Steven sign the NDA?"* and the assistant reads
   `signudoc_envelope` or `signudoc_list`.

Other tools: `signudoc_status` (is signing configured for me?),
`signudoc_remind` (email the current signer) and `signudoc_void` (void with a
reason, also behind a confirmation card).

## What the tool will not do

- It will not invent a recipient address, a field position or an expiry date.
- It will not send without an explicit **Send** answer; the model cannot
  supply that answer.
- It will not retry a send as a new envelope. A retry reuses the tool call's
  idempotency key, so SignuDoc returns the first envelope.
- It will not claim a send succeeded without an envelope id in the result.

## Field placement

SignuDoc refuses to send an envelope where a signer has no signature field.
DSH does not place fields in chat, so for a PDF without prepared fields the
assistant reports that the draft needs a signature field and points to the
envelope in SignuDoc. Place the fields there, then ask the assistant to
send, remind or void.

## Who can send

`signudocAllowedRoles` defaults to owners and administrators. Set it to
include `member` if every colleague may send. The gateway enforces the same
rule, so a stale page or a direct request cannot bypass it.

## Signing in to SignuDoc

Reagent can also be SignuDoc's identity provider, so colleagues who already
have a Reagent session sign in to the SignuDoc web interface without a second
password. SignuDoc supports any OpenID Connect issuer, and Reagent exposes one
at `https://<appOrigin>/oidc` for first-party apps. Signers are unaffected:
they still open emailed signing links and need no account.

Reagent's side is deployment settings plus two Worker secrets:

```json
{
  "oidcClientId": "signudoc",
  "oidcRedirectUris": ["https://signatures.turingandco.com/api/auth/callback/sso"]
}
```

```sh
# An RSA private JWK, for example from:
# node --input-type=module -e "import { generateKeyPair, exportJWK } from 'jose'; const { privateKey } = await generateKeyPair('RS256', { extractable: true }); console.log(JSON.stringify({ ...await exportJWK(privateKey), kid: 'reagent-oidc' }))"
node scripts/run.mjs wrangler secret put OIDC_SIGNING_KEY --env production
node scripts/run.mjs wrangler secret put OIDC_CLIENT_SECRET --env production
```

On the SignuDoc install, set `SSO_ISSUER=https://reagent.khimba.ai/oidc`,
`SSO_CLIENT_ID` and `SSO_CLIENT_SECRET` to the same client, and
`SSO_NAME=Reagent`. Then `PASSWORD_SIGNIN=off` (keep one or two addresses in
`PASSWORD_SIGN_IN_ALLOWED_EMAILS` as a way in if Reagent is unavailable).
With passwords off, the SignuDoc sign-in page offers only **Continue with
Reagent**. Someone without a Reagent session is sent to Reagent's sign-in and
returned to the pending SignuDoc authorization request afterwards.

Leaving `oidcClientId` empty disables `/oidc`; SignuDoc then keeps its own
sign-in. Only one client is supported, and only the redirect addresses listed
here are accepted.

## Configuration

Deployment settings (`deployment.<environment>.json`):

```json
{
  "signudocBaseUrl": "https://sign.example.com",
  "signudocAllowedRoles": ["owner", "admin"]
}
```

The API key is a Worker secret, never a deployment file and never visible to
the workspace container:

```sh
node scripts/run.mjs wrangler secret put SIGNUDOC_API_KEY --env staging
node scripts/run.mjs wrangler secret put SIGNUDOC_API_KEY --env production
```

Create the key in SignuDoc under **Settings → Organization → API keys**. Use
a dedicated administrator account for DSH ("DSH Office") rather than a
person's account, because a key acts as the administrator who made it and
its envelopes appear in that person's documents. Read and write scope is
required. Record the key in the deployment secret store only.

Leaving `signudocBaseUrl` empty keeps signing disabled: the tools report
that signing is not configured and no request reaches SignuDoc. That is also
the rollback. Envelopes already sent stay in SignuDoc and can be managed
there.

Optional limits:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SIGNUDOC_ALLOWED_ROLES` | `owner,admin` | Roles allowed to send |
| `SIGNUDOC_MAX_FILE_BYTES` | 20 MiB (hard maximum) | Largest PDF accepted |

## Boundaries and behaviour

- The workspace container reads the PDF and posts it to its own private
  runtime at `/signudoc/*`; the Worker holds the API key and forwards to
  SignuDoc. The container never sees the key.
- Every create, send, void and reminder is written to the site audit trail
  with the envelope id. Envelope titles, signer names and addresses are not
  written to Worker logs.
- SignuDoc's own limits apply (600 requests per 10 minutes per key, 60
  envelope creates per 10 minutes, 100 sends per hour). DSH adds no separate
  counter; a single confirmed send per request is the intended guard.
- A password-protected PDF is refused; save an unprotected copy first.
- Embedded signing, templates and field authoring are not part of this
  integration. The signed PDF is not yet returned to the workspace; download
  it from SignuDoc.

## Limits worth knowing

SignuDoc seals finished PDFs with a PAdES signature that is self-signed by
default, which lets a reader detect later changes but does not prove who
issued the seal. For documents that may be relied on in a dispute, configure
a certificate-authority certificate and an RFC 3161 timestamp server on the
SignuDoc install. DSH does not evaluate the legal validity of a signature.
