import type { OfficeClient } from './office-client.js';
import { removeVoiceRecording, saveVoiceRecording, type VoiceRecordingDraft } from './voice-storage.js';

export type AssetKind = 'photo' | 'floor_plan' | 'ber' | 'particulars' | 'other';
export type BrandAssetKind = 'brand' | 'font' | 'logo' | 'guideline' | 'example' | 'other';
export type JobStatus = 'queued' | 'retry' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface MarketingAsset {
  readonly id: string;
  readonly kind: string;
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly downloadUrl?: string;
  readonly previewUrl?: string;
}

export interface FactSuggestion {
  readonly field: string;
  readonly value: unknown;
  readonly status?: string;
  readonly confidence?: number;
  readonly sourceAssetId?: string;
  readonly sourceText?: string;
  readonly page?: number;
  readonly conflict?: boolean;
  readonly voiceSource?: { readonly sourceAssetId: string; readonly start: number; readonly end: number };
}

export interface FactConflict {
  readonly field?: string;
  readonly message: string;
  readonly sourceAssetIds: readonly string[];
}

export interface MarketingProperty {
  readonly id: string;
  readonly address: string;
  readonly marketingType: 'sale' | 'letting';
  readonly category?: string | null;
  readonly isAuction?: boolean;
  readonly price?: number | null;
  readonly priceQualifier?: string | null;
  readonly bedrooms?: number | null;
  readonly bathrooms?: number | null;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly coverPhotoUrl?: string;
  readonly status: string;
  readonly factsStatus: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly factSuggestions: readonly FactSuggestion[];
  readonly factConflicts: readonly FactConflict[];
  readonly revision: number;
  readonly workflow?: {
    readonly requiredFactKeys?: readonly string[];
    readonly step?: string;
    readonly stage?: 'details' | 'assets' | 'campaign';
    readonly action?: string;
    readonly priority?: number | null;
    readonly blockers?: readonly string[];
    readonly state?: string;
  };
}

export type GuidedPropertyCategory = 'residential' | 'new_homes' | 'commercial' | 'farm' | 'stud_farm' | 'development_land';
export type GuidedPropertyListType = 'sale' | 'letting' | 'auction';
export type GuidedPropertyWorkflowFilter = 'attention' | 'preparation' | 'review' | 'approved';
export interface GuidedPropertyListInput {
  readonly query?: string;
  readonly type?: GuidedPropertyListType;
  readonly category?: GuidedPropertyCategory;
  readonly workflow?: GuidedPropertyWorkflowFilter;
  readonly after?: string;
  readonly limit?: number;
}
export interface GuidedPropertyPage {
  readonly properties: readonly MarketingProperty[];
  readonly next: string | null;
}

export interface EstateJob {
  readonly id: string;
  readonly type?: string;
  readonly targetId?: string;
  readonly status: JobStatus;
  readonly attempts?: number;
  readonly error?: string | null;
  readonly result?: unknown;
  readonly retryOf?: string;
  readonly progress?: { readonly stage: VideoJobStage; readonly duration: number | null };
}

export interface CampaignContent {
  readonly headline: string;
  readonly description: string;
  readonly features: readonly string[];
  readonly socialCaptions: readonly string[];
  readonly approvalEmail: string;
}

export interface CampaignFile extends MarketingAsset {
  readonly kind: string;
}

export interface EstateCampaign {
  readonly id: string;
  readonly propertyId: string;
  readonly brandVersionId: string;
  readonly version: number;
  readonly revision: number;
  readonly propertyRevision: number;
  readonly status: string;
  readonly family: CampaignFamily;
  readonly content: CampaignContent;
  readonly video?: SocialVideoContent;
  readonly issues: readonly { readonly message: string; readonly blocking: boolean }[];
  readonly photoOrder: readonly string[];
  readonly crops: Readonly<Record<string, 'centre' | 'top' | 'bottom' | 'left' | 'right'>>;
  readonly assetIds: readonly string[];
  readonly stale: boolean;
  readonly approvalEligible: boolean;
  readonly files: readonly CampaignFile[];
  readonly createdAt?: number;
  readonly approvedAt?: number | null;
  readonly approvedBy?: string | null;
}

export interface PropertyMarketingDetail {
  readonly property: MarketingProperty;
  readonly assets: readonly MarketingAsset[];
  readonly campaigns: readonly EstateCampaign[];
  readonly campaignPage: { readonly hasMore: boolean; readonly nextCursor: number | null };
  readonly jobs: readonly EstateJob[];
  readonly history: readonly { readonly action: string; readonly targetId?: string; readonly createdAt: number; readonly actorUserId?: string }[];
}

export interface BrandVersion {
  readonly id: string;
  readonly version: number;
  readonly revision: number;
  readonly status: string;
  readonly sourceAssetIds: readonly string[];
  readonly humanSpecification: string;
  readonly specification: Readonly<Record<string, unknown>> | null;
  readonly observations: readonly unknown[];
  readonly conflicts: readonly unknown[];
  readonly missingAssets: readonly unknown[];
  readonly previews: readonly MarketingAsset[];
  readonly createdAt?: number;
}

export interface BrandDetail {
  readonly versions: readonly BrandVersion[];
  readonly assets: readonly MarketingAsset[];
  readonly jobs: readonly EstateJob[];
  readonly activeBrandId: string | null;
}

export interface VoiceDraft {
  readonly id: string;
  readonly propertyId: string | null;
  readonly filename: string;
  readonly contentType: string;
  readonly updatedAt: number;
  readonly expectedChunks: number | null;
  readonly chunks: readonly { readonly index: number; readonly bytes: number; readonly digest: string }[];
}

