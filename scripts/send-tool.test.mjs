// The `send` tool: a command reaches the live call of its own session, and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fakeGateway, startBridge, until } from './fake-gateway.mjs';

const SERVER = fileURLToPath(new URL('./send-tool.mjs', import.meta.url));
const NO_PID = 2 ** 31 - 2;

function server({ pid = process.pid, commands, beatAgoMs = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'harvest-send-'));
  const file = commands ?? join(home, 'meeting-commands.jsonl');
  mkdirSync(join(home, '.harvest', 'bridges'), { recursive: true });
  if (!commands) writeFileSync(file, '');
  const state = join(home, '.harvest', 'bridges', 's1.json'), beat = new Date(Date.now() - beatAgoMs);
  writeFileSync(state, JSON.stringify({ session_id: 's1', pid, commands: file }));
  utimesSync(state, beat, beat);
  const start = (session) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: session }, stdio: ['pipe', 'pipe', 'inherit'] });
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)(m); });
    let n = 0;
    return { ask: (method, params) => new Promise((r) => { waiting.set(++n, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); }),
      note: (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'), stop: () => child.kill() };
  };
  return { start, lines: () => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

test('it speaks MCP: initialize, tools/list, an unknown method, no answer to a notification', async () => {
  const s = server().start('s1');
  try {
    assert.equal((await s.ask('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
    s.note('notifications/initialized');
    assert.deepEqual((await s.ask('tools/list')).result.tools.map((t) => t.name), ['send']);
    assert.equal((await s.ask('resources/list')).error.code, -32601);
  } finally { s.stop(); }
});

test('a command is appended whole, quotes, newlines and job included', async () => {
  const call = server(), s = call.start('s1');
  const speak = { command: 'speak', text: 'It\'s "done".\nДа.', job: { id: 'j1', state: 'done' } };
  try {
    assert.ok(!(await s.ask('tools/call', { name: 'send', arguments: speak })).result.isError);
    await s.ask('tools/call', { name: 'send', arguments: { command: 'leave' } });
    assert.deepEqual(call.lines(), [speak, { command: 'leave' }]);
  } finally { s.stop(); }
});

test('nothing is written without a command, for another session, when the bridge has ended or its pid is another process now', async () => {
  for (const [call, session, args] of [[server(), 's1', { text: 'Hi' }], [server(), 's2', { command: 'speak', text: 'Hi' }], [server({ pid: NO_PID }), 's1', { command: 'speak', text: 'Hi' }],
    [server({ beatAgoMs: 121_000 }), 's1', { command: 'speak', text: 'Hi' }]]) {
    const s = call.start(session);
    try {
      const { result } = await s.ask('tools/call', { name: 'send', arguments: args });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^Not sent/);
      assert.deepEqual(call.lines(), []);
    } finally { s.stop(); }
  }
});

test('the bridge runs what the tool sent', async () => {
  const gw = await fakeGateway(), b = startBridge(gw.api);
  const s = server({ commands: b.cmd }).start('s1');
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length));
    await s.ask('tools/call', { name: 'send', arguments: { command: 'speak', text: 'Hello.' } });
    assert.ok(await until(() => gw.seen.commands.some((c) => c.text === 'Hello.')));
  } finally { s.stop(); b.child.kill(); await b.exited; gw.close(); }
});
