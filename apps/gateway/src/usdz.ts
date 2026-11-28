const localHeaderSignature = 0x04034B50;
const centralHeaderSignature = 0x02014B50;
const endOfCentralDirectorySignature = 0x06054B50;
const zip64Sentinel32 = 0xFFFFFFFF;
const maximumEntries = 4_096;
const allowedFlags = 0x0800; // UTF-8 filenames. USDZ writers know sizes before writing.
const allowedExtensions = new Set([
  'usd', 'usda', 'usdc', 'usdz', 'png', 'jpg', 'jpeg', 'exr', 'avif', 'm4a', 'mp3', 'wav',
]);
const layerExtensions = new Set(['usd', 'usda', 'usdc']);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const crcTable = new Uint32Array(256);
for (let index = 0; index < crcTable.length; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value >>> 1 ^ (value & 1 ? 0xEDB88320 : 0);
  crcTable[index] = value >>> 0;
}

class InvalidUsdz extends Error {}

function u16(bytes: Uint8Array, offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 2 > bytes.length) throw new InvalidUsdz();
  return bytes[offset]! | bytes[offset + 1]! << 8;
}

function u32(bytes: Uint8Array, offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 4 > bytes.length) throw new InvalidUsdz();
  return (bytes[offset]! | bytes[offset + 1]! << 8 | bytes[offset + 2]! << 16
    | bytes[offset + 3]! << 24) >>> 0;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function extension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > filename.lastIndexOf('/') + 1 ? filename.slice(dot + 1).toLowerCase() : '';
}

function safeEntryName(raw: Uint8Array): string {
  let filename: string;
  try { filename = utf8.decode(raw); } catch { throw new InvalidUsdz(); }
  const parts = filename.split('/');
  if (!filename || filename.includes('\0') || filename.includes('\\') || filename.startsWith('/')
    || parts.some(part => !part || part === '.' || part === '..') || !allowedExtensions.has(extension(filename))) {
    throw new InvalidUsdz();
  }
  return filename;
}

function validateExtraFields(bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) throw new InvalidUsdz();
    const id = u16(bytes, offset);
    const size = u16(bytes, offset + 2);
    offset += 4;
    if (id === 0x0001 || offset + size > bytes.length) throw new InvalidUsdz();
    offset += size;
  }
}

function crc32(bytes: Uint8Array): number {
  let value = 0xFFFFFFFF;
  for (const byte of bytes) value = value >>> 8 ^ crcTable[(value ^ byte) & 0xFF]!;
  return (value ^ 0xFFFFFFFF) >>> 0;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const minimum = Math.max(0, bytes.length - 22 - 65_535);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (u32(bytes, offset) === endOfCentralDirectorySignature
      && offset + 22 + u16(bytes, offset + 20) === bytes.length) return offset;
  }
  throw new InvalidUsdz();
}

function isUsdLayer(data: Uint8Array, filename: string): boolean {
  const ext = extension(filename);
  if (!layerExtensions.has(ext)) return false;
  const textMagic = new TextEncoder().encode('#usda');
  const crateMagic = new TextEncoder().encode('PXR-USDC');
  const matchesText = data.length >= textMagic.length && sameBytes(data.subarray(0, textMagic.length), textMagic);
  const matchesCrate = data.length >= crateMagic.length && sameBytes(data.subarray(0, crateMagic.length), crateMagic);
  return ext === 'usda' ? matchesText : ext === 'usdc' ? matchesCrate : matchesText || matchesCrate;
}

interface Entry {
  filename: string;
  localOffset: number;
  dataEnd: number;
  data: Uint8Array;
  checksum: number;
}

/**
 * Validate the bounded ZIP container properties required by the USDZ specification.
 * This deliberately validates structure and the default layer's magic, not full USD semantics.
 */
