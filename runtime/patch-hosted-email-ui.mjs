import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const EXPECTED_SOURCE_DIGEST = 'ebd5f6a15d57b7ffc771e81b6fec848e189ef1ad5535b0a2cdc0bbd9e6a53285';
const PATCH_SPEC = JSON.stringify({
  version: 2,
  tabs: ['mailbox', 'drafts'],
  actions: ['compose'],
  hiddenPanels: ['contacts', 'accounts', 'rules', 'tasks'],
  defaultMailboxView: '3pane',
  draftSelection: 'single',
});
const PATCH_DIGEST = createHash('sha256').update(PATCH_SPEC).digest('hex');
const MARKER = `/* DSH Office hosted email UI patch sha256=${PATCH_DIGEST} */`;
const ANY_MARKER = /\/\* DSH Office hosted email UI patch sha256=[a-f\d]{64} \*\//u;

/** @param {string} source */
function digest(source) {
  return createHash('sha256').update(source).digest('hex');
}

/** @param {string} source @param {string} before @param {string} after @param {string} label */
function replaceOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) throw new Error(`${label}: expected one patch anchor, found ${count}`);
  return source.replace(before, () => after);
}

/** @param {string} source @param {string} start @param {string} end @param {string} replacement @param {string} label */
function replaceDelimitedOnce(source, start, end, replacement, label) {
  const starts = source.split(start).length - 1;
  const ends = source.split(end).length - 1;
  if (starts !== 1 || ends !== 1) {
    throw new Error(`${label}: expected one delimited patch anchor, found ${starts} starts and ${ends} ends`);
  }
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`${label}: patch boundary is incomplete`);
  return `${source.slice(0, from)}${replacement}${source.slice(to + end.length)}`;
}

/** @param {string} source */
function assertPatched(source) {
  if (!source.includes(MARKER)) throw new Error('dsh-email: hosted UI patch marker is missing or stale.');
  const required = [
    'const tabs = [\n                { id: "mailbox", label: dt("\u6536\u53d1\u90ae\u4ef6", "Mailbox") },\n                { id: "drafts", label: dt("\u8349\u7a3f", "Drafts") },\n            ];',
    'const selected = workbench ? emailActiveTab : emailSettingsActiveTab;\n                return selected === "drafts" ? "drafts" : "mailbox";',
    'false && h("div", panel("contacts")',
    'false && h("div", panel("accounts")',
    'false && h("div", panel("rules")',
    'false && h("div", panel("tasks")',
    'false && h(W.Button, { key: "courier"',
    'onConfigure: () => setTab("mailbox")',
    "return VIEW_MODES.includes(value) ? value : '3pane';",
    "gridTemplateColumns: 'minmax(0, 1fr)'",
  ];
  const missing = required.filter(fingerprint => !source.includes(fingerprint));
  if (missing.length !== 0 || source.includes('className: draftCss.batchBar') || source.includes('onChange: value => toggleDraftChecked(draft.id, value)')) {
    throw new Error('dsh-email: hosted UI patch is incomplete; restore the pinned package.');
  }
  return source;
}

