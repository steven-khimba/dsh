import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit } from './db.js';
import { loginRateLimited } from './login-rate-limit.js';
import {
  appleConfiguration, type AppleIdentity, validateAppleCode, verifyAppleIdentity,
} from './native-apple.js';
import { issueNativeSession, nativeLoginEnabled, nativeOrganisationEnabled } from './native-sessions.js';
import { boundedJson, hash, now, randomToken, seal, unseal } from './security.js';
import type { AppBindings, Env } from './types.js';

const emailProofPurpose = 'invite:apple:email';
const verifiedEmailPurpose = 'invite:apple:verified';
const appleAttemptPurpose = 'invite:apple:attempt';
const appleExchangePurpose = 'invite:apple:exchange';
const proofLifetime = 10 * 60;
const resendDelay = 60;
const maximumAttempts = 5;
const token43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const verificationCode = z.string().regex(/^\d{8}$/u);
const identityToken = z.string().min(1).max(32 * 1024);
const authorizationCode = z.string().min(1).max(4096);

interface InvitationRecord {
  id: string;
  organisation_id: string;
  email: string;
  role: 'owner' | 'admin' | 'member';
}

interface EmailProof extends InvitationRecord {
  challengeId: string;
  codeHash: string;
  attempts: number;
  lastSentAt: number;
}

interface VerifiedEmail extends InvitationRecord {
  proofHash: string;
}

interface InvitationAppleAttempt extends VerifiedEmail {
  attemptId: string;
  nonce: string;
  clientId: string;
}

type InvitationSender = NonNullable<Env['INVITATION_EMAIL']>;

function sender(env: Env): { binding: InvitationSender; from: string } | null {
  const from = z.email().max(320).safeParse(env.INVITATION_EMAIL_FROM);
  return env.INVITATION_EMAIL && from.success ? { binding: env.INVITATION_EMAIL, from: from.data } : null;
}

const invitationAuthority = `
  AND ((i.role='owner' AND i.created_by='deployment-bootstrap') OR EXISTS (
    SELECT 1 FROM memberships issuer WHERE issuer.organisation_id=i.organisation_id
      AND issuer.user_id=i.created_by AND issuer.status='active'
      AND (issuer.role='owner' OR (issuer.role='admin' AND i.role='member'))
  ))`;

async function invitation(env: Env, inviteHash: string): Promise<InvitationRecord | null> {
  const row = await env.DB.prepare(`SELECT i.id,i.organisation_id,i.email,i.role FROM invitations i
    JOIN organisations o ON o.id=i.organisation_id
    WHERE i.token_hash=? AND i.redeemed_at IS NULL AND i.expires_at>? AND o.deleted_at IS NULL
    ${invitationAuthority}`).bind(inviteHash, now()).first<InvitationRecord>();
  if (!row || !nativeOrganisationEnabled(env, row.organisation_id)) return null;
  const email = z.email().max(320).safeParse(row.email);
  return email.success ? { ...row, email: email.data.toLowerCase() } : null;
}

async function emailBelongsToUser(env: Env, email: string): Promise<boolean> {
  return Boolean(await env.DB.prepare('SELECT id FROM users WHERE lower(email)=lower(?)').bind(email).first());
}

function sameInvitation(left: InvitationRecord, right: InvitationRecord): boolean {
  return left.id === right.id && left.organisation_id === right.organisation_id
    && left.email === right.email && left.role === right.role;
}

function eightDigitCode(): string {
  const range = 100_000_000;
  const ceiling = Math.floor(0x1_0000_0000 / range) * range;
  while (true) {
    const value = crypto.getRandomValues(new Uint32Array(1))[0]!;
    if (value < ceiling) return String(value % range).padStart(8, '0');
  }
}

const codeDigest = (challengeId: string, code: string) => hash(`${challengeId}\0${code}`);

