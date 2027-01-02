#!/usr/bin/env node
// Harvest meeting bridge: one bot in one meeting, driven through files or stdio, no MCP.
//
//   node harvest-bridge.mjs <meeting-url> [options]
//
// Options (AgentCall-compatible names):
//   --name NAME               name the bot shows and says (--bot-name works too)
//   --voice VOICE             realtime only: marin | meridian | stone | gleam (otherwise use --voice-preset)
//   --avatar A                cube | aura | ember (look and voice are for this call; `harvest-bridge.mjs profile` lists all values)
//   --voice-preset V          one of the 9 in GET /v1/voices, e.g. neural2-f
//   --voice-speed S           slow | medium | fast
//   --color HEX               accent colour, e.g. #ff6a1a
//   --backdrop B              room | none | grid | matrix | ascii | scan | dots
//
//   node harvest-bridge.mjs profile [--name N] [--avatar A] ...   save them for every later call (no flags: show)
//   node harvest-bridge.mjs takeover   run by the fork that takes over a running call: note-runner.mjs notes it
//   --voice-strategy S        direct (you speak with tts.speak/speak) | realtime (bot answers, asks you via agent.request)
//   --context TEXT            meeting background for the bot (up to 4000 chars)
//   --trigger-words A,B       words the bot answers to
//   --language CODE           transcription language: en or ru (the only ones Harvest supports)
//   --languages ru,en         both, when the call may use both, most likely first
//   --webpage-url URL         show this https page as the bot camera once it is in
//   --max-duration MIN        leave after this many minutes
//   --alone-timeout SEC       leave this long after everyone else left
//   --vad-timeout SEC         user.message after this much quiet on a local timer, not on the server's window
//   --window-pause-ms MS      server transcript.window pause (150-1500; default is the server's)
//   --turn-window             user.message on the server's transcript.window (the default; with --vad-timeout, that
//                             timer is only the fallback for a server that sends no windows, default 1.25)
//   --output / --events FILE  events file (JSON lines); events are also printed to stdout
//   --commands FILE           commands file (JSON lines); stdin lines work too
//   --transcript FILE         also write the conversation as readable text: time (UTC), name, words, chat (off by default)
//   --api URL                 default https://gateway.tryharvest.ai/v1
//
// Events have an "event" field: call.created, call.bot_waiting_room, call.bot_ready, transcript.final,
// user.message, greeting.prompt, participant.joined, participant.left, chat.received, active_speaker,
// agent.request, command.ack, command.error, speak.held, speak.deferred, speak.dropped, client.outdated,
// stream.error, stream.closed, stream.reconnected, stream.gap, call.ended,
// plus raw stream events.
// Commands: {"command":"tts.speak","text":"Hi"} or {"type":"speak","text":"Hi"}; chat, raise-hand, lower-hand,
// screenshare.start {url}, update-job {job_id, state} (speak takes job {id, state: start|done, eta_s}), tasks.set, set_state, mic {action}, inject.natural, leave, ...
// Local files (the bridge uploads them; the bytes never pass through the model): share-image {path},
// share-video {path}, share-slides {paths: [...]} (images in order, or one PDF); then next-slide,
// prev-slide, goto-slide {slide}, video-play, video-pause, video-restart, stop-share.
// The key comes from HARVEST_API_KEY or ~/.harvest/config.json {"api_key": "..."}; it is never printed.
// Requires Node 22+ (global fetch and WebSocket). No npm install.
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync, watch } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, readConfig } from './config-file.mjs';
import { HAND_OVER } from './hand-over.mjs';
import { meetingOf } from './meeting-link.mjs';

