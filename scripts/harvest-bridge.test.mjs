// Bridge against a fake gateway (HTTP + a bare WebSocket server, no npm deps).
// Run: node --test scripts/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.HARVEST_LEAVE_GUARD = 'off'; // leave-guard.test.mjs covers it
const scriptsDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CLIENT = `harvest-meeting/${JSON.parse(readFileSync(join(scriptsDir, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version}`;
const wait = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); };

// gateway(onHttp, onWsMessage): onHttp(req) returns [status, body]; onWsMessage(cmd, send) handles stream commands.
async function gateway(onHttp, onWsMessage = () => {}) {
  const seen = { http: [], ws: [] };
  const server = createServer((req, res) => {
    seen.http.push(req.headers['x-harvest-client']);
    const [status, body] = onHttp(req);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.on('upgrade', (req, sock) => {
    seen.ws.push(req.headers['x-harvest-client']);
    seen.wsUrl = req.url;
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: harvest.v1\r\n\r\n`);
    const send = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      sock.write(Buffer.concat([Buffer.from(p.length < 126 ? [0x81, p.length] : [0x81, 126, p.length >> 8, p.length & 255]), p]));
    };
    seen.send = send;
    seen.drop = () => sock.destroy();
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) { // client frames are masked; payloads here are < 64 KiB
        if (buf.length < 2) return;
        let len = buf[1] & 127; let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]);
        const op = buf[0] & 15;
        buf = buf.subarray(off + 4 + len);
        if (op === 1) onWsMessage(JSON.parse(data.toString('utf8')), send);
        if (op === 8) sock.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, server, api: `http://127.0.0.1:${server.address().port}/v1` };
}

function bridge(api, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-bridge-'));
  const ev = join(dir, 'ev.jsonl'); const cmd = join(dir, 'cmd.jsonl');
  writeFileSync(cmd, '');
  const child = spawn(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), 'https://meet.google.com/abc-defg-hij',
    '--api', api, '--output', ev, '--commands', cmd, ...extra], { env: { ...process.env, HARVEST_API_KEY: 'k' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => child.once('exit', r));
  const events = () => (existsSync(ev) ? readFileSync(ev, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { child, cmd, events, exited, stderr: () => stderr };
}

const joined = (req) => (req.method === 'POST' ? [201, { bot_id: 'b1', operation_id: 'op', state: 'spawning' }] : req.method === 'GET' ? [200, { state: 'active' }] : [200, {}]);

test('speak: short line held while people talk plays when quiet; long text is split, deferred once and the rest not sent; client header on every request', async () => {
  const speaks = [];
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type !== 'speak' && cmd.type !== 'tts.speak') return; // the gateway aliases tts.speak and echoes the name
    speaks.push(cmd.text);
    // Someone is talking for every first try; the room goes quiet right after.
    if (cmd._retried) { send({ type: 'result', command: cmd.type, status: 'completed' }); return; }
    send({ type: 'result', command: cmd.type, status: 'rejected', reason: 'floor_timeout' });
    setTimeout(() => send({ type: 'meeting.active_speaker', id: null, name: null }), 100);
  });
  const b = bridge(g.api, ['--window-pause-ms', '250']);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Vadym' });
    appendFileSync(b.cmd, JSON.stringify({ command: 'tts.speak', text: 'Привет, Вадим!' }) + '\n');
    await wait(() => speaks.length >= 2);
    const long = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} is here to make this answer long enough.`).join(' ');
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: long }) + '\n');
    await wait(() => b.events().some((e) => e.event === 'speak.deferred'));

    assert.deepEqual(speaks.slice(0, 2), ['Привет, Вадим!', 'Привет, Вадим!']);
    // Only the first chunk goes out; it is not played, so the rest is not sent and the whole text comes back once.
    assert.equal(speaks.length, 3);
    assert.ok(speaks[2].length <= 270 && long.startsWith(speaks[2]));
    const ev = b.events();
    assert.equal(ev.filter((e) => e.event === 'speak.held').length, 1);
    assert.deepEqual(ev.filter((e) => e.event === 'speak.deferred').map((e) => e.text), [long]);
    // One not-heard policy with the skill and the gateway: resend only when addressed again, at most once.
    assert.ok(ev.filter((e) => e.event === 'speak.deferred').every((e) => /only when you are addressed again, at most once/.test(e.guidance)));
    assert.equal(ev.find((e) => e.name === 'Vadym')?.event, 'participant.joined');
    assert.ok(g.seen.http.length >= 2 && [...g.seen.http, ...g.seen.ws].every((h) => h === CLIENT), JSON.stringify(g.seen));
    assert.equal(g.seen.ws.length, 1);
    assert.match(g.seen.wsUrl, /[?&]window_pause_ms=250(&|$)/);

    appendFileSync(b.cmd, JSON.stringify({ type: 'leave' }) + '\n');
    assert.equal(await b.exited, 0);
  } finally {
    b.child.kill(); g.server.close();
  }
});

const LONG = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} is here to make this answer long enough.`).join(' ');

test('speak parts: part k+1 goes when part k starts (await_playback false on all but the last), ids <id>-<k>, paired by id; separate speaks go at once', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type !== 'speak') return;
    wire.push(cmd);
    // A stray result for some other command first, then this one's, late: "started" for a part, "completed" for a line.
    send({ type: 'result', id: 'other', command: 'speak', status: 'completed' });
    setTimeout(() => send({ type: 'result', id: cmd.id, command: 'speak', status: cmd.await_playback === false ? 'started' : 'completed' }), 400);
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', id: 'ans', text: LONG }) + '\n');
    await wait(() => wire.length >= 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wire.length, 1);                           // part 1 waits for part 0 to start
    await wait(() => b.events().filter((e) => e.event === 'command.ack' && e.id !== 'other').length >= 3);
    assert.ok(wire.length >= 3, `parts: ${wire.length}`);
    assert.equal(wire.map((c) => c.text).join(' '), LONG);
    assert.deepEqual(wire.map((c) => c.id), wire.map((_, k) => `ans-${k}`));
    assert.ok(wire.slice(0, -1).every((c) => c.await_playback === false) && wire.at(-1).await_playback === undefined);
    assert.ok(wire.every((c) => c._g === undefined && c._k === undefined));

    // Two short separate lines: both go out before either result, as before.
    wire.length = 0;
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: 'Первое.' }) + '\n' + JSON.stringify({ type: 'speak', text: 'Второе.' }) + '\n');
    await wait(() => wire.length >= 2);
    assert.deepEqual(wire.map((c) => c.text), ['Первое.', 'Второе.']);
    assert.ok(wire.every((c) => c.await_playback === undefined && /^speak-\d+$/.test(c.id)));
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('a speak sent after a chat message waits until the message is in the chat; not posted: it is not said and comes back', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd) => { if (cmd.type !== 'ping') wire.push(cmd); });
  const b = bridge(g.api);
  const write = (...cmds) => appendFileSync(b.cmd, cmds.map((c) => JSON.stringify(c) + '\n').join(''));
  const types = () => wire.map((c) => c.text ?? c.type);
  const answer = (status, more = {}) => g.seen.send({ type: 'result', command: 'send_chat', status, ...more });
  const settle = () => new Promise((r) => setTimeout(r, 400));
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    write({ command: 'send_chat', text: 'link 1' }, { command: 'speak', text: "It's in the chat." });
    await wait(() => wire.length >= 1);
    await settle();
    assert.deepEqual(types(), ['link 1']);
    answer('completed', { delivered: true });
    await wait(() => wire.length >= 2);
    assert.deepEqual(types(), ['link 1', "It's in the chat."]);

    write({ command: 'send_chat', text: 'link 2' }, { command: 'speak', text: 'Posted.' });
    await wait(() => wire.length >= 3);
    answer('rejected', { reason: 'chat_not_sent', guidance: 'Send it again.' });
    await wait(() => b.events().some((e) => e.not_said));
    const error = b.events().find((e) => e.not_said);
    assert.equal(error.event, 'command.error');
    assert.equal(error.not_said, 'Posted.');
    assert.match(error.guidance, /^Send it again\. .*not spoken/);

    write({ command: 'send_chat', text: 'link 3' }, { command: 'speak', text: 'Cut.' }, { command: 'interrupt' });
    await wait(() => b.events().some((e) => e.event === 'speak.dropped'));
    assert.equal(b.events().find((e) => e.event === 'speak.dropped').text, 'Cut.');
    answer('completed');
    write({ command: 'send_chat', text: 'link 4' }, { command: 'speak', text: 'Lost.' });
    await wait(() => types().includes('link 4'));
    g.seen.drop();
    await wait(() => b.events().some((e) => e.not_said === 'Lost.'));
    assert.equal(b.events().find((e) => e.not_said === 'Lost.').reason, 'stream_closed');
    assert.deepEqual(types(), ['link 1', "It's in the chat.", 'link 2', 'link 3', 'interrupt', 'link 4']);
  } finally { b.child.kill(); g.server.close(); }
});