async function deliverCode(delivery: { binding: InvitationSender; from: string }, email: string, code: string) {
  return delivery.binding.send({
    to: email,
    from: delivery.from,
    subject: 'Your Reagent verification code',
    text: `Your Reagent verification code is ${code}. It expires in 10 minutes.`,
    html: `<p>Your Reagent verification code is <strong>${code}</strong>.</p><p>It expires in 10 minutes.</p>`,
  });
}

async function existingEmailProof(env: Env, inviteHash: string): Promise<EmailProof | null> {
  const row = await env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(inviteHash, emailProofPurpose, now()).first<{ payload: string }>();
  return row ? unseal<EmailProof>(row.payload, emailProofPurpose, env.TOKEN_ENCRYPTION_KEYS) : null;
}

function accepted(challengeId: string) {
  return { accepted: true as const, challengeId };
}

const dummyChallenge = (inviteHash: string) => hash(`invite:apple:dummy\0${inviteHash}`);

async function issueAuditedSession(env: Env, userId: string) {
  const credentials = await issueNativeSession(env, userId);
  const selected = await env.DB.prepare(`SELECT organisation_id FROM sessions
    WHERE token_kind='ios' AND user_id=? AND device_id=?`).bind(userId, credentials.deviceId)
    .first<{ organisation_id: string | null }>();
  try {
    await audit(env, 'login', 'success', { userId, organisationId: selected?.organisation_id ?? null });
  } catch (error) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND user_id=? AND device_id=?`)
      .bind(userId, credentials.deviceId).run();
    throw error;
  }
  return credentials;
}

export const nativeAppleInvitation = new Hono<AppBindings>();

nativeAppleInvitation.post('/invitation/start', async c => {
  const delivery = sender(c.env);
  if (!delivery || !appleConfiguration(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple invitation enrolment is unavailable.' });
  }
  const clientKey = c.req.header('cf-connecting-ip');
  if (clientKey && loginRateLimited(`native-apple-invitation:${clientKey}`)) {
    throw new HTTPException(429, { message: 'Too many verification attempts. Try again shortly.' });
  }
  const input = z.object({ invitationToken: token43 }).strict().parse(await boundedJson(c.req.raw, 2048));
  const inviteHash = await hash(input.invitationToken);
  await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at<=?')
    .bind(inviteHash, emailProofPurpose, now()).run();
  const record = await invitation(c.env, inviteHash);
  if (!record) return c.json(accepted(await dummyChallenge(inviteHash)), 202);
  const existing = await existingEmailProof(c.env, inviteHash);
  if (existing) return c.json(accepted(existing.challengeId), 202);

  const challengeId = randomToken();
  const code = eightDigitCode();
  const proof: EmailProof = { ...record, challengeId, codeHash: await codeDigest(challengeId, code), attempts: 0, lastSentAt: now() };
  const payload = await seal(proof, emailProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const saved = await c.env.DB.prepare(`INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at)
    VALUES(?,?,?,?,?) ON CONFLICT(state_hash) DO NOTHING RETURNING state_hash`)
    .bind(inviteHash, emailProofPurpose, inviteHash, payload, now() + proofLifetime).first();
  if (!saved) {
    const concurrent = await existingEmailProof(c.env, inviteHash);
    return c.json(accepted(concurrent?.challengeId ?? await dummyChallenge(inviteHash)), 202);
  }
  try {
    await deliverCode(delivery, record.email, code);
  } catch {
    await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND payload=?')
      .bind(inviteHash, emailProofPurpose, payload).run();
    throw new HTTPException(503, { message: 'Verification email could not be sent. Try again.' });
  }
  return c.json(accepted(challengeId), 202);
});

nativeAppleInvitation.post('/invitation/resend', async c => {
  const delivery = sender(c.env);
  if (!delivery || !appleConfiguration(c.env) || !nativeLoginEnabled(c.env)) {
    throw new HTTPException(503, { message: 'Apple invitation enrolment is unavailable.' });
  }
  const input = z.object({ invitationToken: token43, challengeId: token43 }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const inviteHash = await hash(input.invitationToken);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(inviteHash, emailProofPurpose, now()).first<{ payload: string }>();
  if (!row) return c.json(accepted(input.challengeId), 202);
  const current = await unseal<EmailProof>(row.payload, emailProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (current.challengeId !== input.challengeId || current.lastSentAt > now() - resendDelay) {
    return c.json(accepted(input.challengeId), 202);
  }
  const record = await invitation(c.env, inviteHash);
  if (!record || !sameInvitation(record, current)) return c.json(accepted(input.challengeId), 202);
  const code = eightDigitCode();
  const next: EmailProof = { ...current, codeHash: await codeDigest(current.challengeId, code), attempts: 0, lastSentAt: now() };
  const payload = await seal(next, emailProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const updated = await c.env.DB.prepare(`UPDATE oauth_states SET payload=?,expires_at=?
    WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
    .bind(payload, now() + proofLifetime, inviteHash, emailProofPurpose, row.payload, now()).first();
  if (!updated) return c.json(accepted(input.challengeId), 202);
  try {
    await deliverCode(delivery, record.email, code);
  } catch {
    await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND payload=?')
      .bind(inviteHash, emailProofPurpose, payload).run();
    throw new HTTPException(503, { message: 'Verification email could not be sent. Try again.' });
  }
  return c.json(accepted(input.challengeId), 202);
});

