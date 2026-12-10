import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { isDirectExecution } from './guard-filesystem.mjs';
import { fixtureEnvironment } from './fixture-environment.mjs';

const require = createRequire(import.meta.url);
const EXPORT_ORIGIN = 'https://workspace-export.invalid';
const SHELL_ASSET = '/workspace-shell';
const EXPECTED_GLOBALS = new Set([
  '__DSH_BOOT__', '__DSH_REMOTE_ACCESS__', '__DSH_VISUALIZE_CONFIG__', '__DSH_DIRECTORY_PICKER_BACKEND__',
]);
const REQUIRED_ENTRIES = new Set([
  '@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-session', '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar', '@dsh-office/hosted-office',
  '@dsh-office/estate-agents', '@deepseek-ai/dsh-client-ui-directory-picker-browse',
]);
const REQUIRED_CHUNKS = new Set(['client.terminal.js', 'client.pdf.js', 'client.excel.js', 'client.frontmatter-fields.js']);
const REQUIRED_REACT_CHUNKS = new Set([
  'client.react.js', 'client.react-jsx-runtime.js', 'client.react-dom.js',
  'client.react-dom-client.js', 'client.react-virtual.js', 'client.rolldown-runtime.js',
]);

/** @typedef {{ id: string, url: string }} BootEntry */
/** @typedef {{ phase?: string, url: string, entries?: string[] }} BootBatch */
/** @typedef {{ release: { version: string }, rev: string, entries: BootEntry[], batches: BootBatch[] }} BootGraph */
/** @typedef {{ source: string, bytes: Buffer }} Bundle */
/** @typedef {{ source: string, bytes: Buffer, owner: string, fileName: string }} ChunkBundle */

/** @param {string | Buffer | Uint8Array} value */
const sha256 = value => createHash('sha256').update(value).digest('hex');
/** @param {string} value */
const htmlEscapeUrl = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