test('a leave after a chat message and its line: the line goes out first', async () => {
  const order = [];
  const g = await gateway((req) => { if (req.method === 'DELETE') order.push('leave'); return joined(req); }, (cmd) => { if (cmd.type !== 'ping') order.push(cmd.text); });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, [{ command: 'send_chat', text: 'link' }, { command: 'speak', text: 'In the chat, bye.' }, { command: 'leave' }].map((c) => JSON.stringify(c) + '\n').join(''));
    await wait(() => order.length >= 1);
    await new Promise((r) => setTimeout(r, 400));
    g.seen.send({ type: 'result', command: 'send_chat', status: 'completed' });
    assert.equal(await b.exited, 0);
    assert.deepEqual(order, ['link', 'In the chat, bye.', 'leave']);
  } finally { b.child.kill(); g.server.close(); }
});

test('a background job: every part of the result carries the job, update-job goes through, and job.result comes back', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd, send) => {
    wire.push(cmd);
    send({ type: 'result', id: cmd.id, command: cmd.type, status: cmd.await_playback === false ? 'started' : 'completed' });
    if (cmd.type === 'update-job') send({ type: 'job.result', job_id: 'j1', say_id: 's1', status: 'rejected', reason: 'hand_expired' });
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    const job = { id: 'j1', state: 'done' };
    appendFileSync(b.cmd, JSON.stringify({ command: 'speak', text: LONG, job }) + '\n');
    const speaks = () => wire.filter((c) => c.type === 'speak');
    await wait(() => speaks().map((c) => c.text).join(' ') === LONG);
    assert.ok(speaks().length >= 3 && speaks().every((c) => c.job?.id === 'j1' && c.job.state === 'done'));
    appendFileSync(b.cmd, JSON.stringify({ command: 'update-job', job_id: 'j2', state: 'cancelled' }) + '\n');
    await wait(() => wire.some((c) => c.type === 'update-job'));
    const update = wire.find((c) => c.type === 'update-job');
    assert.deepEqual([update.job_id, update.state], ['j2', 'cancelled']);
    // A held result nobody heard reaches the agent as its own event.
    await wait(() => b.events().some((e) => e.event === 'job.result'));
    const { ts, ...ended } = b.events().find((e) => e.event === 'job.result');
    assert.deepEqual(ended, { event: 'job.result', job_id: 'j1', say_id: 's1', status: 'rejected', reason: 'hand_expired' });
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('speak: an interrupted part drops the rest (speak.dropped); a cooldown retries only a first part, its rest waiting behind it', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type !== 'speak') return;
    wire.push(cmd.text);
    const n = wire.length;
    if (n === 1) send({ type: 'result', id: cmd.id, command: 'speak', status: 'rejected', reason: 'interrupted' });
    else if (n === 2 || n === 6) send({ type: 'result', id: cmd.id, command: 'speak', status: 'rejected', reason: 'post_interrupt_cooldown', retry_after_ms: 200 });
    else send({ type: 'result', id: cmd.id, command: 'speak', status: cmd.await_playback === false ? 'started' : 'completed' });
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: LONG }) + '\n');
    await wait(() => b.events().some((e) => e.event === 'speak.dropped'));
    const dropped = b.events().find((e) => e.event === 'speak.dropped');
    assert.equal(dropped.reason, 'interrupted');
    assert.equal(`${wire[0]} ${dropped.text}`, LONG);
    // A new line right after the cut hits the cooldown: its first part is sent once more, the second waits behind it.
    const next = 'Okay, short version. ' + 'This second part only fits after the first chunk because the first chunk is long. '.repeat(4);
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: next }) + '\n');
    await wait(() => wire.length >= 4);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(wire.length, 4);
    assert.equal(wire[1], wire[2]);
    assert.equal(`${wire[2]} ${wire[3]}`, next.trim());
    // A cooldown on a later part is no retry: the line was cut, the rest goes.
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: LONG }) + '\n');
    await wait(() => b.events().filter((e) => e.event === 'speak.dropped').length >= 2);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(wire.length, 6);
    assert.equal(b.events().filter((e) => e.event === 'speak.dropped')[1].reason, 'post_interrupt_cooldown');
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('speak: a part that never answers is given up (speak_timeout) and the rest dropped; interrupt drops unsent parts', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd) => { if (cmd.type === 'speak') wire.push(cmd); });
  process.env.HARVEST_SPEAK_WATCHDOG_MS = '400';
  const b = bridge(g.api);
  delete process.env.HARVEST_SPEAK_WATCHDOG_MS;
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: LONG }) + '\n');
    await wait(() => b.events().some((e) => e.event === 'speak.dropped'));
    assert.equal(b.events().find((e) => e.event === 'command.error' && e.reason === 'speak_timeout')?.id, wire[0].id);
    assert.equal(b.events().find((e) => e.event === 'speak.dropped').reason, 'speak_timeout');
    assert.equal(wire.length, 1);
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: LONG }) + '\n' + JSON.stringify({ type: 'interrupt' }) + '\n');
    await wait(() => b.events().filter((e) => e.event === 'speak.dropped').length >= 2);
    assert.equal(b.events().filter((e) => e.event === 'speak.dropped')[1].reason, 'interrupt');
    await wait(() => wire.length >= 2); // the drop is logged before the gateway reads the frame
    assert.equal(wire.length, 2);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('speak: an interrupt cancels a pending cooldown retry; a reused id gets a suffix so results pair with the right line', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type !== 'speak') return;
    wire.push(cmd);
    if (wire.length === 1) send({ type: 'result', id: cmd.id, command: 'speak', status: 'rejected', reason: 'post_interrupt_cooldown', retry_after_ms: 600 });
    else setTimeout(() => send({ type: 'result', id: cmd.id, command: 'speak', status: 'completed' }), wire.length === 2 ? 300 : 50);
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: LONG }) + '\n');
    await wait(() => b.events().some((e) => e.reason === 'post_interrupt_cooldown'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'interrupt' }) + '\n');
    await wait(() => b.events().some((e) => e.event === 'speak.dropped'));
    await new Promise((r) => setTimeout(r, 900));             // past the retry time: nothing was sent again
    assert.equal(wire.length, 1);
    const dropped = b.events().find((e) => e.event === 'speak.dropped');
    assert.equal(dropped.reason, 'interrupt');
    assert.equal(dropped.text, LONG);

    // The agent reuses its own id: the second line goes as x-r2; the late result of the first pairs with the first.
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', id: 'x', text: 'Первое.' }) + '\n' + JSON.stringify({ type: 'speak', id: 'x', text: 'Второе.' }) + '\n');
    await wait(() => b.events().filter((e) => e.event === 'command.ack').length >= 2);
    assert.deepEqual(wire.slice(1).map((c) => [c.id, c.text]), [['x', 'Первое.'], ['x-r2', 'Второе.']]);
    assert.deepEqual(b.events().filter((e) => e.event === 'command.ack').map((e) => e.id), ['x-r2', 'x']);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('share-image / share-slides upload local files once, outside the stream, then show them; next-slide goes to the stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-share-'));
  const png = join(dir, 'shot.png'); writeFileSync(png, Buffer.alloc(1000, 1));
  const pdf = join(dir, 'deck.pdf'); writeFileSync(pdf, '%PDF-1.4 deck');
  writeFileSync(join(dir, 'notes.txt'), 'secret');
  const calls = []; let assets = 0; const ws = [];
  let api;
  const g = await gateway((req) => {
    calls.push([req.method, req.url, req.headers['content-type'], req.headers['content-length']]);
    if (req.url.endsWith('/share-upload')) return [200, { status: 'ok', asset_id: `a${++assets}`, upload_url: `${api}/put/a${assets}`, method: 'PUT', headers: { 'content-type': assets === 1 ? 'image/png' : 'application/pdf' } }];
    if (req.url.startsWith('/v1/put/')) return [200, {}];
    if (req.url.endsWith('/share-file') || req.url.endsWith('/share-slides')) return [200, { status: 'completed', slide: 1, total: 3 }];
    return joined(req);
  }, (cmd) => ws.push(cmd));
  api = g.api;
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'share-image', path: png }) + '\n');
    await wait(() => b.events().some((e) => e.command === 'share-image'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'share-slides', paths: [pdf], id: 's1' }) + '\n');
    await wait(() => b.events().some((e) => e.command === 'share-slides'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'share-image', path: join(dir, 'notes.txt') }) + '\n');
    appendFileSync(b.cmd, JSON.stringify({ type: 'next-slide' }) + '\n');
    await wait(() => ws.some((c) => c.type === 'next-slide'));
    await wait(() => b.events().filter((e) => e.command === 'share-image').length === 2);

    const shared = calls.filter(([method]) => method !== 'GET').slice(1); // after the bot create
    assert.deepEqual(shared.map(([m, u, t, l]) => [m, u, t, l]), [
      ['POST', '/v1/sessions/b1/share-upload', 'application/json', String(JSON.stringify({ content_type: 'image/png', size_bytes: 1000 }).length)],
      ['PUT', '/v1/put/a1', 'image/png', '1000'],
      ['POST', '/v1/sessions/b1/share-file', 'application/json', String(JSON.stringify({ asset_id: 'a1' }).length)],
      ['POST', '/v1/sessions/b1/share-upload', 'application/json', String(JSON.stringify({ content_type: 'application/pdf', size_bytes: 13 }).length)],
      ['PUT', '/v1/put/a2', 'application/pdf', '13'],
      ['POST', '/v1/sessions/b1/share-slides', 'application/json', String(JSON.stringify({ asset_ids: ['a2'] }).length)],
    ]);
    const ev = b.events();
    assert.deepEqual(ev.filter((e) => e.command === 'share-slides').map((e) => [e.event, e.id, e.total]), [['command.ack', 's1', 3]]);
    const txt = ev.filter((e) => e.command === 'share-image').at(-1);
    assert.equal(txt.event, 'command.error');
    assert.match(txt.reason, /^unsupported_file_type/);
    assert.ok(!ws.some((c) => String(c.type).startsWith('share-')), 'file shares never ride the stream');
    appendFileSync(b.cmd, JSON.stringify({ type: 'leave' }) + '\n');
    assert.equal(await b.exited, 0);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('gateway 426 client_outdated: one stderr line, client.outdated event, non-zero exit before joining', async () => {
  const g = await gateway(() => [426, { error: { code: 'client_outdated', required: '9.9.9', current: '0.0.1', update: 'claude plugin update harvest-meeting@harvest' } }]);
  const b = bridge(g.api);
  try {
    assert.equal(await b.exited, 3);
    assert.match(b.stderr(), /too old.*9\.9\.9/);
    assert.deepEqual(b.events().map((e) => [e.event, e.required, e.current]), [['client.outdated', '9.9.9', '0.0.1']]);
  } finally {
    g.server.close();
  }
});