/** Restrict the stock plugin workbench to the hosted Email product surface. @param {string} source */
export function patchHostedEmailClientSource(source) {
  const marker = source.match(ANY_MARKER)?.[0];
  if (marker !== undefined) {
    if (marker !== MARKER) throw new Error('dsh-email: hosted UI patch manifest is stale; restore the pinned package.');
    return assertPatched(source);
  }
  if (digest(source) !== EXPECTED_SOURCE_DIGEST) {
    throw new Error('dsh-email changed from pinned 1.0.1; review the hosted Email UI projection before building.');
  }

  let next = replaceOnce(source, '// Generated: shared optional update controls; edit the original client templates.\n',
    `// Generated: shared optional update controls; edit the original client templates.\n${MARKER}\n`, 'hosted email marker');
  next = replaceOnce(next,
    '            const [tab, setTab] = useState(workbench ? emailActiveTab : emailSettingsActiveTab);',
    '            const [tab, setTab] = useState(() => {\n                const selected = workbench ? emailActiveTab : emailSettingsActiveTab;\n                return selected === "drafts" ? "drafts" : "mailbox";\n            });',
    'hosted email initial tab');
  next = replaceDelimitedOnce(next,
    '            const tabs = [',
    '            ];\n            const panel = value => ({',
    '            const tabs = [\n                { id: "mailbox", label: dt("\u6536\u53d1\u90ae\u4ef6", "Mailbox") },\n                { id: "drafts", label: dt("\u8349\u7a3f", "Drafts") },\n            ];\n            const panel = value => ({',
    'hosted email tabs');
  next = replaceDelimitedOnce(next,
    '            const mailTourSteps = [',
    '            ];\n            return __stardustUpdatesInlinePage',
    `            const mailTourSteps = [
                {
                    id: "filter",
                    selector: '[data-tour="mail-filter"]',
                    fallback: "#" + tabId + "-tab-mailbox",
                    side: "bottom",
                    title: dt("\u641c\u7d22\u4e0e\u5feb\u901f\u7b5b\u9009\u6765\u4fe1", "Filter & inspect mail"),
                    desc: dt("\u5728\u300c\u6536\u53d1\u90ae\u4ef6\u300d\u6309\u5173\u952e\u8bcd\u3001\u53ea\u770b\u672a\u8bfb\u6216\u672c\u9875\u6709\u9644\u4ef6\u5feb\u901f\u9501\u5b9a\u91cd\u70b9\u6765\u4fe1\uff0c\u70b9\u5f00\u5373\u53ef\u9605\u8bfb\u4e0e\u4e0b\u8f7d\u9644\u4ef6\u3002", "Filter by keyword, Unread only, or Attachments in Mailbox to focus on priority messages."),
                },
                {
                    id: "ai-draft",
                    selector: "#" + tabId + "-tab-drafts",
                    side: "bottom",
                    title: dt("\u8ba9 AI \u6c47\u603b\u672a\u8bfb\u6216\u8d77\u8349\u56de\u590d", "Summarize or draft replies with AI"),
                    desc: dt("\u590d\u5236\u4e0b\u65b9\u6307\u4ee4\u53d1\u5230\u5bf9\u8bdd\uff0c\u52a9\u624b\u4f1a\u81ea\u52a8\u68b3\u7406\u5f85\u529e\u6216\u628a\u56de\u590d\u8349\u7a3f\u5b58\u8fdb\u300c\u8349\u7a3f\u300d\u9875\u4f9b\u4f60\u6838\u5bf9\uff0c\u7edd\u4e0d\u4f1a\u672a\u7ecf\u786e\u8ba4\u64c5\u81ea\u53d1\u4fe1\u3002", "Copy the prompt below into chat — AI summarizes mail or saves reply drafts in Drafts without sending automatically."),
                    prompt: dt("\u6c47\u603b\u672a\u8bfb\u91cd\u8981\u90ae\u4ef6\u5e76\u5217\u51fa\u5f85\u56de\u590d\u4e8b\u9879\uff0c\u5148\u4e0d\u8981\u53d1\u9001\u4efb\u4f55\u90ae\u4ef6\u3002", "Summarize important unread mail and list replies needed (do not send)."),
                    promptLabel: dt("\u590d\u5236\uff1a\u6c47\u603b\u672a\u8bfb\u4e0e\u5f85\u529e", "Copy: Summarize unread"),
                },
                {
                    id: "compose",
                    selector: '[data-tour="mail-compose"]',
                    fallback: "#" + tabId + "-tab-drafts",
                    side: "bottom",
                    title: dt("\u4eba\u5de5\u6838\u5bf9\u53d1\u9001", "Review before sending"),
                    desc: dt("\u70b9\u300c\u5199\u90ae\u4ef6\u300d\u6216\u5728\u300c\u8349\u7a3f\u300d\u786e\u8ba4\u6536\u4ef6\u4eba\u4e0e\u9644\u4ef6\u540e\u624b\u52a8\u53d1\u9001\u3002", "Compose or send from Drafts after checking recipients and attachments."),
                },
            ];
            return __stardustUpdatesInlinePage`,
    'hosted email tour');
  next = replaceOnce(next, '                    h(W.Button, { key: "courier",',
    '                    false && h(W.Button, { key: "courier",', 'hosted email courier action');
  for (const panel of ['contacts', 'rules', 'tasks', 'accounts']) {
    next = replaceOnce(next, `                h("div", panel("${panel}")`,
      `                false && h("div", panel("${panel}")`, `hosted email ${panel} panel`);
  }
  next = replaceOnce(next, 'onConfigure: () => setTab("accounts")',
    'onConfigure: () => setTab("mailbox")', 'hosted email configure action');
  next = replaceOnce(next, "    return VIEW_MODES.includes(value) ? value : 'desk';\n  } catch {\n    return 'desk';",
    "    return VIEW_MODES.includes(value) ? value : '3pane';\n  } catch {\n    return '3pane';", 'hosted email default view');
  // The hosted browser policy authorises individual draft deletion only.
  next = replaceDelimitedOnce(next,
    "        h('div', { className: draftCss.batchBar },", '        data.drafts.map(draft => {',
    '        data.drafts.map(draft => {', 'hosted email batch action bar');
  next = replaceDelimitedOnce(next,
    '          const isChecked = checkedSet.has(draft.id);',
    '            onChange: value => toggleDraftChecked(draft.id, value),\n          })),',
    `          return h('div', {
            key: draft.id,
            className: draftCss.draftRow,
            style: { gridTemplateColumns: 'minmax(0, 1fr)' },
            'data-dsh-row': '',
            'data-active': selected?.id === draft.id ? 'true' : 'false',
          },`, 'hosted email individual draft rows');
  new Script(next, { filename: 'dsh-email/lib/client.js' });
  return assertPatched(next);
}

export async function patchHostedEmailUi(path = new URL(import.meta.resolve('dsh-email/client'))) {
  const original = await readFile(path, 'utf8');
  const patched = patchHostedEmailClientSource(original);
  if (patched !== original) await writeFile(path, patched);
}
