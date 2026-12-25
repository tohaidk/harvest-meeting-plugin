// HAR-501: Claude Code compaction makes the agent go silent; the plugin hook tells the meeting why.
// HAR-556: after compaction the SessionStart hook gives the agent the meeting back.
// Run: node --test scripts/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeGateway, startBridge as startCall, until } from './fake-gateway.mjs';

process.env.HARVEST_LEAVE_GUARD = 'off'; // leave-guard.test.mjs covers it
process.env.HARVEST_NOTE_SESSION = 'on'; // these bridges are on a fake gateway and still note their session
const scriptsDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const HOOK = join(scriptsDir, 'compact-notice.mjs');
const home = mkdtempSync(join(tmpdir(), 'harvest-home-'));
const env = { ...process.env, HOME: home, USERPROFILE: home };
const bridges = join(home, '.harvest', 'bridges');
const hook = (input) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env, encoding: 'utf8' });
const URL_ = 'https://meet.google.com/abc-defg-hij';
const wait = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); };

// Bridge whose POST /bots hangs until release(): it is alive with its state file written.
async function startBridge(session) {
  let release;
  const server = createServer((req, res) => { release = () => { res.writeHead(400); res.end('{}'); }; });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'harvest-bridge-'));
  const commands = join(dir, 'cmd.jsonl');
  const events = join(dir, 'ev.jsonl');
  const child = spawn(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), URL_,
    '--api', `http://127.0.0.1:${server.address().port}/v1`, '--output', events, '--commands', commands],
  { env: { ...env, HARVEST_API_KEY: 'k', CLAUDE_CODE_SESSION_ID: session }, stdio: 'ignore' });
  const exited = new Promise((r) => child.once('exit', r));
  const state = join(bridges, `${session}.json`);
  await wait(() => existsSync(state) && release);
  if (!release || !existsSync(state)) { child.kill(); server.close(); assert.fail('bridge wrote no state file'); }
  return { child, commands, events, state, stop: async () => { release(); await exited; server.close(); } };
}

test('bridge records its session; hook speaks before and after compaction; file removed on exit', async () => {
  const b = await startBridge('s1');
  assert.deepEqual(JSON.parse(readFileSync(b.state, 'utf8')), { session_id: 's1', pid: b.child.pid, commands: b.commands, events: b.events, url: URL_ });

  const pre = hook({ hook_event_name: 'PreCompact', session_id: 's1', trigger: 'auto' });
  assert.deepEqual([pre.status, pre.stdout], [0, '']);
  assert.equal(hook({ hook_event_name: 'PreCompact', session_id: 'other' }).status, 0); // not this meeting
  hook({ hook_event_name: 'PostCompact', session_id: 's1', trigger: 'auto' });
  const lines = readFileSync(b.commands, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { type: 'speak', text: "One moment, I'm compressing my memory." }, { type: 'set_state', state: 'thinking' },
    { type: 'set_state', state: 'listening' }, { type: 'speak', text: "I'm back." }]);

  await b.stop();
  assert.equal(existsSync(b.state), false);
});

test('only the session of a live bridge hears of the meeting: not another session, not after the heartbeat stopped', async () => {
  const b = await startBridge('own');
  const compacted = (session) => hook({ hook_event_name: 'SessionStart', session_id: session, source: 'compact' }).stdout;
  assert.match(compacted('own'), /STILL IN A LIVE HARVEST MEETING/);
  // The same live bridge under the name of another session, and a file from before session_id was written.
  const state = JSON.parse(readFileSync(b.state, 'utf8'));
  writeFileSync(join(bridges, 'foreign.json'), JSON.stringify(state));
  writeFileSync(join(bridges, 'old.json'), JSON.stringify({ ...state, session_id: undefined }));
  assert.deepEqual([compacted('foreign'), compacted('old')], ['', '']);
  // The pid is alive, but nobody touched the file: the bridge was killed and the pid was given to another process.
  const before = new Date(Date.now() - 3 * 60_000);
  utimesSync(b.state, before, before);
  assert.equal(compacted('own'), '');
  hook({ hook_event_name: 'PreCompact', session_id: 'own' });
  assert.equal(readFileSync(b.commands, 'utf8'), '');
  await b.stop();
});

test('a bridge on a gateway of this machine (a test suite) does not take the session of whoever runs it', async () => {
  const g = await fakeGateway();
  const b = startCall(g.api, { env: { HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 'suite', HARVEST_NOTE_SESSION: '' } });
  assert.ok(await until(() => b.of('call.bot_ready').length === 1));
  assert.equal(existsSync(join(bridges, 'suite.json')), false);
  b.child.kill(); g.close();
});