export function isValidUsdzArchive(bytes: Uint8Array): boolean {
  try {
    if (bytes.length < 22) throw new InvalidUsdz();
    const endOffset = findEndOfCentralDirectory(bytes);
    if (u16(bytes, endOffset + 4) !== 0 || u16(bytes, endOffset + 6) !== 0) throw new InvalidUsdz();
    const entriesOnDisk = u16(bytes, endOffset + 8);
    const entryCount = u16(bytes, endOffset + 10);
    const centralSize = u32(bytes, endOffset + 12);
    const centralOffset = u32(bytes, endOffset + 16);
    if (!entryCount || entryCount > maximumEntries || entriesOnDisk !== entryCount
      || centralOffset === zip64Sentinel32 || centralSize === zip64Sentinel32
      || centralOffset + centralSize !== endOffset) throw new InvalidUsdz();

    const entries: Entry[] = [];
    const localOffsets = new Set<number>();
    const filenames = new Set<string>();
    let offset = centralOffset;
    for (let index = 0; index < entryCount; index += 1) {
      if (u32(bytes, offset) !== centralHeaderSignature) throw new InvalidUsdz();
      const flags = u16(bytes, offset + 8);
      const method = u16(bytes, offset + 10);
      const checksum = u32(bytes, offset + 16);
      const compressedSize = u32(bytes, offset + 20);
      const uncompressedSize = u32(bytes, offset + 24);
      const nameLength = u16(bytes, offset + 28);
      const extraLength = u16(bytes, offset + 30);
      const commentLength = u16(bytes, offset + 32);
      const disk = u16(bytes, offset + 34);
      const localOffset = u32(bytes, offset + 42);
      const centralEnd = offset + 46 + nameLength + extraLength + commentLength;
      if (centralEnd > endOffset || flags & ~allowedFlags || method !== 0 || disk !== 0
        || compressedSize === zip64Sentinel32 || compressedSize !== uncompressedSize
        || localOffset === zip64Sentinel32 || localOffsets.has(localOffset)) throw new InvalidUsdz();
      const centralName = bytes.subarray(offset + 46, offset + 46 + nameLength);
      const filename = safeEntryName(centralName);
      if (filenames.has(filename)) throw new InvalidUsdz();
      filenames.add(filename);
      validateExtraFields(bytes.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength));
      localOffsets.add(localOffset);

      if (u32(bytes, localOffset) !== localHeaderSignature) throw new InvalidUsdz();
      const localFlags = u16(bytes, localOffset + 6);
      const localMethod = u16(bytes, localOffset + 8);
      const localChecksum = u32(bytes, localOffset + 14);
      const localCompressedSize = u32(bytes, localOffset + 18);
      const localUncompressedSize = u32(bytes, localOffset + 22);
      const localNameLength = u16(bytes, localOffset + 26);
      const localExtraLength = u16(bytes, localOffset + 28);
      const localEnd = localOffset + 30 + localNameLength + localExtraLength;
      if (localEnd > centralOffset || localFlags !== flags || localMethod !== method
        || localChecksum !== checksum || localCompressedSize !== compressedSize
        || localUncompressedSize !== uncompressedSize) throw new InvalidUsdz();
      const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
      if (!sameBytes(localName, centralName)) throw new InvalidUsdz();
      validateExtraFields(bytes.subarray(
        localOffset + 30 + localNameLength, localOffset + 30 + localNameLength + localExtraLength,
      ));
      const dataOffset = localEnd;
      const dataEnd = dataOffset + compressedSize;
      if (dataOffset % 64 !== 0 || dataEnd > centralOffset) throw new InvalidUsdz();
      const data = bytes.subarray(dataOffset, dataEnd);
      entries.push({ filename, localOffset, dataEnd, data, checksum });
      offset = centralEnd;
    }
    if (offset !== endOffset) throw new InvalidUsdz();
    entries.sort((left, right) => left.localOffset - right.localOffset);
    if (entries[0]!.localOffset !== 0 || !isUsdLayer(entries[0]!.data, entries[0]!.filename)) {
      throw new InvalidUsdz();
    }
    for (let index = 1; index < entries.length; index += 1) {
      if (entries[index - 1]!.dataEnd !== entries[index]!.localOffset) throw new InvalidUsdz();
    }
    if (entries[entries.length - 1]!.dataEnd !== centralOffset) throw new InvalidUsdz();
    for (const entry of entries) if (crc32(entry.data) !== entry.checksum) throw new InvalidUsdz();
    return true;
  } catch {
    return false;
  }
}
