import { z } from 'zod';
import type { PropertyResultReference, SqlExecutor } from './workspace-store.js';
import type { ArtifactHead } from './workspace-runtime-support.js';

type NativeFileRow = Pick<ArtifactHead, 'id' | 'filename' | 'content_type' | 'bytes' | 'digest' | 'kind' | 'version' | 'created_at_ms'>;

function project(row: NativeFileRow) {
  if (row.created_at_ms === null) return null;
  return {
    id: row.id, filename: row.filename, contentType: row.content_type, bytes: row.bytes,
    digest: row.digest, kind: row.kind, version: row.version, createdAt: row.created_at_ms,
  };
}

/** Read a stable, bounded page of user-visible private workspace files. */
export function readNativeFilePage(sql: SqlExecutor, snapshotVersion?: number, beforeVersion?: number, limit = 50) {
  const maximumRow = sql.exec<{ version: number }>(
    "SELECT COALESCE(MAX(rowid),0) AS version FROM office_artifacts WHERE status='ready' AND kind IN ('source','generated')",
  ).toArray()[0]!.version;
  if (!Number.isSafeInteger(maximumRow) || maximumRow < 0 || maximumRow >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Workspace artifact revision is invalid');
  }
  const snapshot = snapshotVersion === undefined
    ? maximumRow
    : z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(snapshotVersion);
  const before = beforeVersion === undefined
    ? snapshot + 1
    : z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(beforeVersion);
  const pageSize = z.number().int().min(1).max(100).parse(limit);
  // A file can be deleted between pages, so an issued snapshot may be newer
  // than the currently visible maximum. The sealed gateway cursor still
  // bounds `before` to that original snapshot.
  if (before > snapshot + 1) throw new Error('Invalid native file cursor');
  const rows = sql.exec<NativeFileRow>(`WITH visible AS (
      SELECT id,filename,content_type,bytes,digest,kind,created_at_ms,rowid AS version,
        ROW_NUMBER() OVER (PARTITION BY filename ORDER BY rowid DESC) AS current
      FROM office_artifacts
      WHERE status='ready' AND kind IN ('source','generated') AND rowid<=?
    )
    SELECT id,filename,content_type,bytes,digest,kind,created_at_ms,version
    FROM visible WHERE current=1 AND version<? ORDER BY version DESC LIMIT ?`,
  snapshot, before, pageSize + 1).toArray();
  const page = rows.slice(0, pageSize).map(row => {
    const file = project(row);
    if (!file) throw new Error('Workspace artifact data is incompatible. Delete and recreate this workspace.');
    return file;
  });
  return {
    revision: String(snapshot), items: page,
    nextBeforeVersion: rows.length > pageSize ? page[page.length - 1]!.version : null,
  };
}

/** Resolve metadata by an exact private file identity, including earlier ready versions. */
export function readNativeFileMetadata(sql: SqlExecutor, artifactId: string) {
  const id = z.uuid().parse(artifactId);
  const row = sql.exec<NativeFileRow>(
    `SELECT id,filename,content_type,bytes,digest,kind,created_at_ms,rowid AS version
      FROM office_artifacts WHERE id=? AND status='ready' AND kind IN ('source','generated')`, id,
  ).toArray()[0];
  return row ? project(row) : null;
}

export function readPresentedFileLinks(sql: SqlExecutor, references: readonly PropertyResultReference[], sequence: number) {
  const files: { id: string; filename: string }[] = [];
  const seen = new Set<string>();
  for (const reference of references) {
    if (!reference.presentationVerified || reference.presentedEventSeq !== sequence || seen.has(reference.artifactId)) continue;
    const file = readNativeFileMetadata(sql, reference.artifactId);
    if (file?.kind !== 'generated' || file.version !== reference.artifactVersion || file.filename !== reference.filename
      || file.contentType !== reference.contentType || file.bytes !== reference.bytes || file.digest !== reference.digest) continue;
    files.push({ id: file.id, filename: file.filename });
    seen.add(file.id);
    if (files.length === 3) break;
  }
  return files;
}
