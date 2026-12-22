#!/usr/bin/env node
// Harvest meeting bridge: one bot in one meeting, driven through files or stdio, no MCP.
//
//   node harvest-bridge.mjs <meeting-url> [options]
//
// Options (AgentCall-compatible names):
//   --name NAME               name the bot shows and says
//   --voice VOICE             realtime only: marin | meridian | stone | gleam (otherwise use --voice-preset)
//   --avatar A                cube | aura | ember                 (look and voice for this call; the
//   --voice-preset V          charon | puck | kore | zephyr        allowed values: `harvest-bridge.mjs profile`)
//   --voice-speed S           slow | medium | fast
//   --color HEX               accent colour, e.g. #ff6a1a
//   --backdrop B              none | grid | matrix | ascii | scan | dots
//
//   node harvest-bridge.mjs profile [--name N] [--avatar A] ...   save them for every later call (no flags: show)
//   --voice-strategy S        direct (you speak with tts.speak/speak) | realtime (bot answers, asks you via agent.request)
//   --context TEXT            meeting background for the bot (up to 4000 chars)
//   --trigger-words A,B       words the bot answers to
//   --language CODE           transcription language (en, ru, ...)
//   --languages fa,en         every language the call may use, most likely first
//   --webpage-url URL         show this https page as the bot camera once it is in
//   --max-duration MIN        leave after this many minutes
//   --alone-timeout SEC       leave this long after everyone else left
//   --vad-timeout SEC         merge finals into one user.message after this much quiet (default 1.25)
//   --window-pause-ms MS      server transcript.window pause (150-1500; default is the server's)
//   --turn-window             user.message on the server's transcript.window instead of the --vad-timeout timer
//   --output / --events FILE  events file (JSON lines); events are also printed to stdout
//   --commands FILE           commands file (JSON lines); stdin lines work too
//   --api URL                 default https://gateway.tryharvest.ai/v1
//
// Events have an "event" field: call.created, call.bot_waiting_room, call.bot_ready, transcript.final,
// user.message, greeting.prompt, participant.joined, participant.left, chat.received, active_speaker,
// agent.request, command.ack, command.error, speak.held, speak.deferred, client.outdated, call.ended,
// plus raw stream events.
// Commands: {"command":"tts.speak","text":"Hi"} or {"type":"speak","text":"Hi"}; chat, raise-hand, lower-hand,
// screenshare.start {url}, tasks.set, set_state, mic {action}, inject.natural, leave, ...
// Local files (the bridge uploads them; the bytes never pass through the model): share-image {path},
// share-video {path}, share-slides {paths: [...]} (images in order, or one PDF); then next-slide,
// prev-slide, goto-slide {slide}, video-play, video-pause, video-restart, stop-share.
// The key comes from HARVEST_API_KEY or ~/.harvest/config.json {"api_key": "..."}; it is never printed.
// Requires Node 22+ (global fetch and WebSocket). No npm install.
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, readSync, closeSync, rmSync, statSync, writeFileSync, readFileSync, watch } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';

// Fail before joining: without a global WebSocket the bot would join and then no event would ever
// arrive (live 2026-11-17 on Node 18: the caller heard nothing for two minutes).
if (typeof WebSocket !== 'function' || typeof fetch !== 'function') {
  console.error(`harvest-bridge needs Node 22+ (global WebSocket and fetch); this is Node ${process.versions.node}.`);
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const meetingUrl = args.find((a) => /^https:\/\//.test(a));
const profileMode = args[0] === 'profile';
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
const vadTimeoutMs = Math.round(Number(flag('vad-timeout', '1.25')) * 1000);
// HAR-594: the fixed 1.25 s merge was ~1/3 of the think stage (user.message 1.25 s after every final). The server's
// window already ends the turn on its own pause (600 ms) and holds while VAD still hears speech.
const turnWindow = args.includes('--turn-window');
const key = process.env.HARVEST_API_KEY || readKey();
if (!key) {
  console.error('No key. Set HARVEST_API_KEY or write {"api_key":"hvst_live_..."} to ~/.harvest/config.json');
  process.exit(2);
}

function readKey() {
  try { return JSON.parse(readFileSync(join(homedir(), '.harvest', 'config.json'), 'utf8')).api_key || ''; } catch { return ''; }
}

const emit = (event) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  appendFileSync(eventsFile, line + '\n', { mode: 0o600 });
  process.stdout.write(line + '\n');
};
const rest = async (method, path, body) => {
  const res = await fetch(api + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'X-Harvest-Client': CLIENT },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 426 && json.error?.code === 'client_outdated') {
    const { required, current, update } = json.error;
    console.error(`harvest-meeting ${current ?? CLIENT} is too old; the gateway needs ${required}. Update the plugin: ${update ?? 'claude plugin update harvest-meeting@harvest'}`);
    emit({ event: 'client.outdated', required, current, update });
    process.exit(3);
  }
  return { status: res.status, json };
};

