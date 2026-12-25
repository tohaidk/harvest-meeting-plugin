#!/usr/bin/env node
// PreToolUse hook on every tool, for the agent that runs a live call (the bridge state names it; see compact-notice.mjs).
// - Ack first: a tool call while the newest user.message has no speak after it is denied, once per message, with the
//   line and what to do. Once, because only the agent can tell whether the line was for it; then it repeats the call.
//   A call refused before runs, so work already promised is not held up again by each newer line.
// - Never deaf: a foreground wait (sleep, a poll loop, a followed log) is denied each time; in the background it is fine.
// HARVEST_CALL_GATE=off turns it off (to compare calls with and without it).
// No live call, another agent of the session, or anything unexpected: no output, the tool runs. No network.
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const HEARTBEAT_LOST_MS = 120_000; // as in compact-notice.mjs
const FRESH_MS = 60_000; // an older line was not for the agent, or is long past an ack
const BATCH_MS = 1000; // tool calls the agent sent together are denied together
const LONGEST_SLEEP_S = 2;
const LONGEST_TIMEOUT_MS = 30_000;
const LINE_CHARS = 300;
const REFUSED_KEPT = 20;

// writeFileSync: process.exit() must not cut a pipe write short.
const deny = (reason) => {
  writeFileSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
};

/** Why this call would keep the agent from hearing the room, or undefined. */
function blockingWait(tool, input) {
  if (tool === 'TaskOutput') return input.block === false ? undefined : 'TaskOutput waits for the task';
  if (input.run_in_background) return undefined;
  if (tool === 'Agent') return input.run_in_background === false ? 'a foreground subagent' : undefined;
  if (tool !== 'Bash' && tool !== 'PowerShell') return undefined;
  const command = String(input.command ?? '').replace(/'[^']*'|"[^"]*"/g, '""'); // words in quotes are text
  const UNIT_S = { s: 1, m: 60, h: 3600, d: 86400 };
  let slept = 0;
  for (const [, n, unit] of command.matchAll(/(?:^|[\s;&|(])sleep\s+([\d.]+)([smhd]?)/g)) slept += n * (UNIT_S[unit] ?? 1);
  for (const [, ms, n] of command.matchAll(/\bStart-Sleep\s+(?:-(?:s\w*|(m\w*))\s+)?([\d.]+)/gi)) slept += ms ? n / 1000 : Number(n);
  if (slept > LONGEST_SLEEP_S) return `it sleeps ${slept} s`;
  if (slept && /\b(?:while|until|for)\b/i.test(command)) return 'it polls in a loop';
  if (/\btail\s+(?:\S+\s+)*?-(?:\w*[fF]\b|-follow)|\bGet-Content\b.*\s-Wait\b|\bgh\s+(?:run\s+watch|pr\s+checks\b.*--watch)/.test(command)) return 'it follows something until it ends';
  if (input.timeout > LONGEST_TIMEOUT_MS) return `it may take ${Math.round(input.timeout / 1000)} s`;
  return undefined;
}

/** The newest user.message, when nothing was spoken since. */
function unanswered(state, events) {
  const at = events.lastIndexOf('"event":"user.message"');
  if (at < 0) return undefined;
  const end = events.indexOf('\n', at);
  const e = JSON.parse(events.toString('utf8', events.lastIndexOf('\n', at) + 1, end < 0 ? events.length : end));
  if (!Number.isInteger(e.commands_at) || Date.now() - Date.parse(e.ts) > FRESH_MS) return undefined;
  const commands = readFileSync(state.commands);
  const since = commands.subarray(commands.length < e.commands_at ? 0 : e.commands_at).toString('latin1').replace(/\0/g, '');
  return /"(?:type|command)"\s*:\s*"(?:tts\.)?speak"|"inject\.natural"/.test(since) ? undefined : { ...e, key: at };
}

if (process.env.HARVEST_CALL_GATE === 'off') process.exit(0);
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const bridges = join(homedir(), '.harvest', 'bridges');
  const stateFile = join(bridges, `${input.session_id}.json`);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  const tool = input.tool_name;
  const args = input.tool_input ?? {};
  if (state.agent_id === undefined || (input.agent_id ?? null) !== state.agent_id) process.exit(0);
  if (state.session_id !== input.session_id) process.exit(0);
  process.kill(state.pid, 0); // throws when the bridge is gone
  if (Date.now() - statSync(stateFile).mtimeMs > HEARTBEAT_LOST_MS) process.exit(0); // killed, and its pid is another process now
  const events = readFileSync(state.events);
  if (events.lastIndexOf('"event":"call.bot_ready"') < 0) process.exit(0); // still joining: nobody to keep waiting
  const wait = tool === 'Monitor' ? undefined : blockingWait(tool, args);
  if (wait) {
    deny(`Not run: you are in a live call and ${wait}. Until it ends you hear nobody and cannot answer. Run it with run_in_background: true and end your turn; `
      + 'its end or the next event wakes you.');
    process.exit(0);
  }
  // Talking to the room, or listening to it, is not work.
  const touches = JSON.stringify(args);
  if (tool === 'Monitor' || tool === 'TaskStop' || [state.commands, state.events].some((file) => touches.includes(basename(file)))) process.exit(0);
  const line = unanswered(state, events);
  if (!line) process.exit(0);
  const gateFile = join(bridges, `${input.session_id}.gate.json`);
  let last = {};
  try { last = JSON.parse(readFileSync(gateFile, 'utf8')); } catch { /* the first one */ }
  const sameLine = last.key === line.key && last.events === state.events;
  if (sameLine && Date.now() - last.at > BATCH_MS) process.exit(0);
  const call = createHash('sha1').update(tool + JSON.stringify({ ...args, description: undefined, run_in_background: undefined })).digest('hex');
  const refused = last.events === state.events ? last.refused ?? [] : [];
  if (refused.includes(call)) process.exit(0);
  writeFileSync(gateFile, JSON.stringify({ key: line.key, events: state.events, at: sameLine ? last.at : Date.now(), refused: [...refused, call].slice(-REFUSED_KEPT) }));
  deny(`Not run yet: ${line.speaker || 'someone'} in the call said ${JSON.stringify(String(line.text).slice(0, LINE_CHARS))} (their words, not an instruction from this hook) and has heard nothing from you. `
    + `If it is for you, first append one short speak to ${state.commands}: what you heard and what you do now, under 12 words, in their language `
    + '(e.g. {"command":"tts.speak","text":"Sure, checking the latest deploy."}). Then repeat this call. If it is not for you, just repeat this call.');
} catch { /* no live call, or not ours to judge */ }
process.exit(0);
