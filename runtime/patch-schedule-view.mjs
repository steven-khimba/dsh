import { createHash } from 'node:crypto';
import { Script } from 'node:vm';

// The pinned schedule package owns the catalogue, mutations, editor store and
// recurrence validation, but publishes only its Cordis `apply` entry point.
// Expose the presentation pieces already used by TaskManagerPage so Office can
// replace that one page without forking any schedule behaviour.
const upstreamHash = '2d32c116c58ed155e0b2f0fa4a2881e55a9bb063358aebb9f52ca74c57543bcd';
const marker = '/* DSH Office schedule presentation facade v4 alpha.3 */';
const exportAnchor = 'exports.apply=apply;exports.inject=inject;';
const guidedHeaderAnchor = ']})]}),(0,react_jsx_runtime.jsxs)(`div`,{ref:scrollRef';
const guidedFooterAnchor = '}),(tab===`rule`||dirty)&&(0,react_jsx_runtime.jsxs)(`footer`';
const facade = [
  'exports.__officeScheduleView=Object.freeze({',
  'TaskDetail,',
  'useTaskDetail,',
  'taskName,',
  'taskNextRunAt,',
  'taskSessionId,',
  'formatScheduleFrequency,',
  'nextRunParts,',
  'zoneLabel,',
  'useRelativeClock',
  '});',
  exportAnchor,
].join('');

/** @param {string} source */
export function transformScheduleViewClient(source) {
  if (source.startsWith(marker)) return source;
  if (createHash('sha256').update(source).digest('hex') !== upstreamHash) {
    throw new Error('Harness schedule client changed from pinned 0.2.3-alpha.3. Review the Office schedule facade before building.');
  }
  if (source.split(exportAnchor).length !== 2) {
    throw new Error('Harness schedule export anchor must occur exactly once.');
  }
  if (source.split(guidedHeaderAnchor).length !== 2 || source.split(guidedFooterAnchor).length !== 2) {
    throw new Error('Harness schedule detail layout changed from pinned 0.2.3-alpha.3. Review the guided editor slots before building.');
  }
  const result = source
    .replace(guidedHeaderAnchor, `]})]}),props.guidedHeader,(0,react_jsx_runtime.jsxs)(\`div\`,{ref:scrollRef`)
    .replace(guidedFooterAnchor, `}),props.guidedFooter,(tab===\`rule\`||dirty)&&(0,react_jsx_runtime.jsxs)(\`footer\``)
    .replace(exportAnchor, facade);
  new Script(result, { filename: 'dsh-office-schedule-client.js' });
  return `${marker}\n${result}`;
}
