import type { SqlExecutor } from './workspace-store.js';

export const workspaceDirectory = '/workspace';

export function workspaceSessionSnapshot(header: { id: string } & Record<string, unknown>, eventCount: number, runtime: boolean) {
  // Harness omits saved sessions with no working directory from its list and
  // history reads. Supply the existing workspace mount for older transcripts.
  if (header.voiceTranscript !== true || !header.id.startsWith('voice-transcript-') || header.cwd !== undefined) {
    return { header, revision: String(eventCount) };
  }
  // The runtime's derived index reuses a stored header while its revision is
  // equal. Invalidate that projection without appending to the saved call.
  return { header: { ...header, cwd: workspaceDirectory }, revision: runtime ? `transcript-cwd:${eventCount}` : String(eventCount) };
}

export function readVoiceHistoryMetadata(sql: SqlExecutor) {
  const rows = sql.exec<{ id: string; updated_at: number | null; transcript_status: string | null }>(`
    SELECT session.id,
      (SELECT json_extract(event.event, '$.time') FROM office_events event
        WHERE event.session_id = session.id ORDER BY event.seq DESC LIMIT 1) AS updated_at,
      CASE WHEN json_extract(session.header, '$.voiceTranscript') = 1 THEN (
        SELECT json_extract(event.event, '$.data.status') FROM office_events event
        WHERE event.session_id = session.id AND json_extract(event.event, '$.type') = 'plugin:reagent.voice/transcript-status'
        ORDER BY event.seq DESC LIMIT 1
      ) END AS transcript_status
    FROM office_sessions session ORDER BY session.id DESC LIMIT 500
  `).toArray();
  return new Map(rows.map(row => [row.id, { updatedAt: row.updated_at, transcriptStatus: row.transcript_status }]));
}
