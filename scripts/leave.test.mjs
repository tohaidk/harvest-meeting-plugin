// However the bridge ends, the bot must not stay in the meeting alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeGateway, joined, sleep, startBridge, until } from './fake-gateway.mjs';

const LEFT = 'DELETE /v1/bots/b1';
// Windows cannot deliver a signal to a child process, so the bridge raises it on itself when the file appears.
function signalOn(dir, file, code) {
  const hook = join(dir, 'signal.mjs');
  writeFileSync(hook, `import { existsSync } from 'node:fs';
const t = setInterval(() => { if (existsSync(${JSON.stringify(file)})) { clearInterval(t); ${code} } }, 20); t.unref();`);
  return ['--import', pathToFileURL(hook).href];
}
const scene = () => { const dir = mkdtempSync(join(tmpdir(), 'harvest-leave-')); return { dir, go: join(dir, 'go') }; };

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  test(`${signal} during the call: the bot leaves`, async () => {
    const { dir, go } = scene();
    const g = await fakeGateway();
    const b = startBridge(g.api, { dir, nodeArgs: signalOn(dir, go, `if (!process.emit('${signal}', '${signal}')) process.exit(99);`) });
    try {
      assert.ok(await until(() => b.of('call.bot_ready').length === 1));
      writeFileSync(go, '');
      assert.equal(await b.exited, 0);
      assert.ok(g.seen.http.includes(LEFT));
      assert.equal(b.of('call.ended').length, 1);
    } finally { b.child.kill(); g.close(); }
  });
}

test('Ctrl-C while the join request is still open: the bot it creates leaves', async () => {
  const { dir, go } = scene();
  const g = await fakeGateway({ onHttp: async (req) => { if (req.method === 'POST') await sleep(1500); return joined(req); } });
  const b = startBridge(g.api, { dir, nodeArgs: signalOn(dir, go, "process.emit('SIGINT', 'SIGINT');") });
  try {
    assert.ok(await until(() => g.seen.http.includes('POST /v1/bots')));
    writeFileSync(go, '');
    assert.equal(await b.exited, 0);
    assert.ok(g.seen.http.includes(LEFT));
  } finally { b.child.kill(); g.close(); }
});

test('leave is tried again when the gateway fails; when it never works the event says the bot may still be there', async () => {
  for (const works of [true, false]) {
    const { dir, go } = scene();
    let tries = 0;
    const g = await fakeGateway({ onHttp: (req) => {
      if (req.method !== 'DELETE') return joined(req);
      tries += 1;
      if (tries === 1) return null;
      return works ? [200, {}] : [502, { error: 'upstream_unavailable' }];
    } });
    const b = startBridge(g.api, { dir, env: { HARVEST_LEAVE_RETRY_MS: '50' }, nodeArgs: signalOn(dir, go, "process.emit('SIGINT', 'SIGINT');") });
    try {
      assert.ok(await until(() => b.of('call.bot_ready').length === 1));
      writeFileSync(go, '');
      await b.exited;
      const ended = b.of('call.ended')[0];
      assert.equal(tries, works ? 2 : 3);
      assert.equal(ended.bot_left, works ? undefined : false);
      if (!works) { assert.match(ended.guidance, /may still be in the meeting/); assert.match(b.stderr(), /may still be in the meeting/); }
    } finally { b.child.kill(); g.close(); }
  }
});

test('a call the gateway no longer has counts as left; one it could not stop does not', async () => {
  for (const [body, left] of [[{ status: 'failed', reason: 'no_session' }, undefined], [{ status: 'failed', reason: 'docker stop exited 1', session: {} }, false]]) {
    const { dir, go } = scene();
    const g = await fakeGateway({ onHttp: (req) => (req.method === 'DELETE' ? [409, body] : joined(req)) });
    const b = startBridge(g.api, { dir, env: { HARVEST_LEAVE_RETRY_MS: '20' }, nodeArgs: signalOn(dir, go, "process.emit('SIGINT', 'SIGINT');") });
    try {
      assert.ok(await until(() => b.of('call.bot_ready').length === 1));
      writeFileSync(go, '');
      await b.exited;
      assert.equal(b.of('call.ended')[0].bot_left, left);
    } finally { b.child.kill(); g.close(); }
  }
});

const ASKED = [409, { status: 'rejected', reason: 'leave_asked_by_participant', asked: 'Harvest, leave.', asked_by: 'Vadym', message: 'call leave_meeting again' }];
const refusingOnce = () => {
  let leaves = 0;
  return (req) => (req.method === 'DELETE' && ++leaves === 1 ? ASKED : joined(req));
};
const leavesSent = (g) => g.seen.http.filter((line) => line === LEFT).length;

