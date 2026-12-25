// The join against a gateway that restarts, refuses, or already has the bot in this meeting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeGateway, joined, startBridge, until } from './fake-gateway.mjs';

const FAST = { HARVEST_JOIN_RETRY_MS: '20', HARVEST_JOIN_POLL_MS: '20', HARVEST_LEAVE_RETRY_MS: '20' };
const LEFT = 'DELETE /v1/bots/b1';
const posts = (g) => g.seen.http.filter((r) => r === 'POST /v1/bots').length;
async function run(onHttp, check, env = {}) {
  const g = await fakeGateway({ onHttp });
  const b = startBridge(g.api, { env: { ...FAST, ...env } });
  try { await check(g, b); } finally { b.child.kill(); g.close(); }
}

test('gateway restarting, 5xx, 429: the join is tried again and works', async () => {
  let n = 0;
  await run((req) => {
    if (req.method !== 'POST') return joined(req);
    n += 1;
    return n === 1 ? null : n === 2 ? [502, { error: 'upstream_unavailable' }] : n === 3 ? [429, { error: 'rate_limited' }, { 'retry-after': '0' }] : joined(req);
  }, async (g, b) => {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.deepEqual(b.of('call.retrying').map((e) => e.http), [0, 502, 429]);
    assert.equal(posts(g), 4);
  });
});

test('a gateway that stays down: bounded tries, a clear message, exit 1', () => run((req) => (req.method === 'POST' ? null : joined(req)), async (g, b) => {
  assert.equal(await b.exited, 1);
  assert.equal(posts(g), 6);
  const error = b.of('call.error')[0];
  assert.equal(error.http, 0);
  assert.equal(error.reason, 'gateway_unreachable');
  assert.match(error.guidance, /same link again/);
  assert.match(b.stderr(), /Could not join/);
  assert.ok(!/at .*harvest-bridge/.test(b.stderr()), 'no stack trace');
}));

test('refusals are final: one try, and what to do about it', async () => {
  for (const [status, body, headers, guidance] of [
    [401, { error: 'unauthorized' }, {}, /HARVEST_API_KEY/],
    [403, { status: 'rejected', reason: 'live_mode_not_allowed' }, {}, undefined],
    [402, { reason: 'trial_exhausted', message: 'Pay here', guidance: 'The server words.' }, {}, /^The server words\.$/],
    [429, { status: 'rejected', reason: 'usage_limit_day', retryAfterSeconds: 7200 }, {}, /7200 s/],
    [429, { error: 'rate_limited' }, { 'retry-after': '3600' }, /3600 s/],
  ]) {
    await run((req) => (req.method === 'POST' ? [status, body, headers] : joined(req)), async (g, b) => {
      assert.equal(await b.exited, 1);
      assert.equal(posts(g), 1, String(status));
      const error = b.of('call.error')[0];
      assert.equal(error.http, status);
      if (guidance) assert.match(error.guidance, guidance); else assert.equal(error.guidance, undefined);
    });
  }
});

test('the bot is already in this meeting (the last bridge was killed): the new bridge takes it over', () => run(
  (req) => (req.method === 'POST' ? [202, { status: 'already_exists', session: { session_id: 'b1', url: 'https://meet.google.com/abc-defg-hij' } }] : joined(req)),
  async (_g, b) => {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.equal(b.of('call.created')[0].bot_id, 'b1');
  }));

for (const [gateway, http, busy] of [['older', 202, { status: 'busy_single_session' }], ['newer', 409, { status: 'failed', reason: 'busy_single_session' }]]) test(`the bot is in another meeting (${gateway} gateway): said so, and that meeting is not touched`, () => run(
  (req) => (req.method === 'POST' ? [http, { ...busy, session: { session_id: 'b1', url: 'https://meet.google.com/xxx-yyyy-zzz' } }] : joined(req)),
  async (g, b) => {
    assert.equal(await b.exited, 1);
    assert.equal(b.of('call.error')[0].reason, 'busy_single_session');
    assert.match(b.of('call.error')[0].guidance, /xxx-yyyy-zzz/);
    assert.deepEqual(g.seen.http, ['POST /v1/bots']);
  }));

