// The bridge is killed with no chance to act (kill -9, any kill on Windows, a crash): the guard makes the bot leave.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGateway, joined, sleep, startBridge, until } from './fake-gateway.mjs';

const LEFT = 'DELETE /v1/bots/b1';
const home = mkdtempSync(join(tmpdir(), 'harvest-guard-'));
const ENV = { HARVEST_LEAVE_GUARD: '', HARVEST_LEAVE_GUARD_GRACE_MS: '2000', HARVEST_LEAVE_RETRY_MS: '50', HOME: home, USERPROFILE: home };
const leaves = (g) => g.seen.http.filter((r) => r === LEFT).length;
const inCall = async (g) => { const b = startBridge(g.api, { env: { ...ENV } }); assert.ok(await until(() => b.of('call.bot_ready').length === 1)); return b; };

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

test('the connection to Harvest is lost for good: that is no kill, the guard leaves the bot in the call', async () => {
  let down = false;
  const g = await fakeGateway({ onUpgrade: (sock) => { if (down) sock.destroy(); return down; } });
  try {
    const b = startBridge(g.api, { env: { ...ENV, HARVEST_STREAM_RETRY_MS: '1' } });
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    down = true;
    g.seen.drop();
    assert.equal(await b.exited, 1);
    await sleep(5000);
    assert.equal(leaves(g), 0);
  } finally { g.close(); }
});