export interface TranscriptSegment { readonly id: string; readonly start: number; readonly end: number; readonly text: string }
export interface VoiceTranscript {
  readonly id: string;
  readonly revision: number;
  readonly sourceAssetId: string;
  readonly documentAssetId: string;
  readonly segments?: readonly TranscriptSegment[];
}
export interface VoiceNote {
  readonly asset: MarketingAsset & { readonly audioUrl?: string };
  readonly job: EstateJob | null;
  readonly transcript: VoiceTranscript | null;
}

export interface CampaignPatch {
  readonly content?: CampaignContent;
  readonly photoOrder?: readonly string[];
  readonly crops?: Readonly<Record<string, 'centre' | 'top' | 'bottom' | 'left' | 'right'>>;
  readonly assetIds?: readonly string[];
  readonly useActiveBrand?: boolean;
}

export type SocialVideoDuration = 30 | 60;
export interface SocialVideoMusicOption { readonly id: string; readonly name: string; readonly mood: string; readonly durationSeconds: number }
export interface SocialVideoVoiceOption { readonly id: string; readonly name: string; readonly accent: string }
export interface SocialVideoOptions {
  readonly enabled: boolean;
  readonly durations?: readonly SocialVideoDuration[];
  readonly defaultDurations?: readonly SocialVideoDuration[];
  readonly music?: readonly SocialVideoMusicOption[];
  readonly voices?: readonly SocialVideoVoiceOption[];
  readonly narrationConfigured?: boolean;
  readonly limits?: { readonly dailyGenerations: number };
}
export type SocialVideoFraming = 'fill' | 'fit';
export interface SocialVideoScene { readonly assetId: string; readonly framing: SocialVideoFraming; readonly focus: { readonly x: number; readonly y: number }; readonly caption: { readonly lines: readonly string[] } }
export interface SocialVideoSentence { readonly text: string; readonly factKeys: readonly string[] }
export interface SocialVideoPlan { readonly scenes: readonly SocialVideoScene[]; readonly script: readonly SocialVideoSentence[] }
export interface SocialVideoContent {
  readonly kind: 'social_video'; readonly schemaVersion: number; readonly templateVersion: number;
  readonly durations: readonly SocialVideoDuration[];
  readonly music: { readonly id: string; readonly catalogueVersion: number };
  readonly narration: { readonly enabled: boolean; readonly voiceId: string | null };
  readonly videos: Readonly<Record<'30' | '60', SocialVideoPlan | undefined>>;
  readonly previousCampaignId: string | null;
}
export interface SocialVideoCreateInput {
  readonly durations: readonly SocialVideoDuration[];
  readonly assetIds?: readonly string[];
  readonly musicId: string;
  readonly narration: { readonly enabled: boolean; readonly voiceId?: string };
}
export interface SocialVideoEdit {
  readonly musicId?: string;
  readonly narration?: { readonly enabled: boolean; readonly voiceId?: string };
  readonly videos?: Readonly<Record<'30' | '60', SocialVideoPlan | undefined>>;
}
export type CampaignFamily = 'marketing_pack' | 'social_video' | 'unsupported';
export type VideoJobStage = 'queued' | 'preparing' | 'planning' | 'narration' | 'rendering' | 'uploading' | 'validating' | 'ready';

export interface CreateMarketingPropertyInput {
  readonly address: string;
  readonly category: string | null;
  readonly marketingType: 'sale' | 'letting';
  readonly isAuction: boolean;
}

