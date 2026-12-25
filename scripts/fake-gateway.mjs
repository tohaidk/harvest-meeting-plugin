// Test support: a fake gateway (HTTP + a bare WebSocket server, no npm deps) and a bridge process against it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bridgePath = fileURLToPath(new URL('./harvest-bridge.mjs', import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(ok, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (ok()) return true;
  return false;
}
export const joined = (req) => (req.method === 'POST' ? [201, { bot_id: 'b1', operation_id: 'op', state: 'spawning' }]
  : req.method === 'GET' ? [200, { state: 'active' }] : [200, {}]);

// onHttp(req, body) returns [status, json, headers], a promise of it, or null to cut the connection.
// onUpgrade(sock, n) may take the n-th stream attempt over by returning true.
export async function fakeGateway({ onHttp = joined, onCommand = () => {}, onUpgrade = () => false } = {}) {
  const seen = { http: [], wsUrls: [], commands: [] };
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.http.push(`${req.method} ${req.url}`);
    const reply = await onHttp(req, raw ? JSON.parse(raw) : undefined);
    if (!reply) { req.socket.destroy(); return; }
    res.writeHead(reply[0], { 'content-type': 'application/json', ...reply[2] });
    res.end(JSON.stringify(reply[1]));
  });
  server.on('connection', (sock) => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); });
  server.on('upgrade', (req, sock) => {
    sock.on('error', () => {});
    seen.wsUrls.push(req.url);
    if (onUpgrade(sock, seen.wsUrls.length)) return;
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: harvest.v1\r\n\r\n`);
    seen.send = (obj) => {
      const p = Buffer.from(JSON.stringify(obj));
      sock.write(Buffer.concat([Buffer.from(p.length < 126 ? [0x81, p.length] : [0x81, 126, p.length >> 8, p.length & 255]), p]));
    };
    seen.drop = () => sock.destroy();
    let buf = Buffer.alloc(0);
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
        if (op === 1) { const cmd = JSON.parse(data.toString('utf8')); seen.commands.push(cmd); onCommand(cmd, seen.send); }
        if (op === 8) sock.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, api: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => { for (const sock of sockets) sock.destroy(); server.close(); } };
}

export function startBridge(api, { before = [], args = [], env = {}, dir = mkdtempSync(join(tmpdir(), 'harvest-reliable-')), events: ev = join(dir, 'ev.jsonl'),
  commands: cmd = join(dir, 'cmd.jsonl'), stale = '', nodeArgs = [] } = {}) {
  if (stale !== null) writeFileSync(cmd, stale);
  const child = spawn(process.execPath, [...nodeArgs, bridgePath, ...before, 'https://meet.google.com/abc-defg-hij', '--api', api, '--output', ev, '--commands', cmd, ...args],
    { env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', HOME: dir, USERPROFILE: dir, HARVEST_API_KEY: 'k', HARVEST_LEAVE_GUARD: 'off', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => child.once('exit', r));
  // A last line still being written does not count yet.
  const events = () => (existsSync(ev) ? readFileSync(ev, 'utf8').split('\n').slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { child, dir, cmd, ev, events, of: (name) => events().filter((e) => e.event === name), exited, stderr: () => stderr };
}
