import { z } from 'zod';
import { boundedJson } from './security.js';

export const propertyPriceRegisterPrefix = 'property-price-register/';
export const propertyPriceRegisterManifestKey = `${propertyPriceRegisterPrefix}current.json`;
export const propertyPriceRegisterSourceUrl = 'https://www.propertypriceregister.ie/website/npsra/ppr/npsra-ppr.nsf/Downloads/PPR-ALL.zip/$FILE/PPR-ALL.zip';
export const propertyPriceRegisterCsvHeader = 'Date of Sale (dd/mm/yyyy),Address,County,Eircode,Price (€),Not Full Market Price,VAT Exclusive,Description of Property,Property Size Description';
export const propertyPriceRegisterEircodeIndexHeader = 'Eircode,Year,County,Record';
export const propertyPriceRegisterCounties = [
  'Carlow', 'Cavan', 'Clare', 'Cork', 'Donegal', 'Dublin', 'Galway', 'Kerry', 'Kildare',
  'Kilkenny', 'Laois', 'Leitrim', 'Limerick', 'Longford', 'Louth', 'Mayo', 'Meath', 'Monaghan',
  'Offaly', 'Roscommon', 'Sligo', 'Tipperary', 'Waterford', 'Westmeath', 'Wexford', 'Wicklow',
] as const;

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const propertyPriceRegisterMaximumShardBytes = 5 * 1024 * 1024;
const shardMetadata = z.strictObject({
  key: z.string().max(220),
  records: z.number().int().positive(),
  bytes: z.number().int().positive().max(propertyPriceRegisterMaximumShardBytes),
  sha256,
});
const commonManifest = {
  snapshotId: sha256,
  sourceUrl: z.literal(propertyPriceRegisterSourceUrl),
  sourceLastModified: z.string().max(100).refine(date => Number.isFinite(Date.parse(date))).nullable(),
  sourceEtag: z.string().min(1).max(256).nullable().optional(),
  refreshedAt: z.iso.datetime(),
  checkedAt: z.iso.datetime().optional(),
  records: z.number().int().positive(),
  shards: z.record(z.string(), shardMetadata),
};
export const priceRegisterSnapshotManifest = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), ...commonManifest }),
  z.strictObject({ version: z.literal(2), ...commonManifest, eircodeShards: z.record(z.string(), shardMetadata) }),
]);
export type PriceRegisterSnapshotManifest = z.infer<typeof priceRegisterSnapshotManifest>;

export function priceRegisterShardKey(snapshotId: string, year: string, county: string): string {
  return `${propertyPriceRegisterPrefix}snapshots/${snapshotId}/${year}/${county}.csv`;
}

export function priceRegisterEircodeShardKey(snapshotId: string, routingKey: string): string {
  return `${propertyPriceRegisterPrefix}snapshots/${snapshotId}/eircodes/${routingKey}.csv`;
}

export async function parsePriceRegisterSnapshot(body: ReadableStream): Promise<PriceRegisterSnapshotManifest> {
  return priceRegisterSnapshotManifest.parse(await boundedJson(new Response(body), 256 * 1024));
}
