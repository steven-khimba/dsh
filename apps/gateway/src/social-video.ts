import { z } from 'zod';
import defaultMusicCatalogue from '../../../runtime/estate/social-video/music-catalogue.json' with { type: 'json' };
import voiceAllowlist from '../../../runtime/estate/social-video/voices.json' with { type: 'json' };
import type { Env } from './types.js';

/**
 * Social video configuration and shared validation helpers.
 *
 * The music catalogue is a versioned deployment manifest referencing private R2
 * audio objects; production replaces the checked-in default (no licensed tracks
 * yet) through the ESTATE_SOCIAL_VIDEO_MUSIC variable. The stock-voice allowlist
 * is supplied by the product owner; the auditioned Irish-accent option must be
 * added to voices.json before production enablement. Nothing is enabled without
 * the server-controlled organisation allowlist.
 */

export type SocialVideoDuration = 30 | 60;

export interface SocialVideoMusicTrack {
  readonly id: string;
  readonly name: string;
  readonly mood: 'calm' | 'contemporary' | 'upbeat';
  readonly durationSeconds: number;
  readonly bytes: number;
  readonly sha256: string;
  readonly storageKey: string;
  readonly excerpts: Readonly<Record<'30' | '60', { readonly offsetSeconds: number }>>;
  readonly licence: { readonly reference: string };
}

const musicTrackSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(120),
  mood: z.enum(['calm', 'contemporary', 'upbeat']),
  durationSeconds: z.number().int().min(30).max(600),
  bytes: z.number().int().min(1).max(50 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^estate\/social-video\/music\/[A-Za-z0-9._-]{1,100}$/),
  excerpts: z.object({
    '30': z.object({ offsetSeconds: z.number().min(0) }).strict(),
    '60': z.object({ offsetSeconds: z.number().min(0) }).strict(),
  }).strict(),
  licence: z.object({ reference: z.string().trim().min(1).max(400) }).strict(),
}).strict();
export const socialVideoMusicCatalogueSchema = z.object({
  schemaVersion: z.literal(1),
  tracks: z.array(musicTrackSchema).max(50),
}).strict();
export const socialVideoVoiceAllowlistSchema = z.object({
  schemaVersion: z.literal(1),
  voices: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9]{8,64}$/),
    name: z.string().trim().min(1).max(120),
    accent: z.string().trim().min(1).max(80),
  }).strict()).max(50),
}).strict();

export interface SocialVideoVoice { readonly id: string; readonly name: string; readonly accent: string }

export interface SocialVideoMusicCatalogue { readonly schemaVersion: 1; readonly tracks: readonly SocialVideoMusicTrack[] }

export function socialVideoMusic(env: Pick<Env, 'ESTATE_SOCIAL_VIDEO_MUSIC'>): SocialVideoMusicCatalogue {
  const source = env.ESTATE_SOCIAL_VIDEO_MUSIC?.trim() || JSON.stringify(defaultMusicCatalogue);
  const parsed = socialVideoMusicCatalogueSchema.safeParse(JSON.parse(source));
  if (!parsed.success) throw new Error('The social video music catalogue is not configured correctly.');
  const ids = new Set(parsed.data.tracks.map(track => track.id));
  if (ids.size !== parsed.data.tracks.length) throw new Error('The social video music catalogue contains duplicate track identities.');
  for (const track of parsed.data.tracks) {
    for (const duration of ['30', '60'] as const) {
      if (track.excerpts[duration].offsetSeconds + Number(duration) > track.durationSeconds) {
        throw new Error(`The ${track.id} excerpt for ${duration} seconds exceeds the licensed track duration.`);
      }
    }
  }
  return parsed.data;
}

export function socialVideoVoices(): { readonly voices: readonly SocialVideoVoice[] } {
  const parsed = socialVideoVoiceAllowlistSchema.parse(voiceAllowlist);
  const ids = new Set(parsed.voices.map(voice => voice.id));
  if (ids.size !== parsed.voices.length) throw new Error('The social video voice allowlist contains duplicate voices.');
  return parsed;
}

/** Server-controlled organisation allowlist; empty or missing means disabled everywhere. */
export function socialVideoEnabled(env: Pick<Env, 'ESTATE_SOCIAL_VIDEO_ORGS'>, organisationId: string): boolean {
  const allowed = (env.ESTATE_SOCIAL_VIDEO_ORGS ?? '').split(',').map(value => value.trim()).filter(Boolean);
  return allowed.includes(organisationId);
}

