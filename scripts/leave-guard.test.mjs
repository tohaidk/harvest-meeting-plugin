// The bridge is killed with no chance to act (kill -9, any kill on Windows, a crash): the guard makes the bot leave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeGateway, joined, sleep, startBridge, until } from './fake-gateway.mjs';

const LEFT = 'DELETE /v1/bots/b1';
const home = mkdtempSync(join(tmpdir(), 'harvest-guard-'));
const ENV = { HARVEST_LEAVE_GUARD: '', HARVEST_LEAVE_GUARD_GRACE_MS: '2000', HARVEST_LEAVE_RETRY_MS: '50', HOME: home, USERPROFILE: home };
const leaves = (g) => g.seen.http.filter((r) => r === LEFT).length;
// Every guard adds a line to this file when it runs, so a test does not kill a bridge before its guard is there.
const guards = join(home, 'guards');
const hook = join(home, 'guard-hook.mjs');
writeFileSync(hook, `import { appendFileSync } from 'node:fs';
if (process.env.HARVEST_LEAVE_GUARD_JOB) appendFileSync(${JSON.stringify(guards)}, '.');`);
ENV.NODE_OPTIONS = `--import=${pathToFileURL(hook).href}`;
const guardsStarted = () => (existsSync(guards) ? readFileSync(guards, 'utf8').length : 0);
async function start(g, env = {}) {
  const before = guardsStarted();
  const b = startBridge(g.api, { env: { ...ENV, ...env } });
  assert.ok(await until(() => guardsStarted() > before));
  return b;
}
const inCall = async (g, env) => { const b = await start(g, env); assert.ok(await until(() => b.of('call.bot_ready').length === 1)); return b; };
const kill = async (b) => { b.child.kill('SIGKILL'); await b.exited; };

test('the bridge is killed: the bot leaves after the grace time', async () => {
  const g = await fakeGateway();
  try {
    const b = await inCall(g);
    await sleep(5000); // longer than the grace time: a living bridge keeps its bot
    assert.equal(leaves(g), 0);
    b.child.kill('SIGKILL');
    await b.exited;
    assert.equal(leaves(g), 0);
    assert.ok(await until(() => leaves(g) === 1, 8000));
    await sleep(500);
    assert.equal(leaves(g), 1);
  } finally { g.close(); }
});

test('a new bridge takes the bot over within the grace time: the guard of the old one does nothing', async () => {
  const g = await fakeGateway();
  let b;
  try {
    b = await inCall(g);
    b.child.kill('SIGKILL');
    await b.exited;
    b = await inCall(g);
    await sleep(5000);
    assert.equal(leaves(g), 0);
  } finally { b.child.kill('SIGKILL'); await until(() => leaves(g) === 1, 8000); g.close(); }
});

test('a normal leave: one leave, the guard adds none', async () => {
  const g = await fakeGateway();
  try {
    const b = await inCall(g);
    appendFileSync(b.cmd, '{"command":"leave"}\n');
    assert.equal(await b.exited, 0);
    await sleep(5000);
    assert.equal(leaves(g), 1);
  } finally { g.close(); }
});

test('the leave did not reach the gateway: the guard goes on after the bridge is gone', async () => {
  let down = true;
  const g = await fakeGateway({ onHttp: (req) => (req.method === 'DELETE' && down ? null : joined(req)) });
  try {
    const b = await inCall(g);
    appendFileSync(b.cmd, '{"command":"leave"}\n');
    await b.exited;
    assert.equal(b.of('call.ended')[0].bot_left, false);
    const before = leaves(g);
    down = false;
    assert.ok(await until(() => leaves(g) > before, 8000));
  } finally { g.close(); }
});

test('the connection to Harvest is lost for good: the bot stays for a new bridge, for longer, then it leaves', async () => {
  let down = false;
  const g = await fakeGateway({ onUpgrade: (sock) => { if (down) sock.destroy(); return down; } });
  try {
    const b = await inCall(g, { HARVEST_STREAM_RETRY_MS: '1', HARVEST_DEAF_BOT_GRACE_MS: '8000' });
    down = true;
    g.seen.drop();
    assert.equal(await b.exited, 1);
    assert.match(b.of('call.ended')[0].guidance, /leaves by itself/);
    await sleep(5000); // longer than the grace time after a kill
    assert.equal(leaves(g), 0);
    assert.ok(await until(() => leaves(g) === 1, 10_000));
  } finally { g.close(); }
});