// Fail before joining: without a global WebSocket the bot would join and then no event would ever
// arrive (live 2026-11-17 on Node 18: the caller heard nothing for two minutes).
if (typeof WebSocket !== 'function' || typeof fetch !== 'function') {
  console.error(`harvest-bridge needs Node 22+ (global WebSocket and fetch); this is Node ${process.versions.node}.`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args[0] === 'takeover') {
  console.log('Go on with the events file and the commands file of the running bridge.');
  process.exit(0);
}
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
// The link may come after the options; the value of an option (--webpage-url https://...) is not the link.
// --turn-window is the only option without a value.
const optionValue = (i) => /^--/.test(args[i - 1] ?? '') && args[i - 1] !== '--turn-window';
const meetingUrl = args.find((a, i) => /^https:\/\//.test(a) && !optionValue(i));
const profileMode = args[0] === 'profile';
const OPTIONS = new Set(['name', 'bot-name', 'voice', 'avatar', 'voice-preset', 'voice-speed', 'color', 'backdrop', 'voice-strategy', 'context',
  'trigger-words', 'language', 'languages', 'webpage-url', 'screenshare-url', 'webhook-url', 'join-as', 'max-duration', 'alone-timeout', 'vad-timeout',
  'window-pause-ms', 'turn-window', 'output', 'events', 'commands', 'transcript', 'api']);
for (let i = 0; i < args.length; i += 1) {
  if (!args[i].startsWith('--')) continue;
  const [option, joinedValue] = args[i].slice(2).split('=', 2);
  if (joinedValue === undefined && OPTIONS.has(option)) { if (option !== 'turn-window') i += 1; continue; } // its value may start with --
  console.error(`WARNING: option --${option} is ignored: ${OPTIONS.has(option) ? `write "--${option} VALUE", without "="` : 'the bridge does not know it'}.`);
}
const givenName = flag('name', flag('bot-name'));
if (!meetingUrl && !profileMode) {
  console.error('usage: harvest-bridge.mjs <meeting-url> [--name N] [--voice-preset P] [--voice-speed S] [--voice-strategy direct|realtime] [--context T] [--output FILE] ...');
  process.exit(2);
}
function validateApiOrigin(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch {
    console.error('Invalid --api URL.');
    process.exit(2);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    console.error('Refusing non-HTTPS --api URL for non-loopback host (would send API key in plaintext).');
    process.exit(2);
  }
  return raw.replace(/\/$/, '');
}

// The gateway refuses clients older than its minimum (HTTP 426 client_outdated); it reads this header.
const CLIENT = `harvest-meeting/${JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version}`;
const api = validateApiOrigin(flag('api', process.env.HARVEST_API_URL || 'https://gateway.tryharvest.ai/v1'));
const eventsFile = resolve(flag('output', flag('events', 'meeting-events.jsonl')));
const commandsFile = resolve(flag('commands', 'meeting-commands.jsonl'));
const transcriptFile = flag('transcript') && resolve(flag('transcript'));
const vadTimeoutMs = Math.round(Number(flag('vad-timeout', '1.25')) * 1000);
// HAR-594: the fixed 1.25 s merge was ~1/3 of the think stage (user.message 1.25 s after every final). The server's
// window already ends the turn on its own pause (600 ms) and holds while VAD still hears speech. So it is the default;
// --vad-timeout alone keeps the timer.
const turnWindow = args.includes('--turn-window') || !args.includes('--vad-timeout');
// No window for a final: say it anyway. The server may hold a window for 3 s after speech and up to 15 s of talk
// (longer while Meet shows an active speaker), so once this stream has sent one, wait past that cap before saying it.
const NO_WINDOW_YET_MS = 4000;
const WINDOW_LOST_MS = 16_000;
const key = readKey();

function readKey() {
  const stop = (message) => { console.error(message); process.exit(2); };
  let source = 'HARVEST_API_KEY';
  let value = process.env.HARVEST_API_KEY?.trim();
  if (!value) {
    const { config, error } = readConfig();
    if (error) stop(`${CONFIG_FILE} ${error}. It must hold {"api_key":"hvst_live_..."}; harvest-register.mjs writes it for you.`);
    source = CONFIG_FILE;
    value = typeof config.api_key === 'string' ? config.api_key.trim() : '';
  }
  if (!value) stop('No key. Set HARVEST_API_KEY or write {"api_key":"hvst_live_..."} to ~/.harvest/config.json');
  // Checked before the join: the stream refuses such a key only after the bot is in the meeting.
  if (!/^[\w.~+-]+$/.test(value)) stop(`The value in ${source} is not a Harvest key: it has quotes, spaces or other stray characters.`);
  return value;
}

// A full disk or a file another program locks must not end the call: the lines wait and are written as soon as it works.
const EVENTS_RETRY_MS = 500;
let unwritten = '';
let unwrittenTimer;
function writeEvents() {
  clearTimeout(unwrittenTimer);
  unwrittenTimer = undefined;
  try {
    appendFileSync(eventsFile, unwritten, { mode: 0o600 });
    unwritten = '';
  } catch (error) {
    if (!writeEvents.failed) console.error(`Cannot write the events file ${eventsFile} (${error.code}); trying again.`);
    writeEvents.failed = true;
    unwrittenTimer = setTimeout(writeEvents, EVENTS_RETRY_MS);
  }
}
/** One line per remark. The words come from the room, so a line break in them must not start a line of its own. */
function writeTranscript(who, text, at) {
  if (!transcriptFile || !text) return;
  try {
    const time = new Date(Number.isFinite(at) ? at : Date.now()).toISOString().slice(0, 19).replace('T', ' ');
    appendFileSync(transcriptFile, `${time}  ${`${who}: ${text}`.replace(/\s+/g, ' ').trim()}\n`, { mode: 0o600 });
  } catch (error) {
    if (!writeTranscript.failed) console.error(`Cannot write the transcript ${transcriptFile} (${error.code ?? error.message}); lines are missing in it.`);
    writeTranscript.failed = true;
  }
}
const botName = givenName || 'Harvest';
function noteConversation(e) {
  if (e.event === 'transcript.final' && !e.is_self) writeTranscript(e.speaker || 'Unknown', e.text, e.tsSttFinal);
  // Every sentence the room hears from the bot, Harvest's own lines too; an is_self final is only its echo.
  else if (e.event === 'voice.text') writeTranscript(botName, e.text, e.ts);
  else if (e.event === 'chat.received') writeTranscript(`${e.sender_name || 'Unknown'} (chat)`, e.text);
  // A cut line: the speak's own result, or meeting.speech_terminal when that came before the end. job.result repeats it.
  else if (e.event !== 'job.result' && (e.interruption || e.result?.interruption)) writeTranscript(botName, '(cut off)');
}
const emit = (event) => {
  noteConversation(event);
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  unwritten += line + '\n';
  writeEvents();
  process.stdout.write(line + '\n');
};
// Whoever read our output may be gone; the files still work.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
let botId;
let ws;
let ended = false;
let joinUnclear = false; // a join request got no answer: there may be a bot whose id we do not know
const MAYBE_IN = 'A join request got no clear answer, so the bot may still be in the meeting.';
const UNCLEAR_JOIN = `${MAYBE_IN} Remove it there, or start the bridge for the same link again and send {"command":"leave"}.`;
const UNCLEAR_REFUSED_KEY = `${MAYBE_IN} The bridge cannot take it out with a refused key: ask someone in the meeting to remove it by hand.`;
let ownerFile; // for the leave guard: which bridge has the bot of this meeting
let claim = {}; // what we wrote there
let watcher; // of the commands file
/**
 * Ends the process when its last connection is closed. process.exit() while a request or the WebSocket still closes
 * can crash Node on Windows (a libuv assertion), with a wrong exit code. The main flow throws STOP after it: a
 * top-level await left open would make the exit code 13.
 */
const EXIT_MAX_MS = 2000;
const STOP = new Error('stopped');
function quit(code) {
  process.exitCode = code;
  process.on('uncaughtException', () => {});
  try { ws?.close(); } catch { /* closed */ }
  watcher?.close();
  process.stdin.destroy();
  setTimeout(() => process.exit(code), EXIT_MAX_MS).unref();
}
const REQUEST_TIMEOUT_MS = Number(process.env.HARVEST_REQUEST_TIMEOUT_MS) || 60_000;
const rest = async (method, path, body, timeoutMs = REQUEST_TIMEOUT_MS) => {
  const res = await fetch(api + path, {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'X-Harvest-Client': CLIENT },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  // Only before the join: a call that runs already is not ended over it.
  if (res.status === 426 && json.error?.code === 'client_outdated' && !botId) {
    const { required, current, update } = json.error;
    const guidance = joinUnclear ? `${UNCLEAR_JOIN} Update the plugin before you start it.` : undefined;
    console.error(`harvest-meeting ${current ?? CLIENT} is too old; the gateway needs ${required}. Update the plugin: ${update ?? 'claude plugin update harvest-meeting@harvest'}${guidance ? `. ${guidance}` : ''}`);
    emit({ event: 'client.outdated', required, current, update, ...(guidance ? { bot_left: false, guidance } : {}) });
    dropClaimWithoutBot();
    quit(3);
    throw STOP;
  }
  const wait = Number(res.headers.get('retry-after') ?? json.retryAfterSeconds);
  return { status: res.status, json, ...(Number.isFinite(wait) ? { retryAfterS: wait } : {}) };
};
/** Like rest(), but a request that got no answer is status 0, not an exception. */
const tryRest = (...request) => rest(...request).catch((error) => {
  if (error === STOP) throw error;
  return { status: 0, json: { error: 'gateway_unreachable', reason: 'gateway_unreachable', detail: error.cause?.code ?? error.name } };
});
const isPassing = (status) => status === 0 || status === 426 || status === 429 || status >= 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The agent's own look and voice, the same field names as PATCH /v1/profile.
const LOOK = { avatar: 'avatar_slug', 'voice-preset': 'voice_preset', 'voice-speed': 'voice_speed', color: 'color', backdrop: 'backdrop_slug' };
const look = Object.fromEntries(Object.entries(LOOK).filter(([f]) => flag(f)).map(([f, field]) => [field, flag(f)]));
if (profileMode) {
  if (givenName) look.display_name = givenName;
  const res = Object.keys(look).length ? await tryRest('PATCH', '/profile', look) : await tryRest('GET', '/profile');
  console.log(JSON.stringify(res.json));
  if (res.status === 0) console.error(`Harvest did not answer (${res.json.detail}). Run \`profile\` again to see what is saved.`);
  quit(res.status === 0 || res.status >= 400 ? 1 : 0);
  throw STOP;
}

// Before the join: a path that cannot be written must not leave a bot in the meeting that nobody hears.
try {
  const outputs = [eventsFile, ...(transcriptFile ? [transcriptFile] : [])];
  for (const file of [...outputs, commandsFile]) mkdirSync(dirname(file), { recursive: true });
  for (const file of outputs) appendFileSync(file, '', { mode: 0o600 });
} catch (error) {
  console.error(`Cannot write ${error.path ?? eventsFile} (${error.code}). Give --output, --commands and --transcript paths you can write.`);
  process.exit(2);
}
if (!existsSync(commandsFile)) {
  writeFileSync(commandsFile, '', { mode: 0o600 });
  try { chmodSync(commandsFile, 0o600); } catch { /* Windows */ }
}
// The commands file is read from here on, so a `leave` sent while the bot still joins works; section 4 takes over
// (onCommand) once the stream is open. What the file holds already is from an earlier call.
const UNFINISHED_LINE_MS = 2000;
const NEWLINE = 0x0a;
let onCommand = (cmd, type) => {
  if (type === 'leave' || type === 'meeting.leave') { void finish('left'); return; }
  emit({ event: 'command.error', reason: 'stream_not_open', command: type, id: cmd.id });
};
// A file written over (`>` for `>>`, an editor, a copy) may hold lines that ran already, an old `leave` among them. They
// do not run again, and command.error says so; a line appended later always runs.
const REWRITE_MS = 2000;
let bytesSeen = readFileSync(commandsFile);
let fileStamp = '';
let rewrittenAt = 0;
let mayRepeat = new Map(); // just after a rewrite: the lines that ran already -> how many times
const linesDone = countLines(bytesSeen);
let unfinished = Buffer.alloc(0); // the last line, until its newline is written
let unfinishedAt = 0;
/** PowerShell 5 writes UTF-16 (`>>`) or a UTF-8 BOM. JSON in UTF-8 has no zero byte. */
function decodeLine(bytes) {
  const line = bytes[0] === 0 ? bytes.subarray(1) : bytes; // the second half of a UTF-16 newline
  return line.toString(line.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').trim();
}
function countLines(bytes) {
  const counts = new Map();
  let rest = bytes;
  while (rest.length) {
    const end = rest.indexOf(NEWLINE);
    const line = decodeLine(end < 0 ? rest : rest.subarray(0, end));
    if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
    rest = end < 0 ? rest.subarray(rest.length) : rest.subarray(end + 1);
  }
  return counts;
}
function isWholeJson(line) {
  try { JSON.parse(line); return true; } catch { return false; }
}
function runLine(line) {
  if (!line) return;
  const refuse = (reason, guidance) => emit({ event: 'command.error', reason, line: line.slice(0, 200), guidance });
  if (line.includes('\uFFFD')) { refuse('invalid_encoding', 'Not run: write the commands file as UTF-8, then send this command again.'); return; }
  let cmd;
  try { cmd = JSON.parse(line); } catch { refuse('invalid_json', 'Not run: append one whole JSON object per line, then send this command again.'); return; }
  const type = cmd?.type || cmd?.command;
  if (typeof type !== 'string') { refuse('invalid_command', 'Not run: a command is a JSON object with "command" (or "type").'); return; }
  onCommand(cmd, type);
}
function readNewBytes() {
  let bytes;
  try {
    const { mtimeMs, size, ino } = statSync(commandsFile);
    const stamp = `${mtimeMs} ${size} ${ino}`;
    if (stamp === fileStamp) return;
    bytes = readFileSync(commandsFile);
    fileStamp = stamp;
  } catch { return; } // deleted, or locked for a moment: the next look reads it
  const appended = bytes.length >= bytesSeen.length && bytes.subarray(0, bytesSeen.length).equals(bytesSeen);
  if (!appended) {
    unfinished = Buffer.alloc(0);
    mayRepeat = new Map(linesDone);
    rewrittenAt = Date.now();
  }
  const added = appended ? bytes.subarray(bytesSeen.length) : bytes;
  bytesSeen = bytes;
  if (!added.length) return;
  unfinished = Buffer.concat([unfinished, added]);
  unfinishedAt = Date.now();
}
let repeated = [];
function takeLine(line) {
  if (!line) return;
  const times = mayRepeat.get(line) ?? 0;
  if (times) { mayRepeat.set(line, times - 1); repeated.push(line); return; }
  linesDone.set(line, (linesDone.get(line) ?? 0) + 1);
  runLine(line);
}
function pump() {
  if (mayRepeat.size && Date.now() - rewrittenAt > REWRITE_MS) mayRepeat = new Map();
  readNewBytes();
  for (let end = unfinished.indexOf(NEWLINE); end >= 0; end = unfinished.indexOf(NEWLINE)) {
    const line = decodeLine(unfinished.subarray(0, end));
    unfinished = unfinished.subarray(end + 1);
    takeLine(line);
  }
  // No newline (yet): a whole command runs now, a piece of one waits for the rest.
  const line = decodeLine(unfinished);
  if (line && (isWholeJson(line) || Date.now() - unfinishedAt > UNFINISHED_LINE_MS)) { unfinished = Buffer.alloc(0); takeLine(line); }
  if (repeated.length) {
    emit({ event: 'command.error', reason: 'already_run', line: repeated.at(-1).slice(0, 200), lines: repeated.length,
      guidance: 'The commands file was written over; the lines in it that ran before, or were there before this call, were not run again. To repeat a command, append it now. Always append (>>).' });
    repeated = [];
  }
}
// The interval alone is enough; the watch only makes it faster, and it fails when the file is deleted or watches run out.
try { watcher = watch(commandsFile, { persistent: true }, pump).on('error', () => {}); } catch { /* the interval reads it */ }
setInterval(pump, 500).unref?.();
// Claude Code: the plugin's compaction hook (compact-notice.mjs) finds this meeting by session id,
// says so out loud (HAR-501) and gives the compacted agent the meeting back (HAR-556).
const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
let runner = {}; // which agent of the session started this bridge
// A gateway on this machine is a test: its bridge inherits the session id of whoever runs the suite, and that session
// was told it is in a live meeting (3 agents on 2026-12-25).
const isTestGateway = /^(localhost|127\.|\[::1\])/.test(new URL(api).hostname) && process.env.HARVEST_NOTE_SESSION !== 'on';
const HEARTBEAT_MS = 30_000; // compact-notice.mjs takes a state file without a heartbeat for 2 minutes as dead
if (sessionId && !isTestGateway) {
  try { noteSession(); } catch { /* the home folder is read-only (a sandbox): only the compaction notice is lost */ }
}
function noteSession() {
  const stateFile = join(homedir(), '.harvest', 'bridges', `${sessionId}.json`);
  mkdirSync(join(homedir(), '.harvest', 'bridges'), { recursive: true });
  // note-runner.mjs wrote which agent of the session starts this bridge (a fork shares the main session's id).
  const runnerFile = join(homedir(), '.harvest', 'bridges', `${sessionId}.runner.json`);
  try { runner = JSON.parse(readFileSync(runnerFile, 'utf8')); rmSync(runnerFile); } catch { /* not noted */ }
  writeFileSync(stateFile, JSON.stringify({ session_id: sessionId, pid: process.pid, commands: commandsFile, events: eventsFile, url: meetingUrl,
    ...('agent_id' in runner ? { agent_id: runner.agent_id } : {}) })); // null: the main session
  // Only our own file: a bridge started right after this one (rejoin) has already replaced it.
  const ours = (act) => { try { if (JSON.parse(readFileSync(stateFile, 'utf8')).pid === process.pid) act(); } catch { /* gone */ } };
  setInterval(() => ours(() => utimesSync(stateFile, new Date(), new Date())), HEARTBEAT_MS).unref();
  process.on('exit', () => ours(() => rmSync(stateFile)));
}
const LEAVE_TRIES = 3;
const LEAVE_TIMEOUT_MS = 60_000; // the gateway answers after the bot's last line and the recording's end
const LEAVE_RETRY_MS = Number(process.env.HARVEST_LEAVE_RETRY_MS) || 1000;
const JOIN_ANSWER_WAIT_MS = 15_000;
const NOT_LEFT = 'Harvest did not confirm the leave, so the bot may still be in the meeting. Remove it in the meeting, or start the bridge for the same link again and send {"command":"leave"}.';
// A killed bridge cannot leave. leave-guard.mjs outlives it and does, unless a new bridge took the bot over by then.
const GUARD_GRACE_MS = Number(process.env.HARVEST_LEAVE_GUARD_GRACE_MS) || 30_000;
const GUARD_RETRY_MS = Number(process.env.HARVEST_LEAVE_RETRY_MS) || 5000;
const GUARD_CHECK_MS = 2000;
// A bridge that gave up while the call goes on: longer, for the agent to come back, but a deaf bot does not stay for hours.
const DEAF_GRACE_MS = Number(process.env.HARVEST_DEAF_BOT_GRACE_MS) || 10 * 60_000;
const holdsClaim = () => { try { return JSON.parse(readFileSync(ownerFile, 'utf8')).pid === process.pid; } catch { return false; } };
/** Before the join, so the guard of an earlier bridge for this meeting does not remove the bot while we take it over. */
function claimMeeting() {
  if (process.env.HARVEST_LEAVE_GUARD === 'off') return;
  try {
    const meeting = meetingOf(meetingUrl);
    const id = createHash('sha256').update([key, api, meeting].join('\n')).digest('hex').slice(0, 24);
    for (const dir of [join(homedir(), '.harvest', 'bridges'), tmpdir()]) { // the second for a read-only home folder
      const file = join(dir, `bot-${id}.json`);
      let before = {};
      try { before = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none */ }
      // The bot of the earlier bridge is ours to remove now, also when our own join fails.
      claim = { pid: process.pid, bot_id: before.bot_id, operation_id: before.operation_id };
      try { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify(claim), { mode: 0o600 }); ownerFile = file; break; } catch { /* next */ }
    }
    if (!ownerFile) return;
    const launcher = spawn(process.execPath, [fileURLToPath(new URL('./leave-guard.mjs', import.meta.url)), 'launch'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    launcher.on('error', () => {});
    launcher.stdin.on('error', () => {});
    launcher.stdin.end(JSON.stringify({ api, headers: { Authorization: `Bearer ${key}`, 'X-Harvest-Client': CLIENT }, meeting,
      owner: ownerFile, pid: process.pid, checkMs: GUARD_CHECK_MS, graceMs: GUARD_GRACE_MS, retryMs: GUARD_RETRY_MS }));
  } catch { /* no guard: the call itself works without it */ }
}
function noteClaim(fields) {
  if (!ownerFile || !holdsClaim()) return;
  claim = { ...claim, ...fields };
  try { writeFileSync(ownerFile, JSON.stringify(claim), { mode: 0o600 }); } catch { /* the guard goes by what it has */ }
}
/** Nothing is left for the guard. Only our own claim: a new bridge for this meeting may have written its own. */
function dropClaim() {
  if (ownerFile && holdsClaim()) rmSync(ownerFile, { force: true });
}
/** The join was refused: no bot of ours, unless an earlier bridge or an unanswered request left one. */
function dropClaimWithoutBot() {
  if (joinUnclear) noteClaim({ grace_ms: DEAF_GRACE_MS });
  else if (!claim.bot_id) dropClaim();
}
let creating; // the join request while it is open: the bot it creates has to leave too
const NOT_CREATED = new Set(['failed', 'rejected', 'busy_single_session']);
const isRefused = ({ status, json }) => status >= 400 || NOT_CREATED.has(json.status);
// already_exists: our bot is in this meeting already.
const botIdOf = (json) => json.bot_id ?? (json.status === 'already_exists' ? json.session?.session_id : undefined);
// Our bot is in this meeting already, with another context. Without one, the gateway hands it over.
const OTHER_CONTEXT = new Set(['meeting_brief_unbound_adoption', 'meeting_brief_mismatch']);
let contextDropped = false;
async function requestBot(timeoutMs) {
  const r = await tryRest('POST', '/bots', body, timeoutMs());
  if (!OTHER_CONTEXT.has(r.json.reason) || body.context === undefined) return r;
  joinUnclear = true; // there is a bot, whatever comes next
  delete body.context;
  contextDropped = true;
  return tryRest('POST', '/bots', body, timeoutMs());
}
/**
 * The gateway keeps one bot per key and meeting, so the same request again names the bot it made. A refusal does not
 * prove that there is none.
 */
async function findUnclearBot() {
  const r = await requestBot(() => JOIN_ANSWER_WAIT_MS);
  if (!isPassing(r.status) && !isRefused(r)) botId = botIdOf(r.json);
  if (botId) noteClaim({ bot_id: botId, operation_id: r.json.operation_id ?? r.json.session?.operation_id });
}
/**
 * Somebody in the call has just asked for it, so the gateway wants the agent to decide (leave_policy agent_decides). It
 * says so once per call: the next leave works.
 */
const isAskedRefusal = ({ json }) => json?.reason === 'leave_asked_by_participant';
const deleteBot = () => rest('DELETE', `/bots/${botId}`, undefined, LEAVE_TIMEOUT_MS).catch(() => ({ status: 0 }));
let leaving = false;
/** The agent's own `leave`. Refused, the bot and this bridge stay in the call, and the agent hears why. */
async function leaveByAgent(cmd, type) {
  if (!botId) { void finish('left'); return; } // still joining: nobody has spoken to the bot yet
  if (leaving) return;
  leaving = true;
  const first = await deleteBot();
  if (!isAskedRefusal(first)) { void finish('left', 0, first); return; }
  leaving = false;
  const { asked, asked_by } = first.json;
  emit({ event: 'command.error', command: type, id: cmd.id, reason: first.json.reason, asked, asked_by,
    guidance: `You are still in the call. ${asked_by ?? 'Somebody there'} has just asked you to leave, and that alone does not end it. If that is the person you work for, or that person told you to leave, send {"command":"leave"} again now. If not, say you are staying and keep listening.` });
}
/** True when no bot of ours is left in the meeting. `first`: the answer to a leave that is already sent. */
async function leaveMeeting(first) {
  if (creating && !botId) {
    const answered = await Promise.race([creating.then(() => true, () => true), new Promise((r) => setTimeout(r, JOIN_ANSWER_WAIT_MS, false))]);
    if (!answered) return false;
  }
  if (!botId && joinUnclear) await findUnclearBot();
  if (!botId) return !joinUnclear; // unclear still: say that the bot may be there
  for (let i = 1; i <= LEAVE_TRIES; i += 1) {
    const answer = (i === 1 && first) || await deleteBot();
    const { status, json } = answer;
    // 409 without a session: the gateway has no such call any more; with one, stopping the bot failed.
    if (status >= 200 && status < 300 && json.status !== 'not_owned') return true;
    if (status === 404 || (status === 409 && !json.session && !isAskedRefusal(answer))) return true;
    if (i < LEAVE_TRIES) await new Promise((r) => setTimeout(r, LEAVE_RETRY_MS * i));
  }
  return false;
}
async function finish(reason, exitCode = 0, firstLeave) {
  if (ended) return;
  ended = true;
  if (leaving) reason = 'left';
  const left = await leaveMeeting(firstLeave);
  if (!left) console.error(NOT_LEFT);
  else dropClaim();
  emit({ event: 'call.ended', reason, ...(left ? {} : { bot_left: false, guidance: NOT_LEFT }) });
  quit(exitCode);
}
/**
 * The bridge cannot go on, the call can: the bot stays, and a new bridge on the same link takes it over. Only
 * `leave`, a stopped bridge or the end of the meeting takes the bot out.
 */
function giveUp(reason) {
  if (ended) return;
  ended = true;
  noteClaim({ grace_ms: DEAF_GRACE_MS });
  emit({ event: 'call.ended', reason, bot_left: false,
    guidance: 'The bridge stopped, the bot is still in the meeting. Start the bridge for the same link again to take it over, or send {"command":"leave"} there to end the call.'
      + (ownerFile ? ` If no bridge does within about ${Math.round(DEAF_GRACE_MS / 60_000)} minutes, the bot leaves by itself.` : '') });
  quit(1);
}
// SIGHUP: the terminal closed. SIGBREAK: Ctrl-Break on Windows.
for (const [signal, reason] of [['SIGINT', 'interrupted'], ['SIGTERM', 'terminated'], ['SIGHUP', 'terminal_closed'], ['SIGBREAK', 'interrupted']]) {
  process.on(signal, () => void finish(reason));
}
// A bug here ends the bridge, not the call.
const crashed = (error) => {
  if (error === STOP) return;
  console.error(`harvest-bridge failed: ${String(error?.stack ?? error).replaceAll(key, '***')}`);
  if (botId) giveUp('bridge_error');
  else void finish('bridge_error', 1);
};
process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);

// 1. Create the bot with the AgentCall-style options.
// "Harvest, leave" from anyone in the call reaches the agent, which decides; without this the bot leaves by itself.
const body = { meet_url: meetingUrl, leave_policy: 'agent_decides' };
if (givenName) body.bot_name = givenName;
const voice = flag('voice'); if (voice) body.voice = voice;
Object.assign(body, look);
// An ISO-639-1 code fixes transcription and the summary; unset auto-detects per turn, which wrote
// Russian speech in other alphabets (Anton, 2026-11-26).
const language = flag('language');
if (language && !/^[a-z]{2}$/.test(language)) { console.error('--language takes an ISO-639-1 code, e.g. ru or en'); process.exit(2); }
if (language) body.language = language;
const languages = flag('languages')?.split(',').map((code) => code.trim()).filter(Boolean);
if (languages && !languages.every((code) => /^[a-z]{2}$/.test(code))) { console.error('--languages takes ISO-639-1 codes, e.g. ru,en'); process.exit(2); }
if (languages?.length) body.languages = languages;
const context = flag('context'); if (context) body.context = context;
const triggers = flag('trigger-words'); if (triggers) body.trigger_words = triggers;
if (flag('voice-strategy') === 'realtime') body.mode = 'realtime';
const joinAs = flag('join-as');
if (joinAs === 'guest' || joinAs === 'account') body.join_as = joinAs;
const webhook = flag('webhook-url');
if (webhook) body.webhook_url = webhook;
const page = flag('webpage-url');
if (page) body.webpage_url = page;
const share = flag('screenshare-url');
if (share) body.screenshare_url = share;
const timeouts = {};
if (flag('max-duration')) timeouts.max_duration_s = Math.round(Number(flag('max-duration')) * 60);
if (flag('alone-timeout')) timeouts.everyone_left_s = Number(flag('alone-timeout'));
if (Object.keys(timeouts).length) body.timeouts = timeouts;
const JOIN_RETRIES = 5; // 2, 4, 8, 16, 32 s: a gateway restart
const JOIN_RETRY_MS = Number(process.env.HARVEST_JOIN_RETRY_MS) || 2000;
const JOIN_RETRY_AFTER_MAX_S = 60;
const JOIN_REQUEST_TIMEOUT_MS = 130_000;
// The whole join, from the first request to `active`. The gateway ends one that takes too long: 10 min in the queue,
// then its own join and lobby limits. This is only the limit for a gateway that never does.
const JOIN_MAX_MS = 20 * 60_000;
const JOIN_CREATE_MAX_MS = Number(process.env.HARVEST_JOIN_CREATE_MAX_MS) || 5 * 60_000; // of it, all join requests together
const joinStartedAt = Date.now();
/** Asking again is safe: the gateway keeps one bot per key and meeting. */
async function createBot() {
  for (let i = 0; ; i += 1) {
    const leftMs = () => joinStartedAt + JOIN_CREATE_MAX_MS - Date.now();
    const r = await requestBot(() => Math.max(1, Math.min(JOIN_REQUEST_TIMEOUT_MS, leftMs())));
    if (r.status === 0 || r.status >= 500) joinUnclear = true;
    if (!isPassing(r.status) || i >= JOIN_RETRIES || ended || r.retryAfterS > JOIN_RETRY_AFTER_MAX_S) return r;
    const retryInMs = Math.max(JOIN_RETRY_MS * 2 ** i, (r.retryAfterS ?? 0) * 1000);
    if (retryInMs >= leftMs()) return r;
    emit({ event: 'call.retrying', http: r.status, reason: r.json.reason ?? r.json.error, retry_in_ms: retryInMs });
    await sleep(retryInMs);
    if (ended) return r;
  }
}
/** An older gateway names it in `status` with HTTP 202; a newer one in `reason` with 409. */
const isBusyElsewhere = (json) => json.status === 'busy_single_session' || json.reason === 'busy_single_session';
function joinGuidance({ status, json, retryAfterS }) {
  if (json.guidance) return json.guidance;
  if (isBusyElsewhere(json)) {
    return `This agent's bot is in another meeting (${json.session?.url ?? 'unknown link'}). Leave that one first, or join with another agent's key.`;
  }
  if (status === 401) {
    return `Harvest does not accept this key (from ${process.env.HARVEST_API_KEY ? 'HARVEST_API_KEY, which wins over ~/.harvest/config.json' : '~/.harvest/config.json'}). Get a new one with harvest-register.mjs${joinUnclear ? '' : ', then join again'}. Do not retry with this key.`;
  }
  if (status === 429) return `Too many requests or a used-up limit. Join again ${retryAfterS ? `after ${retryAfterS} s` : 'in a few minutes'}, not in a loop.`;
  if (isPassing(status)) return 'Harvest did not answer after several tries. Start the bridge for the same link again in a minute; if the bot did get in, that takes it over.';
  return undefined;
}
claimMeeting();
creating = createBot();
const created = await creating;
if (isPassing(created.status) || isRefused(created)) {
  if (ended) throw STOP; // finish() is already on its way out
  const guidance = [joinGuidance(created), joinUnclear ? (created.status === 401 ? UNCLEAR_REFUSED_KEY : UNCLEAR_JOIN) : ''].filter(Boolean).join(' ');
  emit({ event: 'call.error', http: created.status, ...created.json,
    ...(isBusyElsewhere(created.json) ? { reason: 'busy_single_session' } : {}),
    ...(joinUnclear ? { bot_left: false } : {}), ...(guidance ? { guidance } : {}) });
  console.error(`Could not join (HTTP ${created.status}, ${created.json.reason ?? created.json.status ?? JSON.stringify(created.json.error)}). ${guidance}`);
  dropClaimWithoutBot();
  quit(1);
  throw STOP;
}
botId = botIdOf(created.json);
if (typeof botId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) {
  emit({ event: 'call.error', reason: 'invalid_bot_id' });
  quit(1);
  throw STOP;
}
noteClaim({ bot_id: botId, operation_id: created.json.operation_id ?? created.json.session?.operation_id });
if (created.json.webhook_secret) {
  const secretFile = `${commandsFile}.webhook-secret`;
  writeFileSync(secretFile, `${created.json.webhook_secret}\n`, { mode: 0o600 });
  try { chmodSync(secretFile, 0o600); } catch { /* Windows */ }
  emit({ event: 'webhook.ready', path: secretFile, subscription_id: created.json.webhook_subscription_id });
}
emit({ event: 'call.created', bot_id: botId, operation_id: created.json.operation_id, state: created.json.state,
  ...(contextDropped ? { guidance: 'The bot was in this meeting already with another context. You have it now; your --context was not applied.' } : {}) });

// 2. Follow the join until it is active or terminal.
const TERMINAL = new Set(['rejected', 'bot_blocked', 'admission_timeout', 'join_failed', 'disconnected', 'cancelled', 'failed']);
const JOIN_SILENCE_MS = Number(process.env.HARVEST_JOIN_SILENCE_MS) || 3 * 60_000;
const JOIN_POLL_MS = Number(process.env.HARVEST_JOIN_POLL_MS) || 3000;
const JOIN_POLL_TIMEOUT_MS = 20_000;
let last = '';
let botStatus = {};
let answeredAt = Date.now();
let silent = false;
for (; Date.now() - joinStartedAt < JOIN_MAX_MS && !ended; await sleep(JOIN_POLL_MS)) {
  const s = await tryRest('GET', `/bots/${botId}`, undefined, JOIN_POLL_TIMEOUT_MS);
  if (isPassing(s.status)) {
    if (!silent) emit({ event: 'call.status_unavailable', http: s.status, reason: s.json.reason ?? s.json.error });
    silent = true;
    if (Date.now() - answeredAt > JOIN_SILENCE_MS) { giveUp('join_status_unavailable'); break; }
    continue;
  }
  silent = false;
  answeredAt = Date.now();
  if (s.status === 401 || s.status === 403) await finish('unauthorized');
  if (ended) break;
  botStatus = s.json;
  const state = s.json.state || s.json.status || 'unknown';
  // A queued join gets its operation id only now.
  if (s.json.operation_id && s.json.operation_id !== claim.operation_id) noteClaim({ operation_id: s.json.operation_id });
  if (state !== last) {
    emit({ event: state === 'waiting_room' ? 'call.bot_waiting_room' : `call.${state}`, bot_id: botId, ...s.json });
    last = state;
  }
  if (state === 'active') break;
  if (TERMINAL.has(state)) await finish(state);
}
// finish() ends the process; do not go on to open a stream for a bot that never joined.
if (last !== 'active' || ended) { await finish(`join_${last || 'timeout'}`); throw STOP; }
const webpage = flag('webpage-url');
if (webpage) {
  const r = await tryRest('POST', `/sessions/${botId}/camera-page`, { url: webpage });
  emit({ event: r.status === 200 && r.json.status !== 'failed' ? 'webpage.ready' : 'webpage.error', url: webpage, ...r.json });
}

// 3. Stream: meeting events in (AgentCall names), commands out.
const RENAME = {
  'meeting.participant_joined': 'participant.joined', 'meeting.participant_left': 'participant.left',
  'meeting.chat_message': 'chat.received', 'meeting.active_speaker': 'active_speaker',
  'bot.max_duration_warning': 'call.max_duration_warning', 'meeting.health': 'call.health',
};
let pending = [];
let mergeTimer;
let turnWaitMs = turnWindow ? NO_WINDOW_YET_MS : vadTimeoutMs;
let windowSeen = false;
const saidByFallback = new Set(); // seqs already in a user.message when their window comes late
let greeted = false;
// Harvest says the intro itself unless the owner turned it off; a gateway without the field always does.
const introduced = botStatus.introduced !== false;
// One person = their tile id; a name only when the event has no id (two people can share a name).
const personKey = (p) => p.participant_id || p.name;
const joinedKeys = new Set();
const snapshotKeys = new Set();
// Not people to greet: Harvest bodies and third-party notetakers (harvest-bot's isThirdPartyNotetakerName list).
const BOT_NAME = /^\s*harvest\b|\bnote[ -]?taker\b|\b(?:fathom|otter\.ai|otterpilot|fireflies|read\.ai|tl;dv|meetgeek|sembly|avoma|bluedot)\b/i;
const greet = (name) => {
  if (greeted || !name || BOT_NAME.test(name)) return;
  greeted = true;
  emit({ event: 'greeting.prompt', name, introduced, hint: introduced
    ? 'Someone joined. Harvest introduces you itself: do not greet or introduce yourself, wait until someone talks to you.'
    : 'Someone joined. Greet once, briefly, if it fits.' });
};
// The body announces the people already in the call ~2 s after admission, before this stream opens
// (it opens at 'active', ~10 s later), so those joins never reach it. The gateway sends who is there
// (the body's video tiles, no UI action) once on open: each person not announced live is reported as
// participant.joined {snapshot: true}.
function reportSnapshot(participants) {
  if (!Array.isArray(participants)) return;
  const people = participants.filter((p) => p && !p.is_self && p.name);
  // Someone who left while the stream was down: forget them, so their rejoin is reported.
  const here = new Set(people.map(personKey));
  for (const keys of [joinedKeys, snapshotKeys]) for (const key of keys) if (!here.has(key)) keys.delete(key);
  for (const p of people) {
    const key = personKey(p);
    if (joinedKeys.has(key)) continue;
    joinedKeys.add(key);
    snapshotKeys.add(key);
    emit({ event: 'participant.joined', participant_id: p.participant_id, name: p.name, snapshot: true });
  }
  for (const p of people) greet(p.name);
}
const ACK_HINT = 'If this is for you: speak first, before any tool call or thinking. If you can answer at once, just answer; else a 1-3 word '
  + 'acknowledgment in their language (English or Russian; for any other, English) of what you heard or will do ("Checking the deploy."), then work. Never sleep or wait in the foreground.';
// One policy for a reply nobody heard (failed, floor_timeout, stale, speak.deferred), word for word the same in
// SKILL.md and the Harvest gateway (TranscriptWindow NOT_HEARD_RULE): resend only when addressed again, at most once,
// so a busy room cannot loop resend -> floor_timeout -> speak.deferred -> resend (NY call 2026-12-21: 7 floor_timeouts,
// none resent). superseded is its own rule: the asker already said more, so answer both now.
const NOT_HEARD_RULE = 'Nobody heard that reply. Say it again only when you are addressed again, at most once, '
  + 'shorter and together with anything new; otherwise drop it.';
const SUPERSEDED_RULE = 'Rejected as superseded: answer its question together with the newer line, in one short reply now. ' +
  'If you already answered the newer line, drop the rejected reply — say nothing more.';
// What the agent should do about a speak that did not play; floor_timeout gets speak.held / speak.deferred instead.
const speakGuidance = (r) => r.reason === 'superseded' ? SUPERSEDED_RULE
  : r.status === 'failed' || r.reason === 'stale' ? `Not played. ${NOT_HEARD_RULE}` : undefined;
const flushUserMessage = () => {
  if (pending.every((p) => p.stop_only)) { pending = []; return; } // nothing, or only "Stop.": no turn to answer
  // The rule rides in the envelope (Vadym's idea, 2026-11-17): an LLM client reads files and thinks
  // before it answers, and the person hears silence. A short spoken ack first, then the work, but only when there
  // is work: an answer it can give at once needs no ack (SKILL.md "Ack first, then work", NY call 2026-12-21).
  emit({ event: 'user.message', speaker: pending[0].speaker, text: pending.map((p) => p.text).join(' '),
    hint: ACK_HINT });
  pending = [];
};
const flushWithoutWindow = () => {
  clearTimeout(mergeTimer);
  if (turnWindow) for (const p of pending) if (p.seq !== undefined) saidByFallback.add(p.seq);
  flushUserMessage();
};
const turnTimeout = () => {
  // A server that sends no windows: do not make every later turn wait.
  if (turnWindow && !windowSeen) turnWaitMs = vadTimeoutMs;
  flushWithoutWindow();
};
const windowPauseMs = flag('window-pause-ms');
// Proxies on the way close a socket that is quiet for ~100 s (staging, 2026-12-22: nobody had joined yet, the stream
// dropped after ~2 min and the bot left). Node's WebSocket cannot ping, so send a command the gateway answers with
// unknown_command and does nothing else.
const KEEPALIVE_MS = Number(process.env.HARVEST_KEEPALIVE_MS) || 30_000;
// No message at all this long after a keepalive, or no handshake: the connection is dead, though no close ever came
// (Wi-Fi change, laptop sleep; the system itself notices after many minutes).
const ANSWER_MS = Number(process.env.HARVEST_STREAM_ANSWER_MS) || 15_000;
// A dropped stream is opened again after 1, 2, 4, 8, then 15 s each time: a gateway restart or a network change. That is
// 3 minutes when the tries fail at once, up to 10 when each one waits for an answer first.
// When all of them fail the bridge ends, and the bot stays for the next one.
const RETRY_MS = Number(process.env.HARVEST_STREAM_RETRY_MS) || 1000;
const RETRY_CAP = 15;
const MAX_RETRIES = 16;
const STABLE_MS = 30_000; // a stream that lived this long earns a new set of retries
let retries = 0;
let opened = false;
let lastSeq; // the last final heard: a reopened stream continues after it
let reopenedAt = 0;
let endCheck; // session.ended came: is the bot really out?
let dropStream = () => {};
const CHECK_TIMEOUT_MS = 10_000;
const IN_CALL = new Set(['active', 'reconnecting', 'admitted']);
/** session.ended also comes while the gateway has lost its own connection to a bot that is still in the call. */
async function isOut() {
  const { status, json } = await tryRest('GET', `/bots/${botId}`, undefined, CHECK_TIMEOUT_MS);
  if (isPassing(status) || IN_CALL.has(json.state)) return false;
  // Just after a drop the gateway may not know the bot yet; only a real end state counts then.
  return TERMINAL.has(json.state) || Date.now() - reopenedAt > STABLE_MS;
}
/** A restarted gateway counts the lines from 1 again: after our old cursor it would send nothing for a long time. */
async function checkCursor() {
  if (!lastSeq) return;
  const { json } = await tryRest('GET', `/sessions/${botId}/context`, undefined, CHECK_TIMEOUT_MS);
  if (Number.isInteger(json.cursor) && json.cursor < lastSeq) { lastSeq = 0; saidByFallback.clear(); }
}
const onMessage = (m) => {
  let e;
  try { e = JSON.parse(String(m.data)); } catch { return; }
  const { type, ...data } = e;
  if (type === 'result' && data.id === 'keepalive') return;
  if (type === 'transcript.final' && Number.isInteger(data.seq)) lastSeq = data.seq;
  // We are further behind than the lines the gateway keeps (50); the call goes on. It closes the stream next: reopen it
  // from the oldest line it still has.
  if (type === 'session.ended' && data.status === 'cursor_expired') {
    const from = data.oldest_available_cursor ?? data.cursor;
    emit({ event: 'stream.gap', missed_lines: data.missed_lines ?? from - (lastSeq ?? 0),
      guidance: 'These lines of the meeting are lost. If you need them, ask the room.' });
    lastSeq = from;
    return;
  }
  if (type === 'result') {
    const sent = commandAnswered(data);
    if (CHAT.has(sent?.type) && data.status !== 'failed' && data.status !== 'rejected') writeTranscript(`${botName} (chat)`, sent.text ?? sent.message);
    const guidance = SPEAK.has(data.command) ? speakGuidance(data) : undefined;
    const failed = data.status === 'failed' || data.status === 'rejected';
    const lines = takeAfterChat(sent);
    emit({ ...data, ...(guidance ? { guidance } : {}), ...(failed ? notSaid(lines, data.guidance) : {}), event: failed ? 'command.error' : 'command.ack' });
    if (!failed) for (const line of lines) speakLine(line);
    if (SPEAK.has(data.command)) speakResult(data);
    return;
  }
  if (type === 'meeting.participant_snapshot') { reportSnapshot(data.participants); return; }
  // A person who leaves and comes back is reported again.
  if (type === 'meeting.participant_left' && personKey(data)) { joinedKeys.delete(personKey(data)); snapshotKeys.delete(personKey(data)); }
  // The snapshot already reported this person: the body's own join for them is a repeat.
  if (type === 'meeting.participant_joined' && !data.is_self && snapshotKeys.has(personKey(data))) return;
  // `data` may carry its own `event` field (participant joined/left); the stream type wins.
  emit({ ...data, event: RENAME[type] || type });
  // The room went quiet: a short line held back while someone talked (a greeting) plays now.
  if (type === 'meeting.active_speaker' && data.id == null && heldShort && Date.now() - heldShort.at < HOLD_SHORT_MS) {
    const cmd = heldShort.cmd; heldShort = null; sendSpeak({ ...cmd, _retried: true });
  }
  if (type === 'transcript.final' && !data.is_self) {
    // One user.message per turn: the window clears this timer; without one, finals closer than the wait are one message.
    pending.push({ seq: data.seq, speaker: data.speaker, text: data.text, stop_only: data.stop_only });
    clearTimeout(mergeTimer);
    mergeTimer = setTimeout(turnTimeout, turnWaitMs);
  }
  if (type === 'transcript.window' && turnWindow) {
    // The stream is ordered, so a final before this window that is not in it lost its own window: say it here, first.
    clearTimeout(mergeTimer);
    windowSeen = true;
    turnWaitMs = WINDOW_LOST_MS;
    const lines = data.lines || [];
    const inWindow = new Set(lines.map((l) => l.seq));
    const rescued = pending.filter((p) => p.seq !== undefined && !inWindow.has(p.seq));
    pending = [...rescued, ...lines.filter((l) => !saidByFallback.delete(l.seq))];
    for (const p of rescued) saidByFallback.add(p.seq);
    flushUserMessage();
  }
  if (type === 'meeting.participant_joined' && !data.is_self) {
    if (personKey(data)) joinedKeys.add(personKey(data));
    greet(data.name);
  }
  if (type === 'session.ended' && !endCheck) {
    endCheck = isOut().then((out) => {
      endCheck = undefined;
      if (out) void finish(data.reason || 'session_ended');
      else dropStream({ reason: data.reason || 'session_ended' });
    });
  }
};
function openStream() {
  const query = new URLSearchParams({ partials: 'false', ...(windowPauseMs ? { window_pause_ms: windowPauseMs } : {}),
    ...(opened ? { cursor: String(lastSeq ?? 0) } : {}) });
  const socket = new WebSocket(`${api.replace(/^http/, 'ws')}/sessions/${botId}/stream?${query}`,
    { protocols: ['harvest.v1', `harvest.bearer.${key}`], headers: { 'X-Harvest-Client': CLIENT } });
  ws = socket;
  let keepalive;
  let openedAt;
  let dropped = false;
  let answerTimer = setTimeout(() => drop({ reason: 'connect_timeout' }), ANSWER_MS);
  const answered = () => { clearTimeout(answerTimer); answerTimer = undefined; };
  dropStream = drop;
  socket.onmessage = (m) => { answered(); onMessage(m); };
  socket.onerror = (e) => {
    emit({ event: 'stream.error', message: e.message || e.error?.message });
    // Node 22 sends no close event for a connection that never opened.
    if (!openedAt) drop({ reason: 'connect_failed' });
  };
  socket.onopen = () => {
    answered();
    openedAt = Date.now();
    keepalive = setInterval(() => {
      if (socket.readyState !== 1) return;
      socket.send('{"type":"ping","id":"keepalive"}');
      answerTimer ??= setTimeout(() => drop({ reason: 'no_answer' }), ANSWER_MS);
    }, KEEPALIVE_MS);
    if (opened) {
      reopenedAt = openedAt;
      emit({ event: 'stream.reconnected', bot_id: botId });
    } else {
      emit({ event: 'call.bot_ready', bot_id: botId,
        hint: 'You are in a live meeting: switch to low reasoning effort until it ends and keep replies short. '
          + 'Speak before any tool call. Never run sleep, a polling loop or a long command in the foreground: you hear nobody meanwhile.'
          + (runner.agent_id ? '' : ` ${HAND_OVER}`) }); // a subagent has the call already
    }
    opened = true;
  };
  socket.onclose = (e) => { if (!endCheck) drop(e); };
  function drop({ code, reason }) {
    clearInterval(keepalive);
    answered();
    if (ended || dropped) return;
    dropped = true;
    // What a dead connection still delivers later comes on the new stream too.
    socket.onmessage = null;
    socket.onerror = null;
    socket.onopen = null;
    socket.close();
    if (openedAt && Date.now() - openedAt >= STABLE_MS) retries = 0;
    const retryInMs = retries < MAX_RETRIES ? RETRY_MS * Math.min(2 ** retries, RETRY_CAP) : undefined;
    retries += 1;
    emit({ event: 'stream.closed', code, reason, retry_in_ms: retryInMs });
    // The window for these lines went with the stream.
    flushWithoutWindow();
    failInFlight();
    if (retryInMs === undefined) giveUp('stream_closed');
    else {
      setTimeout(async () => {
        await checkCursor();
        if (!ended) openStream();
      }, retryInMs);
    }
  }
}
openStream();

// 4. Commands: from the commands file and from stdin, one JSON object per line.
// The server takes at most 280 characters per speak; longer text is split at sentence ends.
const SPEAK = new Set(['speak', 'tts.speak']);
const CHAT = new Set(['chat', 'send_chat', 'meeting.send_chat']);
const MAX_SPEAK = 270;
function speakChunks(text) {
  const out = [];
  let cur = '';
  for (const part of text.match(/[^.!?…]+[.!?…]*\s*/g) || [text]) {
    if (cur && (cur + part).length > MAX_SPEAK) { out.push(cur.trim()); cur = ''; }
    cur += part;
    while (cur.length > MAX_SPEAK) { const cut = cur.lastIndexOf(' ', MAX_SPEAK) > 0 ? cur.lastIndexOf(' ', MAX_SPEAK) : MAX_SPEAK; out.push(cur.slice(0, cut).trim()); cur = cur.slice(cut); }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// Someone is talking (floor_timeout / queued_hand_raised): the line is not queued behind them. A short
// line (a greeting) is held and plays once the room is quiet; a longer one is dropped with speak.deferred
// and the agent decides by context whether to raise its hand; the bridge never raises it (Anton, 2026-11-25).
// Right after a cut (post_interrupt_cooldown) a line's first part is sent once more. A line a human interrupted is not.
// A long line's parts go out in order: part k+1 is sent when part k starts playing (it asks with await_playback false;
// the body queues k+1 behind k, so there is no gap). Sent back-to-back, the gateway ran them concurrently and they
// played out of order. Separate speaks still go out at once, as before. Each part carries `<id>-<k>` and its result is
// paired by id. When a part does not play (interrupted, superseded, deferred, no answer), the rest is dropped
// (speak.dropped), never played after the cut; an `interrupt` drops every unsent part.
const pendingSpeaks = new Map(); // id -> the sent speak awaiting its result
const speakRest = new Map(); // group -> its parts not sent yet
const cooldownRetries = new Map(); // group -> { timer, cmd }: a first part waiting to be sent again after a cut
const usedSpeakIds = new Map(); // id -> times used: a reused id gets a suffix, so results never pair with the wrong line
let speakSeq = 0;
let speakGroups = 0;
const SPEAK_WATCHDOG_MS = Number(process.env.HARVEST_SPEAK_WATCHDOG_MS) || 45_000;
const HOLD_SHORT_CHARS = 80;
const HOLD_SHORT_MS = 15_000;
let heldShort = null;
const unanswered = []; // the sent commands, other than speaks, awaiting their result
function sendCmd(cmd) {
  if (ws?.readyState !== 1) { emit({ event: 'command.error', reason: 'stream_not_open', command: cmd.type, id: cmd.id }); return; }
  unanswered.push(cmd);
  ws.send(JSON.stringify(cmd));
}
function commandAnswered({ id, command }) {
  const i = unanswered.findIndex((cmd) => (id == null ? cmd.type === command : cmd.id === id));
  return i >= 0 ? unanswered.splice(i, 1)[0] : undefined;
}
// A chat message takes 3 to 5 s to appear in the room, a speak under 1 s: "It's in the chat" was heard before the link was
// there (11 of 13 test calls, 2026-12-25). A speak sent after a chat message waits for its result; the gateway always sends one.
let afterChat = []; // { chat, cmd }
function takeAfterChat(chat) {
  const lines = afterChat.filter((waiting) => waiting.chat === chat).map(({ cmd }) => cmd);
  afterChat = afterChat.filter((waiting) => waiting.chat !== chat);
  return lines;
}
const LEAVE_AFTER_CHAT_MS = 15_000; // the bot's own limit for one chat message
/** "The link is in the chat, bye" and then a leave: the line is said first. */
async function leaveAfterChat(cmd, type) {
  for (const end = Date.now() + LEAVE_AFTER_CHAT_MS; afterChat.length && Date.now() < end;) await sleep(50);
  if (afterChat.length) dropAllUnsent('leave');
  await leaveByAgent(cmd, type);
}
const notSaid = (lines, guidance) => (lines.length ? { not_said: lines.map(({ text }) => text).join(' '),
  guidance: [guidance, 'Your line in not_said was not spoken, because the message is not confirmed in the chat. Say what is true instead, in one short line.'].filter(Boolean).join(' ') } : {});
function speakLine(cmd) {
  heldShort = null;
  const texts = speakChunks(cmd.text);
  if (!texts.length) { emit({ event: 'command.error', reason: 'empty_text', command: cmd.type, id: cmd.id }); return; }
  const g = ++speakGroups;
  let base = cmd.id ?? `speak-${++speakSeq}`;
  const uses = (usedSpeakIds.get(base) ?? 0) + 1;
  usedSpeakIds.set(base, uses);
  if (uses > 1) base = `${base}-r${uses}`;
  const parts = texts.map((text, k) => ({ ...cmd, text, _g: g, _k: k,
    id: texts.length > 1 ? `${base}-${k}` : base,
    // Every part but the last answers when it starts playing, which releases the next one.
    ...(k < texts.length - 1 ? { await_playback: false } : {}) }));
  if (parts.length > 1) speakRest.set(g, parts.slice(1));
  sendSpeak(parts[0]);
}
function sendSpeak(cmd) {
  if (ws?.readyState !== 1) { emit({ event: 'command.error', reason: 'stream_not_open', command: cmd.type, id: cmd.id }); dropRest(cmd, 'stream_not_open'); return; }
  const { _g, _k, _timer, ...wire } = cmd;
  const sent = { ...cmd };
  // A part with more behind it must answer; a gateway that never does would hold the rest forever.
  if (speakRest.get(cmd._g)?.length) {
    sent._timer = setTimeout(() => {
      if (pendingSpeaks.get(sent.id) !== sent) return;
      pendingSpeaks.delete(sent.id);
      emit({ event: 'command.error', reason: 'speak_timeout', command: sent.type, id: sent.id });
      dropRest(sent, 'speak_timeout');
    }, SPEAK_WATCHDOG_MS);
    sent._timer.unref?.();
  }
  pendingSpeaks.set(sent.id, sent);
  ws.send(JSON.stringify(wire));
}
function dropRest(cmd, reason) {
  const rest = speakRest.get(cmd._g) ?? [];
  speakRest.delete(cmd._g);
  if (rest.length) emit({ event: 'speak.dropped', reason, text: rest.map((part) => part.text).join(' ') });
  return rest;
}
/** The stream dropped: the results of the commands in flight went with it. */
function failInFlight() {
  for (const cmd of unanswered.splice(0)) {
    const guidance = 'The connection dropped before the result: this command may have worked. Check before you send it again.';
    emit({ event: 'command.error', reason: 'stream_closed', command: cmd.type, id: cmd.id, guidance, ...notSaid(takeAfterChat(cmd), guidance) });
  }
  for (const cmd of pendingSpeaks.values()) {
    clearTimeout(cmd._timer);
    emit({ event: 'command.error', reason: 'stream_closed', command: cmd.type, id: cmd.id,
      guidance: 'The connection dropped before the result: this line may have been heard. Say it again only if asked.' });
    dropRest(cmd, 'stream_closed');
  }
  pendingSpeaks.clear();
}
/** The agent cut its own line: nothing it said before goes out after the cut, a pending cooldown retry included. */
function dropAllUnsent(reason) {
  for (const [g, { timer, cmd }] of cooldownRetries) {
    clearTimeout(timer);
    const rest = speakRest.get(g) ?? [];
    speakRest.delete(g);
    emit({ event: 'speak.dropped', reason, text: [cmd.text, ...rest.map((part) => part.text)].join(' ') });
  }
  cooldownRetries.clear();
  for (const { cmd } of afterChat.splice(0)) emit({ event: 'speak.dropped', reason, text: cmd.text });
  for (const g of [...speakRest.keys()]) dropRest({ _g: g }, reason);
}
const deferredReason = (result) => result.reason === 'queued_hand_raised' || result.reason === 'floor_timeout';
function speakResult(result) {
  // By id; a gateway that does not echo ids gets the oldest speak still waiting.
  const cmd = result.id != null ? pendingSpeaks.get(result.id) : pendingSpeaks.values().next().value;
  if (!cmd) return;
  pendingSpeaks.delete(cmd.id);
  clearTimeout(cmd._timer);
  if (result.status !== 'rejected' && result.status !== 'failed') {
    const rest = speakRest.get(cmd._g);
    if (rest?.length) sendSpeak(rest.shift());
    if (!rest?.length) speakRest.delete(cmd._g);
    return;
  }
  if (result.reason === 'post_interrupt_cooldown' && !cmd._retried && cmd._k === 0) {
    // The rest of the line waits behind the retry; an interrupt meanwhile cancels it (dropAllUnsent).
    const timer = setTimeout(() => { cooldownRetries.delete(cmd._g); sendSpeak({ ...cmd, _retried: true }); },
      Math.min(5000, Number(result.retry_after_ms) || 1000));
    cooldownRetries.set(cmd._g, { timer, cmd });
    return;
  }
  if (result.status === 'rejected' && deferredReason(result) && !cmd._retried) {
    const rest = speakRest.get(cmd._g) ?? [];
    speakRest.delete(cmd._g);
    deferOrHold(cmd, rest.map((part) => part.text));
    return;
  }
  dropRest(cmd, result.reason);
}
function deferOrHold(cmd, rest) {
  if (!rest.length && cmd.text?.length <= HOLD_SHORT_CHARS) { heldShort = { cmd, at: Date.now() }; emit({ event: 'speak.held', text: cmd.text }); return; }
  emit({ event: 'speak.deferred', reason: 'someone_talking', text: [cmd.text, ...rest].join(' '),
    guidance: `Not played: someone is talking. ${NOT_HEARD_RULE}` });
}
// Local file share: upload each file through a short-lived signed PUT, then show it (or the deck).
const SHARE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
const SHARE_FILES = new Set(['share-image', 'share-video', 'share-slides']);
const UPLOAD_BYTES_PER_MS = 125; // 1 Mbit/s: a large file on a slow line gets its time on top of the 60 s
const refused = (r) => r.status >= 400 || r.json.status === 'rejected' || r.json.status === 'failed';
async function uploadShareFile(path) {
  const contentType = SHARE_TYPES[extname(path).toLowerCase()];
  if (!contentType) throw new Error(`unsupported_file_type: ${Object.keys(SHARE_TYPES).join(' ')}`);
  const bytes = readFileSync(path);
  const up = await rest('POST', `/sessions/${botId}/share-upload`, { content_type: contentType, size_bytes: bytes.length });
  if (refused(up)) throw new Error(up.json.reason || up.json.error?.code || `share_upload_http_${up.status}`);
  const put = await fetch(up.json.upload_url, { method: 'PUT', headers: up.json.headers, body: bytes,
    signal: AbortSignal.timeout(Math.round(REQUEST_TIMEOUT_MS + bytes.length / UPLOAD_BYTES_PER_MS)) });
  if (!put.ok) throw new Error(`upload_put_http_${put.status}`);
  return up.json.asset_id;
}
async function shareFiles(cmd, type) {
  try {
    const paths = type === 'share-slides' ? cmd.paths ?? (cmd.path ? [cmd.path] : []) : [cmd.path];
    if (!Array.isArray(paths) || !paths.length || !paths.every((p) => typeof p === 'string' && p)) throw new Error('path_required');
    const ids = [];
    for (const path of paths) ids.push(await uploadShareFile(resolve(path)));
    const r = type === 'share-slides'
      ? await rest('POST', `/sessions/${botId}/share-slides`, { asset_ids: ids })
      : await rest('POST', `/sessions/${botId}/share-file`, { asset_id: ids[0] });
    emit({ ...r.json, event: refused(r) ? 'command.error' : 'command.ack', command: type, id: cmd.id });
  } catch (error) {
    emit({ event: 'command.error', command: type, id: cmd.id, ...(error.name === 'TimeoutError'
      ? { reason: 'request_timeout', guidance: 'Harvest did not answer in time. The file may still appear: check the shared screen before you send it again.' }
      : { reason: error.message }) });
  }
}

onCommand = (cmd, type) => {
  if (type === 'leave' || type === 'meeting.leave') { void leaveAfterChat(cmd, type); return; }
  if (SHARE_FILES.has(type)) { void shareFiles(cmd, type); return; }
  if (SPEAK.has(type) && typeof cmd.text === 'string') {
    const chat = unanswered.findLast((sent) => CHAT.has(sent.type));
    if (chat) afterChat.push({ chat, cmd: { ...cmd, type } });
    else speakLine({ ...cmd, type });
    return;
  }
  // The agent cut its own line: the parts not sent yet go too (the body drops the ones it has queued).
  if (type === 'interrupt' || type === 'audio.clear' || type === 'audio-clear') dropAllUnsent('interrupt');
  sendCmd({ ...cmd, type });
};
if (!process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', (line) => runLine(line.trim()));
