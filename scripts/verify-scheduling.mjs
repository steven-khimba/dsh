import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(process.env.OFFICE_SMOKE_DATA ?? '.data/smoke-scheduling');
const receiptPath = resolve(root, 'schedule-receipt.json');
const phase = process.argv.includes('--verify-resume') ? 'verify-resume'
  : process.argv.includes('--prepare-resume') ? 'prepare-resume'
    : 'immediate';

async function priorReceipt() {
  try { return JSON.parse(await readFile(receiptPath, 'utf8')); }
  catch { return {}; }
}

async function rpc(method, request) {
  const response = await fetch(`http://localhost:8080/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost:8080' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request } } }),
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json();
  assert.equal(result.result?.ok, true, JSON.stringify(result.result?.error));
  return result.result.value;
}

async function history(sessionId) {
  const response = await fetch(`http://127.0.0.1:8799/sessions/${sessionId}/events?offset=0&limit=1000`);
  assert.equal(response.ok, true);
  return response.json();
}

async function waitFor(check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => { setTimeout(resolve, 100); });
  }
  assert.fail('Timed out waiting for scheduled delivery');
}

if (phase === 'verify-resume') {
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const delivered = await waitFor(async () => {
    const task = await rpc('schedule/view', { id: receipt.resumeTaskId });
    return task.status === 'ended' && task.lastDelivery ? task : undefined;
  });
  const events = await history(receipt.resumeSessionId);
  assert.ok(events.some(event => JSON.stringify(event).includes('resume persistence check')));
  await rpc('schedule/edit', { id: receipt.resumeTaskId, action: 'delete', expectedUpdatedAt: delivered.updatedAt ?? null });
  const catalog = await rpc('schedule/catalog', undefined);
  assert.ok(!catalog.some(task => task.id === receipt.resumeTaskId));
  const result = { ...receipt, resumePassed: true, resumeDeliveredAt: delivered.lastDelivery.deliveredAt, resumeEventCount: events.length };
  await writeFile(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
  process.exit(0);
}

const session = await rpc('session/create', { cwd: resolve(root, 'workspace') });
const delay = phase === 'prepare-resume' ? 20 : 2;
const marker = phase === 'prepare-resume' ? 'resume persistence check' : 'immediate schedule check';
const task = await rpc('schedule/create', {
  title: phase === 'prepare-resume' ? 'Restart schedule check' : 'Immediate schedule check',
  prompt: `Respond briefly to the ${marker}.`,
  timing: { kind: 'after', after_seconds: delay },
  target: { kind: 'session', sessionId: session.sessionId },
});
assert.equal(task.status, 'active');
assert.ok((await rpc('schedule/catalog', undefined)).some(item => item.id === task.id));

if (phase === 'prepare-resume') {
  const result = { ...await priorReceipt(), resumeTaskId: task.id, resumeSessionId: session.sessionId, resumeScheduledAt: task.scheduledAt };
  await writeFile(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
  process.exit(0);
}

const delivered = await waitFor(async () => {
  const current = await rpc('schedule/view', { id: task.id });
  return current.status === 'ended' && current.lastDelivery ? current : undefined;
});
const events = await history(session.sessionId);
assert.ok(events.some(event => JSON.stringify(event).includes(marker)));
assert.ok(events.some(event => event.type === 'turn/end'));
await rpc('schedule/edit', { id: task.id, action: 'delete', expectedUpdatedAt: delivered.updatedAt ?? null });
assert.ok(!(await rpc('schedule/catalog', undefined)).some(item => item.id === task.id));
const result = { ...await priorReceipt(), immediatePassed: true, taskId: task.id, sessionId: session.sessionId, deliveredAt: delivered.lastDelivery.deliveredAt, eventCount: events.length, deleted: true };
await writeFile(receiptPath, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result));
