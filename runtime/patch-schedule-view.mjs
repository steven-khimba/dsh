import { createHash } from 'node:crypto';
import { Script } from 'node:vm';

// The pinned schedule package owns the catalogue, mutations, editor store and
// recurrence validation, but publishes only its Cordis `apply` entry point.
// Expose the presentation pieces already used by TaskManagerPage so Office can
// replace that one page without forking any schedule behaviour.
const upstreamHash = 'e4eb24442e7bdb7e7ff07dc1232739cd09f3ef8343f8f197e2c34b929084d911';
const marker = '/* DSH Office schedule presentation facade v1 */';
const exportAnchor = '\t\texports.apply = apply;\n\t\texports.inject = inject;';
const facade = [
  '\t\texports.__officeScheduleView = Object.freeze({',
  '\t\t\tTaskDetail,',
  '\t\t\tuseTaskDetail,',
  '\t\t\ttaskName,',
  '\t\t\ttaskNextRunAt,',
  '\t\t\ttaskSessionId,',
  '\t\t\tformatScheduleFrequency,',
  '\t\t\tnextRunParts,',
  '\t\t\tzoneLabel,',
  '\t\t\tuseRelativeClock',
  '\t\t});',
  exportAnchor,
].join('\n');

export function transformScheduleViewClient(source) {
  if (source.startsWith(marker)) return source;
  if (createHash('sha256').update(source).digest('hex') !== upstreamHash) {
    throw new Error('Harness schedule client changed from pinned 0.2.2-rc.1. Review the Office schedule facade before building.');
  }
  if (source.split(exportAnchor).length !== 2) {
    throw new Error('Harness schedule export anchor must occur exactly once.');
  }
  const result = source.replace(exportAnchor, facade);
  new Script(result, { filename: 'dsh-office-schedule-client.js' });
  return `${marker}\n${result}`;
}
