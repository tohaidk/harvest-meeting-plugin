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

test('speak: short line held while people talk plays when quiet; long text is split and deferred; client header on every request', async () => {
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
    await wait(() => b.events().filter((e) => e.event === 'speak.deferred').length >= 3);

    assert.deepEqual(speaks.slice(0, 2), ['Привет, Вадим!', 'Привет, Вадим!']);
    const chunks = speaks.slice(2);
    assert.ok(chunks.length >= 3 && chunks.every((c) => c.length <= 270), `chunks: ${chunks.map((c) => c.length)}`);
    assert.equal(chunks.join(' '), long);
    const ev = b.events();
    assert.equal(ev.filter((e) => e.event === 'speak.held').length, 1);
    assert.equal(ev.filter((e) => e.event === 'speak.deferred').length, chunks.length);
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

    // after the bot create; the roster snapshot on stream open is not a share
    const shared = calls.filter(([method, url]) => method !== 'GET' && !url.endsWith('/participants')).slice(1);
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
    assert.deepEqual(seen.at(-1), ['POST', '/v1/bots', { meet_url: 'https://meet.google.com/abc-defg-hij', ...fields }]);
    assert.equal(await run(['profile', '--name', 'Ember', ...look]), 0);
    assert.deepEqual(seen.at(-1), ['PATCH', '/v1/profile', { ...fields, display_name: 'Ember' }]);
    assert.equal(await run(['profile']), 0);
    assert.deepEqual(seen.at(-1), ['GET', '/v1/profile', null]);
  } finally {
    server.close();
  }
});

test('user.message: --vad-timeout timer by default; --turn-window takes the server window instead (HAR-594)', async () => {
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
  const windowed = bridge(g.api, ['--vad-timeout', '0.2', '--turn-window']);
  try {
    await wait(() => windowed.events().some((e) => e.event === 'call.bot_ready'));
    g.seen.send(final);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(said(windowed).length, 0); // no timer turn on the final
    g.seen.send({ ...window, lines: [...window.lines, { seq: 2, speaker: 'Vadym', text: 'В месяц.' }] });
    await wait(() => said(windowed).length > 0);
    assert.deepEqual(said(windowed).map((e) => [e.speaker, e.text]), [['Vadym', 'Сколько стоит? В месяц.']]);
    assert.match(said(windowed)[0].hint, /acknowledgment/);
    assert.match(said(windowed)[0].hint, /If you can answer at once, just answer/); // NY call 2026-12-21: no ack before an instant answer
  } finally { windowed.child.kill(); g.server.close(); }
});

test('people already in the call: one roster read on stream open reports them as participant.joined {snapshot} and greets once', async () => {
  const reads = [];
  const g = await gateway((req) => {
    if (req.url.endsWith('/participants')) {
      reads.push(req.method);
      return [200, { status: 'completed', count: 3, participants: [{ name: 'Harvest Unlimited Notetaker', is_self: true }, { name: 'Anton', is_self: false }, { name: 'Vadym', is_self: false }] }];
    }
    return joined(req);
  });
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'greeting.prompt'));
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Olga', is_self: false });
    await wait(() => b.events().some((e) => e.name === 'Olga'));
    const ev = b.events();
    assert.deepEqual(reads, ['POST']);
    assert.deepEqual(ev.filter((e) => e.event === 'participant.joined').map((e) => [e.name, e.snapshot ?? false]),
      [['Anton', true], ['Vadym', true], ['Olga', false]]);
    assert.deepEqual(ev.filter((e) => e.event === 'greeting.prompt').map((e) => e.name), ['Anton']);
    assert.ok(!ev.some((e) => e.name === 'Harvest Unlimited Notetaker'), 'the bot itself is not a participant event');
  } finally {
    b.child.kill(); g.server.close();
  }
});

test('roster unreadable on open: no snapshot events; the first live join still greets; the bot\'s own join does not', async () => {
  const g = await gateway((req) => (req.url.endsWith('/participants') ? [200, { status: 'rejected', reason: 'bot_speaking' }] : joined(req)));
  const b = bridge(g.api);
  try {
    await wait(() => b.events().some((e) => e.event === 'call.bot_ready'));
    await new Promise((r) => setTimeout(r, 300));
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Harvest Unlimited Notetaker', is_self: true });
    g.seen.send({ type: 'meeting.participant_joined', event: 'joined', name: 'Vadym', is_self: false });
    await wait(() => b.events().some((e) => e.event === 'greeting.prompt'));
    const ev = b.events();
    assert.ok(!ev.some((e) => e.snapshot), 'no snapshot from a refused read');
    assert.deepEqual(ev.filter((e) => e.event === 'greeting.prompt').map((e) => e.name), ['Vadym']);
  } finally {
    b.child.kill(); g.server.close();
  }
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
