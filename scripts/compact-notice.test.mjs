// HAR-501: Claude Code compaction makes the agent go silent; the plugin hook tells the meeting why.
// Run: node --test scripts/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const HOOK = join(scriptsDir, 'compact-notice.mjs');
const home = mkdtempSync(join(tmpdir(), 'harvest-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home };
const bridges = join(home, '.harvest', 'bridges');
const hook = (input) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env, encoding: 'utf8' });
const wait = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); };

// Bridge whose POST /bots hangs until release(): it is alive with its state file written.
async function startBridge(session) {
  let release;
  const server = createServer((req, res) => { release = () => { res.writeHead(500); res.end('{}'); }; });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'harvest-bridge-'));
  const commands = join(dir, 'cmd.jsonl');
  const child = spawn(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), 'https://meet.google.com/abc-defg-hij',
    '--api', `http://127.0.0.1:${server.address().port}/v1`, '--output', join(dir, 'ev.jsonl'), '--commands', commands],
  { env: { ...env, HARVEST_API_KEY: 'k', CLAUDE_CODE_SESSION_ID: session }, stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', r));
  const state = join(bridges, `${session}.json`);
  await wait(() => existsSync(state) && release);
  if (!release || !existsSync(state)) { child.kill(); server.close(); assert.fail('bridge wrote no state file'); }
  return { child, commands, state, stop: async () => { release(); await exited; server.close(); } };
}

test('bridge records its session; hook speaks before and after compaction; file removed on exit', async () => {
  const b = await startBridge('s1');
  assert.deepEqual(JSON.parse(readFileSync(b.state, 'utf8')), { pid: b.child.pid, commands: b.commands });

  const pre = hook({ hook_event_name: 'PreCompact', session_id: 's1', trigger: 'auto' });
  assert.deepEqual([pre.status, pre.stdout], [0, '']);
  assert.equal(hook({ hook_event_name: 'PreCompact', session_id: 'other' }).status, 0); // not this meeting
  hook({ hook_event_name: 'PostCompact', session_id: 's1', trigger: 'auto' });
  const lines = readFileSync(b.commands, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [{ type: 'speak', text: "One moment, I'm compressing my memory." }, { type: 'speak', text: "I'm back." }]);

  await b.stop();
  assert.equal(existsSync(b.state), false);
});

test('bridge leaves a state file another bridge (rejoin) already replaced', async () => {
  const b = await startBridge('s2');
  writeFileSync(b.state, JSON.stringify({ pid: process.pid, commands: b.commands }));
  await b.stop();
  assert.equal(JSON.parse(readFileSync(b.state, 'utf8')).pid, process.pid);
});

test('hook is a silent no-op when the bridge is gone or the input is junk', () => {
  const cmd = join(mkdtempSync(join(tmpdir(), 'harvest-stale-')), 'cmd.jsonl');
  writeFileSync(cmd, '');
  mkdirSync(bridges, { recursive: true });
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  writeFileSync(join(bridges, 'stale.json'), JSON.stringify({ pid: Number(dead), commands: cmd }));

  const r = hook({ hook_event_name: 'PreCompact', session_id: 'stale' });
  assert.deepEqual([r.status, r.stdout, readFileSync(cmd, 'utf8')], [0, '', '']);
  const junk = spawnSync(process.execPath, [HOOK], { input: 'not json', env, encoding: 'utf8' });
  assert.deepEqual([junk.status, junk.stdout], [0, '']);
});