export interface MarketingClient {
  status(signal?: AbortSignal): Promise<{ readonly activeBrandId: string | null; readonly photoOptimisationConfigured: boolean }>;
  enable(signal?: AbortSignal): Promise<void>;
  listProperties(input?: GuidedPropertyListInput, signal?: AbortSignal): Promise<GuidedPropertyPage>;
  createProperty(input: CreateMarketingPropertyInput, operationId: string, signal?: AbortSignal): Promise<MarketingProperty>;
  draftMaterials(signal?: AbortSignal): Promise<readonly MarketingAsset[]>;
  uploadDraftMaterial(file: File, kind: AssetKind, operationId: string, signal?: AbortSignal): Promise<MarketingAsset>;
  deleteDraftMaterial(assetId: string, signal?: AbortSignal): Promise<void>;
  attachDraftMaterials(propertyId: string, assetIds: readonly string[], signal?: AbortSignal): Promise<readonly MarketingAsset[]>;
  property(id: string, beforeVersion?: number, signal?: AbortSignal, options?: { readonly campaignFamily?: 'marketing_pack' | 'social_video' }): Promise<PropertyMarketingDetail>;
  uploadPropertyAsset(propertyId: string, file: File, kind: AssetKind, operationId: string, signal?: AbortSignal): Promise<MarketingAsset>;
  deletePropertyAsset(propertyId: string, assetId: string, signal?: AbortSignal): Promise<void>;
  extract(propertyId: string, revision: number, assetIds: readonly string[], operationId: string, signal?: AbortSignal): Promise<EstateJob>;
  confirmFacts(propertyId: string, revision: number, facts: Readonly<Record<string, unknown>>, operationId: string, signal?: AbortSignal): Promise<MarketingProperty>;
  createCampaign(propertyId: string, revision: number, assetIds: readonly string[], operationId: string, signal?: AbortSignal): Promise<{ readonly campaign: EstateCampaign; readonly job: EstateJob }>;
  socialVideoOptions(signal?: AbortSignal): Promise<SocialVideoOptions>;
  musicSampleUrl(trackId: string): string | undefined;
  createSocialVideo(propertyId: string, revision: number, input: SocialVideoCreateInput, operationId: string, signal?: AbortSignal): Promise<{ readonly campaign: EstateCampaign; readonly job: EstateJob }>;
  updateSocialVideo(campaignId: string, revision: number, edit: SocialVideoEdit, operationId: string, signal?: AbortSignal): Promise<{ readonly campaign: EstateCampaign; readonly job: EstateJob }>;
  updateCampaign(campaignId: string, revision: number, patch: CampaignPatch, operationId: string, signal?: AbortSignal): Promise<{ readonly campaign: EstateCampaign; readonly job: EstateJob }>;
  approveCampaign(campaignId: string, revision: number, signal?: AbortSignal): Promise<EstateCampaign>;
  job(id: string, signal?: AbortSignal): Promise<EstateJob>;
  retryJob(id: string, signal?: AbortSignal): Promise<EstateJob>;
  brand(signal?: AbortSignal): Promise<BrandDetail>;
  uploadBrandAsset(file: File, kind: BrandAssetKind, signal?: AbortSignal): Promise<MarketingAsset>;
  analyseBrand(assetIds: readonly string[], operationId: string, signal?: AbortSignal): Promise<{ readonly version: BrandVersion; readonly job: EstateJob }>;
  reviseBrand(version: BrandVersion, humanSpecification: string, specification: Readonly<Record<string, unknown>>, operationId: string, signal?: AbortSignal): Promise<{ readonly version: BrandVersion; readonly job: EstateJob }>;
  activateBrand(id: string, revision: number, signal?: AbortSignal): Promise<string>;
  voiceDrafts(propertyId?: string, signal?: AbortSignal): Promise<readonly VoiceDraft[]>;
  stageVoiceDraft(propertyId: string | undefined, file: File, draftId: string, recoveryScope?: string, signal?: AbortSignal): Promise<VoiceDraft>;
  bindVoiceDraft(draftId: string, propertyId: string, signal?: AbortSignal): Promise<VoiceDraft>;
  discardVoiceDraft(id: string, signal?: AbortSignal): Promise<void>;
  attachVoiceDraft(propertyId: string, draft: VoiceDraft, operationId: string, signal?: AbortSignal): Promise<VoiceNote>;
  voiceNotes(propertyId: string, signal?: AbortSignal): Promise<readonly VoiceNote[]>;
  voiceNote(propertyId: string, assetId: string, signal?: AbortSignal): Promise<VoiceNote>;
  correctTranscript(propertyId: string, assetId: string, revision: number, segments: readonly TranscriptSegment[], signal?: AbortSignal): Promise<VoiceTranscript>;
  extractTranscript(propertyId: string, assetId: string, revision: number, transcriptRevision: number, operationId: string, signal?: AbortSignal): Promise<EstateJob>;
}

export class MarketingClientError extends Error {
  constructor(message: string) { super(message); this.name = 'MarketingClientError'; }
}

const object = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new MarketingClientError('The marketing service returned an invalid response.');
  return value as Record<string, unknown>;
};
const text = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
const number = (value: unknown, fallback = 0): number => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const boolean = (value: unknown): boolean => value === true;
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const optionalText = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

function job(value: unknown): EstateJob {
  const row = object(value);
  const status = text(row['status']);
  if (!row['id'] || !['queued', 'retry', 'running', 'succeeded', 'failed', 'cancelled'].includes(status)) throw new MarketingClientError('The marketing job response was invalid.');
  return {
    id: text(row['id']), status: status as JobStatus,
    ...(optionalText(row['type']) ? { type: text(row['type']) } : {}),
    ...(optionalText(row['targetId']) ? { targetId: text(row['targetId']) } : {}),
    ...(typeof row['attempts'] === 'number' ? { attempts: row['attempts'] } : {}),
    ...(row['error'] === null || typeof row['error'] === 'string' ? { error: row['error'] } : {}),
    ...(row['result'] !== undefined ? { result: row['result'] } : {}),
    ...(optionalText(row['retryOf']) ? { retryOf: text(row['retryOf']) } : {}),
    ...((() => {
      const progress = typeof row['progress'] === 'object' && row['progress'] !== null ? object(row['progress']) : undefined;
      const stage = progress ? text(progress['stage']) : '';
      return progress && ['queued', 'preparing', 'planning', 'narration', 'rendering', 'uploading', 'validating', 'ready'].includes(stage)
        ? { progress: { stage: stage as VideoJobStage, duration: progress['duration'] === 30 || progress['duration'] === 60 ? progress['duration'] : null } }
        : {};
    })()),
  };
}

function asset(value: unknown): MarketingAsset {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['filename'] !== 'string') throw new MarketingClientError('The marketing asset response was invalid.');
  const downloadUrl = safeMarketingUrl(row['downloadUrl']), previewUrl = safeMarketingUrl(row['previewUrl']);
  return {
    id: row['id'], kind: text(row['kind'], 'other'), filename: row['filename'], contentType: text(row['contentType']), bytes: number(row['bytes']),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(previewUrl ? { previewUrl } : {}),
  };
}

function suggestion(value: unknown): FactSuggestion {
  const row = object(value);
  const voice = typeof row['voiceSource'] === 'object' && row['voiceSource'] !== null ? object(row['voiceSource']) : undefined;
  return {
    field: text(row['field']), value: row['value'],
    ...(optionalText(row['status']) ? { status: text(row['status']) } : {}),
    ...(typeof row['confidence'] === 'number' ? { confidence: row['confidence'] } : {}),
    ...(optionalText(row['sourceAssetId']) ? { sourceAssetId: text(row['sourceAssetId']) } : {}),
    ...(optionalText(row['sourceText']) ? { sourceText: text(row['sourceText']) } : {}),
    ...(typeof row['page'] === 'number' ? { page: row['page'] } : {}),
    ...(typeof row['conflict'] === 'boolean' ? { conflict: row['conflict'] } : {}),
    ...(voice && typeof voice['sourceAssetId'] === 'string' && typeof voice['start'] === 'number' && typeof voice['end'] === 'number'
      ? { voiceSource: { sourceAssetId: voice['sourceAssetId'], start: voice['start'], end: voice['end'] } } : {}),
  };
}