// The agent's own look and voice, the same field names as PATCH /v1/profile.
const LOOK = { avatar: 'avatar_slug', 'voice-preset': 'voice_preset', 'voice-speed': 'voice_speed', color: 'color', backdrop: 'backdrop_slug' };
const look = Object.fromEntries(Object.entries(LOOK).filter(([f]) => flag(f)).map(([f, field]) => [field, flag(f)]));
if (profileMode) {
  if (flag('name')) look.display_name = flag('name');
  const res = Object.keys(look).length ? await rest('PATCH', '/profile', look) : await rest('GET', '/profile');
  console.log(JSON.stringify(res.json));
  process.exit(res.status >= 400 ? 1 : 0);
}

if (!existsSync(commandsFile)) {
  writeFileSync(commandsFile, '', { mode: 0o600 });
  try { chmodSync(commandsFile, 0o600); } catch { /* Windows */ }
}
// Claude Code: the plugin's compaction hook (compact-notice.mjs) finds this meeting by session id,
// says so out loud (HAR-501) and gives the compacted agent the meeting back (HAR-556).
const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
if (sessionId) {
  const stateFile = join(homedir(), '.harvest', 'bridges', `${sessionId}.json`);
  mkdirSync(join(homedir(), '.harvest', 'bridges'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ pid: process.pid, commands: commandsFile, events: eventsFile, url: meetingUrl }));
  // Only our own file: a bridge started right after this one (rejoin) has already replaced it.
  process.on('exit', () => { try { if (JSON.parse(readFileSync(stateFile, 'utf8')).pid === process.pid) rmSync(stateFile); } catch { /* gone */ } });
}
let botId;
let ws;
let ended = false;