test('after compaction SessionStart gives the agent the meeting; other sources and sessions get nothing', async () => {
  const b = await startBridge('s3');
  const line = (e) => appendFileSync(b.events, JSON.stringify(e) + '\n');
  for (let i = 1; i <= 25; i++) line({ event: 'transcript.final', speaker: 'Anton', text: `line ${i}` });
  line({ event: 'transcript.final', is_self: true, speaker: 'Sam', text: 'x'.repeat(500) });
  line({ event: 'active_speaker', id: null });
  appendFileSync(b.events, 'not json\n');

  const r = hook({ hook_event_name: 'SessionStart', session_id: 's3', source: 'compact' });
  assert.equal(r.status, 0);
  for (const want of [URL_, `pid ${b.child.pid}`, b.events, b.commands, 'Do not join again', 'Answer once per `user.message`',
    `tail -n 0 -F $(tail --version >/dev/null 2>&1 && echo "-s 0.1") ${JSON.stringify(b.events)} | grep --line-buffered`, 'Last 20 transcript lines', `you: ${'x'.repeat(200)}\n`,
    'Anton: line 7\n', 'Anton: line 25\n']) {
    assert.ok(r.stdout.includes(want), `missing: ${want}`);
  }
  assert.ok(!r.stdout.includes('Anton: line 6\n'));
  assert.ok(!r.stdout.includes('## Update') && r.stdout.length < 10000); // hook stdout cap
  assert.equal(readFileSync(b.commands, 'utf8'), ''); // says nothing in the meeting

  for (const input of [{ source: 'startup' }, { source: 'resume' }, { source: 'compact', session_id: 'other' }]) {
    const o = hook({ hook_event_name: 'SessionStart', session_id: 's3', ...input });
    assert.deepEqual([o.status, o.stdout], [0, '']);
  }
  await b.stop();
  assert.deepEqual([hook({ hook_event_name: 'SessionStart', session_id: 's3', source: 'compact' }).stdout], ['']); // bridge gone
});

const NOTE = join(scriptsDir, 'note-runner.mjs');
const command = `cd /x && node ${join(scriptsDir, 'harvest-bridge.mjs')} ${URL_}`;
const note = (session_id, agent, cmd = command) => spawnSync(process.execPath, [NOTE],
  { input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id, tool_name: 'Bash', tool_input: { command: cmd }, ...agent }), env, encoding: 'utf8' });
const compacted = (session_id, agent) => hook({ session_id, ...agent, hook_event_name: 'SessionStart', source: 'compact' }).stdout;

for (const agent_type of ['fork', 'general-purpose']) {
  test(`a ${agent_type} subagent runs the call: only that agent id speaks and gets the meeting back, with its brief`, async () => {
    const session = `runner-${agent_type}`;
    const runner = { agent_id: 'a1', agent_type };
    assert.deepEqual([note(session, runner).status, note(session, { agent_id: 'a9', agent_type }, 'node other.mjs').status], [0, 0]);
    const b = await startBridge(session);
    assert.equal(JSON.parse(readFileSync(b.state, 'utf8')).agent_id, 'a1');
    assert.equal(existsSync(join(bridges, `${session}.runner.json`)), false); // the note is for one bridge

    // The main session, another fork and a helper say nothing in the room.
    const others = [{}, { agent_id: 'a2', agent_type: 'fork' }, { agent_id: 'a3', agent_type: 'general-purpose' }];
    for (const agent of others) for (const event of ['PreCompact', 'PostCompact']) hook({ session_id: session, ...agent, hook_event_name: event });
    assert.equal(readFileSync(b.commands, 'utf8'), '');
    assert.deepEqual(others.slice(1).map((agent) => compacted(session, agent)), ['', '']);

    // Without agent_id it is the main session, or the fork if Claude Code left the id out: the text is right for both.
    const brief = join(scriptsDir, '..', 'skills', 'harvest-meeting', 'fork-brief.md');
    const either = compacted(session, {});
    for (const want of [URL_, 'agent a1', 'If you are the main session: the call belongs to the fork', 'If you are that fork', brief, 'READ ONLY', b.events, b.commands]) {
      assert.ok(either.includes(want), `missing: ${want}`);
    }
    assert.ok(existsSync(brief));

    for (let i = 1; i <= 20; i++) appendFileSync(b.events, JSON.stringify({ event: 'transcript.final', speaker: 'Anton', text: `line ${i} `.padEnd(200, 'x') }) + '\n');
    const fork = compacted(session, runner);
    for (const want of ['You are the meeting fork', 'Re-read your brief now', brief, 'READ ONLY', 'Do not join again', 'line 20 x']) assert.ok(fork.includes(want), `missing: ${want}`);
    assert.ok(fork.length < 10000, `${fork.length} characters`);
    hook({ session_id: session, ...runner, hook_event_name: 'PreCompact' });
    assert.ok(readFileSync(b.commands, 'utf8').includes('compressing my memory'));
    await b.stop();
  });
}

test("the main session runs the call: a helper subagent's compaction is not the meeting's", async () => {
  note('s6', {});
  const b = await startBridge('s6');
  const helper = { agent_id: 'a2', agent_type: 'general-purpose' };
  hook({ hook_event_name: 'PreCompact', session_id: 's6', ...helper });
  assert.equal(readFileSync(b.commands, 'utf8'), '');
  assert.equal(compacted('s6', helper), '');
  assert.ok(!compacted('s6', {}).includes('You are the meeting fork'));
  await b.stop();
});