test('a leave refused because somebody in the call asked for it: the bridge stays and tells the agent; the next one leaves', async () => {
  const bodies = [];
  const refuse = refusingOnce();
  const g = await fakeGateway({ onHttp: (req, sent) => { if (req.method === 'POST') bodies.push(sent); return refuse(req); } });
  const b = startBridge(g.api);
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.equal(bodies[0].leave_policy, 'agent_decides');
    appendFileSync(b.cmd, '{"command":"leave","id":"l1"}\n');
    assert.ok(await until(() => b.of('command.error').length === 1));
    const [told] = b.of('command.error');
    assert.deepEqual([told.command, told.id, told.reason, told.asked, told.asked_by], ['leave', 'l1', 'leave_asked_by_participant', 'Harvest, leave.', 'Vadym']);
    assert.match(told.guidance, /still in the call\. Vadym .*"command":"leave"/);
    await sleep(300);
    assert.equal(b.child.exitCode, null);
    assert.equal(b.of('call.ended').length, 0);
    assert.equal(leavesSent(g), 1);
    appendFileSync(b.cmd, '{"command":"leave","id":"l2"}\n');
    assert.equal(await b.exited, 0);
    assert.equal(leavesSent(g), 2);
    assert.deepEqual(b.of('call.ended').map((e) => [e.reason, e.bot_left]), [['left', undefined]]);
  } finally { b.child.kill(); g.close(); }
});

test('Ctrl-C is no decision to hold back: a refused leave is sent again', async () => {
  const { dir, go } = scene();
  const g = await fakeGateway({ onHttp: refusingOnce() });
  const b = startBridge(g.api, { dir, env: { HARVEST_LEAVE_RETRY_MS: '20' }, nodeArgs: signalOn(dir, go, "process.emit('SIGINT', 'SIGINT');") });
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    writeFileSync(go, '');
    assert.equal(await b.exited, 0);
    assert.equal(leavesSent(g), 2);
    assert.equal(b.of('call.ended')[0].bot_left, undefined);
  } finally { b.child.kill(); g.close(); }
});

test('a bug in the bridge: the bot stays for a new bridge, exit 1, the key is not printed', async () => {
  const { dir, go } = scene();
  const g = await fakeGateway();
  const b = startBridge(g.api, { dir, env: { HARVEST_API_KEY: 'hvst_live_secret' }, nodeArgs: signalOn(dir, go, "throw new Error('boom Bearer hvst_live_secret');") });
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    writeFileSync(go, '');
    assert.equal(await b.exited, 1);
    assert.ok(!g.seen.http.includes(LEFT));
    assert.equal(b.of('call.ended')[0].bot_left, false);
    assert.equal(b.of('call.ended')[0].reason, 'bridge_error');
    assert.match(b.stderr(), /boom/);
    assert.ok(!b.stderr().includes('hvst_live_secret'));
  } finally { b.child.kill(); g.close(); }
});

test('the reader of stdout goes away: the call goes on', async () => {
  const g = await fakeGateway();
  const b = startBridge(g.api);
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    b.child.stdout.destroy();
    for (let i = 0; i < 5; i += 1) { g.seen.send({ type: 'meeting.health', i }); await sleep(100); }
    assert.ok(await until(() => b.of('call.health').length === 5));
    assert.equal(b.child.exitCode, null);
  } finally { b.child.kill(); g.close(); }
});

test('the events file cannot be written for a moment: the call goes on and no event is lost', async () => {
  const g = await fakeGateway();
  const b = startBridge(g.api);
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    rmSync(b.ev);
    mkdirSync(b.ev); // appending to it fails on every system
    g.seen.send({ type: 'meeting.health', i: 1 });
    g.seen.send({ type: 'meeting.health', i: 2 });
    assert.ok(await until(() => /Cannot write the events file/.test(b.stderr())));
    rmSync(b.ev, { recursive: true });
    assert.ok(await until(() => b.of('call.health').length === 2)); // without waiting for the next event
    assert.deepEqual(b.of('call.health').map((e) => e.i), [1, 2]);
  } finally { b.child.kill(); g.close(); }
});

test('files in a folder that does not exist yet: the folder is made before the join; an impossible path stops before the join', async () => {
  const { dir } = scene();
  const g = await fakeGateway();
  const b = startBridge(g.api, { dir, stale: null, events: join(dir, 'meetings', 'one', 'ev.jsonl'), commands: join(dir, 'meetings', 'one', 'cmd.jsonl') });
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
  } finally { b.child.kill(); g.close(); }
  writeFileSync(join(dir, 'file'), '');
  const h = await fakeGateway();
  const c = startBridge(h.api, { dir, events: join(dir, 'file', 'ev.jsonl') });
  try {
    assert.equal(await c.exited, 2);
    assert.match(c.stderr(), /Cannot write/);
    assert.equal(h.seen.http.length, 0);
  } finally { c.child.kill(); h.close(); }
});

test('a home folder that cannot be written: the meeting still starts, only the compaction notice is lost', async () => {
  const { dir } = scene();
  const home = join(dir, 'home');
  writeFileSync(home, 'not a folder');
  const g = await fakeGateway();
  const b = startBridge(g.api, { dir, env: { HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 's1', HARVEST_NOTE_SESSION: 'on' } });
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
  } finally { b.child.kill(); g.close(); }
});