async function finish(reason) {
  if (ended) return;
  ended = true;
  try { if (botId) await rest('DELETE', `/bots/${botId}`); } catch { /* best effort */ }
  emit({ event: 'call.ended', reason });
  try { ws?.close(); } catch { /* closed */ }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', () => void finish('interrupted'));
process.on('SIGTERM', () => void finish('terminated'));

// 1. Create the bot with the AgentCall-style options.
const body = { meet_url: meetingUrl };
const name = flag('name'); if (name) body.bot_name = name;
const voice = flag('voice'); if (voice) body.voice = voice;
Object.assign(body, look);
// An ISO-639-1 code fixes transcription and the summary; unset auto-detects per turn, which wrote
// Russian speech in other alphabets (Anton, 2026-11-26).
const language = flag('language');
if (language && !/^[a-z]{2}$/.test(language)) { console.error('--language takes an ISO-639-1 code, e.g. ru or en'); process.exit(2); }
if (language) body.language = language;
const languages = flag('languages')?.split(',').map((code) => code.trim()).filter(Boolean);
if (languages && !languages.every((code) => /^[a-z]{2}$/.test(code))) { console.error('--languages takes ISO-639-1 codes, e.g. fa,en'); process.exit(2); }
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
const created = await rest('POST', '/bots', body);
if (created.status >= 400 || created.json.status === 'failed' || created.json.status === 'rejected') {
  emit({ event: 'call.error', http: created.status, ...created.json });
  process.exit(1);
}
botId = created.json.bot_id;
if (typeof botId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(botId)) {
  emit({ event: 'call.error', reason: 'invalid_bot_id' });
  process.exit(1);
}
if (created.json.webhook_secret) {
  const secretFile = `${commandsFile}.webhook-secret`;
  writeFileSync(secretFile, `${created.json.webhook_secret}\n`, { mode: 0o600 });
  try { chmodSync(secretFile, 0o600); } catch { /* Windows */ }
  emit({ event: 'webhook.ready', path: secretFile, subscription_id: created.json.webhook_subscription_id });
}
emit({ event: 'call.created', bot_id: botId, operation_id: created.json.operation_id, state: created.json.state });

// 2. Follow the join until it is active or terminal.
const TERMINAL = new Set(['rejected', 'bot_blocked', 'admission_timeout', 'join_failed', 'disconnected', 'cancelled', 'failed']);
let last = '';
for (let i = 0; i < 70 && !ended; i += 1) {
  const s = await rest('GET', `/bots/${botId}`);
  const state = s.json.state || s.json.status || 'unknown';
  if (state !== last) {
    emit({ event: state === 'waiting_room' ? 'call.bot_waiting_room' : `call.${state}`, bot_id: botId, ...s.json });
    last = state;
  }
  if (state === 'active') break;
  if (TERMINAL.has(state)) await finish(state);
  await new Promise((r) => setTimeout(r, 3000));
}
// finish() exits shortly; wait for it instead of opening a stream for a bot that never joined.
if (last !== 'active') { await finish(`join_${last || 'timeout'}`); await new Promise(() => {}); }
const webpage = flag('webpage-url');
if (webpage) {
  const r = await rest('POST', `/sessions/${botId}/camera-page`, { url: webpage });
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
let greeted = false;
const joinedNames = new Set();
const greet = (name) => {
  if (greeted) return;
  greeted = true;
  emit({ event: 'greeting.prompt', name, hint: 'Someone joined. Greet once, briefly, if it fits.' });
};
// The body announces the people already in the call ~2 s after admission, before this stream opens
// (it opens at 'active', ~10 s later), so those joins never reach it. Read the roster once on open and
// report each person not announced live as participant.joined {snapshot: true}. Names only: Meet's
// roster has no ids. Best effort: a refused read (bot speaking, roster unreadable) leaves the live events.
async function participantSnapshot() {
  let r;
  try { r = await rest('POST', `/sessions/${botId}/participants`, {}); } catch { return; }
  const people = Array.isArray(r.json?.participants) ? r.json.participants.filter((p) => p && !p.is_self && p.name) : [];
  for (const p of people) {
    if (joinedNames.has(p.name)) continue;
    joinedNames.add(p.name);
    emit({ event: 'participant.joined', name: p.name, snapshot: true });
  }
  if (people.length) greet(people[0].name);
}
const ACK_HINT = 'If this is for you and the answer needs a lookup or a tool: first speak an acknowledgment of at most '
  + '6 words in their language, then work. If you can answer at once, just answer.';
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
  if (!pending.length) return;
  // The rule rides in the envelope (Vadym's idea, 2026-11-17): an LLM client reads files and thinks
  // before it answers, and the person hears silence. A short spoken ack first, then the work, but only when there
  // is work: an answer it can give at once needs no ack (SKILL.md "Ack first, then work", NY call 2026-12-21).
  emit({ event: 'user.message', speaker: pending[0].speaker, text: pending.map((p) => p.text).join(' '),
    hint: ACK_HINT });
  pending = [];
};
const windowPauseMs = flag('window-pause-ms');
ws = new WebSocket(`${api.replace(/^http/, 'ws')}/sessions/${botId}/stream?partials=false${windowPauseMs ? `&window_pause_ms=${encodeURIComponent(windowPauseMs)}` : ''}`,
  { protocols: ['harvest.v1', `harvest.bearer.${key}`], headers: { 'X-Harvest-Client': CLIENT } });
ws.onmessage = (m) => {
  let e;
  try { e = JSON.parse(String(m.data)); } catch { return; }
  const { type, ...data } = e;
  if (type === 'result') {
    const guidance = SPEAK.has(data.command) ? speakGuidance(data) : undefined;
    emit({ ...data, ...(guidance ? { guidance } : {}), event: data.status === 'failed' || data.status === 'rejected' ? 'command.error' : 'command.ack' });
    if (SPEAK.has(data.command)) retryOnce(sentSpeaks.shift(), data);
    return;
  }
  // `data` may carry its own `event` field (participant joined/left); the stream type wins.
  emit({ ...data, event: RENAME[type] || type });
  // The room went quiet: a short line held back while someone talked (a greeting) plays now.
  if (type === 'meeting.active_speaker' && data.id == null && heldShort && Date.now() - heldShort.at < HOLD_SHORT_MS) {
    const cmd = heldShort.cmd; heldShort = null; sendCmd({ ...cmd, _retried: true });
  }
  if (type === 'transcript.final' && !data.is_self && !turnWindow) {
    // One user.message per turn: finals separated by less than --vad-timeout are one message.
    pending.push({ speaker: data.speaker, text: data.text });
    clearTimeout(mergeTimer);
    mergeTimer = setTimeout(flushUserMessage, vadTimeoutMs);
  }
  if (type === 'transcript.window' && turnWindow) {
    pending = (data.lines || []).map((l) => ({ speaker: l.speaker, text: l.text }));
    flushUserMessage();
  }
  if (type === 'meeting.participant_joined' && !data.is_self) {
    if (data.name) joinedNames.add(data.name);
    greet(data.name);
  }
  if (type === 'session.ended') void finish(data.reason || 'session_ended');
};
ws.onerror = () => emit({ event: 'stream.error' });
ws.onclose = () => { if (!ended) void finish('stream_closed'); };
ws.onopen = () => {
  emit({ event: 'call.bot_ready', bot_id: botId,
    hint: 'You are in a live meeting: switch to low reasoning effort until it ends and keep replies short.' });
  void participantSnapshot();
};

// 4. Commands: from the commands file and from stdin, one JSON object per line.
// The server takes at most 280 characters per speak; longer text is split at sentence ends.
const SPEAK = new Set(['speak', 'tts.speak']);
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
// Right after a cut (post_interrupt_cooldown) the line is sent once more. A line a human interrupted is not.
const sentSpeaks = [];
const HOLD_SHORT_CHARS = 80;
const HOLD_SHORT_MS = 15_000;
let heldShort = null;
function sendCmd(cmd) {
  if (ws?.readyState !== 1) { emit({ event: 'command.error', reason: 'stream_not_open', command: cmd.type }); return; }
  if (SPEAK.has(cmd.type)) { sentSpeaks.push(cmd); if (!cmd._retried) heldShort = null; }
  ws.send(JSON.stringify(cmd));
}
function retryOnce(cmd, result) {
  if (!cmd || cmd._retried || result.status !== 'rejected') return;
  if (result.reason === 'queued_hand_raised' || result.reason === 'floor_timeout') {
    if (cmd.text?.length <= HOLD_SHORT_CHARS) { heldShort = { cmd, at: Date.now() }; emit({ event: 'speak.held', text: cmd.text }); return; }
    emit({ event: 'speak.deferred', reason: 'someone_talking', text: cmd.text,
      guidance: `Not played: someone is talking. ${NOT_HEARD_RULE}` });
    return;
  }
  if (result.reason !== 'post_interrupt_cooldown') return;
  setTimeout(() => sendCmd({ ...cmd, _retried: true }), Math.min(5000, Number(result.retry_after_ms) || 1000));
}
// Local file share: upload each file through a short-lived signed PUT, then show it (or the deck).
const SHARE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf' };
const SHARE_FILES = new Set(['share-image', 'share-video', 'share-slides']);
const refused = (r) => r.status >= 400 || r.json.status === 'rejected' || r.json.status === 'failed';
async function uploadShareFile(path) {
  const contentType = SHARE_TYPES[extname(path).toLowerCase()];
  if (!contentType) throw new Error(`unsupported_file_type: ${Object.keys(SHARE_TYPES).join(' ')}`);
  const bytes = readFileSync(path);
  const up = await rest('POST', `/sessions/${botId}/share-upload`, { content_type: contentType, size_bytes: bytes.length });
  if (refused(up)) throw new Error(up.json.reason || up.json.error?.code || `share_upload_http_${up.status}`);
  const put = await fetch(up.json.upload_url, { method: 'PUT', headers: up.json.headers, body: bytes });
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
    emit({ event: 'command.error', command: type, id: cmd.id, reason: error.message });
  }
}

const send = (line) => {
  if (!line.trim()) return;
  let cmd;
  try { cmd = JSON.parse(line); } catch { emit({ event: 'command.error', reason: 'invalid_json' }); return; }
  const type = cmd.type || cmd.command;
  if (type === 'leave' || type === 'meeting.leave') { void finish('left'); return; }
  if (SHARE_FILES.has(type)) { void shareFiles(cmd, type); return; }
  if (SPEAK.has(type) && typeof cmd.text === 'string') { for (const text of speakChunks(cmd.text)) sendCmd({ ...cmd, type, text }); return; }
  sendCmd({ ...cmd, type });
};
let offset = statSync(commandsFile).size;
const pump = () => {
  const size = statSync(commandsFile).size;
  if (size <= offset) { offset = Math.min(offset, size); return; }
  const fd = openSync(commandsFile, 'r');
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  offset = size;
  for (const line of buf.toString('utf8').split('\n')) send(line);
};
watch(commandsFile, { persistent: true }, pump);
setInterval(pump, 500).unref?.();
if (!process.stdin.isTTY) createInterface({ input: process.stdin }).on('line', send);
