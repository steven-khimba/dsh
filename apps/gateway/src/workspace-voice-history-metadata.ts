import { z } from 'zod';
import type { SqlExecutor } from './workspace-store.js';

export const workspaceDirectory = '/workspace';

export function isVoiceTranscriptHeader(header: { id: string } & Record<string, unknown>) {
  return header.voiceTranscript === true && header.id.startsWith('voice-transcript-');
}

export function workspaceSessionSnapshot(header: { id: string } & Record<string, unknown>, eventCount: number, runtime: boolean) {
  if (!isVoiceTranscriptHeader(header)) return { header, revision: String(eventCount) };
  // Harness omits saved sessions with no working directory from its list and
  // history reads. Supply the existing workspace mount for older transcripts.
  const projected = header.cwd === undefined ? { ...header, cwd: workspaceDirectory } : header;
  // The derived index also caches event projections. The runtime can refresh
  // them without appending or renumbering messages in the saved call.
  return { header: projected, revision: runtime ? `transcript-v2:${eventCount}` : String(eventCount) };
}

const legacyAssistantTranscript = z.looseObject({
  type: z.literal('assistant/message'),
  data: z.looseObject({
    voiceTranscript: z.looseObject({ turn: z.number().int().nonnegative() }),
    turn: z.undefined().optional(), step: z.undefined().optional(), stream: z.undefined().optional(),
  }),
});

export function voiceTranscriptSettlement(turn: number) {
  return { turn, step: 0, stream: [] };
}

export function voiceTranscriptRuntimeEvent(event: unknown): unknown {
  const legacy = legacyAssistantTranscript.safeParse(event).data;
  return legacy ? { ...legacy, data: { ...legacy.data, ...voiceTranscriptSettlement(legacy.data.voiceTranscript.turn) } } : event;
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