/** Read the native graph from the structured index injection. @param {string} html @returns {BootGraph} */
export function parseWorkspaceBootGraph(html) {
  const match = /globalThis\["__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\})<\/script>/u.exec(html);
  if (!match) throw new Error('Workspace shell export did not contain the native boot graph.');
  return /** @type {BootGraph} */ (JSON.parse(match[1]));
}

/** Replace both JSON and HTML-attribute forms of native plugin routes. @param {string} html @param {Map<string, string>} resources */
export function rewriteWorkspaceShellResources(html, resources) {
  let output = html;
  for (const [source, asset] of resources) {
    const escaped = htmlEscapeUrl(source);
    for (const attribute of ['src', 'href']) {
      output = output.replaceAll(`${attribute}="${escaped}"`, `${attribute}="${asset}"`);
    }
  }
  const table = JSON.stringify(Object.fromEntries(resources)).replaceAll('<', '\\u003c');
  const transport = `(()=>{const resources=${table};const loadBundle=url=>new Promise((resolve,reject)=>{const script=document.createElement("script");script.async=true;script.src=resources[url]??url;script.addEventListener("load",()=>{script.remove();resolve()},{once:true});script.addEventListener("error",()=>{script.remove();reject(new Error("workspace shell: bundle failed to load: "+url))},{once:true});document.head.append(script)});globalThis.__DSH_TRANSPORT__={...(globalThis.__DSH_TRANSPORT__??{}),loadBundle,resolveAsset:reference=>resources[reference]??reference}})()`;
  output = output.replace('</head>', `<script data-dsh-static-transport>${transport}</script></head>`);
  if (!output.includes('data-dsh-static-transport')) throw new Error('Workspace shell static transport was not installed.');
  return output;
}

/**
 * Find every package-relative client chunk named by one generated factory.
 * Harness factories use both eager `deps`/`provides` references and lazy
 * `require.async()` calls, so discovery must follow every quoted reference.
 * @param {string} source
 */
export function referencedClientChunks(source) {
  const pattern = /[`'"]\.\/(client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)[`'"]/gu;
  return [...new Set([...source.matchAll(pattern)].map(match => match[1]))];
}

/** @param {string} source */
export function registeredClientChunks(source) {
  const pattern = /\bchunk\s*:\s*[`'"](client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js)[`'"]/gu;
  return [...new Set([...source.matchAll(pattern)].map(match => match[1]))];
}

/** @param {BootEntry} row @param {string} fileName */
function nativeChunkUrl(row, fileName) {
  const marker = '/??';
  const resourceStart = row.url.indexOf(marker);
  const revisionStart = row.url.indexOf('&rev=', resourceStart + marker.length);
  if (resourceStart < 0 || revisionStart < 0 || row.url.slice(resourceStart + marker.length, revisionStart) !== `${row.id}/client.js`) {
    throw new Error(`Workspace shell cannot derive ${fileName} from ${row.url}.`);
  }
  return `${row.url.slice(0, resourceStart)}/${row.id}/${fileName}?${row.url.slice(revisionStart + 1)}`;
}

/** Fail closed if the capture is not the hosted, owner-authorised native shell. @param {string} html @param {BootGraph} graph @param {string} expectedVersion */
export function validateWorkspaceShellDocument(html, graph, expectedVersion) {
  if (graph?.release?.version !== expectedVersion) {
    throw new Error(`Workspace shell release ${String(graph?.release?.version)} does not match pinned ${expectedVersion}.`);
  }
  if (typeof graph.rev !== 'string' || !/^[a-f0-9]{12}$/u.test(graph.rev)) throw new Error('Workspace shell graph revision is invalid.');
  if (!Array.isArray(graph.entries) || !Array.isArray(graph.batches)) throw new Error('Workspace shell graph is incomplete.');
  const roster = graph.entries.map(entry => entry.id);
  if (new Set(roster).size !== roster.length) throw new Error('Workspace shell graph contains duplicate entries.');
  for (const id of REQUIRED_ENTRIES) if (!roster.includes(id)) throw new Error(`Workspace shell graph is missing ${id}.`);
  if (!html.includes('globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}')) {
    throw new Error('Workspace shell did not advertise the hosted browse directory picker.');
  }
  const batched = graph.batches.flatMap(batch => batch.entries ?? []);
  assert.deepEqual(new Set(batched), new Set(roster), 'Workspace shell batches do not cover the exact graph roster.');
  for (const row of [...graph.entries, ...graph.batches]) {
    if (typeof row.url !== 'string' || !row.url.startsWith('plugins/')) {
      throw new Error(`Workspace shell graph has an invalid plugin URL for ${String('id' in row ? row.id : row.phase)}.`);
    }
  }
  const globals = new Set([...html.matchAll(/globalThis\["([^"]+)"\]/gu)].map(match => match[1]));
  assert.deepEqual(globals, EXPECTED_GLOBALS, 'Workspace shell index injections changed unexpectedly.');
  if (!html.includes('globalThis["__DSH_REMOTE_ACCESS__"] = {"type":"baseline","owner":true}')) {
    throw new Error('Workspace shell is not an owner-authorised native index.');
  }
  if (/<script[^>]+src=["'][^"']*(?:https?:)?\/\//iu.test(html)) throw new Error('Workspace shell includes a remote script.');
  return roster;
}

async function freePort() {
  const server = createNetServer();
  server.unref();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise(undefined));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a workspace shell fixture port.');
  await new Promise((resolvePromise, reject) => { server.close(error => error ? reject(error) : resolvePromise(undefined)); });
  return address.port;
}

/** @param {number} port */
function startGatewayFixture(port) {
  /** @type {string[]} */
  const unexpected = [];
  /** @type {Map<string, unknown>} */
  const units = new Map();
  /** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
  const handleRequest = async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://fixture.invalid');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const body = bytes.length ? /** @type {{ id?: unknown, method?: string, tables?: string[], name?: string }} */ (JSON.parse(bytes.toString('utf8'))) : undefined;
      let result;
      if (url.pathname.startsWith('/mcp/') && request.method === 'POST') {
        if (body?.id === undefined) { response.writeHead(202); response.end(); return; }
        result = { jsonrpc: '2.0', id: body.id, result: body.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'workspace-shell-export', version: '1' } }
          : body.method === 'tools/list' ? { tools: [] } : {} };
      } else if (url.pathname.startsWith('/mcp/') && request.method === 'GET') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      } else if (url.pathname === '/crm/v1/openapi.json' && request.method === 'GET') {
        // No CRM tenant exists in this build fixture. The runtime treats 403
        // as the explicit, supported "contract unavailable" result.
        response.writeHead(403);
        response.end();
        return;
      } else if (url.pathname === '/units/open' && request.method === 'POST') {
        if (!body?.name) throw new Error('Workspace shell unit fixture requires a unit name.');
        result = { tables: Object.fromEntries((body?.tables ?? []).map(name => [name, {}])), global: null };
        units.set(body.name, result);
      } else if (url.pathname.startsWith('/units/') && request.method === 'GET' && units.has(url.pathname.slice('/units/'.length))) {
        result = units.get(url.pathname.slice('/units/'.length));
      } else if (url.pathname.startsWith('/units/') && request.method === 'POST' && units.has(url.pathname.slice('/units/'.length))) {
        // A fresh native profile records its empty default workspace. This
        // fixture acknowledges that write without retaining customer or
        // durable state; only the composed browser graph is exported.
        result = { ok: true };
      } else if (url.pathname === '/sessions' && request.method === 'GET') result = [];
      else if (url.pathname === '/files' && request.method === 'GET') result = [];
      else if (url.pathname === '/models' && request.method === 'GET') result = { data: [{ id: 'deepseek-flash' }] };
      else {
        unexpected.push(`${request.method} ${url.pathname}`);
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('Workspace shell export fixture route missing');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain' });
      response.end(error instanceof Error ? error.message : String(error));
    }
  };
  const server = createServer((request, response) => {
    handleRequest(request, response).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
      response.writeHead(500, { 'content-type': 'text/plain' });
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolvePromise({ server, unexpected }));
  });
}

/** @param {string} origin @param {import('node:child_process').ChildProcess} child @param {() => string} output @param {number} [timeoutMs] */
async function waitForReady(origin, child, output, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Workspace shell fixture exited before readiness.\n${output()}`);
    try {
      const response = await fetch(`${origin}/__bridge/ready`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
      last = await response.text();
    } catch (error) { last = error instanceof Error ? error.message : String(error); }
    await new Promise(resolvePromise => { setTimeout(resolvePromise, 100); });
  }
  throw new Error(`Timed out waiting for workspace shell fixture: ${String(last ?? 'unknown')}\n${output()}`);
}

/** @param {import('node:http').Server} server */
async function closeServer(server) {
  server.closeAllConnections();
  await new Promise(resolvePromise => { server.close(() => { resolvePromise(undefined); }); });
}

/** @param {import('node:child_process').ChildProcess | undefined} child @param {string} origin */
async function stopFixture(child, origin) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await fetch(`${origin}/__bridge/stop`, { method: 'POST', signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').then(() => true);
  if (await Promise.race([exited, new Promise(resolvePromise => { setTimeout(() => { resolvePromise(false); }, 5_000); })])) return;
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  } else child.kill('SIGTERM');
  if (await Promise.race([exited, new Promise(resolvePromise => { setTimeout(() => { resolvePromise(false); }, 5_000); })])) return;
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  } else child.kill('SIGKILL');
  await exited;
}

/** @param {string} source @param {string} destination */
async function copyFrontendDist(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name === 'index.html' || entry.name === 'preview.html' || entry.name === 'preview' || entry.name.endsWith('.map')) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) await copyFrontendDist(from, to);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

/** @template T, R @param {T[]} values @param {number} limit @param {(value: T, index: number) => Promise<R>} operation @returns {Promise<R[]>} */
async function mapLimit(values, limit, operation) {
  /** @type {R[]} */
  const result = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      result[index] = await operation(values[index], index);
    }
  }));
  return result;
}

/** Build a static carrier for the real Harness shell; runtime APIs remain container-owned. */
/** @param {{ root?: string }} [options] */
export async function exportWorkspaceShell({ root = resolve('.') } = {}) {
  const upstream = /** @type {{ npmVersion: string }} */ (JSON.parse(await readFile(join(root, 'upstream.lock.json'), 'utf8')));
  const npmLock = /** @type {{ packages?: Record<string, { version?: string }> } | null} */ (JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')));
  const lockedVersion = npmLock?.packages?.['node_modules/@deepseek-ai/dsh']?.version;
  if (typeof upstream.npmVersion !== 'string' || lockedVersion !== upstream.npmVersion) {
    throw new Error('The container’s locked @deepseek-ai/dsh version does not match the Harness pin in upstream.lock.json.');
  }
  const temp = await mkdtemp(join(tmpdir(), 'dsh-workspace-shell-'));
  const home = join(temp, 'home');
  const workspace = join(temp, 'workspace');
  await mkdir(workspace, { recursive: true });
  const [bridgePort, nativePort, gatewayPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const bridgeOrigin = `http://127.0.0.1:${bridgePort}`;
  const { server: fixture, unexpected } = await startGatewayFixture(gatewayPort);
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child;
  let output = '';
  try {
    child = spawn(process.execPath, ['runtime/bridge.mjs'], {
      cwd: root,
      detached: true,
      env: {
        ...fixtureEnvironment(),
        DSH_HOME: home,
        OFFICE_WORKSPACE_ROOT: workspace,
        OFFICE_GATEWAY: `http://127.0.0.1:${gatewayPort}`,
        OFFICE_PUBLIC_URL: EXPORT_ORIGIN,
        OFFICE_ACCOUNT_URL: `${EXPORT_ORIGIN}/account`,
        OFFICE_BRIDGE_HOST: '127.0.0.1',
        OFFICE_BRIDGE_PORT: String(bridgePort),
        OFFICE_NATIVE_PORT: String(nativePort),
        DSH_TELEMETRY_DISABLED: '1',
        // The hosted browser is remote from its headless Container. An
        // inherited SSH marker drives the upstream auto seam through the same
        // documented `browse` branch on every build host, including macOS.
        SSH_CONNECTION: 'workspace-shell-export 0 0 0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', chunk => {
      output = `${output}${chunk.toString().replace(/([?&]token=)[^\s&]+/gu, '$1[redacted]')}`.slice(-40_000);
    });
    await waitForReady(bridgeOrigin, child, () => output);
    const response = await fetch(`${bridgeOrigin}/`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Workspace shell index returned HTTP ${response.status}.`);
    const sourceHtml = await response.text();
    const graph = parseWorkspaceBootGraph(sourceHtml);
    const roster = validateWorkspaceShellDocument(sourceHtml, graph, upstream.npmVersion);
    if (sourceHtml.includes(temp) || /([?&]token=)|OFFICE_GATEWAY_PLACEHOLDER|container-identity-is-verified|set-cookie/iu.test(sourceHtml)) {
      throw new Error('Workspace shell index contains runtime-local or secret material.');
    }
    const buildDigest = sha256(JSON.stringify(graph)).slice(0, 20);
    const assetPrefix = `/office-assets/native/${buildDigest}`;
    const sourceUrls = [...new Set([...graph.entries, ...graph.batches].map(row => row.url))];
    const nativeRoot = join(root, 'dist/frontend/office-assets/native');
    const outputRoot = join(root, 'dist/frontend', assetPrefix);
    await rm(nativeRoot, { recursive: true, force: true });
    const webPackage = dirname(require.resolve('@deepseek-ai/dsh-web-frontend/package.json'));
    await copyFrontendDist(join(webPackage, 'dist'), outputRoot);
    const rawBundles = await mapLimit(sourceUrls, 6, async source => {
      const resource = await fetch(new URL(source, `${bridgeOrigin}/`), { signal: AbortSignal.timeout(30_000) });
      if (!resource.ok) throw new Error(`Workspace shell resource ${source} returned HTTP ${resource.status}.`);
      const bytes = Buffer.from(await resource.arrayBuffer());
      if (!bytes.length || !bytes.includes(Buffer.from('window.__ModuleLoader__.load'))) throw new Error(`Workspace shell resource ${source} is not a client bundle.`);
      return { source, bytes };
    });
    /** @type {ChunkBundle[]} */
    const chunks = [];
    for (const row of graph.entries) {
      const entry = rawBundles.find(bundle => bundle.source === row.url);
      if (!entry) throw new Error(`Workspace shell did not fetch the individual bundle for ${row.id}.`);
      const entrySource = entry.bytes.toString('utf8');
      // Some package entries concatenate their own chunk factories. Those are
      // already registered when the entry executes and have no separate URL.
      const seen = new Set(registeredClientChunks(entrySource));
      const queue = referencedClientChunks(entrySource).filter(fileName => !seen.has(fileName));
      while (queue.length) {
        const fileName = queue.shift();
        if (!fileName) continue;
        if (seen.has(fileName)) continue;
        seen.add(fileName);
        const source = nativeChunkUrl(row, fileName);
        const response = await fetch(new URL(source, `${bridgeOrigin}/`), { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`Workspace shell chunk ${source} returned HTTP ${response.status}.`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.includes(Buffer.from(`chunk:\`${fileName}\``)) && !bytes.includes(Buffer.from(`chunk:"${fileName}"`))) {
          throw new Error(`Workspace shell chunk ${source} did not register its expected filename.`);
        }
        chunks.push({ source, bytes, owner: row.id, fileName });
        const chunkSource = bytes.toString('utf8');
        for (const registered of registeredClientChunks(chunkSource)) seen.add(registered);
        for (const dependency of referencedClientChunks(chunkSource)) if (!seen.has(dependency)) queue.push(dependency);
      }
    }
    const chunkNames = new Set(chunks.map(chunk => chunk.fileName));
    for (const fileName of REQUIRED_CHUNKS) if (!chunkNames.has(fileName)) throw new Error(`Workspace shell did not discover required lazy chunk ${fileName}.`);
    for (const fileName of REQUIRED_REACT_CHUNKS) {
      if (!chunks.some(chunk => chunk.owner === '@deepseek-ai/dsh-client-ui-react' && chunk.fileName === fileName)) {
        throw new Error(`Workspace shell did not discover required React chunk ${fileName}.`);
      }
    }
    const packageAssetPattern = /\bplugins\/(?:@[^/`'"]+\/[^/`'"]+|[^/`'"]+)\/assets\/[A-Za-z0-9%+_.@/-]+/gu;
    const packageAssetSources = [...new Set([...rawBundles, ...chunks].flatMap(bundle => [...bundle.bytes.toString('utf8').matchAll(packageAssetPattern)].map(match => match[0])))];
    const packageAssets = await mapLimit(packageAssetSources, 4, async source => {
      const resource = await fetch(new URL(source, `${bridgeOrigin}/`), { signal: AbortSignal.timeout(30_000) });
      if (!resource.ok) throw new Error(`Workspace shell package asset ${source} returned HTTP ${resource.status}.`);
      const bytes = Buffer.from(await resource.arrayBuffer());
      const digest = sha256(bytes);
      const suffix = extname(new URL(source, `${bridgeOrigin}/`).pathname).replace(/[^.A-Za-z0-9]/gu, '');
      const asset = `${assetPrefix}/package-asset-${digest.slice(0, 24)}${suffix}`;
      const target = join(root, 'dist/frontend', asset);
      await writeFile(target, bytes);
      return { kind: 'package-asset', source, asset, sha256: digest, bytes: bytes.length };
    });
    const pluginResources = await mapLimit([
      ...rawBundles.map(bundle => ({ kind: 'plugin', ...bundle })),
      ...chunks.map(bundle => ({ kind: 'chunk', ...bundle })),
    ], 6, async ({ kind, source, bytes }) => {
      const digest = sha256(bytes);
      const asset = `${assetPrefix}/${kind}-${digest.slice(0, 24)}.js`;
      await writeFile(join(root, 'dist/frontend', asset), bytes);
      return { kind, source, asset, sha256: digest, bytes: bytes.length };
    });
    const resources = [...pluginResources, ...packageAssets];
    const resourceMap = new Map(pluginResources.map(resource => [resource.source, resource.asset]));
    for (const resource of packageAssets) resourceMap.set(resource.source, resource.asset);
    let html = rewriteWorkspaceShellResources(sourceHtml, resourceMap);
    // Harness constructs RPC and WebSocket routes relative to document.baseURI
    // (`api/...` and the stream path). Keep that base at the workspace root;
    // move only the stock Web distribution resources to the immutable prefix.
    html = html.replace(/(\b(?:src|href)=["'])\.\/([^"']+)(["'])/gu, `$1${assetPrefix}/$2$3`);
    html = html.replace('<base href="./">', '<base href="/">');
    if (!html.includes('<base href="/">') || /\b(?:src|href)=["']\.\//u.test(html)) {
      throw new Error('Workspace shell base or static resource URLs were not rewritten.');
    }
    html = html.replaceAll(`${EXPORT_ORIGIN}/account#work`, '/account#work');
    const nativeRecovery = '"generationReadyTimeoutMs":15000';
    if (!html.includes(nativeRecovery)) throw new Error('Workspace shell connection recovery contract changed unexpectedly.');
    html = html.replace(nativeRecovery, '"generationReadyTimeoutMs":150000');
    for (const batch of graph.batches) {
      if (html.includes(`src="${htmlEscapeUrl(batch.url)}"`) || html.includes(`href="${htmlEscapeUrl(batch.url)}"`)) {
        throw new Error(`Workspace shell HTML still directly loads ${batch.url}.`);
      }
    }
    await writeFile(join(root, 'dist/frontend/workspace-shell.html'), html);
    const profileHash = createHash('sha256');
    for (const name of ['package.json', 'cordis.yml', 'cordis.patch.yml']) {
      const bytes = await readFile(join(home, 'profiles/hosted-office', name));
      profileHash.update(`${name}\0${bytes.length}\0`).update(bytes);
    }
    const manifest = {
      version: 1, shell: SHELL_ASSET, shellSha256: sha256(html), assetPrefix,
      release: graph.release, profileHash: profileHash.digest('hex'), graphRev: graph.rev,
      graphHash: sha256(JSON.stringify(graph)), entries: roster, resources,
    };
    await writeFile(join(root, 'dist/frontend-build/workspace-shell.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    if (unexpected.length) throw new Error(`Workspace shell fixture made unexpected requests: ${unexpected.join(', ')}`);
    return manifest;
  } finally {
    await stopFixture(child, bridgeOrigin).catch(() => undefined);
    await closeServer(fixture).catch(() => undefined);
    await rm(temp, { recursive: true, force: true });
  }
}

if (isDirectExecution(import.meta.url)) await exportWorkspaceShell();