test('a queued bot gets another id once it is in: the takeover still holds', async () => {
  let placed = false;
  const g = await fakeGateway({ onHttp: (req) => (req.method !== 'POST' ? joined(req)
    : placed ? [202, { status: 'already_exists', session: { session_id: 'b1', operation_id: 'op' } }] : [201, { bot_id: 'queue_1', status: 'queued' }]) });
  let b;
  try {
    b = await inCall(g);
    placed = true;
    await kill(b);
    b = await inCall(g);
    await sleep(5000);
    assert.equal(g.seen.http.filter((r) => r.startsWith('DELETE')).length, 0);
  } finally { await kill(b); await until(() => leaves(g) === 1, 8000); g.close(); }
});

test('the new bridge still waits for its join when the grace time ends: the bot stays', async () => {
  let slow = false;
  const g = await fakeGateway({ onHttp: async (req) => { if (slow && req.method === 'POST') await sleep(6000); return joined(req); } });
  let b;
  try {
    b = await inCall(g);
    slow = true;
    await kill(b);
    b = await inCall(g);
    assert.equal(leaves(g), 0);
  } finally { await kill(b); await until(() => leaves(g) === 1, 8000); g.close(); }
});

test('killed before the join was answered: the guard finds the bot of this meeting and makes it leave', async () => {
  const g = await fakeGateway({ onHttp: (req) => (req.method === 'POST' ? new Promise(() => {})
    : req.url === '/v1/bots' ? [200, { sessions: [{ session_id: 'b1', state: 'active', session: { url: 'https://meet.google.com/abc-defg-hij?authuser=1' } }] }] : joined(req)) });
  try {
    const b = await start(g);
    assert.ok(await until(() => g.seen.http.includes('POST /v1/bots')));
    await kill(b);
    assert.ok(await until(() => leaves(g) === 1, 8000));
  } finally { g.close(); }
});

test('meanwhile another machine joined this meeting again: that bot stays', async () => {
  let operation = 'op';
  const g = await fakeGateway({ onHttp: (req) => (req.method === 'GET' ? [200, { state: 'active', operation_id: operation }] : joined(req)) });
  try {
    const b = await inCall(g);
    operation = 'op-2';
    await kill(b);
    await sleep(6000);
    assert.equal(leaves(g), 0);
  } finally { g.close(); }
});

test('an old bridge that ends late does not take the claim of the new one', async () => {
  const g = await fakeGateway();
  try {
    const old = await inCall(g);
    const b = await inCall(g);
    appendFileSync(old.cmd, '{"command":"leave"}\n');
    await old.exited;
    assert.equal(leaves(g), 1);
    await kill(b);
    assert.ok(await until(() => leaves(g) === 2, 8000));
  } finally { g.close(); }
});

test('a refused join leaves no claim behind', async () => {
  const claims = () => readdirSync(join(home, '.harvest', 'bridges')).filter((f) => f.startsWith('bot-'));
  assert.ok(await until(() => claims().length === 0, 8000)); // the guards of the tests before are done
  const g = await fakeGateway({ onHttp: () => [401, { error: 'unauthorized' }] });
  try {
    const b = startBridge(g.api, { env: { ...ENV } });
    assert.equal(await b.exited, 1);
    assert.deepEqual(claims(), []);
  } finally { g.close(); }
});

test('the new bridge claims the bot, but its join is refused: the bot of the killed one still leaves', async () => {
  let refuse = false;
  const g = await fakeGateway({ onHttp: (req) => (refuse && req.method === 'POST' ? [402, { reason: 'trial_exhausted' }] : joined(req)) });
  try {
    await kill(await inCall(g));
    refuse = true;
    const b = await start(g);
    assert.equal(await b.exited, 1);
    assert.ok(await until(() => leaves(g) === 1, 8000));
  } finally { g.close(); }
});