function property(value: unknown): MarketingProperty {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['address'] !== 'string' || typeof row['revision'] !== 'number') throw new MarketingClientError('The property marketing response was invalid.');
  const conflicts = list(row['factConflicts']).map(value => {
    const item = object(value);
    return { ...(optionalText(item['field']) ? { field: text(item['field']) } : {}), message: text(item['message'], 'Review the source evidence.'), sourceAssetIds: list(item['sourceAssetIds']).filter((id): id is string => typeof id === 'string') };
  });
  const workflow = typeof row['workflow'] === 'object' && row['workflow'] !== null ? object(row['workflow']) : undefined;
  const coverPhotoUrl = safeMarketingUrl(row['coverPhotoUrl']);
  return {
    id: row['id'], address: row['address'], marketingType: row['marketingType'] === 'letting' ? 'letting' : 'sale', status: text(row['status']),
    factsStatus: text(row['factsStatus']), facts: typeof row['facts'] === 'object' && row['facts'] !== null && !Array.isArray(row['facts']) ? row['facts'] as Record<string, unknown> : {},
    factSuggestions: list(row['factSuggestions']).map(suggestion), factConflicts: conflicts, revision: row['revision'],
    ...(typeof row['category'] === 'string' || row['category'] === null ? { category: row['category'] } : {}),
    ...(typeof row['isAuction'] === 'boolean' ? { isAuction: row['isAuction'] } : {}),
    ...(typeof row['price'] === 'number' || row['price'] === null ? { price: row['price'] } : {}),
    ...(typeof row['priceQualifier'] === 'string' || row['priceQualifier'] === null ? { priceQualifier: row['priceQualifier'] } : {}),
    ...(typeof row['bedrooms'] === 'number' || row['bedrooms'] === null ? { bedrooms: row['bedrooms'] } : {}),
    ...(typeof row['bathrooms'] === 'number' || row['bathrooms'] === null ? { bathrooms: row['bathrooms'] } : {}),
    ...(typeof row['createdAt'] === 'number' ? { createdAt: row['createdAt'] } : {}),
    ...(typeof row['updatedAt'] === 'number' ? { updatedAt: row['updatedAt'] } : {}),
    ...(coverPhotoUrl ? { coverPhotoUrl } : {}),
    ...(workflow ? { workflow: {
      requiredFactKeys: list(workflow['requiredFactKeys']).filter((id): id is string => typeof id === 'string'),
      ...(optionalText(workflow['step']) ? { step: text(workflow['step']) } : {}),
      ...(workflow['stage'] === 'details' || workflow['stage'] === 'assets' || workflow['stage'] === 'campaign' ? { stage: workflow['stage'] } : {}),
      ...(optionalText(workflow['action']) ? { action: text(workflow['action']) } : {}),
      ...(typeof workflow['priority'] === 'number' || workflow['priority'] === null ? { priority: workflow['priority'] } : {}),
      blockers: list(workflow['blockers']).filter((item): item is string => typeof item === 'string'),
      ...(optionalText(workflow['state']) ? { state: text(workflow['state']) } : {}),
    } } : {}),
  };
}

function content(value: unknown): CampaignContent {
  const row = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return { headline: text(row['headline']), description: text(row['description']), features: list(row['features']).filter((item): item is string => typeof item === 'string'), socialCaptions: list(row['socialCaptions']).filter((item): item is string => typeof item === 'string'), approvalEmail: text(row['approvalEmail']) };
}

function videoContent(value: unknown): SocialVideoContent | undefined {
  const row = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!row || row['kind'] !== 'social_video') return undefined;
  const videos: Record<'30' | '60', SocialVideoPlan | undefined> = { '30': undefined, '60': undefined };
  const rawVideos = typeof row['videos'] === 'object' && row['videos'] !== null && !Array.isArray(row['videos']) ? row['videos'] as Record<string, unknown> : {};
  for (const key of ['30', '60'] as const) {
    const plan = typeof rawVideos[key] === 'object' && rawVideos[key] !== null ? object(rawVideos[key]) : undefined;
    if (!plan) continue;
    videos[key] = {
      scenes: list(plan['scenes']).map(value => {
        const scene = object(value), focus = object(scene['focus']), caption = object(scene['caption']);
        const framing = scene['framing'] === 'fit' ? 'fit' : 'fill';
        return { assetId: text(scene['assetId']), framing, focus: { x: number(focus['x'], 0.5), y: number(focus['y'], 0.5) }, caption: { lines: list(caption['lines']).filter((line): line is string => typeof line === 'string') } };
      }),
      script: list(plan['script']).map(value => {
        const sentence = object(value);
        return { text: text(sentence['text']), factKeys: list(sentence['factKeys']).filter((key): key is string => typeof key === 'string') };
      }),
    };
  }
  const narration = object(row['narration']), music = object(row['music']);
  const durations = list(row['durations']).filter((duration): duration is SocialVideoDuration => duration === 30 || duration === 60);
  return {
    kind: 'social_video', schemaVersion: number(row['schemaVersion'], 1), templateVersion: number(row['templateVersion'], 1),
    durations, music: { id: text(music['id']), catalogueVersion: number(music['catalogueVersion']) },
    narration: { enabled: boolean(narration['enabled']), voiceId: narration['voiceId'] === null || narration['voiceId'] === undefined ? null : text(narration['voiceId']) },
    videos, previousCampaignId: row['previousCampaignId'] === null || row['previousCampaignId'] === undefined ? null : text(row['previousCampaignId']),
  };
}