test('the network drops while the bot joins: the bridge keeps asking and gets in', async () => {
  let gets = 0;
  await run((req) => {
    if (req.method !== 'GET') return joined(req);
    gets += 1;
    return gets <= 2 ? null : gets === 3 ? [502, { error: 'upstream_unavailable' }] : [200, { state: 'active' }];
  }, async (g, b) => {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.equal(b.of('call.status_unavailable').length, 1);
    assert.equal(b.of('call.unknown').length, 0);
    assert.ok(!g.seen.http.includes(LEFT));
  });
});

test('no answer about the join for too long: the bridge ends, the bot stays for a new bridge', () => run(
  (req) => (req.method === 'GET' ? [502, {}] : joined(req)),
  async (g, b) => {
    await b.exited;
    assert.equal(b.of('call.ended')[0].reason, 'join_status_unavailable');
    assert.equal(b.of('call.ended')[0].bot_left, false);
    assert.ok(!g.seen.http.includes(LEFT));
  }, { HARVEST_JOIN_SILENCE_MS: '200' }));

test('the key stops working while the bot joins: ends at once, not after minutes', () => run(
  (req) => (req.method === 'GET' ? [401, { error: 'unauthorized' }] : joined(req)),
  async (g, b) => {
    await b.exited;
    assert.equal(b.of('call.ended')[0].reason, 'unauthorized');
    assert.equal(g.seen.http.filter((r) => r.startsWith('GET')).length, 1);
  }));

test('a long wait in the queue or the lobby is the gateway\'s to end, not a count of 70 looks', async () => {
  let gets = 0;
  await run((req) => (req.method === 'GET' ? [200, { state: (gets += 1) < 90 ? 'queued' : 'active' }] : joined(req)), async (g, b) => {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.ok(!g.seen.http.includes(LEFT));
  });
});

test('the camera page request fails: webpage.error, the call goes on', async () => {
  const g = await fakeGateway({ onHttp: (req) => (req.url.endsWith('/camera-page') ? null : joined(req)) });
  const b = startBridge(g.api, { env: FAST, args: ['--webpage-url', 'https://example.com/'] });
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    assert.equal(b.of('webpage.error').length, 1);
  } finally { b.child.kill(); g.close(); }
});