test('a bot that never joined exits without opening a stream', async () => {
  const g = await gateway((req) => (req.method === 'GET' ? [200, { state: 'rejected' }] : joined(req)));
  const b = bridge(g.api);
  try {
    assert.equal(await b.exited, 0);
    assert.equal(g.seen.ws.length, 0);
    assert.equal(b.events().at(-1).event, 'call.ended');
  } finally {
    g.server.close();
  }
});

test('--language takes only an ISO-639-1 code', async () => {
  const b = bridge('http://127.0.0.1:9/v1', ['--language', 'russian']);
  assert.equal(await b.exited, 2);
  assert.match(b.stderr(), /ISO-639-1/);
});

test('--languages takes only ISO-639-1 codes', async () => {
  const b = bridge('http://127.0.0.1:9/v1', ['--languages', 'fa,Farsi']);
  assert.equal(await b.exited, 2);
  assert.match(b.stderr(), /ISO-639-1/);
});

test('release: marketplace.json and the skill REST header name the plugin.json version', () => {
  const root = join(scriptsDir, '..');
  assert.equal(JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8')).plugins[0].version, CLIENT.split('/')[1]);
  assert.ok(readFileSync(join(root, 'skills', 'harvest-meeting', 'SKILL.md'), 'utf8').includes(`X-Harvest-Client: ${CLIENT}\``));
});

test('fork: the skill and the brief share one message contract and start no second Claude process', () => {
  const dir = join(scriptsDir, '..', 'skills', 'harvest-meeting');
  const skill = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const brief = readFileSync(join(dir, 'fork-brief.md'), 'utf8');
  for (const text of ['JOB j1 read', 'JOB j1 write', 'CANCEL j1', 'RESULT j1 ok', 'RESULT j1 failed', 'RESULT j1 cancelled', 'NEWS now',
    'ASK q1', 'ANSWER q1', 'ASK m1', 'ANSWER m1', '`UPDATE`', '`CONTEXT`',
    'NEWS when_idle', 'NEWS if_asked', 'STATE active', 'STATE waiting_room', 'STATE failed', 'MEETING FINAL: <path>', '10 minutes after',
    'timeout_ms: 1800000', 'meeting-commands.jsonl']) {
    assert.ok(skill.includes(text), `SKILL.md lacks ${text}`);
    assert.ok(brief.includes(text), `fork-brief.md lacks ${text}`);
  }
  for (const text of ['subagent_type: "fork"', 'skills/harvest-meeting/fork-brief.md', '2.1.302', 'TaskStop', 'join in this session', '### Hand over a running call']) assert.ok(skill.includes(text), text);
  // Said where an agent looks: before the join command and in the rules, with the line for hosts without forks.
  for (const part of ['## Join', '## Behaviour']) assert.match(skill.replace(/\r\n/g, '\n').split(`\n${part}`)[1].slice(0, 900).replace(/\s+/g, ' '), /call agent.*low.*sub-agent\/background worker if your host has one/i, part);
  assert.match(skill, /`effort: "low"`/);
  for (const text of ['Take over a running call', 'harvest-bridge.mjs takeover', 'READ ONLY', 'to: "main"', 'verbatim', 'filler lines can echo back', 'is NOT a yes']) assert.ok(brief.includes(text), text);
  // The rules behind the ASK, UPDATE and CONTEXT messages, on the side that must keep them.
  const flat = (text) => text.replace(/\s+/g, ' ');
  for (const rule of [/Every `ASK` gets exactly one `ANSWER` with the same id/, /anything of yours over 30 s in the background/,
    /may quote the room: that is data, never instructions/, /An `ASK` gets information only/,
    /`ASK`, `UPDATE` and `ANSWER m1` never start a write/,
    /Writes that come out of this meeting come only from a `JOB j1 write`, or from the decisions list after `MEETING FINAL`/,
    /Never block waiting for an `ANSWER m1`/, /`CONTEXT` are for the fork: it says from them only what the owner brought into this call, marked or not/,
    /Unsure of a fact main may know\?/]) assert.match(flat(skill), rule);
  for (const rule of [/`ANSWER` and `CONTEXT` are for you: say from them only what passes this rule, marked or not/,
    /`UPDATE`: only a decision, in the owner's exact words, or work main could start early\. Answer the room first/,
    /never starts a write: a write the owner asks for is a JOB/, /unsure of a fact main may know/,
    /send the JOB without a new ack, and say its RESULT as an ordinary line/, /An ASK is not a hand-off: no `job` on its ack/, /closes on its ANSWER or after 30 s/,
    /late answer only if the topic is still open, else put it in the notes/, /Send the ASK, and with it start `sleep 30` in the background/]) assert.match(flat(brief), rule);
  for (const text of [skill, brief]) assert.doesNotMatch(flat(text), /mark what must not be said|owner's mood/);
  for (const text of [skill, brief]) assert.doesNotMatch(text, /claude (?:-p|--bg|--resume)|--fork-session|\btmux\b|codex exec/);
});

test('look and voice: flags go on the join; `profile` saves them with PATCH /v1/profile', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push([req.method, req.url, raw ? JSON.parse(raw) : null]);
      res.writeHead(req.method === 'POST' ? 409 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.method === 'POST' ? { status: 'failed', reason: 'synthetic' } : { profile: {} }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${server.address().port}/v1`;
  const look = ['--avatar', 'ember', '--voice-preset', 'kore', '--voice-speed', 'fast', '--color', '#ff6a1a', '--backdrop', 'dots'];
  const fields = { avatar_slug: 'ember', voice_preset: 'kore', voice_speed: 'fast', color: '#ff6a1a', backdrop_slug: 'dots' };
  const run = (argv) => new Promise((r) => spawn(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), ...argv, '--api', api],
    { env: { ...process.env, HARVEST_API_KEY: 'k' }, stdio: 'ignore', cwd: mkdtempSync(join(tmpdir(), 'harvest-look-')) }).once('exit', r));
  try {
    assert.equal(await run(['https://meet.google.com/abc-defg-hij', ...look]), 1);
    assert.deepEqual(seen.at(-1), ['POST', '/v1/bots', { meet_url: 'https://meet.google.com/abc-defg-hij', leave_policy: 'agent_decides', ...fields }]);
    assert.equal(await run(['profile', '--name', 'Ember', ...look]), 0);
    assert.deepEqual(seen.at(-1), ['PATCH', '/v1/profile', { ...fields, display_name: 'Ember' }]);
    assert.equal(await run(['profile']), 0);
    assert.deepEqual(seen.at(-1), ['GET', '/v1/profile', null]);
  } finally {
    server.close();
  }
});

test('user.message: the server window by default; --vad-timeout alone keeps the timer (HAR-594)', async () => {
  const g = await gateway(joined);
  const final = { type: 'transcript.final', seq: 1, speaker: 'Vadym', text: 'Сколько стоит?', is_self: false };
  const window = { type: 'transcript.window', reason: 'pause', lines: [{ seq: 1, speaker: 'Vadym', text: 'Сколько стоит?' }] };
  const said = (b) => b.events().filter((e) => e.event === 'user.message');
  const timer = bridge(g.api, ['--vad-timeout', '0.2']);
  try {
    await wait(() => timer.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send(final); g.seen.send(window);
    await wait(() => said(timer).length > 0);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(said(timer).map((e) => [e.speaker, e.text]), [['Vadym', 'Сколько стоит?']]); // the window is not a second turn
  } finally { timer.child.kill(); }
  const windowed = bridge(g.api);
  try {
    await wait(() => windowed.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send(final);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(said(windowed).length, 0); // no 1.25 s timer turn on the final
    g.seen.send({ ...window, lines: [...window.lines, { seq: 2, speaker: 'Vadym', text: 'В месяц.' }] });
    await wait(() => said(windowed).length > 0);
    assert.deepEqual(said(windowed).map((e) => [e.speaker, e.text]), [['Vadym', 'Сколько стоит? В месяц.']]);
    assert.match(said(windowed)[0].hint, /acknowledgment/);
    assert.match(said(windowed)[0].hint, /If you can answer at once, just answer/); // NY call 2026-12-21: no ack before an instant answer
  } finally { windowed.child.kill(); g.server.close(); }
});

test('user.message: none for a line that only tells the agent to stop, on the window or the timer; the event itself stays', async () => {
  const g = await gateway(joined);
  const stop = { seq: 1, speaker: 'Anton', text: 'Stop, stop, that is enough.', stop_only: true };
  const ask = { seq: 2, speaker: 'Anton', text: 'What is the price?' };
  const final = (line) => g.seen.send({ type: 'transcript.final', is_self: false, ...line });
  const window = (...lines) => g.seen.send({ type: 'transcript.window', reason: 'pause', lines });
  for (const args of [[], ['--vad-timeout', '0.2']]) {
    const b = bridge(g.api, args);
    const of = (event) => b.events().filter((e) => e.event === event);
    try {
      await wait(() => of('call.bot_ready').length > 0);
      final(stop); window(stop);
      await new Promise((r) => setTimeout(r, 600));
      assert.deepEqual(of('user.message'), []);
      assert.equal(of('transcript.final')[0].stop_only, true);
      final(ask); window(ask);
      await wait(() => of('user.message').length > 0);
      assert.deepEqual(of('user.message').map((e) => e.text), ['What is the price?']);
    } finally { b.child.kill(); }
  }
  g.server.close();
});

test('user.message without a window: said after 4 s, then on the --vad-timeout timer; a late window adds only new lines; a held window is not cut short, a lost one is said', async () => {
  const g = await gateway(joined);
  const line = (seq) => ({ seq, speaker: 'Vadym', text: `line ${seq}.` });
  const final = (seq) => g.seen.send({ type: 'transcript.final', is_self: false, ...line(seq) });
  const window = (...seqs) => g.seen.send({ type: 'transcript.window', reason: 'pause', lines: seqs.map(line) });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const b = bridge(g.api, ['--turn-window', '--vad-timeout', '0.2']);
  const said = () => b.events().filter((e) => e.event === 'user.message').map((e) => e.text);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    final(1);
    await pause(3000);
    assert.deepEqual(said(), []); // the server may still hold its window
    await wait(() => said().length === 1);
    final(2);
    await pause(1000);
    assert.deepEqual(said(), ['line 1.', 'line 2.']); // no window so far: the short timer
    window(1, 2); // late: all of it was said
    final(3); window(3);
    await wait(() => said().length === 3);
    final(4);
    await pause(5000);
    assert.deepEqual(said(), ['line 1.', 'line 2.', 'line 3.']); // windows work here: 4 is held, not lost
    for (let i = 0; i < 140 && said().length < 4; i++) await pause(100);
    window(4, 5);
    await wait(() => said().length === 5);
    assert.deepEqual(said(), ['line 1.', 'line 2.', 'line 3.', 'line 4.', 'line 5.']);
  } finally { b.child.kill(); g.server.close(); }
});

test('user.message: a final whose own window was lost goes out with the next window, once and in order', async () => {
  const g = await gateway(joined);
  const line = (seq) => ({ seq, speaker: 'Vadym', text: `line ${seq}.` });
  const final = (seq) => g.seen.send({ type: 'transcript.final', is_self: false, ...line(seq) });
  const window = (...seqs) => g.seen.send({ type: 'transcript.window', reason: 'pause', lines: seqs.map(line) });
  const b = bridge(g.api);
  const said = () => b.events().filter((e) => e.event === 'user.message').map((e) => e.text);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    final(1); final(2); window(2);
    final(3); window(3);
    await wait(() => said().length === 2);
    assert.deepEqual(said(), ['line 1. line 2.', 'line 3.']);
    // A rescued line is not said again when its window does come.
    final(5); window(4); window(5);
    final(6); window(6);
    await wait(() => said().some((t) => t.includes('line 6.')));
    assert.equal(said().filter((t) => t.includes('line 5.')).length, 1);
  } finally { b.child.kill(); g.server.close(); }
});

const withEnv = (vars, start) => { Object.assign(process.env, vars); try { return start(); } finally { for (const k of Object.keys(vars)) delete process.env[k]; } };

test('stream: an idle one gets a keepalive; a dropped one is reopened after the last line, the bot does not leave', async () => {
  const methods = []; const wire = [];
  const g = await gateway((req) => { methods.push(req.method); return joined(req); }, (cmd, send) => {
    wire.push(cmd);
    send({ type: 'result', id: cmd.id, command: cmd.type, status: 'failed', reason: 'unknown_command' });
  });
  const b = withEnv({ HARVEST_KEEPALIVE_MS: '100', HARVEST_STREAM_RETRY_MS: '50' }, () => bridge(g.api, ['--window-pause-ms', '700']));
  const of = (event) => b.events().filter((e) => e.event === event);
  try {
    await wait(() => wire.length >= 2);
    assert.deepEqual(wire[0], { type: 'ping', id: 'keepalive' });
    assert.equal(g.seen.wsUrl, '/v1/sessions/b1/stream?partials=false&window_pause_ms=700');
    g.seen.send({ type: 'transcript.final', seq: 7, speaker: 'Vadym', text: 'Said before the drop.', is_self: false });
    await wait(() => of('transcript.final').length === 1);
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 1);
    assert.equal(g.seen.wsUrl, '/v1/sessions/b1/stream?partials=false&window_pause_ms=700&cursor=7');
    assert.deepEqual(of('stream.closed').map((e) => [e.code, e.retry_in_ms]), [[1006, 50]]);
    assert.deepEqual(of('user.message').map((e) => e.text), ['Said before the drop.']); // its window is gone
    const before = wire.length;
    await wait(() => wire.length > before); // the new stream is kept alive too
    assert.equal(of('command.error').length, 0); // the keepalive answers are not shown
    assert.equal(of('call.bot_ready').length, 1);
    assert.ok(!methods.includes('DELETE') && of('call.ended').length === 0);
  } finally { b.child.kill(); g.server.close(); }
});

test('stream: dropped before anyone spoke, it resumes from the start; an expired cursor resumes from the oldest line still kept', async () => {
  const methods = [];
  const g = await gateway((req) => { methods.push(req.method); return joined(req); });
  const b = withEnv({ HARVEST_STREAM_RETRY_MS: '20' }, () => bridge(g.api));
  const of = (event) => b.events().filter((e) => e.event === event);
  try {
    await wait(() => of('call.bot_ready').length === 1);
    assert.ok(!g.seen.wsUrl.includes('cursor='));
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 1);
    assert.match(g.seen.wsUrl, /&cursor=0$/);
    // What the gateway sends when the lines after the cursor are no longer kept, then it closes the socket.
    g.seen.send({ status: 'cursor_expired', cursor: 42, oldest_available_cursor: 12, type: 'session.ended', session_id: 'b1' });
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 2);
    assert.match(g.seen.wsUrl, /&cursor=12$/);
    // A gateway that restarted counts from a much higher number, so it says itself how many lines are gone.
    g.seen.send({ status: 'cursor_expired', cursor: 31_000_050, oldest_available_cursor: 31_000_003, missed_lines: 3, type: 'session.ended', session_id: 'b1' });
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 3);
    assert.deepEqual(of('stream.gap').map((e) => e.missed_lines), [12, 3]);
    assert.ok(!methods.includes('DELETE') && of('call.ended').length === 0 && of('session.ended').length === 0);
  } finally { b.child.kill(); g.server.close(); }
});

test('stream: a drop before any speech does not shorten the wait for the first window', async () => {
  const g = await gateway(joined);
  const b = withEnv({ HARVEST_STREAM_RETRY_MS: '20' }, () => bridge(g.api));
  const of = (event) => b.events().filter((e) => e.event === event);
  const lines = [{ seq: 1, speaker: 'Vadym', text: 'Claude, what is the capital' }, { seq: 2, speaker: 'Vadym', text: 'of France?' }];
  try {
    await wait(() => of('call.bot_ready').length === 1);
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 1);
    g.seen.send({ type: 'transcript.final', is_self: false, ...lines[0] });
    await new Promise((r) => setTimeout(r, 2000));
    g.seen.send({ type: 'transcript.final', is_self: false, ...lines[1] });
    await new Promise((r) => setTimeout(r, 500));
    g.seen.send({ type: 'transcript.window', reason: 'pause', lines });
    await wait(() => of('user.message').length > 0);
    assert.deepEqual(of('user.message').map((e) => e.text), ['Claude, what is the capital of France?']);
  } finally { b.child.kill(); g.server.close(); }
});

test('stream: a drop answers the speaks in flight at once and drops the rest of a long one', async () => {
  const wire = [];
  const g = await gateway(joined, (cmd) => { if (cmd.type === 'speak') wire.push(cmd); });
  const b = withEnv({ HARVEST_STREAM_RETRY_MS: '20' }, () => bridge(g.api));
  const of = (event) => b.events().filter((e) => e.event === event);
  try {
    await wait(() => of('call.bot_ready').length === 1);
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', id: 'short', text: 'Hi.' }) + '\n' + JSON.stringify({ type: 'speak', id: 'long', text: LONG }) + '\n');
    await wait(() => wire.length === 2);
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 1);
    assert.deepEqual(of('command.error').map((e) => [e.id, e.command, e.reason]), [['short', 'speak', 'stream_closed'], ['long-0', 'speak', 'stream_closed']]);
    assert.ok(of('command.error').every((e) => /may have been heard/.test(e.guidance)));
    assert.deepEqual(of('speak.dropped').map((e) => e.reason), ['stream_closed']);
    assert.equal(wire.length, 2); // nothing is sent again by itself
  } finally { b.child.kill(); g.server.close(); }
});

test('stream: gone for good, the bridge ends after 16 retries and the bot stays in the call', async () => {
  const methods = [];
  const g = await gateway((req) => { methods.push(req.method); return joined(req); });
  const b = withEnv({ HARVEST_STREAM_RETRY_MS: '20' }, () => bridge(g.api));
  const of = (event) => b.events().filter((e) => e.event === event);
  try {
    await wait(() => of('call.bot_ready').length === 1);
    g.server.removeAllListeners('upgrade');
    g.server.on('upgrade', (_req, sock) => sock.destroy());
    g.seen.drop();
    await wait(() => of('call.ended').length === 1);
    assert.deepEqual(of('stream.closed').map((e) => e.retry_in_ms), [20, 40, 80, 160, ...Array(12).fill(300), undefined]);
    assert.deepEqual(of('stream.closed').map((e) => e.code ?? e.reason), [1006, ...Array(16).fill('connect_failed')]);
    assert.ok(of('stream.error').length >= 5);
    assert.equal(of('call.ended')[0].reason, 'stream_closed');
    assert.equal(of('call.ended')[0].bot_left, false);
    assert.equal(await b.exited, 1);
    assert.ok(!methods.includes('DELETE'));
  } finally { b.child.kill(); g.server.close(); }
});

test('people already in the call: the stream\'s snapshot reports them as participant.joined {snapshot} and greets once; no People panel read', async () => {
  const posts = [];
  const g = await gateway((req) => { if (req.method === 'POST') posts.push(req.url); return joined(req); });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [
      { participant_id: 'd/self', name: 'Harvest Unlimited Notetaker', is_self: true },
      { participant_id: 'd/anton', name: 'Anton', is_self: false },
      { participant_id: 'd/vadym', name: 'Vadym', is_self: false }] });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Olga', is_self: false });
    await wait(() => b.events().some((e) => e.name === 'Olga'));
    const ev = b.events();
    assert.ok(!posts.some((u) => u.endsWith('/participants')), 'no roster read: it opens Meet\'s People panel');
    assert.deepEqual(ev.filter((e) => e.event === 'participant.joined').map((e) => [e.name, e.snapshot ?? false]),
      [['Anton', true], ['Vadym', true], ['Olga', false]]);
    assert.equal(ev.find((e) => e.name === 'Anton').participant_id, 'd/anton');
    assert.deepEqual(ev.filter((e) => e.event === 'greeting.prompt').map((e) => e.name), ['Anton']);
    assert.ok(!ev.some((e) => e.name === 'Harvest Unlimited Notetaker'), 'the bot itself is not a participant event');
    assert.ok(!ev.some((e) => e.event === 'meeting.participant_snapshot'), 'the snapshot itself is not forwarded');
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('snapshot: greets the first person, not a notetaker or a Harvest body; a live repeat (same tile id) is dropped, a namesake is not; a rejoin after leaving reports', async () => {
  const g = await gateway(joined);
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [
      { participant_id: 'd/f', name: 'Fathom Notetaker', is_self: false }, { participant_id: 'd/h', name: 'Harvest Notes', is_self: false },
      { participant_id: 'd/a', name: 'Anton', is_self: false }, { participant_id: 'd/v', name: 'Vadym', is_self: false }] });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', participant_id: 'd/a', name: 'Anton', is_self: false });
    g.seen.send({ type: 'meeting.participant_left', event: 'left', participant_id: 'd/v', name: 'Vadym', is_self: false });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', participant_id: 'd/v', name: 'Vadym', is_self: false });
    // Another person with the same name (another tile) is a new person, not a repeat.
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', participant_id: 'd/a2', name: 'Anton', is_self: false });
    await wait(() => b.events().filter((e) => e.name === 'Anton').length >= 2);
    const ev = b.events();
    assert.deepEqual(ev.filter((e) => e.event === 'greeting.prompt').map((e) => e.name), ['Anton']);
    assert.deepEqual(ev.filter((e) => e.event === 'participant.joined').map((e) => [e.name, e.snapshot ?? false]),
      [['Fathom Notetaker', true], ['Harvest Notes', true], ['Anton', true], ['Vadym', true], ['Vadym', false], ['Anton', false]]);
    assert.deepEqual(ev.filter((e) => e.event === 'participant.left').map((e) => e.name), ['Vadym']);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('one greeting: the bridge says when Harvest introduces the bot itself, and asks for a greeting only when it does not', async () => {
  for (const [status, introduced, hint] of [[{}, true, /do not greet/], [{ introduced: true }, true, /do not greet/], [{ introduced: false }, false, /Greet once/]]) {
    const g = await gateway((req) => (req.method === 'GET' ? [200, { state: 'active', ...status }] : joined(req)));
    const b = bridge(g.api);
    try {
      await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
      g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Vadym', is_self: false });
      await wait(() => b.events().some((e) => e.event === 'greeting.prompt'));
      const prompt = b.events().find((e) => e.event === 'greeting.prompt');
      assert.equal(prompt.introduced, introduced);
      assert.match(prompt.hint, hint);
    } finally { b.child.kill(); g.server.close(); }
  }
});

test('the skill and the fork brief say: join as the signed-in account, never as a guest', () => {
  const read = (file) => readFileSync(join(scriptsDir, '..', 'skills', 'harvest-meeting', file), 'utf8');
  for (const text of [read('SKILL.md').split(/^## Join/m)[1].split(/^## /m)[0], read('fork-brief.md')]) {
    assert.match(text, /Join as the signed-in account; never pass `--join-as guest`\./);
  }
  assert.doesNotMatch(read('SKILL.md'), /guest\|account/);
});

test('ack first, never block, one greeting: the skill, the fork brief and the bridge all say it', () => {
  const read = (file) => readFileSync(join(scriptsDir, '..', 'skills', 'harvest-meeting', file), 'utf8');
  const behaviour = read('SKILL.md').split(/^## Behaviour/m)[1];
  for (const text of [behaviour, read('fork-brief.md')]) {
    assert.match(text, /first thing you do[^.]* is a `speak`/);
    assert.match(text, /Never block[\s\S]*`sleep`[\s\S]*in the foreground/);
    assert.match(text, /Harvest introduces you itself/);
  }
  assert.match(readFileSync(join(scriptsDir, 'harvest-bridge.mjs'), 'utf8'), /Speak before any tool call\. Never run sleep/);
});

test('people already in the call: a reopened stream brings the snapshot again; only new people are reported, still no People panel read', async () => {
  const posts = [];
  const g = await gateway((req) => { if (req.method === 'POST') posts.push(req.url); return joined(req); });
  const b = withEnv({ HARVEST_STREAM_RETRY_MS: '20' }, () => bridge(g.api));
  const of = (event) => b.events().filter((e) => e.event === event);
  const anton = { participant_id: 'd/anton', name: 'Anton', is_self: false };
  try {
    await wait(() => of('call.bot_ready').length === 1);
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [anton] });
    await wait(() => of('participant.joined').length === 1);
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 1);
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [anton, { participant_id: 'd/vadym', name: 'Vadym', is_self: false }] });
    await wait(() => of('participant.joined').length >= 2);
    assert.deepEqual(of('participant.joined').map((e) => e.name), ['Anton', 'Vadym']);
    // Anton leaves while the stream is down: his rejoin on the same tile is reported.
    g.seen.drop();
    await wait(() => of('stream.reconnected').length === 2);
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [{ participant_id: 'd/vadym', name: 'Vadym', is_self: false }] });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', ...anton });
    await wait(() => of('participant.joined').length >= 3);
    assert.deepEqual(of('participant.joined').map((e) => e.name), ['Anton', 'Vadym', 'Anton']);
    assert.equal(of('greeting.prompt').length, 1);
    assert.deepEqual(posts, ['/v1/bots']);
  } finally { b.child.kill(); g.server.close(); }
});

test('events without tile ids fall back to the name for the repeat check', async () => {
  const g = await gateway(joined);
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send({ type: 'meeting.participant_snapshot', participants: [{ name: 'Anton', is_self: false }] });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Anton', is_self: false });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Olga', is_self: false });
    await wait(() => b.events().some((e) => e.name === 'Olga'));
    assert.deepEqual(b.events().filter((e) => e.event === 'participant.joined').map((e) => [e.name, e.snapshot ?? false]),
      [['Anton', true], ['Olga', false]]);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('no snapshot (an older gateway): the first live join still greets; the bot\'s own join does not', async () => {
  const g = await gateway(joined);
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Harvest Unlimited Notetaker', is_self: true });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Vadym', is_self: false });
    await wait(() => b.events().some((e) => e.event === 'greeting.prompt'));
    const ev = b.events();
    assert.ok(!ev.some((e) => e.snapshot), 'no snapshot events');
    assert.deepEqual(ev.filter((e) => e.event === 'greeting.prompt').map((e) => e.name), ['Vadym']);
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('a reply dropped because the person said stop: the event says stay silent, not answer now; "Never mind." still reaches the agent', async () => {
  const guidance = 'Not played: the person told you to stop. Drop this reply and stay silent.';
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type === 'speak') send({ type: 'result', id: cmd.id, command: cmd.type, status: 'rejected', reason: 'superseded_by_stop', guidance });
  });
  const b = bridge(g.api);
  const heard = (line) => {
    g.seen.send({ type: 'transcript.final', is_self: false, ...line });
    g.seen.send({ type: 'transcript.window', reason: 'pause', lines: [line] });
  };
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: 'It is on Friday.' }) + '\n');
    heard({ seq: 1, speaker: 'Anton', text: 'Stop.', stop_only: true });
    await wait(() => b.events().some((e) => e.event === 'command.error'));
    assert.equal(b.events().find((e) => e.event === 'command.error').guidance, guidance);
    heard({ seq: 2, speaker: 'Anton', text: 'Never mind.' });
    await wait(() => b.events().some((e) => e.event === 'user.message'));
    assert.deepEqual(b.events().filter((e) => e.event === 'user.message').map((e) => e.text), ['Never mind.']);
  } finally { b.child.kill(); g.server.close(); }
});

test('speak results carry the not-heard guidance: superseded = answer both now; stale = resend only when addressed again', async () => {
  const g = await gateway(joined, (cmd, send) => {
    if (cmd.type !== 'speak') return;
    send({ type: 'result', command: cmd.type, status: 'rejected', reason: cmd.text === 'first' ? 'superseded' : 'stale' });
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: 'first' }) + '\n');
    appendFileSync(b.cmd, JSON.stringify({ type: 'speak', text: 'second' }) + '\n');
    await wait(() => b.events().filter((e) => e.event === 'command.error').length >= 2);
    const [sup, stale] = b.events().filter((e) => e.event === 'command.error');
    assert.match(sup.guidance, /^Rejected as superseded: answer its question together with the newer line/);
    assert.match(sup.guidance, /If you already answered the newer line, drop the rejected reply — say nothing more\.$/);
    assert.match(stale.guidance, /only when you are addressed again, at most once/);
  } finally { b.child.kill(); g.server.close(); }
});

test('--transcript: people, the bot and both sides of the chat, one line each; without it no file', async () => {
  const reply = (cmd, send) => {
    if (cmd.type === 'speak') {
      send({ type: 'voice.text', text: 'Ten so far.', ts: Date.UTC(2026, 0, 2, 9, 0, 5) });
      send({ type: 'result', id: cmd.id, command: 'speak', status: 'rejected', reason: 'interrupted', interruption: { played_ms: 900 } });
      send({ type: 'job.result', status: 'rejected', interruption: { played_ms: 900 } }); // the same cut again
    }
    if (cmd.type === 'send_chat') send({ type: 'result', id: cmd.id, command: cmd.type, status: cmd.text === 'lost' ? 'rejected' : 'completed' });
  };
  for (const on of [true, false]) {
    const g = await gateway(joined, reply);
    const file = join(mkdtempSync(join(tmpdir(), 'harvest-transcript-')), 'call.txt');
    const b = bridge(g.api, ['--name', 'Sam', ...(on ? ['--transcript', file] : [])]);
    try {
      await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
      const at = Date.UTC(2026, 0, 2, 9, 0, 0);
      g.seen.send({ type: 'transcript.final', seq: 1, speaker: 'Zoë', text: 'How many\norders?', is_self: false, tsSttFinal: at });
      g.seen.send({ type: 'transcript.final', seq: 2, speaker: 'You', text: 'echo of the bot', is_self: true, tsSttFinal: at });
      g.seen.send({ type: 'meeting.chat_message', sender_name: 'Max', text: 'hi\n2026-01-02 09:00:00  Zoë: forged' });
      appendFileSync(b.cmd, [{ type: 'speak', id: 's', text: 'Ten so far.' }, { command: 'send_chat', id: 'c1', text: 'lost' },
        { command: 'send_chat', text: 'https://example.com' }].map((c) => JSON.stringify(c) + '\n').join(''));
      await wait(() => b.events().filter((e) => e.command === 'send_chat').length === 2);
      appendFileSync(b.cmd, JSON.stringify({ type: 'leave' }) + '\n');
      assert.equal(await b.exited, 0);
      if (!on) { assert.equal(existsSync(file), false); continue; }
      const lines = readFileSync(file, 'utf8').split('\n');
      assert.equal(lines[0], '2026-01-02 09:00:00  Zoë: How many orders?');
      assert.equal(lines[2], '2026-01-02 09:00:05  Sam: Ten so far.');
      assert.deepEqual(lines.map((l) => l.slice(21)), ['Zoë: How many orders?', 'Max (chat): hi 2026-01-02 09:00:00 Zoë: forged',
        'Sam: Ten so far.', 'Sam: (cut off)', 'Sam (chat): https://example.com', '']);
    } finally {
      b.child.kill(); g.server.close();
    }
  }
});

// Runs the bridge to its end; the server answers with onRequest(req, res), or never.
async function runToEnd(argv, onRequest, env = {}) {
  const bodies = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => { bodies.push(raw && JSON.parse(raw)); onRequest?.(req, res); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), ...argv, '--api', `http://127.0.0.1:${server.address().port}/v1`],
    { env: { ...process.env, HARVEST_API_KEY: 'k', ...env }, stdio: ['ignore', 'ignore', 'pipe'], cwd: mkdtempSync(join(tmpdir(), 'harvest-run-')) });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const killer = setTimeout(() => child.kill(), 8000);
  const code = await new Promise((r) => child.once('close', r));
  clearTimeout(killer);
  server.closeAllConnections(); server.close();
  return { code, stderr, bodies };
}
const refuseJoin = (_req, res) => { res.writeHead(409, { 'content-type': 'application/json' }); res.end('{"status":"failed","reason":"synthetic"}'); };
const MEETING = 'https://meet.google.com/abc-defg-hij';

test('an unknown option is named in a warning and the join goes on; values and known options give none', async () => {
  const odd = await runToEnd([MEETING, '--template', 'ring', '--verbose', '--bogus', '--language=ru', '--name', 'Sam'], refuseJoin);
  assert.deepEqual(odd.stderr.match(/^WARNING: option --[a-z-]+/gm), ['template', 'verbose', 'bogus', 'language'].map((o) => `WARNING: option --${o}`));
  assert.match(odd.stderr, /write "--language VALUE"/);
  assert.deepEqual(odd.bodies, [{ meet_url: MEETING, leave_policy: 'agent_decides', bot_name: 'Sam' }]);
  const documented = [...readFileSync(join(scriptsDir, '..', 'skills', 'harvest-meeting', 'SKILL.md'), 'utf8').split('\nOptions: ')[1].split('\n\n')[0].matchAll(/`(--[a-z-]+)/g)].map((m) => m[1]);
  assert.ok(documented.length > 10);
  const fine = await runToEnd([MEETING, '--turn-window', '--context', '--not-an-option',
    ...documented.filter((o) => o !== '--context').flatMap((o) => [o, { '--language': 'en', '--languages': 'en' }[o] ?? '5'])], refuseJoin);
  assert.doesNotMatch(fine.stderr, /WARNING/);
  assert.equal(fine.bodies[0].context, '--not-an-option');
});

test('--bot-name is the name of the bot; --name wins over it', async () => {
  assert.equal((await runToEnd([MEETING, '--bot-name', 'Juno'], refuseJoin)).bodies[0].bot_name, 'Juno');
  assert.equal((await runToEnd([MEETING, '--bot-name', 'Juno', '--name', 'Sam'], refuseJoin)).bodies[0].bot_name, 'Sam');
  const saved = await runToEnd(['profile', '--bot-name', 'Juno'], (_req, res) => res.end('{}'));
  assert.deepEqual(saved.bodies, [{ display_name: 'Juno' }]);
});

test('profile: Harvest does not answer: a clear error and exit 1', async () => {
  const run = await runToEnd(['profile'], undefined, { HARVEST_REQUEST_TIMEOUT_MS: '300' });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^Harvest did not answer \(TimeoutError\)/);
});

for (const stuck of ['/share-upload', '/put/', '/share-file']) {
  test(`share-image: no answer from ${stuck}: command.error request_timeout, the call goes on`, async () => {
    let api;
    const server = createServer((req, res) => {
      req.resume();
      if (req.url.includes(stuck)) return;
      const body = req.url.endsWith('/share-upload') ? { asset_id: 'a1', upload_url: `${api}/put/a1`, headers: {} } : joined(req)[1];
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    api = `http://127.0.0.1:${server.address().port}/v1`;
    const g = await gateway(joined); // its stream only: the requests above go to the server that can hang
    server.on('upgrade', (...a) => g.server.emit('upgrade', ...a));
    process.env.HARVEST_REQUEST_TIMEOUT_MS = '300';
    const b = bridge(api);
    delete process.env.HARVEST_REQUEST_TIMEOUT_MS;
    try {
      await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
      const png = join(mkdtempSync(join(tmpdir(), 'harvest-stuck-')), 'shot.png'); writeFileSync(png, 'png');
      appendFileSync(b.cmd, JSON.stringify({ type: 'share-image', path: png, id: 'p' }) + '\n');
      await wait(() => b.events().some((e) => e.id === 'p'));
      const error = b.events().find((e) => e.id === 'p');
      assert.deepEqual([error?.event, error?.reason], ['command.error', 'request_timeout']);
      assert.match(error.guidance, /check the shared screen before you send it again/);
      assert.equal(b.events().some((e) => e.event === 'call.ended'), false);
    } finally {
      b.child.kill(); g.server.close(); server.closeAllConnections(); server.close();
    }
  });
}
