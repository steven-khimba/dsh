import { z } from 'zod';

/** Shared account-gateway and isolated-runtime input contracts. */
export const estateCampaignContentSchema = z.object({
  headline: z.string().trim().min(1).max(140),
  description: z.string().trim().min(1).max(6000),
  features: z.array(z.string().trim().min(1).max(300)).max(15),
  socialCaptions: z.array(z.string().trim().min(1).max(1500)).min(1).max(6),
  approvalEmail: z.string().trim().min(1).max(5000),
}).strict();

export const estateAssistantMessageSchema = z.string().trim().min(1).max(4000);
export const estatePropertyCategory = z.enum(['residential', 'new_homes', 'commercial', 'farm', 'stud_farm', 'development_land']);

// The runtime reserves these IDs for fresh, restricted children. Use the durable
// session identity so the same boundary is applied if a child is reopened.
export const valuationComparableSessionPrefix = 'session-valuation-comparables-';
export const valuationPriceRegisterPath = '/estate-agents/valuations/property-price-register';
export const valuationPriceRegisterSearchPath = `${valuationPriceRegisterPath}/search`;
export const valuationEircodeLookupPath = `${valuationPriceRegisterPath}/eircode`;
const comparableSessionId = z.uuid();
export function isValuationComparableSession(header: { id?: unknown; origin?: unknown; delegationDepth?: unknown } | null | undefined): boolean {
  return header?.origin === 'subagent' && header.delegationDepth === 1
    && typeof header.id === 'string' && header.id.startsWith(valuationComparableSessionPrefix)
    && comparableSessionId.safeParse(header.id.slice(valuationComparableSessionPrefix.length)).success;
}

export type EstateCampaignContent = z.infer<typeof estateCampaignContentSchema>;

/**
 * Social video campaigns are a strict variant of estate_campaigns content.
 * Ordinary packs keep estateCampaignContentSchema unchanged; video records
 * always carry kind "social_video" from creation, before generation starts.
 */
export const estateSocialVideoDuration = z.union([z.literal(30), z.literal(60)]);
export const estateSocialVideoDurations = z.array(estateSocialVideoDuration)
  .min(1).max(2)
  .refine(durations => new Set(durations).size === durations.length, 'Each video duration may be requested only once');

export const estateSocialVideoFocus = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
}).strict();
export const estateSocialVideoCaption = z.object({
  lines: z.array(z.string().trim().min(1).max(90)).min(1).max(2),
}).strict();
export const estateSocialVideoScene = z.object({
  assetId: z.uuid(),
  framing: z.enum(['fill', 'fit']),
  focus: estateSocialVideoFocus,
  caption: estateSocialVideoCaption,
}).strict();
export const estateSocialVideoSentence = z.object({
  text: z.string().trim().min(1).max(400),
  factKeys: z.array(z.string().trim().min(1).max(100)).max(20),
}).strict();
export const estateSocialVideoPlan = z.object({
  scenes: z.array(estateSocialVideoScene).min(1).max(20),
  script: z.array(estateSocialVideoSentence).max(60),
}).strict();

export const estateSocialVideoMusicSelection = z.object({
  id: z.string().trim().min(1).max(100),
  catalogueVersion: z.number().int().nonnegative().max(1_000_000),
}).strict();
export const estateSocialVideoNarrationSettings = z.object({
  enabled: z.boolean(),
  voiceId: z.string().trim().min(8).max(200).nullable(),
}).strict();

const estateSocialVideoBase = z.object({
  kind: z.literal('social_video'),
  schemaVersion: z.literal(1),
  templateVersion: z.literal(1),
  durations: estateSocialVideoDurations,
  music: estateSocialVideoMusicSelection,
  narration: estateSocialVideoNarrationSettings,
}).strict();

/** Initial configuration persisted when the video campaign is created, before generation starts. */
export const estateSocialVideoConfigSchema = estateSocialVideoBase;
/** Complete generated content: configuration plus one validated plan per requested duration. */
export const estateSocialVideoContentSchema = estateSocialVideoBase.extend({
  videos: z.partialRecord(z.enum(['30', '60']), estateSocialVideoPlan),
  previousCampaignId: z.uuid().nullable(),
}).strict().superRefine((content, context) => {
  for (const duration of content.durations) {
    const key = String(duration) as '30' | '60';
    if (!content.videos[key]) {
      context.addIssue({ code: 'custom', path: ['videos', key], message: `Missing the ${duration}-second video plan` });
    }
  }
  for (const key of Object.keys(content.videos)) {
    if (!content.durations.includes(Number(key) as 30 | 60)) {
      context.addIssue({ code: 'custom', path: ['videos', key], message: 'The video plan set does not match the requested durations' });
    }
  }
  if (content.narration.enabled && Object.values(content.videos).some(plan => plan.script.length === 0)) {
    context.addIssue({ code: 'custom', path: ['videos'], message: 'Narration is enabled, so every video plan needs a script' });
  }
});

export type EstateSocialVideoConfig = z.infer<typeof estateSocialVideoConfigSchema>;
export type EstateSocialVideoContent = z.infer<typeof estateSocialVideoContentSchema>;
export type EstateSocialVideoPlan = z.infer<typeof estateSocialVideoPlan>;
export type EstateSocialVideoScene = z.infer<typeof estateSocialVideoScene>;
