import { z } from 'zod';
import { isBrochureCataloguePhotoUrl } from './crm-catalogue-photo.js';

export const photoSection = z.enum(['Property', 'Accommodation', 'Garden']);
const artworkManifest = z.object({
  photos: z.array(z.object({ url: z.string().refine(isBrochureCataloguePhotoUrl), section: photoSection })).max(24).default([]),
  coverUrl: z.string().refine(isBrochureCataloguePhotoUrl).optional(),
  floorPlan: z.boolean().optional(),
  map: z.boolean().optional(),
});

export interface BrochureArtwork {
  photos: ReadonlyMap<string, z.infer<typeof photoSection>>;
  cover?: { url: string; bytes: Uint8Array };
  floorPlan?: Uint8Array;
  map?: Uint8Array;
}

export async function loadBrochureArtwork(files: R2Bucket, agencyId: string, propertyId: string): Promise<BrochureArtwork | undefined> {
  const prefix = `crm-brochure-artwork/${encodeURIComponent(agencyId)}/${encodeURIComponent(propertyId)}`;
  const manifest = await files.get(`${prefix}/artwork.json`);
  if (!manifest || manifest.size > 64 * 1024) return undefined;

  const parsed = artworkManifest.safeParse(await manifest.json().catch(() => null));
  if (!parsed.success) return undefined;
  const settings = parsed.data;

  async function image(filename: string) {
    const object = await files.get(`${prefix}/${filename}`);
    if (!object || object.size > 4 * 1024 * 1024) return undefined;
    return new Uint8Array(await object.arrayBuffer());
  }

  const [cover, floorPlan, map] = await Promise.all([
    settings.coverUrl ? image('cover.jpg') : undefined,
    settings.floorPlan ? image('floor-plan.jpg') : undefined,
    settings.map ? image('map.jpg') : undefined,
  ]);
  return {
    photos: new Map(settings.photos.map(({ url, section }) => [url, section])),
    ...(cover && settings.coverUrl ? { cover: { url: settings.coverUrl, bytes: cover } } : {}),
    floorPlan, map,
  };
}