test('nobody noted who started the bridge: a compacted subagent gets the text that fits every agent, and says nothing', async () => {
  const b = await startBridge('s7');
  const text = compacted('s7', { agent_id: 'a1', agent_type: 'fork' });
  assert.ok(text.includes('If you are that fork') && text.includes('If you are another subagent'), text);
  assert.ok(compacted('s7', {}).includes('If you handed this call to a meeting fork'));
  hook({ session_id: 's7', agent_id: 'a1', agent_type: 'fork', hook_event_name: 'PreCompact' });
  assert.equal(readFileSync(b.commands, 'utf8'), '');
  await b.stop();
});

test('call.bot_ready tells the main session to hand the call to a fork; a subagent that runs it is not told', async () => {
  const g = await fakeGateway();
  try {
    for (const [session, agent, told] of [['h1', {}, true], ['h2', { agent_id: 'a1', agent_type: 'fork' }, false], ['h3', undefined, true]]) {
      if (agent) note(session, agent);
      const b = startCall(g.api, { env: { HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: session } });
      assert.ok(await until(() => b.of('call.bot_ready').length === 1));
      const { hint } = b.of('call.bot_ready')[0];
      assert.match(hint, /low reasoning effort/);
      assert.equal(hint.includes('effort "low"') && hint.includes('subagent_type "fork"') && hint.includes('sub-agent/background worker if your host has one'), told, session);
      b.child.kill();
      await b.exited;
    }
  } finally { g.close(); }
});

test('a fork takes a running call over: compaction reaches the fork, the main session says nothing in the room', async () => {
  note('s8', {});
  const b = await startBridge('s8');
  assert.match(compacted('s8', {}), /hand the call over now/);
  const fork = { agent_id: 'a1', agent_type: 'fork' };
  note('s8', fork, `node "${join(scriptsDir, 'harvest-bridge.mjs')}" takeover`);
  hook({ session_id: 's8', hook_event_name: 'PreCompact' });
  assert.equal(readFileSync(b.commands, 'utf8'), '');
  assert.ok(compacted('s8', fork).includes('You are the meeting fork'));
  assert.equal(JSON.parse(readFileSync(b.state, 'utf8')).pid, b.child.pid);
  assert.equal(spawnSync(process.execPath, [join(scriptsDir, 'harvest-bridge.mjs'), 'takeover'], { env }).status, 0);
  await b.stop();
});

test('note-runner ignores junk and never blocks', () => {
  const junk = spawnSync(process.execPath, [NOTE], { input: 'not json', env, encoding: 'utf8' });
  assert.deepEqual([junk.status, junk.stdout], [0, '']);
  assert.equal(note('../evil', {}).status, 0);
  assert.equal(existsSync(join(home, '.harvest', 'evil.runner.json')), false);
});

test('after compaction the text stays under 10,000 characters: the oldest transcript lines go first', async () => {
  const b = await startBridge('s4');
  const speaker = 'Dr. Maximiliane Konstantinopolskaya-Featherstonehaugh (Harvest, Warsaw office)';
  for (let i = 1; i <= 20; i++) appendFileSync(b.events, JSON.stringify({ event: 'transcript.final', speaker, text: `line ${i} `.padEnd(200, 'x') }) + '\n');
  const { stdout } = hook({ hook_event_name: 'SessionStart', session_id: 's4', source: 'compact' });
  await b.stop();
  assert.ok(stdout.length < 10000, `${stdout.length} characters`);
  const kept = [...stdout.matchAll(/: line (\d+) x/g)].map((m) => Number(m[1]));
  assert.ok(kept.length > 5 && kept.length < 20, `${kept.length} lines kept`);
  assert.deepEqual(kept, Array.from({ length: kept.length }, (_, i) => 21 - kept.length + i)); // the newest, in order
  assert.ok(stdout.includes(`Last ${kept.length} transcript lines:`) && stdout.includes('Behaviour:') && stdout.includes('tail -n 0'));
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
  writeFileSync(join(bridges, 'stale.json'), JSON.stringify({ session_id: 'stale', pid: Number(dead), commands: cmd }));

  const r = hook({ hook_event_name: 'PreCompact', session_id: 'stale' });
  assert.deepEqual([r.status, r.stdout, readFileSync(cmd, 'utf8')], [0, '', '']);
  const s = hook({ hook_event_name: 'SessionStart', session_id: 'stale', source: 'compact' });
  assert.deepEqual([s.status, s.stdout], [0, '']);
  const none = hook({ hook_event_name: 'SessionStart', session_id: 'no-meeting', source: 'compact' });
  assert.deepEqual([none.status, none.stdout], [0, '']);
  const junk = spawnSync(process.execPath, [HOOK], { input: 'not json', env, encoding: 'utf8' });
  assert.deepEqual([junk.status, junk.stdout], [0, '']);
});
