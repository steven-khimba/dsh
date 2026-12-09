import { z } from 'zod';
import { gatewayIdentifier } from './security.js';

/**
 * Website public-configuration schema, shared by the staff write path and
 * the public read path. The two directions deliberately differ:
 * - write: strings are trimmed (transform) before length checks;
 * - public read: stored values must already be trimmed where the write path
 *   guarantees it (refine), and are otherwise accepted as stored.
 * One factory with an explicit mode keeps the shapes from drifting while
 * preserving each direction's exact validation semantics. Roll out new
 * fields to every strict reader before enabling writes (DATA-OWNERSHIP.md).
 */
export const websiteIdentifier = gatewayIdentifier(100);
const publicTeamIdentifier = z.string().regex(/^public-team-[a-z0-9][a-z0-9-]{0,87}$/u);

type Mode = 'write' | 'public';

const websiteTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);

function websiteConfigurationSchema(mode: Mode, includeSiteId = false) {
  const text = (max: number) => (mode === 'write' ? z.string().trim().min(1).max(max) : z.string().min(1).max(max));
  const trimmedText = (max: number) => (mode === 'write'
    ? z.string().trim().min(1).max(max)
    : z.string().min(1).max(max).refine(value => value === value.trim()));
  const telephone = mode === 'write'
    ? z.string().trim().min(1).max(100).regex(/^\+?[0-9(). -]+$/u).refine(value => {
      const digits = value.replace(/\D/gu, '').length;
      return digits >= 7 && digits <= 15;
    }, 'Telephone numbers must contain 7 to 15 digits.')
    : z.string().min(1).max(100).regex(/^\+?[0-9(). -]+$/u).refine(value => {
      const digits = value.replace(/\D/gu, '').length;
      return value === value.trim() && digits >= 7 && digits <= 15;
    }, 'Telephone numbers must be trimmed and contain 7 to 15 digits.');
  const openingHours = z.object({
    week: z.array(z.object({ day: z.number().int().min(0).max(6), open: websiteTime, close: websiteTime }).strict())
      .max(7).superRefine((days, context) => {
        const seen = new Set<number>();
        for (const [index, day] of days.entries()) {
          if (seen.has(day.day)) context.addIssue({ code: 'custom', path: [index, 'day'], message: 'Each day must be unique.' });
          if (day.open >= day.close) context.addIssue({ code: 'custom', path: [index, 'close'], message: 'Closing time must follow opening time.' });
          seen.add(day.day);
        }
      }),
    note: trimmedText(500).optional(),
  }).strict();
  const socialUrl = mode === 'write'
    ? z.string().max(2_048).refine(value => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
      } catch { return false; }
    }, 'Enter a valid HTTPS URL without credentials.')
    : z.string().max(2_048).refine(value => {
      try {
        const url = new URL(value);
        return value === value.trim() && url.protocol === 'https:' && !url.username && !url.password;
      } catch { return false; }
    });
  return z.object({
    ...(includeSiteId ? { siteId: websiteIdentifier } : {}),
    name: text(120),
    legalName: text(200).optional(),
    description: text(1_000).optional(),
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/u).optional(),
    socialLinks: z.array(z.object({ label: trimmedText(80), url: socialUrl }).strict()).max(10).optional(),
    offices: z.array(z.object({
      id: websiteIdentifier,
      name: text(120),
      address: text(500),
      telephone: telephone.optional(),
      email: z.email().max(320).optional(),
      openingHours: openingHours.optional(),
    }).strict()).min(1).max(20).superRefine((offices, context) => {
      const seen = new Set<string>();
      for (const [index, office] of offices.entries()) {
        if (seen.has(office.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Office IDs must be unique.' });
        seen.add(office.id);
      }
    }),
    team: z.array(z.object({
      id: publicTeamIdentifier,
      name: text(120),
      title: text(160).optional(),
      officeId: websiteIdentifier.optional(),
      telephone: telephone.optional(),
      email: z.email().max(320).optional(),
    }).strict()).min(1).max(100).optional(),
  }).strict().superRefine((configuration, context) => {
    const offices = new Set(configuration.offices.map(office => office.id));
    const team = new Set<string>();
    for (const [index, member] of (configuration.team ?? []).entries()) {
      if (team.has(member.id)) context.addIssue({ code: 'custom', path: ['team', index, 'id'], message: 'Team member IDs must be unique.' });
      team.add(member.id);
      if (member.officeId !== undefined && !offices.has(member.officeId)) {
        context.addIssue({ code: 'custom', path: ['team', index, 'officeId'], message: 'Team member office must be public.' });
      }
    }
  });
}

/** Staff write schema: trims strings before validating (editor input). */
export const websiteConfigurationWriteSchema = websiteConfigurationSchema('write');
/** Public read schema: accepts stored values exactly as the write path produces them. */
export const websiteConfigurationPublicSchema = websiteConfigurationSchema('public', true);
