import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const marker = '/* Reagent temporary voice privacy */';
const prelude = `${marker}
const officeVoiceId = id => typeof id === "string" && /^voice-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
`;

const patches = {
  '@deepseek-ai/dsh-session-query': {
    upstream: '0fb9f6cf49c88e5278c8a43a1a3eeb2c1a78a92e8810d395d359a8697785728a',
    replacements: [
      ['for (const session of this._ctx.sessions.list()) {', 'for (const session of this._ctx.sessions.list()) {\n\t\t\tif (officeVoiceId(session.id)) continue;'],
      ['async load(sessionId, signal) {', 'async load(sessionId, signal) {\n\t\tif (officeVoiceId(sessionId)) throw notFound$1(sessionId);'],
      ['for (const id of ids) {\n\t\t\tconst session = this._ctx.sessions.get(id);', 'for (const id of ids) {\n\t\t\tif (officeVoiceId(id)) {\n\t\t\t\tresolved.set(id, { sessionId: id, status: "rejected", reason: notFound$1(id) });\n\t\t\t\tcontinue;\n\t\t\t}\n\t\t\tconst session = this._ctx.sessions.get(id);'],
      ['async read(sessionId, options = {}) {', 'async read(sessionId, options = {}) {\n\t\tif (officeVoiceId(sessionId)) throw notFound(sessionId);'],
    ],
  },
  '@deepseek-ai/dsh-session-query-sqlite': {
    upstream: '30e98a557f7f60502459454e86b21c4cb97632e1be71f477337054eaf986b197',
    replacements: [
      ['this.ctx.sessions.list().map((session) => session.id)', 'this.ctx.sessions.list().filter((session) => !officeVoiceId(session.id)).map((session) => session.id)'],
      ['for (const session of this.ctx.sessions.list()) {\n\t\t\t\tconst observed', 'for (const session of this.ctx.sessions.list()) {\n\t\t\t\tif (officeVoiceId(session.id)) continue;\n\t\t\t\tconst observed'],
    ],
  },
  '@deepseek-ai/dsh-session-projection-cache': {
    upstream: 'faf307dce5db2fb7ff58b4c7d9e544fc7cad5de2f270a89326a8d7bb2bda9c80',
    replacements: [
      ['async put(id, identity, rows) {', 'async put(id, identity, rows) {\n\t\tif (officeVoiceId(id)) return;'],
    ],
  },
  '@deepseek-ai/dsh-api-session-controller': {
    upstream: 'b67ec344710c2584060148a28e2b64d4e6a7c08c00d150db172c45465de05092',
    replacements: [
      ['async resolve(sessionId, observation) {', 'async resolve(sessionId, observation) {\n\t\tif (officeVoiceId(sessionId)) return { error: new RemoteError("session/not-found", "Session is unavailable", { sessionId }) };'],
      ['ctx.sessionProjections.onEventChanged((session, changes, seq) => {\n\t\t\tthis.broadcast(', 'ctx.sessionProjections.onEventChanged((session, changes, seq) => {\n\t\t\tif (officeVoiceId(session.id)) return;\n\t\t\tthis.broadcast('],
      ['const sessions = this.ctx.sessions.list();', 'const sessions = this.ctx.sessions.list().filter((session) => !officeVoiceId(session.id));'],
      ['function resolveSessionResource(input) {\n\tconst { args, parameters } = input;', 'function resolveSessionResource(input) {\n\tconst savedOnly = id => {\n\t\tif (officeVoiceId(id)) throw new RemoteError("session/not-found", "Session is unavailable", {});\n\t\treturn id;\n\t};\n\tconst { args, parameters } = input;'],
      ['return args[sessionParameter.wire];', 'return savedOnly(args[sessionParameter.wire]);'],
      ['return request.sessionId ?? (address === void 0 ? void 0 : address.kind === "session" ? address.sessionId : address.childSessionId);', 'if (address !== void 0 && address.kind !== "session") savedOnly(address.parentSessionId);\n\t\treturn savedOnly(request.sessionId ?? (address === void 0 ? void 0 : address.kind === "session" ? address.sessionId : address.childSessionId));'],
      ...[
        ['api-session/added", this.listState.summaryFor(session)', 'session.id'],
        ['api-session/removed", session.id', 'session.id'],
        ['api-session/status", agent.id, status === "running"', 'agent.id'],
        ['api-session/error", agent.id, errorChain(error)', 'agent.id'],
        ['api-session/activity", session.id, event.time', 'session.id'],
      ].map(([event, id]) => [`ctx.emit("${event});`, `if (!officeVoiceId(${id})) ctx.emit("${event});`]),
      ['if (ctx.sessions.get(agent.id) === agent.session) ctx.emit("api-session/added"', 'if (!officeVoiceId(agent.id) && ctx.sessions.get(agent.id) === agent.session) ctx.emit("api-session/added"'],
    ],
  },
};

/** @param {string} source @param {keyof typeof patches} packageName */
export function patchLiveVoicePrivacySource(source, packageName) {
  const { upstream, replacements } = patches[packageName];
  if (source.includes(marker)) {
    if (!source.startsWith(prelude) || !replacements.every(([, after]) => source.includes(after))) {
      throw new Error(`${packageName}: incomplete temporary voice privacy patch`);
    }
    return source;
  }
  if (createHash('sha256').update(source).digest('hex') !== upstream) {
    throw new Error(`${packageName}: review temporary voice privacy against the pinned Harness version`);
  }
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) throw new Error(`${packageName}: expected one temporary voice privacy anchor for ${before.split('\n')[0]}`);
    source = source.replace(before, () => after);
  }
  return prelude + source;
}

export async function patchLiveVoicePrivacy() {
  const names = /** @type {Array<keyof typeof patches>} */ (Object.keys(patches));
  await Promise.all(names.map(async name => {
    const url = new URL(import.meta.resolve(name));
    const source = await readFile(url, 'utf8');
    const next = patchLiveVoicePrivacySource(source, name);
    if (next !== source) await writeFile(url, next);
  }));
}