nativeAppleInvitation.post('/invitation/verify', async c => {
  const input = z.object({ invitationToken: token43, challengeId: token43, code: verificationCode }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const inviteHash = await hash(input.invitationToken);
  for (let retry = 0; retry <= maximumAttempts; retry += 1) {
    const row = await c.env.DB.prepare('SELECT payload,expires_at FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
      .bind(inviteHash, emailProofPurpose, now()).first<{ payload: string; expires_at: number }>();
    if (!row) throw new HTTPException(400, { message: 'The verification code could not be verified.' });
    const proof = await unseal<EmailProof>(row.payload, emailProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
    if (proof.challengeId !== input.challengeId || proof.attempts >= maximumAttempts) {
      throw new HTTPException(400, { message: 'The verification code could not be verified.' });
    }
    if (proof.codeHash !== await codeDigest(proof.challengeId, input.code)) {
      const failed = await seal({ ...proof, attempts: proof.attempts + 1 }, emailProofPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
      const updated = await c.env.DB.prepare(`UPDATE oauth_states SET payload=?
        WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
        .bind(failed, inviteHash, emailProofPurpose, row.payload, now()).first();
      if (updated) throw new HTTPException(400, { message: 'The verification code could not be verified.' });
      continue;
    }
    const record = await invitation(c.env, inviteHash);
    if (!record || !sameInvitation(record, proof)) {
      throw new HTTPException(400, { message: 'The verification code could not be verified.' });
    }
    if (await emailBelongsToUser(c.env, record.email)) {
      await c.env.DB.prepare('DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND payload=?')
        .bind(inviteHash, emailProofPurpose, row.payload).run();
      throw new HTTPException(409, { message: 'This invitation address already has an account. Sign in and link Apple in Settings.' });
    }
    const emailProof = randomToken();
    const verified: VerifiedEmail = { ...record, proofHash: await hash(emailProof) };
    const payload = await seal(verified, verifiedEmailPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
    const updated = await c.env.DB.prepare(`UPDATE oauth_states SET purpose=?,payload=?
      WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
      .bind(verifiedEmailPurpose, payload, inviteHash, emailProofPurpose, row.payload, now()).first();
    if (!updated) continue;
    return c.json({ verified: true, emailProof, expiresAt: row.expires_at });
  }
  throw new HTTPException(400, { message: 'The verification code could not be verified.' });
});

nativeAppleInvitation.post('/invitation/apple/start', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Apple invitation enrolment is unavailable.' });
  const input = z.object({ invitationToken: token43, emailProof: token43 }).strict()
    .parse(await boundedJson(c.req.raw, 2048));
  const inviteHash = await hash(input.invitationToken);
  const row = await c.env.DB.prepare('SELECT payload,expires_at FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(inviteHash, verifiedEmailPurpose, now()).first<{ payload: string; expires_at: number }>();
  if (!row) throw new HTTPException(400, { message: 'Email verification expired. Start again.' });
  const verified = await unseal<VerifiedEmail>(row.payload, verifiedEmailPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (verified.proofHash !== await hash(input.emailProof)) throw new HTTPException(403, { message: 'Email verification could not be verified.' });
  const record = await invitation(c.env, inviteHash);
  if (!record || !sameInvitation(record, verified) || await emailBelongsToUser(c.env, record.email)) {
    throw new HTTPException(409, { message: 'This invitation can no longer create an account.' });
  }
  const attemptId = randomToken();
  const attempt: InvitationAppleAttempt = {
    ...verified,
    attemptId,
    nonce: randomToken(),
    clientId: config.clientId,
  };
  const payload = await seal(attempt, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const updated = await c.env.DB.prepare(`UPDATE oauth_states SET purpose=?,payload=?
    WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
    .bind(appleAttemptPurpose, payload, inviteHash, verifiedEmailPurpose, row.payload, now()).first();
  if (!updated) throw new HTTPException(400, { message: 'Email verification expired. Start again.' });
  return c.json({ attemptId, nonce: attempt.nonce, clientId: config.clientId, expiresAt: row.expires_at });
});

nativeAppleInvitation.post('/invitation/apple/complete', async c => {
  const config = appleConfiguration(c.env);
  if (!config || !nativeLoginEnabled(c.env)) throw new HTTPException(503, { message: 'Apple invitation enrolment is unavailable.' });
  const input = z.object({
    invitationToken: token43,
    attemptId: token43,
    identityToken,
    authorizationCode,
  }).strict().parse(await boundedJson(c.req.raw, 48 * 1024));
  const inviteHash = await hash(input.invitationToken);
  const row = await c.env.DB.prepare('SELECT payload FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?')
    .bind(inviteHash, appleAttemptPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The Apple enrolment attempt expired. Start again.' });
  const attempt = await unseal<InvitationAppleAttempt>(row.payload, appleAttemptPurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  if (attempt.attemptId !== input.attemptId || attempt.clientId !== config.clientId) {
    throw new HTTPException(403, { message: 'The Apple enrolment attempt could not be verified.' });
  }
  const record = await invitation(c.env, inviteHash);
  if (!record || !sameInvitation(record, attempt)) {
    throw new HTTPException(409, { message: 'This invitation can no longer create an account.' });
  }
  const initialIdentity = await verifyAppleIdentity(input.identityToken, config.clientId, attempt.nonce);
  if (await emailBelongsToUser(c.env, attempt.email)
    || await c.env.DB.prepare("SELECT user_id FROM login_identities WHERE provider='apple' AND issuer=? AND subject=?")
      .bind(initialIdentity.issuer, initialIdentity.subject).first()) {
    throw new HTTPException(409, { message: 'This account or Apple identity already exists. Sign in and use account linking.' });
  }
  const exchangePayload = await seal(attempt, appleExchangePurpose, c.env.TOKEN_ENCRYPTION_KEYS);
  const claimed = await c.env.DB.prepare(`UPDATE oauth_states SET purpose=?,payload=?
    WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
    .bind(appleExchangePurpose, exchangePayload, inviteHash, appleAttemptPurpose, row.payload, now()).first();
  if (!claimed) throw new HTTPException(400, { message: 'The Apple enrolment attempt expired. Start again.' });

  const exchanged = await validateAppleCode(config, input.authorizationCode);
  let returnedIdentity: AppleIdentity;
  try {
    returnedIdentity = await verifyAppleIdentity(exchanged.idToken, config.clientId, attempt.nonce);
  } catch {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  if (returnedIdentity.issuer !== initialIdentity.issuer || returnedIdentity.subject !== initialIdentity.subject) {
    throw new HTTPException(502, { message: 'Apple sign-in returned a different identity. Start again.' });
  }
  const credential = await seal({ refreshToken: exchanged.refreshToken, updatedAt: now() },
    `apple-credential:${initialIdentity.issuer}:${initialIdentity.subject}`, c.env.TOKEN_ENCRYPTION_KEYS);
  const userId = `u_${crypto.randomUUID().replaceAll('-', '')}`;
  const time = now();
  const redemptionId = randomToken();
  const validInvite = `SELECT i.id FROM invitations i JOIN organisations o ON o.id=i.organisation_id
    WHERE i.id=? AND i.token_hash=? AND lower(i.email)=lower(?) AND i.redeemed_at IS NULL
      AND i.expires_at>? AND o.deleted_at IS NULL ${invitationAuthority}`;
  try {
    const results = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO users(id,email,name,created_at)
        SELECT ?,?,?,? WHERE EXISTS(${validInvite})
        AND NOT EXISTS(SELECT 1 FROM users WHERE lower(email)=lower(?)) AND EXISTS(
          SELECT 1 FROM oauth_states WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>?
        ) RETURNING id`)
        .bind(userId, attempt.email, attempt.email, time,
          attempt.id, inviteHash, attempt.email, time,
          attempt.email,
          inviteHash, appleExchangePurpose, exchangePayload, time),
      c.env.DB.prepare(`INSERT INTO login_identities(
          provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
        SELECT 'apple',?,?,?,?,? FROM users WHERE id=? AND lower(email)=lower(?) RETURNING user_id`)
        .bind(initialIdentity.issuer, initialIdentity.subject, userId, time, credential, userId, attempt.email),
      c.env.DB.prepare(`UPDATE invitations SET redeemed_at=?,redemption_id=?
        WHERE id IN (${validInvite}) RETURNING id`)
        .bind(time, redemptionId, attempt.id, inviteHash, attempt.email, time),
      c.env.DB.prepare(`INSERT INTO memberships(organisation_id,user_id,role,status)
        SELECT organisation_id,?,role,'active' FROM invitations WHERE id=? AND redemption_id=? RETURNING user_id`)
        .bind(userId, attempt.id, redemptionId),
      c.env.DB.prepare(`INSERT INTO workspaces(id,organisation_id,user_id,created_at)
        SELECT ?,organisation_id,?,? FROM invitations WHERE id=? AND redemption_id=? RETURNING id`)
        .bind(crypto.randomUUID().replaceAll('-', ''), userId, time, attempt.id, redemptionId),
      c.env.DB.prepare(`DELETE FROM oauth_states
        WHERE state_hash=? AND purpose=? AND payload=? AND expires_at>? RETURNING state_hash`)
        .bind(inviteHash, appleExchangePurpose, exchangePayload, time),
    ]);
    if (results.some(result => !result.results.length)) {
      throw new HTTPException(409, { message: 'This invitation can no longer create an account.' });
    }
  } catch (error) {
    const conflict = await emailBelongsToUser(c.env, attempt.email)
      || Boolean(await c.env.DB.prepare("SELECT user_id FROM login_identities WHERE provider='apple' AND issuer=? AND subject=?")
        .bind(initialIdentity.issuer, initialIdentity.subject).first());
    if (conflict) throw new HTTPException(409, { message: 'This account or Apple identity already exists. Sign in and use account linking.' });
    throw error;
  }
  try {
    await audit(c.env, 'invitation_redeem', 'success', { userId, organisationId: attempt.organisation_id }, attempt.id);
  } catch (error) {
    console.error(JSON.stringify({ event: 'completed_mutation_audit_failed', action: 'invitation_redeem',
      category: error instanceof Error ? error.name : 'Unknown' }));
  }
  return c.json(await issueAuditedSession(c.env, userId));
});
