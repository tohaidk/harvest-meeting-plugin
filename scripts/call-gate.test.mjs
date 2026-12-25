// The PreToolUse gate: ack first, never deaf, and silent whenever it is not this agent's live call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeGateway, sleep, startBridge, until } from './fake-gateway.mjs';

const HOOK = fileURLToPath(new URL('./call-gate.mjs', import.meta.url));
const SESSION = 'gate-session';
const FORK = 'fork-1';
const NO_PID = 2 ** 31 - 2; // not the pid of an ended process: a busy machine gives it out again
const UNNOTED = Symbol('unnoted');

function call({ agent = FORK, pid = process.pid, ready = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'harvest-gate-'));
  const bridges = join(home, '.harvest', 'bridges');
  mkdirSync(bridges, { recursive: true });
  const events = join(home, 'meeting-events.jsonl');
  const commands = join(home, 'meeting-commands.jsonl');
  writeFileSync(commands, '');
  writeFileSync(events, ready ? '{"event":"call.bot_ready"}\n' : '{"event":"call.joining"}\n');
  writeFileSync(join(bridges, `${SESSION}.json`), JSON.stringify({ session_id: SESSION, pid, commands, events, ...(agent === UNNOTED ? {} : { agent_id: agent }) }));
  const run = (tool_name, tool_input = {}, who = { agent_id: FORK }) => {
    const r = spawnSync(process.execPath, [HOOK], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
      input: JSON.stringify({ session_id: SESSION, hook_event_name: 'PreToolUse', tool_name, tool_input, ...who }) });
    assert.equal(r.status, 0);
    const out = r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : undefined;
    if (out) assert.equal(out.permissionDecision, 'deny');
    return out?.permissionDecisionReason;
  };
  const say = (text, ts = Date.now()) => appendFileSync(events, JSON.stringify({ ts: new Date(ts).toISOString(), event: 'user.message',
    speaker: 'Anton', text, commands_at: readFileSync(commands).length }) + '\n');
  return { run, say, events, commands, state: join(bridges, `${SESSION}.json`) };
}

test('a tool before any speak is denied with the line; after a speak it runs', () => {
  const c = call();
  assert.equal(c.run('Read', { file_path: '/x' }), undefined);
  appendFileSync(c.commands, '{"command":"tts.speak","text":"Hi."}\n'); // before the line: no ack for it
  c.say('What version is live?');
  const why = c.run('Read', { file_path: '/x' });
  assert.match(why, /What version is live\?/);
  assert.ok(why.includes(c.commands));
  appendFileSync(c.commands, '{"command":"tts.speak","text":"Checking the version."}\n');
  assert.equal(c.run('Read', { file_path: '/x' }), undefined);
});

test('one line is denied once: calls sent together both, a repeated call runs; a new line is denied again', async () => {
  const c = call();
  c.say('Dima, did you call them?');
  assert.ok(c.run('Read'));
  assert.ok(c.run('Bash', { command: 'git log' }));
  await sleep(1100);
  assert.equal(c.run('Read'), undefined);
  c.say('Claude, check the orders.');
  assert.ok(c.run('Read', { file_path: '/orders' }));
});

test('a call refused once is not refused again for a newer line; HARVEST_CALL_GATE=off turns the gate off', async () => {
  const c = call();
  c.say('How many errors?');
  assert.ok(c.run('Bash', { command: 'errors today', description: 'Count errors' }));
  c.say('Dima, did you call them?');
  assert.equal(c.run('Bash', { command: 'errors today', description: 'Count the errors', run_in_background: true }), undefined);
  assert.ok(c.run('Bash', { command: 'something else' }));
  process.env.HARVEST_CALL_GATE = 'off';
  try { assert.equal(c.run('Bash', { command: 'sleep 45' }), undefined); } finally { delete process.env.HARVEST_CALL_GATE; }
});

test('talking and listening are never held; other commands are no ack', () => {
  const c = call();
  c.say('Check the orders.');
  assert.equal(c.run('Bash', { command: `echo '{"command":"tts.speak","text":"Sure."}' >> "${c.commands}"` }), undefined);
  assert.equal(c.run('Read', { file_path: c.events }), undefined);
  assert.equal(c.run('Monitor', { command: 'tail -F x' }), undefined);
  appendFileSync(c.commands, '{"command":"raise-hand"}\n');
  assert.ok(c.run('Read'));
});

test('a UTF-16 speak from PowerShell counts, and a line over a minute old holds nothing', () => {
  const c = call();
  c.say('Check the orders.');
  appendFileSync(c.commands, Buffer.from('{"command":"speak","text":"Смотрю."}\r\n', 'utf16le'));
  assert.equal(c.run('Read'), undefined);
  c.say('Old line', Date.now() - 61_000);
  assert.equal(c.run('Read'), undefined);
});

test('foreground waits are denied each time; short, quoted or background ones run', () => {
  const c = call();
  for (const [tool, input] of [
    ['Bash', { command: 'sleep 45' }], ['Bash', { command: 'sleep 1m; ls' }], ['Bash', { command: 'sleep 45' }],
    ['Bash', { command: 'until grep -q ok log; do sleep 1; done' }], ['Bash', { command: 'tail -n 0 -F log' }],
    ['Bash', { command: 'gh run watch 12' }], ['Bash', { command: 'npm test', timeout: 120_000 }],
    ['PowerShell', { command: 'Start-Sleep -Seconds 30' }], ['PowerShell', { command: 'Get-Content log -Wait' }],
    ['Agent', { prompt: 'x', run_in_background: false }], ['TaskOutput', { task_id: 't' }],
  ]) assert.match(c.run(tool, input) ?? '', /live call/, JSON.stringify(input));
  for (const [tool, input] of [
    ['Bash', { command: 'sleep 600', run_in_background: true }], ['Bash', { command: 'sleep 1; ls' }], ['Bash', { command: 'tail -5 log' }],
    ['Bash', { command: 'git commit -m "sleep 45 fix"' }], ['PowerShell', { command: 'Start-Sleep -Milliseconds 500' }],
    ['Agent', { prompt: 'x' }], ['TaskOutput', { task_id: 't', block: false }],
  ]) assert.equal(c.run(tool, input), undefined, JSON.stringify(input));
});

test('silent for anyone else: no bridge, a dead one, still joining, another agent, a runner nobody noted', () => {
  const sleepy = ['Bash', { command: 'sleep 45' }];
  const check = (c, who) => { c.say('Check the orders.'); assert.equal(c.run(...sleepy, who), undefined); };
  check(call({ ready: false }));
  check(call({ agent: UNNOTED }));
  check(call(), {}); // the main session, while its fork runs the call
  check(call(), { agent_id: 'other' });
  check(call(), { agent_id: FORK, session_id: 'none' });
  check(call({ pid: NO_PID }));
  const lost = call();
  utimesSync(lost.state, new Date(), new Date(Date.now() - 121_000)); // no heartbeat: its pid is another process now
  check(lost);
  const main = call({ agent: null });
  main.say('Check the orders.');
  assert.ok(main.run(...sleepy, {}));
});

test('the bridge marks each user.message with the end of the commands file', async () => {
  const gw = await fakeGateway();
  const b = startBridge(gw.api);
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length));
    writeFileSync(b.cmd, '{"command":"raise-hand"}\n');
    gw.seen.send({ type: 'transcript.window', lines: [{ seq: 1, speaker: 'Anton', text: 'Check it.' }] });
    assert.ok(await until(() => b.of('user.message').length));
    assert.equal(b.of('user.message')[0].commands_at, 25);
  } finally { b.child.kill(); await b.exited; gw.close(); }
});
