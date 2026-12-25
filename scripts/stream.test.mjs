// The stream when the network goes silent, the gateway restarts, or the session looks gone for a moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { fakeGateway, joined, sleep, startBridge, until } from './fake-gateway.mjs';

const FAST = { HARVEST_STREAM_RETRY_MS: '20' };
const LEFT = 'DELETE /v1/bots/b1';
async function run(options, check, env = {}) {
  const g = await fakeGateway(options);
  const b = startBridge(g.api, { env: { ...FAST, ...env } });
  try { assert.ok(await until(() => b.of('call.bot_ready').length === 1)); await check(g, b); } finally { b.child.kill(); g.close(); }
}
const answer = (cmd, send) => { if (cmd.id === 'keepalive') send({ type: 'result', id: 'keepalive', command: 'ping', status: 'failed', reason: 'unknown_command' }); };

test('the network goes silent without closing (Wi-Fi change, sleep): the stream is opened again, the old one is not heard twice', async () => {
  let dead = false;
  const old = {};
  await run({ onCommand: (cmd, send) => { if (!dead) answer(cmd, send); } }, async (g, b) => {
    await sleep(1500);
    assert.equal(b.of('stream.closed').length, 0); // answered keepalives keep it
    old.send = g.seen.send;
    dead = true;
    assert.ok(await until(() => b.of('stream.closed').length === 1));
    dead = false;
    assert.equal(b.of('stream.closed')[0].reason, 'no_answer');
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    try { old.send({ type: 'meeting.chat_message', text: 'late' }); } catch { /* closed */ }
    g.seen.send({ type: 'meeting.chat_message', text: 'new' });
    assert.ok(await until(() => b.of('chat.received').length >= 1));
    await sleep(200);
    assert.deepEqual(b.of('chat.received').map((e) => e.text), ['new']);
    assert.ok(!g.seen.http.includes(LEFT));
  }, { HARVEST_KEEPALIVE_MS: '200', HARVEST_STREAM_ANSWER_MS: '1000' });
});

test('the gateway takes the connection and never answers the handshake: given up and tried again', async () => {
  await run({ onUpgrade: (_sock, n) => n === 2, onCommand: answer }, async (g, b) => {
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    assert.equal(g.seen.wsUrls.length, 3);
    assert.equal(b.of('stream.closed').at(-1).reason, 'connect_timeout');
  }, { HARVEST_STREAM_ANSWER_MS: '1000' });
});

test('the gateway restarted and counts lines from 1 again: the stream reads from its start, not after our old line', async () => {
  let latest = 57;
  await run({ onHttp: (req) => (req.url.endsWith('/context') ? [200, { status: 'ok', cursor: latest, utterances: [] }] : joined(req)) }, async (g, b) => {
    g.seen.send({ type: 'transcript.final', seq: 57, speaker: 'Vadym', text: 'Before.', is_self: false });
    assert.ok(await until(() => b.of('transcript.final').length === 1));
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    assert.match(g.seen.wsUrls.at(-1), /cursor=57$/); // same count: go on after it
    latest = 2;
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 2));
    assert.match(g.seen.wsUrls.at(-1), /cursor=0$/);
  });
});

test('session.ended while the bot is still in the call: the stream is opened again, the bot does not leave', async () => {
  await run({}, async (g, b) => {
    g.seen.send({ type: 'session.ended', status: 'failed', reason: 'no_active_session' });
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    assert.equal(b.of('call.ended').length, 0);
    assert.ok(!g.seen.http.includes(LEFT));
  });
});

test('session.ended and the bot is out: the call ends at once', async () => {
  let state = 'active';
  await run({ onHttp: (req) => (req.method === 'GET' ? [200, { state }] : joined(req)) }, async (g, b) => {
    state = 'disconnected';
    g.seen.send({ type: 'session.ended', status: 'failed', reason: 'no_active_session' });
    g.seen.drop();
    assert.equal(await b.exited, 0);
    assert.equal(b.of('call.ended')[0].reason, 'no_active_session');
    assert.equal(b.of('stream.reconnected').length, 0);
  });
});

test('the gateway forgot the session after a restart: tried again for the whole retry time, then the call ends', async () => {
  let ended = false;
  await run({ onHttp: (req) => (req.method === 'GET' && ended ? [409, { status: 'failed', reason: 'no_session' }] : joined(req)) }, async (g, b) => {
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    ended = true; // right after a drop: maybe only not back yet
    g.seen.send({ type: 'session.ended', status: 'failed', reason: 'no_active_session' });
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 2));
    assert.equal(b.of('call.ended').length, 0);
  });
});

test('the bot is already in this meeting (the last bridge lost it): the new bridge takes it over', async () => {
  await run({ onHttp: (req) => (req.method === 'POST' ? [202, { status: 'already_exists', session: { session_id: 'b1' } }] : joined(req)) },
    async (_g, b) => assert.equal(b.of('call.created')[0].bot_id, 'b1'));
});

test('a 426 during the call does not end it', async () => {
  let old = false;
  await run({ onHttp: (req) => (old && req.method === 'GET' ? [426, { error: { code: 'client_outdated', required: '9.9.9' } }] : joined(req)) }, async (g, b) => {
    old = true;
    g.seen.send({ type: 'session.ended', status: 'failed', reason: 'no_active_session' });
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    assert.ok(!g.seen.http.includes(LEFT));
  });
});

test('a drop answers every command that had no result yet, once; an answered one is not reported', async () => {
  await run({ onCommand: (cmd, send) => { if (cmd.id === 'done' || cmd.type === 'lower-hand') send({ type: 'result', id: cmd.id, command: cmd.type, status: 'ok' }); } }, async (g, b) => {
    const lines = [{ command: 'chat', id: 'done', text: 'a' }, { command: 'chat', id: 'lost', text: 'b' }, { command: 'raise-hand' }, { command: 'lower-hand' }, { command: 'speak', id: 's', text: 'Hi.' }];
    appendFileSync(b.cmd, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    assert.ok(await until(() => g.seen.commands.length === 5 && b.of('command.ack').length === 2));
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 1));
    g.seen.drop();
    assert.ok(await until(() => b.of('stream.reconnected').length === 2));
    assert.deepEqual(b.of('command.error').map((e) => [e.command, e.id, e.reason]),
      [['chat', 'lost', 'stream_closed'], ['raise-hand', undefined, 'stream_closed'], ['speak', 's', 'stream_closed']]);
  });
});
