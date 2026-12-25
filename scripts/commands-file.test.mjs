// The commands file as agents really write it: slowly, twice at once, with PowerShell, over the old file, before the call starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { fakeGateway, joined, sleep, startBridge, until } from './fake-gateway.mjs';

async function inCall(run, options = {}) {
  const g = await fakeGateway();
  const b = startBridge(g.api, options);
  const spoken = () => g.seen.commands.filter((c) => c.type === 'speak').map((c) => c.text);
  try {
    assert.ok(await until(() => b.of('call.bot_ready').length === 1));
    await run({ g, b, spoken });
  } finally { b.child.kill(); g.close(); }
}
const say = (text) => JSON.stringify({ type: 'speak', text });

test('a line written in pieces, cut inside a letter, is one command', () => inCall(async ({ b, spoken }) => {
  const line = Buffer.from(say('Привет, Вадим!') + '\n');
  const cut = line.indexOf(Buffer.from('П')) + 1;
  appendFileSync(b.cmd, line.subarray(0, cut));
  await sleep(700);
  appendFileSync(b.cmd, line.subarray(cut));
  assert.ok(await until(() => spoken().length === 1));
  assert.deepEqual(spoken(), ['Привет, Вадим!']);
  assert.equal(b.of('command.error').length, 0);
}));

test('a last line without a newline still runs, once', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, say('No newline.'));
  assert.ok(await until(() => spoken().length === 1));
  appendFileSync(b.cmd, '\n' + say('Next.') + '\n');
  assert.ok(await until(() => spoken().length === 2));
  assert.deepEqual(spoken(), ['No newline.', 'Next.']);
}));

test('a line that is never finished is reported and does not eat the next one', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, '{"type":"speak","te');
  assert.ok(await until(() => b.of('command.error').length === 1));
  assert.equal(b.of('command.error')[0].reason, 'invalid_json');
  assert.equal(b.of('command.error')[0].line, '{"type":"speak","te');
  appendFileSync(b.cmd, say('Still here.') + '\n');
  assert.ok(await until(() => spoken().length === 1));
}));

test('PowerShell files work: a UTF-8 BOM, UTF-16, then plain UTF-8; an ANSI line is refused, not spoken as garbage', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, '\uFEFF' + say('Первая') + '\r\n');
  assert.ok(await until(() => spoken().length === 1));
  appendFileSync(b.cmd, Buffer.from('\uFEFF' + say('Вторая') + '\r\n' + say('Третья') + '\r\n', 'utf16le'));
  assert.ok(await until(() => spoken().length === 3));
  appendFileSync(b.cmd, say('Четвёртая') + '\n');
  assert.ok(await until(() => spoken().length === 4));
  assert.deepEqual(spoken(), ['Первая', 'Вторая', 'Третья', 'Четвёртая']);
  appendFileSync(b.cmd, Buffer.concat([Buffer.from('{"type":"speak","text":"'), Buffer.from([0xcf, 0xf0, 0xe8]), Buffer.from('"}\n')]));
  assert.ok(await until(() => b.of('command.error').length === 1));
  assert.equal(b.of('command.error')[0].reason, 'invalid_encoding');
  assert.equal(spoken().length, 4);
}));

test('JSON that is no command, and a speak with nothing to say, are refused and the bridge lives', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, ['null', '"hi"', '[1]', '{}', say(''), say('  '), say('Alive.')].join('\n') + '\n');
  assert.ok(await until(() => spoken().length === 1));
  assert.deepEqual(b.of('command.error').map((e) => e.reason),
    ['invalid_command', 'invalid_command', 'invalid_command', 'invalid_command', 'empty_text', 'empty_text']);
}));

test('the file emptied, replaced or deleted during the call: the next command runs, old ones do not run again', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, say('One, a long first line.') + '\n');
  assert.ok(await until(() => spoken().length === 1));
  writeFileSync(b.cmd, say('Two.') + '\n'); // `>` where `>>` was meant
  assert.ok(await until(() => spoken().length === 2));
  rmSync(b.cmd);
  await sleep(1200);
  assert.equal(b.child.exitCode, null);
  writeFileSync(b.cmd, say('Three.') + '\n');
  assert.ok(await until(() => spoken().length === 3));
  assert.deepEqual(spoken(), ['One, a long first line.', 'Two.', 'Three.']);
}));

test('commands left from an earlier call do not run', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, say('New.') + '\n');
  assert.ok(await until(() => spoken().length === 1));
  await sleep(600);
  assert.deepEqual(spoken(), ['New.']);
}, { stale: say('Old.') + '\n{"command":"leave"}\n' }));

test('while the bot still joins: leave leaves at once, anything else is answered stream_not_open', async () => {
  const g = await fakeGateway({ onHttp: (req) => (req.method === 'GET' ? [200, { state: 'waiting_room' }] : joined(req)) });
  const b = startBridge(g.api);
  try {
    assert.ok(await until(() => b.of('call.bot_waiting_room').length === 1));
    appendFileSync(b.cmd, say('Hello?') + '\n');
    assert.ok(await until(() => b.of('command.error').length === 1));
    assert.equal(b.of('command.error')[0].reason, 'stream_not_open');
    appendFileSync(b.cmd, '{"command":"leave"}\n');
    assert.ok(await until(() => b.of('call.ended').length === 1, 3000));
    assert.equal(b.of('call.ended')[0].reason, 'left');
    assert.ok(g.seen.http.includes('DELETE /v1/bots/b1'));
  } finally { b.child.kill(); g.close(); }
});

test('lines that ran do not run again when the file is written over: shorter, longer, the same size, or a new file', () => inCall(async ({ b, spoken }) => {
  const lines = (...texts) => texts.map((t) => say(t) + '\n').join('');
  const refused = () => b.of('command.error').filter((e) => e.reason === 'already_run').reduce((n, e) => n + e.lines, 0);
  appendFileSync(b.cmd, lines('One.', 'Two.'));
  assert.ok(await until(() => spoken().length === 2));
  writeFileSync(b.cmd, lines('Two.')); // the oldest line cut off
  assert.ok(await until(() => refused() === 1));
  writeFileSync(b.cmd, lines('Six.')); // the same size
  assert.ok(await until(() => spoken().length === 3));
  writeFileSync(b.cmd, '{"command":"leave"}\n' + lines('One.', 'Two.', 'Six.', 'Four.')); // the old leave is back
  assert.ok(await until(() => spoken().length === 4));
  rmSync(b.cmd);
  await sleep(700);
  writeFileSync(b.cmd, lines('Four.', 'Five.'));
  assert.ok(await until(() => spoken().length === 5));
  assert.deepEqual(spoken(), ['One.', 'Two.', 'Six.', 'Four.', 'Five.']);
  assert.equal(refused(), 6);
  assert.equal(b.of('call.ended').length, 0);
}, { stale: '{"command":"leave"}\n' }));

test('a repeated command that is appended runs, also after the file was written over', () => inCall(async ({ b, spoken }) => {
  appendFileSync(b.cmd, say('Yes.') + '\n');
  assert.ok(await until(() => spoken().length === 1));
  appendFileSync(b.cmd, say('Yes.') + '\n');
  assert.ok(await until(() => spoken().length === 2));
  writeFileSync(b.cmd, '');
  await sleep(3000);
  appendFileSync(b.cmd, say('Yes.') + '\n');
  assert.ok(await until(() => spoken().length === 3));
}));