function campaign(value: unknown): EstateCampaign {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['revision'] !== 'number') throw new MarketingClientError('The campaign response was invalid.');
  const family: CampaignFamily = row['family'] === 'social_video' ? 'social_video' : row['family'] === 'unsupported' ? 'unsupported' : 'marketing_pack';
  const video = family === 'social_video' ? videoContent(row['content']) : undefined;
  const cropValues = typeof row['crops'] === 'object' && row['crops'] !== null && !Array.isArray(row['crops']) ? row['crops'] as Record<string, unknown> : {};
  const crops: Record<string, 'centre' | 'top' | 'bottom' | 'left' | 'right'> = {};
  for (const [id, value] of Object.entries(cropValues)) if (value === 'centre' || value === 'top' || value === 'bottom' || value === 'left' || value === 'right') crops[id] = value;
  return {
    id: row['id'], propertyId: text(row['propertyId']), brandVersionId: text(row['brandVersionId']), version: number(row['version']), revision: row['revision'], propertyRevision: number(row['propertyRevision']), status: text(row['status']), family, content: content(row['content']), ...(video ? { video } : {}),
    issues: list(row['issues']).map(value => { const issue = typeof value === 'object' && value !== null ? object(value) : {}; return { message: text(issue['message'], String(value)), blocking: boolean(issue['blocking']) }; }),
    photoOrder: list(row['photoOrder']).filter((id): id is string => typeof id === 'string'), crops, assetIds: list(row['assetIds']).filter((id): id is string => typeof id === 'string'), stale: boolean(row['stale']), approvalEligible: boolean(row['approvalEligible']), files: list(row['files']).map(asset),
    ...(typeof row['createdAt'] === 'number' ? { createdAt: row['createdAt'] } : {}),
    ...(row['approvedAt'] === null || typeof row['approvedAt'] === 'number' ? { approvedAt: row['approvedAt'] } : {}),
    ...(row['approvedBy'] === null || typeof row['approvedBy'] === 'string' ? { approvedBy: row['approvedBy'] } : {}),
  };
}

function brandVersion(value: unknown): BrandVersion {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['revision'] !== 'number') throw new MarketingClientError('The brand response was invalid.');
  return {
    id: row['id'], version: number(row['version']), revision: row['revision'], status: text(row['status']), sourceAssetIds: list(row['sourceAssetIds']).filter((id): id is string => typeof id === 'string'), humanSpecification: text(row['humanSpecification']), specification: typeof row['specification'] === 'object' && row['specification'] !== null && !Array.isArray(row['specification']) ? row['specification'] as Record<string, unknown> : null,
    observations: list(row['observations']), conflicts: list(row['conflicts']), missingAssets: list(row['missingAssets']), previews: list(row['previews']).map(asset),
    ...(typeof row['createdAt'] === 'number' ? { createdAt: row['createdAt'] } : {}),
  };
}

function transcript(value: unknown): VoiceTranscript {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['revision'] !== 'number') throw new MarketingClientError('The transcript response was invalid.');
  return { id: row['id'], revision: row['revision'], sourceAssetId: text(row['sourceAssetId']), documentAssetId: text(row['documentAssetId']), ...(Array.isArray(row['segments']) ? { segments: row['segments'].map(value => { const item = object(value); return { id: text(item['id']), start: number(item['start']), end: number(item['end']), text: text(item['text']) }; }) } : {}) };
}

function voiceNote(value: unknown): VoiceNote {
  const row = object(value), rawAsset = object(row['asset']);
  const parsedAsset = asset(rawAsset);
  const audioUrl = safeMarketingUrl(rawAsset['audioUrl']);
  return { asset: { ...parsedAsset, ...(audioUrl ? { audioUrl } : {}) }, job: row['job'] ? job(row['job']) : null, transcript: row['transcript'] ? transcript(row['transcript']) : null };
}

function draft(value: unknown): VoiceDraft {
  const row = object(value);
  if (typeof row['id'] !== 'string' || typeof row['filename'] !== 'string') throw new MarketingClientError('The voice draft response was invalid.');
  return { id: row['id'], propertyId: typeof row['propertyId'] === 'string' ? row['propertyId'] : null, filename: row['filename'], contentType: text(row['contentType']), updatedAt: number(row['updatedAt']), expectedChunks: typeof row['expectedChunks'] === 'number' ? row['expectedChunks'] : null, chunks: list(row['chunks']).map(value => { const item = object(value); return { index: number(item['index']), bytes: number(item['bytes']), digest: text(item['digest']) }; }) };
}

export function safeMarketingUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || Array.from(value).some(character => character.charCodeAt(0) <= 32)) return undefined;
  const base = 'https://office.invalid';
  try {
    const parsed = new URL(value, base);
    if (parsed.origin !== base || !parsed.pathname.startsWith('/api/estate-agents/') || parsed.hash) return undefined;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return undefined;
  }
}

export const createMarketingOperationId = (): string => crypto.randomUUID();
const json = (method: 'POST' | 'PATCH', body: unknown, operationId?: string): RequestInit => ({ method, headers: { 'content-type': 'application/json', ...(operationId ? { 'x-idempotency-key': operationId } : {}) }, body: JSON.stringify(body) });
const withSignal = (init: RequestInit = {}, signal?: AbortSignal): RequestInit => signal ? { ...init, signal } : init;
const encode = (value: string): string => encodeURIComponent(value);
const sha256 = async (part: Blob): Promise<string> => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await part.arrayBuffer()))).map(byte => byte.toString(16).padStart(2, '0')).join('');