export const socialVideoCoordinatorName = (organisationId: string): string => `social-video-org:${organisationId}`;

export const socialVideoLimits = {
  candidatePhotographs: 100,
  perImageBytes: 20 * 1024 * 1024,
  totalSourceBytes: 250 * 1024 * 1024,
  minimumPhotographs: 3,
  maxDecodedMegapixels: 40,
  maxMp4Bytes: 40 * 1024 * 1024,
  maxCoverBytes: 1024 * 1024,
  maxRetainedOutputBytes: 96 * 1024 * 1024,
  deadlineSeconds: 12 * 60,
  targetIntegratedLufs: -16,
  maximumTruePeakDbTp: -1,
} as const;

export function socialVideoDailyGenerationLimit(env: Pick<Env, 'ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS'>): number {
  const value = Number(env.ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS);
  return Number.isInteger(value) && value >= 1 && value <= 1000 ? value : 10;
}

export function socialVideoDailyNarrationCharacterLimit(env: Pick<Env, 'ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS'>): number {
  const value = Number(env.ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS);
  return Number.isInteger(value) && value >= 1000 && value <= 1_000_000 ? value : 50_000;
}

export type SocialVideoFamily = 'marketing_pack' | 'social_video' | 'unsupported';

/**
 * Families are discriminated by the content kind. Rows without a discriminator
 * are legacy ordinary marketing packs; an unknown discriminator is reported as
 * unsupported and must never be interpreted as legacy content.
 */
export function socialVideoFamilyOf(contentJson: string): SocialVideoFamily {
  let kind: unknown;
  try { kind = (JSON.parse(contentJson) as { kind?: unknown }).kind; } catch { kind = undefined; }
  if (kind === undefined || kind === null) return 'marketing_pack';
  return kind === 'social_video' ? 'social_video' : 'unsupported';
}

/** SQL predicate matching a campaign family; mirrors socialVideoFamilyOf using the stored JSON discriminator. */
export const socialVideoFamilySql = (alias: string, family: 'marketing_pack' | 'social_video'): string =>
  family === 'social_video'
    ? `COALESCE(json_extract(${alias}.content_json,'$.kind'),'marketing_pack')='social_video'`
    : `COALESCE(json_extract(${alias}.content_json,'$.kind'),'marketing_pack')='marketing_pack'`;

export const socialVideoVideoKinds = new Set(['video', 'video-cover']);
export const socialVideoInternalKinds = new Set(['video-narration', 'video-narration-timing', 'video-render-manifest']);
export const socialVideoMaxFileBytes = (kind: string): number =>
  kind === 'video' ? socialVideoLimits.maxMp4Bytes : kind === 'video-cover' ? socialVideoLimits.maxCoverBytes : 1024 * 1024;

/** Creation input accepted by POST /properties/:id/social-videos. */
export const socialVideoCreateInput = z.object({
  revision: z.number().int().positive(),
  durations: z.array(z.union([z.literal(30), z.literal(60)])).min(1).max(2)
    .refine(durations => new Set(durations).size === durations.length, 'Each video duration may be requested only once'),
  assetIds: z.array(z.uuid()).max(socialVideoLimits.candidatePhotographs).optional(),
  musicId: z.string().trim().min(1).max(100),
  narration: z.object({
    enabled: z.boolean(),
    voiceId: z.string().trim().min(8).max(64).optional(),
  }).strict(),
  idempotencyKey: z.string().min(8).max(200).optional(),
}).strict();

/** Video edits accepted by the campaign PATCH route. */
export const socialVideoEditInput = z.object({
  musicId: z.string().trim().min(1).max(100).optional(),
  narration: z.object({
    enabled: z.boolean(),
    voiceId: z.string().trim().min(8).max(64).optional(),
  }).strict().optional(),
  videos: z.partialRecord(z.enum(['30', '60']), z.object({
    scenes: z.array(z.object({
      assetId: z.uuid(),
      framing: z.enum(['fill', 'fit']),
      focus: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
      caption: z.object({ lines: z.array(z.string().trim().min(1).max(90)).min(1).max(2) }).strict(),
    }).strict()).min(1).max(20),
    script: z.array(z.object({
      text: z.string().trim().min(1).max(400),
      factKeys: z.array(z.string().trim().min(1).max(100)).max(20),
    }).strict()).max(60),
  }).strict()).optional(),
}).strict();
