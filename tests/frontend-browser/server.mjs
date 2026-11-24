import { build } from 'esbuild';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const port = Number.parseInt(process.argv[2] ?? '4387', 10);
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid frontend browser proof port.');

const entry = fileURLToPath(new URL('./bridge-harness.ts', import.meta.url));
const bundle = await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  sourcemap: 'inline',
  write: false,
});
const browserSource = bundle.outputFiles[0]?.text;
if (!browserSource) throw new Error('The frame bridge browser proof did not produce a bundle.');
const appBuild = await build({
  entryPoints: [fileURLToPath(new URL('../../apps/frontend/src/account.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"', DSH_FRONTEND_BUILD_TIME: JSON.stringify('2026-01-02T03:04:05.000Z') },
});
const appScript = appBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
const appStyle = appBuild.outputFiles.find(file => file.path.endsWith('.css'))?.text;
if (!appScript || !appStyle) throw new Error('Account browser proof output is incomplete.');
const emailBuild = await build({
  entryPoints: [fileURLToPath(new URL('./email-harness.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'email-proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"' },
});
const emailScript = emailBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
const emailStyle = emailBuild.outputFiles.find(file => file.path.endsWith('.css'))?.text;
if (!emailScript || !emailStyle) throw new Error('Email browser proof output is incomplete.');
const calendarBuild = await build({
  entryPoints: [fileURLToPath(new URL('./calendar-harness.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'calendar-proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"' },
});
const calendarScript = calendarBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
const calendarStyle = calendarBuild.outputFiles.find(file => file.path.endsWith('.css'))?.text;
if (!calendarScript || !calendarStyle) throw new Error('Calendar browser proof output is incomplete.');
const dealActionsBuild = await build({
  entryPoints: [fileURLToPath(new URL('./deal-actions-harness.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'deal-actions-proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"' },
});
const dealActionsScript = dealActionsBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
const dealActionsStyle = dealActionsBuild.outputFiles.find(file => file.path.endsWith('.css'))?.text;
if (!dealActionsScript || !dealActionsStyle) throw new Error('Deal actions browser proof output is incomplete.');
const todoCaptureBuild = await build({
  entryPoints: [fileURLToPath(new URL('./todo-capture-harness.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'todo-capture-proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"' },
});
const todoCaptureScript = todoCaptureBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
const todoCaptureStyle = todoCaptureBuild.outputFiles.find(file => file.path.endsWith('.css'))?.text;
if (!todoCaptureScript || !todoCaptureStyle) throw new Error('To-Do capture browser proof output is incomplete.');
const liveVoiceBuild = await build({
  entryPoints: [fileURLToPath(new URL('./live-voice-harness.tsx', import.meta.url))],
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: 'live-voice-proof.js', write: false,
  define: { 'process.env.NODE_ENV': '"development"' },
});
const liveVoiceScript = liveVoiceBuild.outputFiles.find(file => file.path.endsWith('.js'))?.text;
if (!liveVoiceScript) throw new Error('Live voice browser proof output is incomplete.');

const harness = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Frame bridge proof</title></head>
<body><main><h1>Frame bridge proof</h1><div id="frames"></div></main>
<script type="module" src="/bridge-harness.js"></script></body></html>`;

const peer = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Bridge peer</title></head>
<body><p>Bridge peer</p><script>
addEventListener('message', event => {
  const data = event.data;
  if (!data || data.command !== 'ack' || typeof data.nonce !== 'string') return;
  const delay = typeof data.delayMs === 'number' ? data.delayMs : 0;
  setTimeout(() => parent.postMessage({ type: 'dsh-office:signed-out-ack', value: data.nonce }, '*'), delay);
});
</script></body></html>`;

const server = createServer((request, response) => {
  const pathname = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`).pathname;
  if (pathname === '/account' || pathname === '/account-proof' || pathname === '/office-panel') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const officeData = pathname === '/office-panel' ? ` data-office-parent-origin="http://localhost:${String(port)}" data-office-user-id="proof-user" data-office-organisation-id="proof-org"` : '';
    response.end(`<!doctype html><html lang="en"${officeData}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Account proof</title><link rel="stylesheet" href="/proof.css"></head><body><div id="root"></div><script type="module" src="/proof.js"></script></body></html>`);
    return;
  }
  if (pathname === '/email-proof') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email proof</title><link rel="stylesheet" href="/email-proof.css"></head><body><div id="root"></div><script type="module" src="/email-proof.js"></script></body></html>');
    return;
  }
  if (pathname === '/email-proof.js' || pathname === '/email-proof.css') {
    response.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
    response.end(pathname.endsWith('.js') ? emailScript : emailStyle);
    return;
  }
  if (pathname === '/calendar-proof') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html lang="en" data-appearance="light" data-office-theme><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Calendar proof</title><link rel="stylesheet" href="/calendar-proof.css"></head><body><div id="root"></div><script type="module" src="/calendar-proof.js"></script></body></html>');
    return;
  }
  if (pathname === '/calendar-proof.js' || pathname === '/calendar-proof.css') {
    response.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
    response.end(pathname.endsWith('.js') ? calendarScript : calendarStyle);
    return;
  }
  if (pathname === '/deal-actions-proof') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Deal actions proof</title><link rel="stylesheet" href="/deal-actions-proof.css"></head><body><div id="root"></div><script type="module" src="/deal-actions-proof.js"></script></body></html>');
    return;
  }
  if (pathname === '/deal-actions-proof.js' || pathname === '/deal-actions-proof.css') {
    response.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
    response.end(pathname.endsWith('.js') ? dealActionsScript : dealActionsStyle);
    return;
  }
  if (pathname === '/proof.js' || pathname === '/proof.css') {
    response.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
    response.end(pathname.endsWith('.js') ? appScript : appStyle);
    return;
  }
  if (pathname === '/health') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('ok');
    return;
  }
  if (pathname === '/todo-capture-proof') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>To-Do capture proof</title><link rel="stylesheet" href="/todo-capture-proof.css"></head><body><div id="root"></div><script type="module" src="/todo-capture-proof.js"></script></body></html>');
    return;
  }
  if (pathname === '/todo-capture-proof.js' || pathname === '/todo-capture-proof.css') {
    response.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'text/css' });
    response.end(pathname.endsWith('.js') ? todoCaptureScript : todoCaptureStyle);
    return;
  }
  if (pathname === '/live-voice-proof') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Live voice proof</title></head><body><div id="root"></div><script type="module" src="/live-voice-proof.js"></script></body></html>');
    return;
  }
  if (pathname === '/live-voice-proof.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    response.end(liveVoiceScript);
    return;
  }
  if (pathname === '/bridge-harness.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    response.end(browserSource);
    return;
  }
  if (pathname === '/peer') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(peer);
    return;
  }
  if (pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(harness);
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('not found');
});

server.listen(port, '0.0.0.0');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