/** Fetch one exact campaign through the existing permission-checked owner. */
export async function loadMarketingCampaign(client: OfficeClient, id: string, signal?: AbortSignal): Promise<EstateCampaign> {
  const result = object(await client.request<unknown>(`/api/estate-agents/campaigns/${encode(id)}`, withSignal({}, signal)));
  const value = campaign(result['campaign']);
  if (value.id !== id) throw new MarketingClientError('The campaign response did not match the requested item.');
  return value;
}

export function createMarketingClient(client: OfficeClient): MarketingClient {
  const request = (path: string, init?: RequestInit) => client.request<unknown>(`/api/estate-agents${path}`, init);
  return {
    async status(signal) { const result = object(await request('/status', withSignal({}, signal))); return { activeBrandId: typeof result['activeBrandId'] === 'string' ? result['activeBrandId'] : null, photoOptimisationConfigured: boolean(result['photoOptimisationConfigured']) }; },
    async enable(signal) { await request('/enable', withSignal({ method: 'POST' }, signal)); },
    async listProperties(input = {}, signal) {
      const query = new URLSearchParams();
      if (input.query) query.set('q', input.query);
      if (input.type) query.set('type', input.type);
      if (input.category) query.set('category', input.category);
      if (input.workflow) query.set('workflow', input.workflow);
      if (input.after) query.set('after', input.after);
      if (input.limit !== undefined) query.set('limit', String(input.limit));
      const result = object(await request(`/properties${query.size ? `?${query.toString()}` : ''}`, withSignal({}, signal)));
      if (!(result['next'] === null || result['next'] === undefined || typeof result['next'] === 'string')) throw new MarketingClientError('The property list response was invalid.');
      return { properties: list(result['properties']).map(property), next: typeof result['next'] === 'string' ? result['next'] : null };
    },
    async createProperty(input, operationId, signal) { return property(object(await request('/properties', withSignal(json('POST', input, operationId), signal)))['property']); },
    async draftMaterials(signal) { const result = object(await request('/draft-material/assets', withSignal({}, signal))); return list(result['assets']).map(asset); },
    async uploadDraftMaterial(file, kind, operationId, signal) { const result = object(await request('/draft-material/assets', withSignal({ method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encode(file.name), 'x-asset-kind': kind, 'x-idempotency-key': operationId }, body: file }, signal))); return asset(result['asset']); },
    async deleteDraftMaterial(assetId, signal) { await request(`/draft-material/assets/${encode(assetId)}`, withSignal({ method: 'DELETE' }, signal)); },
    async attachDraftMaterials(propertyId, assetIds, signal) { const result = object(await request(`/properties/${encode(propertyId)}/draft-material`, withSignal(json('POST', { assetIds }), signal))); return list(result['assets']).map(asset); },
    async property(id, beforeVersion, signal, options) {
      const query = new URLSearchParams();
      if (beforeVersion) query.set('campaignBeforeVersion', String(beforeVersion));
      if (options?.campaignFamily) query.set('campaignFamily', options.campaignFamily);
      const result = object(await request(`/properties/${encode(id)}${query.size ? `?${query.toString()}` : ''}`, withSignal({}, signal)));
      const page = object(result['campaignPage']);
      return { property: property(result['property']), assets: list(result['assets']).map(asset), campaigns: list(result['campaigns']).map(campaign), campaignPage: { hasMore: boolean(page['hasMore']), nextCursor: typeof page['nextCursor'] === 'number' ? page['nextCursor'] : null }, jobs: list(result['jobs']).map(job), history: list(result['history']).map(value => { const row = object(value); return { action: text(row['action']), createdAt: number(row['createdAt']), ...(optionalText(row['targetId']) ? { targetId: text(row['targetId']) } : {}), ...(optionalText(row['actorUserId']) ? { actorUserId: text(row['actorUserId']) } : {}) }; }) };
    },
    async uploadPropertyAsset(propertyId, file, kind, operationId, signal) {
      const result = object(await request(`/properties/${encode(propertyId)}/assets`, withSignal({ method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encode(file.name), 'x-asset-kind': kind, 'x-idempotency-key': operationId }, body: file }, signal)));
      return asset(result['asset']);
    },
    async deletePropertyAsset(propertyId, assetId, signal) { await request(`/properties/${encode(propertyId)}/assets/${encode(assetId)}`, withSignal({ method: 'DELETE' }, signal)); },
    async extract(propertyId, revision, assetIds, operationId, signal) { return job(object(await request(`/properties/${encode(propertyId)}/extract`, withSignal(json('POST', { revision, assetIds, idempotencyKey: operationId }), signal)))['job']); },
    async confirmFacts(propertyId, revision, facts, operationId, signal) { return property(object(await request(`/properties/${encode(propertyId)}/facts/confirm`, withSignal(json('POST', { revision, facts }, operationId), signal)))['property']); },
    async createCampaign(propertyId, revision, assetIds, operationId, signal) { const result = object(await request(`/properties/${encode(propertyId)}/campaigns`, withSignal(json('POST', { revision, assetIds, idempotencyKey: operationId }), signal))); return { campaign: campaign(result['campaign']), job: job(result['job']) }; },
    async socialVideoOptions(signal) {
      const result = object(await request('/social-video/options', withSignal({}, signal)));
      if (!boolean(result['enabled'])) return { enabled: false };
      const stage = (value: unknown): SocialVideoDuration | undefined => value === 30 || value === 60 ? value : undefined;
      return {
        enabled: true,
        durations: list(result['durations']).map(stage).filter((duration): duration is SocialVideoDuration => duration !== undefined),
        defaultDurations: list(result['defaultDurations']).map(stage).filter((duration): duration is SocialVideoDuration => duration !== undefined),
        music: list(result['music']).map(value => { const track = object(value); return { id: text(track['id']), name: text(track['name']), mood: text(track['mood']), durationSeconds: number(track['durationSeconds']) }; }),
        voices: list(result['voices']).map(value => { const voice = object(value); return { id: text(voice['id']), name: text(voice['name']), accent: text(voice['accent']) }; }),
        narrationConfigured: boolean(result['narrationConfigured']),
        limits: { dailyGenerations: number(object(result['limits'])['dailyGenerations'], 10) },
      };
    },
    musicSampleUrl(trackId) { return safeMarketingUrl(`/api/estate-agents/social-video/music/${encode(trackId)}/sample`); },
    async createSocialVideo(propertyId, revision, input, operationId, signal) {
      const result = object(await request(`/properties/${encode(propertyId)}/social-videos`, withSignal(json('POST', { revision, durations: [...input.durations], ...(input.assetIds ? { assetIds: [...input.assetIds] } : {}), musicId: input.musicId, narration: { enabled: input.narration.enabled, ...(input.narration.voiceId ? { voiceId: input.narration.voiceId } : {}) }, idempotencyKey: operationId }), signal)));
      return { campaign: campaign(result['campaign']), job: job(result['job']) };
    },
    async updateSocialVideo(campaignId, revision, edit, operationId, signal) {
      const videos = edit.videos ? Object.fromEntries(Object.entries(edit.videos).map(([key, plan]) => [key, plan ? { scenes: plan.scenes.map(scene => ({ assetId: scene.assetId, framing: scene.framing, focus: { ...scene.focus }, caption: { lines: [...scene.caption.lines] } })), script: plan.script.map(sentence => ({ text: sentence.text, factKeys: [...sentence.factKeys] })) } : undefined])) : undefined;
      const result = object(await request(`/campaigns/${encode(campaignId)}`, withSignal(json('PATCH', { revision, ...(edit.musicId !== undefined ? { video: { musicId: edit.musicId, ...(edit.narration ? { narration: edit.narration } : {}), ...(videos !== undefined ? { videos } : {}) } } : { video: { ...(edit.narration ? { narration: edit.narration } : {}), ...(videos !== undefined ? { videos } : {}) } }), idempotencyKey: operationId }), signal)));
      return { campaign: campaign(result['campaign']), job: job(result['job']) };
    },
    async updateCampaign(campaignId, revision, patch, operationId, signal) { const result = object(await request(`/campaigns/${encode(campaignId)}`, withSignal(json('PATCH', { revision, ...patch, idempotencyKey: operationId }), signal))); return { campaign: campaign(result['campaign']), job: job(result['job']) }; },
    async approveCampaign(campaignId, revision, signal) { return campaign(object(await request(`/campaigns/${encode(campaignId)}/approve`, withSignal(json('POST', { revision }), signal)))['campaign']); },
    async job(id, signal) { return job(object(await request(`/jobs/${encode(id)}`, withSignal({}, signal)))['job']); },
    async retryJob(id, signal) { return job(object(await request(`/jobs/${encode(id)}/retry`, withSignal(json('POST', {}), signal)))['job']); },
    async brand(signal) { const result = object(await request('/brand', withSignal({}, signal))); return { versions: list(result['versions']).map(brandVersion), assets: list(result['assets']).map(asset), jobs: list(result['jobs']).map(job), activeBrandId: typeof result['activeBrandId'] === 'string' ? result['activeBrandId'] : null }; },
    async uploadBrandAsset(file, kind, signal) { const result = object(await request('/brand/assets', withSignal({ method: 'POST', headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encode(file.name), 'x-asset-kind': kind }, body: file }, signal))); return asset(result['asset']); },
    async analyseBrand(assetIds, operationId, signal) { const result = object(await request('/brand/analyse', withSignal(json('POST', { assetIds, idempotencyKey: operationId }), signal))); return { version: brandVersion(result['version']), job: job(result['job']) }; },
    async reviseBrand(version, humanSpecification, specification, operationId, signal) { const result = object(await request(`/brand/${encode(version.id)}`, withSignal(json('PATCH', { revision: version.revision, humanSpecification, specification, idempotencyKey: operationId }), signal))); return { version: brandVersion(result['version']), job: job(result['job']) }; },
    async activateBrand(id, revision, signal) { const result = object(await request(`/brand/${encode(id)}/activate`, withSignal(json('POST', { revision }), signal))); if (typeof result['activeBrandId'] !== 'string') throw new MarketingClientError('The brand activation response was invalid.'); return result['activeBrandId']; },
    async voiceDrafts(propertyId, signal) { const result = object(await request(`/voice-drafts${propertyId ? `?propertyId=${encode(propertyId)}` : ''}`, withSignal({}, signal))); return list(result['drafts']).map(draft); },
    async stageVoiceDraft(propertyId, file, draftId, recoveryScope, signal) {
      const chunkSize = 1_500_000, chunkCount = Math.ceil(file.size / chunkSize);
      if (!chunkCount || chunkCount > 720 || file.size > 50 * 1024 * 1024) throw new MarketingClientError('Choose a recording under 50 MB.');
      const recovery: VoiceRecordingDraft = { id: draftId, operationId: draftId, filename: file.name, contentType: file.type || 'audio/webm', expectedChunks: chunkCount, voicePropertyId: propertyId ?? null };
      for (let index = 0; index < chunkCount; index += 1) {
        const part = file.slice(index * chunkSize, Math.min(file.size, (index + 1) * chunkSize), file.type);
        const digest = await sha256(part);
        if (recoveryScope) await saveVoiceRecording(recoveryScope, recovery, { index, bytes: part.size, blob: part, digest, local: true, synced: false });
        await request(`/voice-drafts/${encode(draftId)}/chunks/${String(index)}`, withSignal({ method: 'PUT', headers: { 'content-type': file.type || 'audio/webm', 'x-filename': encode(file.name), ...(propertyId ? { 'x-voice-property-id': propertyId } : {}), 'x-voice-expected-chunks': String(chunkCount), 'x-chunk-sha256': digest }, body: part }, signal));
        if (recoveryScope) await saveVoiceRecording(recoveryScope, recovery, { index, bytes: part.size, blob: part, digest, local: true, synced: true });
      }
      const result = object(await request(`/voice-drafts/${encode(draftId)}`, withSignal({}, signal)));
      const saved = draft(result['draft']);
      if (recoveryScope) await removeVoiceRecording(recoveryScope, draftId);
      return saved;
    },
    async bindVoiceDraft(draftId, propertyId, signal) { const result = object(await request(`/voice-drafts/${encode(draftId)}/bind`, withSignal(json('POST', { propertyId }), signal))); return draft(result['draft']); },
    async discardVoiceDraft(id, signal) { await request(`/voice-drafts/${encode(id)}`, withSignal({ method: 'DELETE' }, signal)); },
    async attachVoiceDraft(propertyId, saved, operationId, signal) { return voiceNote(await request(`/properties/${encode(propertyId)}/voice-notes`, withSignal(json('POST', { draftId: saved.id, chunkCount: saved.chunks.length, idempotencyKey: operationId }), signal))); },
    async voiceNotes(propertyId, signal) { const result = object(await request(`/properties/${encode(propertyId)}/voice-notes`, withSignal({}, signal))); return list(result['notes']).map(voiceNote); },
    async voiceNote(propertyId, assetId, signal) { return voiceNote(await request(`/properties/${encode(propertyId)}/voice-notes/${encode(assetId)}`, withSignal({}, signal))); },
    async correctTranscript(propertyId, assetId, revision, segments, signal) { const result = object(await request(`/properties/${encode(propertyId)}/voice-notes/${encode(assetId)}/transcript`, withSignal(json('PATCH', { revision, segments }), signal))); return transcript(result['transcript']); },
    async extractTranscript(propertyId, assetId, revision, transcriptRevision, operationId, signal) { const result = object(await request(`/properties/${encode(propertyId)}/voice-notes/${encode(assetId)}/extract`, withSignal(json('POST', { revision, transcriptRevision, idempotencyKey: operationId }), signal))); return job(result['job']); },
  };
}

