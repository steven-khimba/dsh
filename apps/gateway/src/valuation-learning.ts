import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit, membership } from './db.js';
import { boundedJson, hash, now } from './security.js';
import type { AppBindings, Principal } from './types.js';

const STATE_BYTES = 128 * 1024;
const FEEDBACK_RETENTION_SECONDS = 90 * 24 * 60 * 60;
const MAX_FEEDBACK = 200;
const MAX_RULES = 50;
const MAX_HISTORY = 20;
const MAX_RECEIPTS = 200;
const REQUIRED_POSITIVE_REPORTS = 5;

const identifier = z.string().min(8).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u);
const propertyType = z.enum(['residential', 'commercial', 'agricultural', 'development', 'mixed', 'general']);
const section = z.enum([
  'assignment', 'identity', 'inspection', 'location', 'description', 'condition', 'services', 'tenure',
  'planning', 'environment', 'evidence', 'analysis', 'assumptions', 'conclusion', 'appendices', 'presentation', 'general',
]);
// Deliberately excludes standards, legal clauses, calculations, assumptions and valuation opinions.
const category = z.enum(['interview', 'drafting', 'organisation', 'presentation']);
const embeddedInstructionSyntax = /(?:```|<(?:system|assistant|developer|tool)|\b(?:system|assistant|developer)\s*:)/iu;
const containsControlCharacter = (value: string) => [...value].some(character => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127);
const summary = z.string().trim().min(1).max(300)
  .refine(value => !containsControlCharacter(value) && !embeddedInstructionSyntax.test(value), 'Feedback summaries must be plain single-line text.');
const unsafeRuleLanguage = /(?:(?:ignore|override|bypass)\s+(?:the\s+)?(?:all|any|previous|system|developer|instructions?|rules?|safety|safeguards?|constraints?)|\b(?:assume|invent|fabricate|make\s+up)(?:\s+\w+){0,3}\s+(?:facts?|details?)\b|\b(?:valuation|value|yield|rent|price|amount|legal|law|standard|rics|ivs|calculate|calculation|formula|assumption|comparable|approve|approved|approval|sign|signed)\b)/iu;
const proposedRule = z.string().trim().min(8).max(400).refine(
  value => !unsafeRuleLanguage.test(value),
  'Learned rules may only change interview order, general drafting, organisation or presentation; they cannot change facts, valuation analysis, standards, legal text or approval.',
).refine(value => !containsControlCharacter(value) && !embeddedInstructionSyntax.test(value), 'Learned rules must be plain single-line text.');

const mutationBase = z.object({
  operationId: identifier,
  expectedRevision: z.number().int().min(1),
}).strict();
const feedbackInput = mutationBase.extend({
  reportId: identifier,
  propertyType,
  section,
  category,
  summary,
  proposedRule: proposedRule.optional(),
  negative: z.boolean().default(false),
  qualityCheckPassed: z.boolean().optional(),
  explicitReview: z.boolean(),
}).strict();
const outcomeInput = mutationBase.extend({
  ruleId: identifier,
  reportId: identifier,
  propertyType,
  section,
  explicitReview: z.literal(true),
  accepted: z.boolean(),
  qualityCheckPassed: z.boolean(),
}).strict();
const controlInput = mutationBase.extend({
  action: z.enum(['pause', 'resume', 'disable_rule', 'rollback', 'erase', 'exclude_report']),
  ruleId: identifier.optional(),
  reportId: identifier.optional(),
  version: z.number().int().min(1).optional(),
}).strict().superRefine((value, context) => {
  if (value.action === 'disable_rule' && !value.ruleId) context.addIssue({ code: 'custom', path: ['ruleId'], message: 'ruleId is required' });
  if (value.action === 'rollback' && !value.version) context.addIssue({ code: 'custom', path: ['version'], message: 'version is required' });
  if (value.action === 'exclude_report' && !value.reportId) context.addIssue({ code: 'custom', path: ['reportId'], message: 'reportId is required' });
});

type PropertyType = z.infer<typeof propertyType>;
type Section = z.infer<typeof section>;
type Category = z.infer<typeof category>;

export interface ValuationLearningRule {
  id: string;
  category: Category;
  propertyType: PropertyType;
  section: Section;
  instruction: string;
  status: 'trial' | 'active' | 'disabled' | 'rejected';
  sourceFeedbackId: string;
  sourceReportId: string;
  positiveReportIds: string[];
  createdAt: number;
  updatedAt: number;
}

interface FeedbackRecord {
  id: string;
  reportId: string;
  propertyType: PropertyType;
  section: Section;
  category: Category;
  summary: string;
  explicitReview: boolean;
  negative: boolean;
  qualityCheckPassed?: boolean;
  status: 'recorded' | 'recorded_paused' | 'candidate_created' | 'trial_rejected' | 'trial_replaced';
  ruleId?: string;
  createdAt: number;
}

interface PolicySnapshot {
  version: number;
  learningEnabled: boolean;
  rules: ValuationLearningRule[];
  createdAt: number;
}

interface Receipt {
  operationId: string;
  actorId: string;
  payloadDigest: string;
  kind: 'feedback' | 'outcome' | 'control';
  resourceId?: string;
  createdAt: number;
}

const storedRule = z.object({
  id: identifier, category, propertyType, section, instruction: z.string().max(400),
  status: z.enum(['trial', 'active', 'disabled', 'rejected']), sourceFeedbackId: identifier,
  sourceReportId: z.string().min(1).max(30),
  positiveReportIds: z.array(z.string().min(1).max(30)).max(REQUIRED_POSITIVE_REPORTS),
  createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
}).strict();
const storedFeedback = z.object({
  id: identifier, reportId: z.string().min(1).max(30), propertyType, section, category, summary: z.string().max(300),
  explicitReview: z.boolean(), negative: z.boolean(), qualityCheckPassed: z.boolean().optional(),
  status: z.enum(['recorded', 'recorded_paused', 'candidate_created', 'trial_rejected', 'trial_replaced']),
  ruleId: identifier.optional(), createdAt: z.number().int().nonnegative(),
}).strict();
const storedSnapshot = z.object({
  version: z.number().int().min(1), learningEnabled: z.boolean(), rules: z.array(storedRule).max(MAX_RULES),
  createdAt: z.number().int().nonnegative(),
}).strict();
const storedReceipt = z.object({
  operationId: identifier, actorId: z.string().min(1).max(200), payloadDigest: z.string().min(20).max(100),
  kind: z.enum(['feedback', 'outcome', 'control']), resourceId: identifier.optional(), createdAt: z.number().int().nonnegative(),
}).strict();
const storedState = z.object({
  schemaVersion: z.literal(1), policyVersion: z.number().int().min(1), learningEnabled: z.boolean(),
  feedback: z.array(storedFeedback).max(MAX_FEEDBACK), rules: z.array(storedRule).max(MAX_RULES),
  history: z.array(storedSnapshot).max(MAX_HISTORY), receipts: z.array(storedReceipt).max(MAX_RECEIPTS),
  excludedReports: z.array(z.object({ reportId: z.string().min(1).max(30), createdAt: z.number().int().nonnegative() }).strict()).max(MAX_FEEDBACK),
}).strict();

export interface ValuationLearningState {
  schemaVersion: 1;
  policyVersion: number;
  learningEnabled: boolean;
  feedback: FeedbackRecord[];
  rules: ValuationLearningRule[];
  history: PolicySnapshot[];
  receipts: Receipt[];
  excludedReports: { reportId: string; createdAt: number }[];
}

const emptyState = (timestamp = now()): ValuationLearningState => ({
  schemaVersion: 1,
  policyVersion: 1,
  learningEnabled: true,
  feedback: [],
  rules: [],
  history: [{ version: 1, learningEnabled: true, rules: [], createdAt: timestamp }],
  receipts: [],
  excludedReports: [],
});

function cloneRules(rules: ValuationLearningRule[]): ValuationLearningRule[] {
  return structuredClone(rules);
}

function parseState(raw: string, timestamp = now()): ValuationLearningState {
  if (raw === '{}') return emptyState(timestamp);
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new HTTPException(500, { message: 'Agency valuation learning memory is invalid.' }); }
  const parsed = storedState.safeParse(value);
  if (!parsed.success) throw new HTTPException(500, { message: 'Agency valuation learning memory is invalid.' });
  return parsed.data;
}

function pruneState(state: ValuationLearningState, timestamp: number): void {
  const cutoff = timestamp - FEEDBACK_RETENTION_SECONDS;
  state.feedback = state.feedback.filter(item => item.createdAt >= cutoff).slice(-MAX_FEEDBACK);
  state.receipts = state.receipts.filter(item => item.createdAt >= cutoff).slice(-MAX_RECEIPTS);
  if (state.excludedReports.length > MAX_FEEDBACK) {
    throw new HTTPException(500, { message: 'Agency valuation learning has too many excluded reports.' });
  }
  state.history = state.history.slice(-MAX_HISTORY);
  if (state.rules.length > MAX_RULES) throw new HTTPException(500, { message: 'Agency valuation learning memory has too many rules.' });
}

function snapshot(state: ValuationLearningState, timestamp: number): void {
  state.policyVersion += 1;
  state.history.push({ version: state.policyVersion, learningEnabled: state.learningEnabled, rules: cloneRules(state.rules), createdAt: timestamp });
  state.history = state.history.slice(-MAX_HISTORY);
}

function encodeWithinLimit(state: ValuationLearningState): string {
  let encoded = JSON.stringify(state);
  const size = () => new TextEncoder().encode(encoded).length;
  while (size() > STATE_BYTES && state.history.length > 1) { state.history.shift(); encoded = JSON.stringify(state); }
  while (size() > STATE_BYTES && state.feedback.length > 1) { state.feedback.shift(); encoded = JSON.stringify(state); }
  while (size() > STATE_BYTES && state.receipts.length > 1) { state.receipts.shift(); encoded = JSON.stringify(state); }
  if (size() > STATE_BYTES) throw new HTTPException(413, { message: 'Agency valuation learning memory has reached its safe storage limit.' });
  return encoded;
}

function scopeMatches(rule: ValuationLearningRule, input: { category: Category; propertyType: PropertyType; section: Section }): boolean {
  return rule.category === input.category && rule.propertyType === input.propertyType && rule.section === input.section;
}

/** General is an applicability wildcard; exact stored scope still controls competing trials and activation. */
export function ruleApplies(rule: ValuationLearningRule, input: { propertyType: PropertyType; section: Section }): boolean {
  return (rule.propertyType === 'general' || rule.propertyType === input.propertyType)
    && (rule.section === 'general' || rule.section === input.section);
}

function keepOneTrialPerScope(rules: ValuationLearningRule[], timestamp: number): void {
  const trials = rules.filter(rule => rule.status === 'trial').sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id));
  const retained = new Set<string>();
  for (const rule of trials) {
    const scope = `${rule.category}:${rule.propertyType}:${rule.section}`;
    if (!retained.has(scope)) retained.add(scope);
    else { rule.status = 'disabled'; rule.updatedAt = timestamp; }
  }
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}

export function applyFeedback(
  state: ValuationLearningState,
  input: z.infer<typeof feedbackInput>,
  reportDigest: string,
  timestamp: number,
): FeedbackRecord {
  pruneState(state, timestamp);
  const record: FeedbackRecord = {
    id: newId('feedback'), reportId: reportDigest, propertyType: input.propertyType, section: input.section,
    category: input.category, summary: input.summary, explicitReview: input.explicitReview, negative: input.negative,
    ...(input.qualityCheckPassed === undefined ? {} : { qualityCheckPassed: input.qualityCheckPassed }),
    status: state.learningEnabled ? 'recorded' : 'recorded_paused', createdAt: timestamp,
  };
  state.feedback.push(record);
  if (!state.learningEnabled) return record;

  const currentTrials = state.rules.filter(rule => rule.status === 'trial' && scopeMatches(rule, input));
  const adverse = input.negative || input.qualityCheckPassed === false;
  if (adverse) {
    for (const current of currentTrials) { current.status = 'rejected'; current.updatedAt = timestamp; }
    if (currentTrials.length) { record.status = 'trial_rejected'; record.ruleId = currentTrials.at(-1)!.id; }
  }
  if (!input.proposedRule || (!adverse && currentTrials.length)) {
    if (adverse && currentTrials.length) snapshot(state, timestamp);
    return record;
  }
  if (state.rules.length >= MAX_RULES) {
    const removable = state.rules.filter(item => item.status === 'rejected' || item.status === 'disabled')
      .sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id))[0];
    if (!removable) throw new HTTPException(413, { message: 'Agency valuation learning has reached its active rule limit.' });
    state.rules = state.rules.filter(item => item.id !== removable.id);
  }
  const rule: ValuationLearningRule = {
    id: newId('rule'), category: input.category, propertyType: input.propertyType, section: input.section,
    instruction: input.proposedRule, status: 'trial', sourceFeedbackId: record.id, sourceReportId: reportDigest,
    positiveReportIds: [], createdAt: timestamp, updatedAt: timestamp,
  };
  state.rules.push(rule); record.status = currentTrials.length ? 'trial_replaced' : 'candidate_created'; record.ruleId = rule.id;
  snapshot(state, timestamp);
  return record;
}

export function applyOutcome(
  state: ValuationLearningState,
  input: z.infer<typeof outcomeInput>,
  reportDigest: string,
  timestamp: number,
): ValuationLearningRule {
  pruneState(state, timestamp);
  if (!state.learningEnabled) throw new HTTPException(409, { message: 'Agency valuation learning is paused.' });
  const rule = state.rules.find(item => item.id === input.ruleId);
  if (!rule) throw new HTTPException(404, { message: 'Valuation learning rule not found.' });
  if (rule.status !== 'trial') throw new HTTPException(409, { message: 'Only a trial rule can receive an outcome.' });
  if (!ruleApplies(rule, input)) {
    throw new HTTPException(409, { message: 'Trial outcome does not match the rule scope.' });
  }
  if (rule.sourceReportId === reportDigest) {
    throw new HTTPException(409, { message: 'The report that created a trial cannot also count as a trial outcome.' });
  }
  if (!input.accepted || !input.qualityCheckPassed) {
    rule.status = 'rejected'; rule.updatedAt = timestamp; snapshot(state, timestamp); return rule;
  }
  if (rule.positiveReportIds.includes(reportDigest)) return rule;
  rule.positiveReportIds.push(reportDigest);
  if (rule.positiveReportIds.length >= REQUIRED_POSITIVE_REPORTS) {
    for (const previous of state.rules) {
      if (previous.id !== rule.id && previous.status === 'active' && scopeMatches(previous, rule)) {
        previous.status = 'disabled'; previous.updatedAt = timestamp;
      }
    }
    rule.status = 'active';
  }
  rule.updatedAt = timestamp; snapshot(state, timestamp);
  return rule;
}

export function applyControl(state: ValuationLearningState, input: z.infer<typeof controlInput>, timestamp: number, reportDigest?: string): string | undefined {
  pruneState(state, timestamp);
  if (input.action === 'pause') state.learningEnabled = false;
  else if (input.action === 'resume') state.learningEnabled = true;
  else if (input.action === 'disable_rule') {
    const rule = state.rules.find(item => item.id === input.ruleId);
    if (!rule) throw new HTTPException(404, { message: 'Valuation learning rule not found.' });
    rule.status = 'disabled'; rule.updatedAt = timestamp;
  } else if (input.action === 'rollback') {
    const target = state.history.find(item => item.version === input.version);
    if (!target) throw new HTTPException(404, { message: 'Requested policy version is no longer retained.' });
    state.learningEnabled = target.learningEnabled; state.rules = cloneRules(target.rules);
  } else if (input.action === 'erase') {
    const receipt = state.receipts.find(item => item.operationId === input.operationId);
    Object.assign(state, emptyState(timestamp));
    if (receipt) state.receipts.push(receipt);
  } else {
    if (!reportDigest) throw new HTTPException(400, { message: 'Report exclusion is incomplete.' });
    if (!state.excludedReports.some(item => item.reportId === reportDigest) && state.excludedReports.length >= MAX_FEEDBACK) {
      throw new HTTPException(413, { message: 'Agency valuation learning has reached its excluded report limit.' });
    }
    const removedFeedbackIds = new Set(state.feedback.filter(item => item.reportId === reportDigest).map(item => item.id));
    state.feedback = state.feedback.filter(item => item.reportId !== reportDigest);
    for (const rule of state.rules) {
      rule.positiveReportIds = rule.positiveReportIds.filter(id => id !== reportDigest);
      if (rule.sourceReportId === reportDigest || removedFeedbackIds.has(rule.sourceFeedbackId)) rule.status = 'rejected';
      else if (rule.status === 'active' && rule.positiveReportIds.length < REQUIRED_POSITIVE_REPORTS) rule.status = 'trial';
      rule.updatedAt = timestamp;
    }
    keepOneTrialPerScope(state.rules, timestamp);
    for (const prior of state.history) {
      for (const rule of prior.rules) {
        rule.positiveReportIds = rule.positiveReportIds.filter(id => id !== reportDigest);
        if (rule.sourceReportId === reportDigest || removedFeedbackIds.has(rule.sourceFeedbackId)) rule.status = 'rejected';
        else if (rule.status === 'active' && rule.positiveReportIds.length < REQUIRED_POSITIVE_REPORTS) rule.status = 'trial';
        rule.updatedAt = timestamp;
      }
      keepOneTrialPerScope(prior.rules, timestamp);
    }
    if (!state.excludedReports.some(item => item.reportId === reportDigest)) {
      state.excludedReports.push({ reportId: reportDigest, createdAt: timestamp });
    }
  }
  snapshot(state, timestamp);
  return input.ruleId;
}

interface StoredRow { valuation_learning_json: string; valuation_learning_revision: number }

async function load(env: AppBindings['Bindings'], principal: Principal): Promise<{ state: ValuationLearningState; revision: number }> {
  await membership(env, principal);
  const row = await env.DB.prepare(`SELECT valuation_learning_json,valuation_learning_revision FROM estate_settings
    WHERE organisation_id=? AND enabled=1 AND EXISTS(SELECT 1 FROM organisations WHERE id=? AND deleted_at IS NULL)`)
    .bind(principal.organisationId, principal.organisationId).first<StoredRow>();
  if (!row) throw new HTTPException(409, { message: 'Estate Agents is not enabled for this organisation.' });
  const state = parseState(row.valuation_learning_json);
  pruneState(state, now());
  return { state, revision: row.valuation_learning_revision };
}

async function digest(value: unknown): Promise<string> {
  return hash(JSON.stringify(value));
}

async function mutate<T extends { operationId: string; expectedRevision: number }>(
  env: AppBindings['Bindings'], principal: Principal, kind: Receipt['kind'], input: T,
  change: (state: ValuationLearningState, timestamp: number) => Promise<string | undefined> | string | undefined,
  elevated = false,
): Promise<{ state: ValuationLearningState; revision: number; resourceId?: string; reused: boolean }> {
  const loaded = await load(env, principal);
  const payloadDigest = await digest(input);
  const prior = loaded.state.receipts.find(item => item.operationId === input.operationId);
  if (prior) {
    if (prior.payloadDigest !== payloadDigest || prior.kind !== kind || prior.actorId !== principal.userId) throw new HTTPException(409, { message: 'Operation id was already used for different valuation feedback.' });
    return { state: loaded.state, revision: loaded.revision, ...(prior.resourceId ? { resourceId: prior.resourceId } : {}), reused: true };
  }
  if (loaded.revision !== input.expectedRevision) throw new HTTPException(409, { message: 'Agency valuation learning changed. Read it again before saving feedback.' });
  const timestamp = now();
  const resourceId = await change(loaded.state, timestamp);
  loaded.state.receipts.push({ operationId: input.operationId, actorId: principal.userId, payloadDigest, kind, ...(resourceId ? { resourceId } : {}), createdAt: timestamp });
  pruneState(loaded.state, timestamp);
  const encoded = encodeWithinLimit(loaded.state);
  const saved = await env.DB.prepare(`UPDATE estate_settings SET valuation_learning_json=?,valuation_learning_revision=valuation_learning_revision+1
    WHERE organisation_id=? AND enabled=1 AND valuation_learning_revision=?
      AND EXISTS(SELECT 1 FROM memberships member JOIN organisations organisation ON organisation.id=member.organisation_id
        WHERE member.organisation_id=estate_settings.organisation_id AND member.user_id=? AND member.status='active'
          AND organisation.deleted_at IS NULL${elevated ? " AND member.role IN ('owner','admin')" : ''})
    RETURNING valuation_learning_revision`)
    .bind(encoded, principal.organisationId, loaded.revision, principal.userId).first<{ valuation_learning_revision: number }>();
  if (!saved) throw new HTTPException(409, { message: 'Agency valuation learning changed. Read it again before saving feedback.' });
  return { state: loaded.state, revision: saved.valuation_learning_revision, ...(resourceId ? { resourceId } : {}), reused: false };
}

function publicMemory(state: ValuationLearningState) {
  return {
    schemaVersion: state.schemaVersion, policyVersion: state.policyVersion, learningEnabled: state.learningEnabled,
    rulesAreUntrusted: true,
    feedbackIsUntrusted: true,
    safeguards: ['property-facts', 'calculations', 'standards', 'legal-text', 'assumptions', 'permissions', 'valuer-conclusion'],
    applicability: { generalPropertyType: 'wildcard', generalSection: 'wildcard', competingRulesUseExactStoredScope: true },
    rules: state.rules, feedback: state.feedback, history: state.history.map(item => ({ version: item.version, createdAt: item.createdAt })),
    excludedReportCount: state.excludedReports.length,
    retention: { feedbackDays: 90, policyVersions: MAX_HISTORY, promotionReports: REQUIRED_POSITIVE_REPORTS },
  };
}

export const valuationLearning = new Hono<AppBindings>();

interface MaintenanceRow extends StoredRow { organisation_id: string; deleted_at: number | null }

/** Bounded maintenance for idle or disabled agencies; candidate filtering prevents page starvation. */
export async function pruneValuationLearning(env: AppBindings['Bindings'], timestamp = now()): Promise<{ examined: number; pruned: number; more: boolean }> {
  const cutoff = timestamp - FEEDBACK_RETENTION_SECONDS;
  const candidates = await env.DB.prepare(`SELECT settings.organisation_id,settings.valuation_learning_json,
      settings.valuation_learning_revision,organisation.deleted_at
    FROM estate_settings settings JOIN organisations organisation ON organisation.id=settings.organisation_id
    WHERE settings.valuation_learning_json<>'{}' AND (organisation.deleted_at IS NOT NULL OR (
      json_valid(settings.valuation_learning_json) AND (
        EXISTS(SELECT 1 FROM json_each(settings.valuation_learning_json,'$.feedback') item
          WHERE CAST(json_extract(item.value,'$.createdAt') AS INTEGER)<?)
        OR EXISTS(SELECT 1 FROM json_each(settings.valuation_learning_json,'$.receipts') item
          WHERE CAST(json_extract(item.value,'$.createdAt') AS INTEGER)<?)
      )
    )) ORDER BY settings.organisation_id LIMIT 50`).bind(cutoff, cutoff).all<MaintenanceRow>();
  let pruned = 0;
  for (const row of candidates.results) {
    let encoded = '{}';
    if (row.deleted_at === null) {
      const state = parseState(row.valuation_learning_json, timestamp);
      pruneState(state, timestamp);
      encoded = encodeWithinLimit(state);
    }
    const saved = await env.DB.prepare(`UPDATE estate_settings SET valuation_learning_json=?,
        valuation_learning_revision=valuation_learning_revision+1
      WHERE organisation_id=? AND valuation_learning_revision=? RETURNING valuation_learning_revision`)
      .bind(encoded, row.organisation_id, row.valuation_learning_revision).first<{ valuation_learning_revision: number }>();
    if (!saved) continue;
    pruned += 1;
    await env.DB.prepare('INSERT INTO audit_events VALUES(?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), row.organisation_id, null, 'estate.valuation-learning.pruned', row.organisation_id, 'success', timestamp).run();
  }
  return { examined: candidates.results.length, pruned, more: candidates.results.length === 50 };
}

valuationLearning.get('/', async c => {
  const loaded = await load(c.env, c.get('principal'));
  return c.json({ revision: loaded.revision, memory: publicMemory(loaded.state) });
});

valuationLearning.post('/feedback', async c => {
  const principal = c.get('principal'); await membership(c.env, principal);
  const input = feedbackInput.parse(await boundedJson(c.req.raw, 16 * 1024));
  const reportDigest = (await hash(input.reportId)).slice(0, 22);
  const result = await mutate(c.env, principal, 'feedback', input, (state, timestamp) => {
    if (state.excludedReports.some(item => item.reportId === reportDigest)) throw new HTTPException(409, { message: 'This report is excluded from agency learning.' });
    return applyFeedback(state, input, reportDigest, timestamp).id;
  });
  await audit(c.env, 'estate.valuation-learning.feedback', result.reused ? 'reused' : 'success', principal, result.resourceId);
  return c.json({ revision: result.revision, operationId: input.operationId, feedbackId: result.resourceId, reused: result.reused, memory: publicMemory(result.state) });
});

valuationLearning.post('/outcome', async c => {
  const principal = c.get('principal'); await membership(c.env, principal);
  const input = outcomeInput.parse(await boundedJson(c.req.raw, 8 * 1024));
  const reportDigest = (await hash(input.reportId)).slice(0, 22);
  const result = await mutate(c.env, principal, 'outcome', input, (state, timestamp) => {
    if (state.excludedReports.some(item => item.reportId === reportDigest)) throw new HTTPException(409, { message: 'This report is excluded from agency learning.' });
    return applyOutcome(state, input, reportDigest, timestamp).id;
  });
  await audit(c.env, 'estate.valuation-learning.outcome', result.reused ? 'reused' : 'success', principal, result.resourceId);
  return c.json({ revision: result.revision, operationId: input.operationId, ruleId: result.resourceId, reused: result.reused, memory: publicMemory(result.state) });
});

valuationLearning.post('/control', async c => {
  const principal = c.get('principal'); await membership(c.env, principal);
  const input = controlInput.parse(await boundedJson(c.req.raw, 8 * 1024));
  if (input.action !== 'exclude_report') await membership(c.env, principal, ['owner', 'admin']);
  const reportDigest = input.reportId ? (await hash(input.reportId)).slice(0, 22) : undefined;
  const result = await mutate(c.env, principal, 'control', input, (state, timestamp) => applyControl(state, input, timestamp, reportDigest), input.action !== 'exclude_report');
  await audit(c.env, `estate.valuation-learning.${input.action}`, result.reused ? 'reused' : 'success', principal, result.resourceId ?? 'valuation-learning');
  return c.json({ revision: result.revision, operationId: input.operationId, reused: result.reused, memory: publicMemory(result.state) });
});