// Ctrl-C after the first join request got no answer; `late` answers the requests after it.
async function interruptedJoin(late, check, { args = [], requests = 2 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-join-'));
  const hook = join(dir, 'signal.mjs');
  writeFileSync(hook, `import { existsSync } from 'node:fs';
const t = setInterval(() => { if (existsSync(${JSON.stringify(join(dir, 'go'))})) { clearInterval(t); process.emit('SIGINT', 'SIGINT'); } }, 20); t.unref();`);
  let n = 0;
  const g = await fakeGateway({ onHttp: (req, body) => (req.method === 'POST' ? (n += 1) === 1 ? null : late(req, body) : joined(req)) });
  const b = startBridge(g.api, { dir, args, env: { ...FAST, HARVEST_JOIN_RETRY_MS: '1000' }, nodeArgs: ['--import', pathToFileURL(hook).href] });
  try {
    assert.ok(await until(() => b.of('call.retrying').length === 1));
    writeFileSync(join(dir, 'go'), '');
    assert.equal(await b.exited, 0);
    assert.equal(posts(g), requests);
    check(g, b.of('call.ended')[0]);
  } finally { b.child.kill(); g.close(); }
}

test('Ctrl-C after a join request without an answer: the bot it made is found and leaves', () => interruptedJoin(joined, (g, ended) => {
  assert.ok(g.seen.http.includes(LEFT));
  assert.equal(ended.bot_left, undefined);
}));

test('... Harvest still does not answer: bot_left is false', () => interruptedJoin(() => null, (g, ended) => {
  assert.ok(!g.seen.http.includes(LEFT));
  assert.equal(ended.bot_left, false);
}));

test('... Harvest refuses the join: that does not prove there is no bot, so bot_left is false', () => interruptedJoin(() => [409, { status: 'failed', reason: 'no' }], (g, ended) => {
  assert.ok(!g.seen.http.includes(LEFT));
  assert.equal(ended.bot_left, false);
}));

test('a refused join after a request without an answer: call.error says that the bot may be there; a plain refusal does not', async () => {
  for (const unanswered of [true, false]) {
    let n = 0;
    await run((req) => (req.method === 'POST' ? (n += 1) === 1 && unanswered ? null : [409, { status: 'failed', reason: 'no', guidance: 'Ask the host.' }] : joined(req)), async (g, b) => {
      await b.exited;
      const [error] = b.of('call.error');
      assert.equal(error.bot_left, unanswered ? false : undefined);
      assert.match(error.guidance, unanswered ? /^Ask the host\. .*may still be in the meeting/ : /^Ask the host\.$/);
    });
  }
});

test('... refused as too old or for its key: the bot may be there too, and a refused key cannot take it out', async () => {
  const outdated = [426, { error: { code: 'client_outdated', required: '9.9.9', current: '0.0.1' } }];
  for (const [answer, name, guidance] of [[outdated, 'client.outdated', /may still be in the meeting.*start the bridge/],
    [[401, { error: 'unauthorized' }], 'call.error', /may still be in the meeting.*remove it by hand/]]) {
    let n = 0;
    await run((req) => (req.method === 'POST' ? (n += 1) === 1 ? null : answer : joined(req)), async (g, b) => {
      await b.exited;
      const [event] = b.of(name);
      assert.equal(event.bot_left, false);
      assert.match(event.guidance, guidance);
      if (name === 'call.error') assert.doesNotMatch(event.guidance, /start the bridge|join again/);
    });
  }
});

const otherContext = (reason) => (req, body) => (req.method === 'POST' && body.context ? [409, { status: 'failed', reason }] : joined(req));
for (const reason of ['meeting_brief_unbound_adoption', 'meeting_brief_mismatch']) {
  test(`... ${reason}: asked again without the context, the bot is found and leaves`, () => interruptedJoin(otherContext(reason), (g, ended) => {
    assert.ok(g.seen.http.includes(LEFT));
    assert.equal(ended.bot_left, undefined);
  }, { args: ['--context', 'Weekly sync'], requests: 3 }));

  test(`${reason} on the join: the bridge takes the bot over without its context and says so`, async () => {
    const g = await fakeGateway({ onHttp: otherContext(reason) });
    const b = startBridge(g.api, { args: ['--context', 'Weekly sync'], env: FAST });
    try {
      assert.ok(await until(() => b.of('call.bot_ready').length === 1));
      assert.match(b.of('call.created')[0].guidance, /context was not applied/);
      assert.equal(posts(g), 2);
    } finally { b.child.kill(); g.close(); }
  });
}

test('join requests that hang end at one limit for all of them', async () => {
  const started = Date.now();
  await run((req) => (req.method === 'POST' ? new Promise(() => {}) : joined(req)), async (_g, b) => {
    assert.equal(await b.exited, 1);
    assert.equal(b.of('call.error')[0].reason, 'gateway_unreachable');
    assert.ok(Date.now() - started < 15_000);
  }, { HARVEST_JOIN_CREATE_MAX_MS: '1500' });
});

test('options before the link: their URLs are not the meeting link', async () => {
  let sent;
  const g = await fakeGateway({ onHttp: (req, body) => { if (req.method === 'POST' && req.url === '/v1/bots') sent = body; return joined(req); } });
  const b = startBridge(g.api, { before: ['--webpage-url', 'https://example.com/page', '--turn-window'], env: FAST });
  try {
    assert.ok(await until(() => sent));
    assert.equal(sent.meet_url, 'https://meet.google.com/abc-defg-hij');
    assert.equal(sent.webpage_url, 'https://example.com/page');
  } finally { b.child.kill(); g.close(); }
});