export interface VoiceRecording {
  readonly draftId: string;
  readonly expiresAt: number;
  stop(): Promise<File>;
  cancel(): void;
}

export async function startVoiceRecording(recoveryScope?: string, propertyId?: string): Promise<VoiceRecording> {
  if (typeof MediaRecorder === 'undefined') throw new MarketingClientError('Recording is unavailable in this browser. Upload a voice note instead.');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const track of stream.getTracks()) track.stop();
  };
  let recorder: MediaRecorder;
  try { recorder = new MediaRecorder(stream); } catch (error) { close(); throw error; }
  const chunks: Blob[] = [], draftId = crypto.randomUUID(), expiresAt = Date.now() + 20 * 60 * 1000;
  const type = recorder.mimeType || 'audio/webm', extension = type.includes('mp4') ? 'm4a' : type.includes('mpeg') ? 'mp3' : 'webm';
  const filename = `Voice note ${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.${extension}`;
  const recovery: VoiceRecordingDraft = { id: draftId, operationId: draftId, filename, contentType: type, voicePropertyId: propertyId ?? null };
  let persistence = Promise.resolve(), persistenceFailure: Error | undefined, terminalFailure: Error | undefined;
  let index = 0, settled = false, errorFallback: ReturnType<typeof setTimeout> | undefined;
  let resolveTerminal: (file: File) => void = () => undefined;
  let rejectTerminal: (error: Error) => void = () => undefined;
  const terminal = new Promise<File>((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject; });
  // A recorder may fail before the UI asks it to stop. Observe that rejection
  // now while returning the original promise from stop() to surface it there.
  void terminal.catch(() => undefined);
  const failNow = (error: unknown) => {
    close();
    if (settled) return;
    settled = true;
    rejectTerminal(error instanceof Error ? error : new MarketingClientError('The recording could not be completed.'));
  };
  const finish = () => {
    if (errorFallback !== undefined) { clearTimeout(errorFallback); errorFallback = undefined; }
    close();
    persistence
      .then(() => {
        if (settled) return;
        const failure = terminalFailure ?? persistenceFailure;
        settled = true;
        if (failure) rejectTerminal(failure);
        else resolveTerminal(new File(chunks, filename, { type }));
      })
      .catch(failNow);
  };
  recorder.addEventListener('dataavailable', event => {
    if (!event.data.size) return;
    const current = index; index += 1; chunks.push(event.data);
    if (recoveryScope) {
      persistence = persistence
        .then(() => saveVoiceRecording(recoveryScope, recovery, { index: current, bytes: event.data.size, blob: event.data, local: true, synced: false }))
        .catch((error: unknown) => { persistenceFailure ??= error instanceof Error ? error : new MarketingClientError('The recording could not be saved for recovery.'); });
    }
  });
  recorder.addEventListener('stop', () => {
    finish();
  }, { once: true });
  recorder.addEventListener('error', () => {
    terminalFailure ??= new MarketingClientError('The recording could not be completed.');
    close();
    // The MediaRecorder contract emits final data and stop after error. Keep
    // that recovery data, but do not leave callers pending if a browser omits stop.
    errorFallback ??= setTimeout(finish, 1_000);
  }, { once: true });
  try { recorder.start(1_000); } catch (error) { failNow(error); throw error; }
  const stop = (): Promise<File> => {
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch (error) { failNow(error); }
    }
    return terminal;
  };
  return {
    draftId,
    expiresAt,
    stop,
    cancel: () => { const completion = stop(); close(); void completion.catch(() => undefined); },
  };
}
