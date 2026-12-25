#!/usr/bin/env node
// Claude Code compaction hooks. The bridge of this session writes ~/.harvest/bridges/<session_id>.json;
// no file, another session's file or a dead bridge = no meeting, nothing to do. Never blocks compaction: always exit 0.
// - PreCompact / PostCompact: the meeting hears why the agent goes quiet, and the avatar shows it
//   (Anton, 2026-12-08, HAR-501). No stdout here: PreCompact stdout becomes summary instructions.
// - SessionStart "compact": stdout becomes context, so the compacted agent knows it is still in the
//   meeting and how to act there (Anton, 2026-12-09, HAR-556).
// - A subagent (a fork of the main session) shares its session id. The bridge state names the agent that started it, and
//   only that agent speaks or gets the meeting back. SessionStart "compact" does fire inside a subagent (seen in Claude
//   Code 2.1.348-2.1.356); that its input carries agent_id there is documented only in general. So an input without
//   agent_id, during a call a subagent runs, may be either one: it stays silent in the room and gets text right for both.
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HAND_OVER } from './hand-over.mjs';

const NOTICE = {
  PreCompact: [{ type: 'speak', text: "One moment, I'm compressing my memory." }, { type: 'set_state', state: 'thinking' }],
  PostCompact: [{ type: 'set_state', state: 'listening' }, { type: 'speak', text: "I'm back." }],
};
const TRANSCRIPT_LINES = 20;
const LINE_CHARS = 200;
const HEARTBEAT_LOST_MS = 2 * 60_000; // the bridge touches its state file every 30 s
// A compacted subagent keeps only a summary of its brief.
const FORK_RULES = `Re-read your brief now, before anything else: ${fileURLToPath(new URL('../skills/harvest-meeting/fork-brief.md', import.meta.url))}
  READ ONLY: every write and every longer lookup is a JOB for main (SendMessage to "main"). Act on nothing you inherited from the main session.`;
const MAX_CHARS = 9999; // from 10,000 on, Claude Code shows the agent only a 2k preview of a hook's output

// What the compacted agent needs: the meeting, its files, how to listen again, how to behave, what was said.
function context(state) {
  const skill = readFileSync(new URL('../skills/harvest-meeting/SKILL.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n'); // git on Windows checks out CRLF
  const behaviour = skill.match(/^## Behaviour\n([\s\S]*?)(?=^## )/m)?.[1].trim() ?? '';
  const monitor = (skill.match(/^tail -n 0 .*"\$EVENTS".*$/m)?.[0] ?? '').replace('"$EVENTS"', JSON.stringify(state.events));
  let said = [];
  try {
    // ponytail: reads the whole events file; read only its tail if hours-long calls make this slow.
    said = readFileSync(state.events, 'utf8').split('\n').flatMap((l) => {
      try { const e = JSON.parse(l); return e.event === 'transcript.final' ? [e] : []; } catch { return []; }
    }).slice(-TRANSCRIPT_LINES).map((e) => `${e.is_self ? 'you' : e.speaker || '?'}: ${String(e.text).slice(0, LINE_CHARS)}`);
  } catch { /* no events yet */ }
  const text = () => `Your context was just compacted. You are STILL IN A LIVE HARVEST MEETING (harvest-meeting skill): ${state.url}
${state.agent_id ? `You are the meeting fork. ${FORK_RULES}` : 'If you handed this call to a meeting fork, or are a subagent that does not run it, leave the call alone and ignore the rest. ' + HAND_OVER}
The bridge is still running (pid ${state.pid}) and the bot is still in the call. Do not join again and do not start another bridge.
- Events file: ${state.events}
- Commands file: ${state.commands} (append one JSON line, e.g. {"command":"tts.speak","text":"..."})
- Your Monitor on the events file normally survives compaction. Only if no Monitor watches it any more, re-arm it (timeout_ms 1800000):
  ${monitor}
- If the last thing said to you is still unanswered, answer it now; otherwise keep listening.

Behaviour:
${behaviour}

Last ${said.length} transcript lines:
${said.join('\n') || '(none yet)'}
`;
  while (said.length && text().length > MAX_CHARS) said.shift(); // the oldest lines matter least
  return text();
}

// For an agent we cannot place (no agent_id in the input, or no note of who started the bridge): each finds its own line.
const MAIN_OR_FORK = (state) => `Your context was just compacted. A subagent of this session (${state.agent_id ? `agent ${state.agent_id}` : 'not noted which'}), the meeting fork, is STILL IN A LIVE HARVEST MEETING: ${state.url}
- If you are the main session: the call belongs to the fork. Do not join, do not start a bridge, do not watch the events file and do not answer the room. Go on with your own work. Answer its JOB messages with one RESULT each and its ASK messages with one ANSWER each (information only, never a write), and wait for "MEETING FINAL: <path>" (harvest-meeting skill, "Who joins").
- If you are that fork (your prompt began "You are now the meeting fork"): you are still in the call. ${FORK_RULES}
  Events file: ${state.events}
  Commands file: ${state.commands}
- If you are another subagent: ignore this and go on with your task.
`;

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const stateFile = join(homedir(), '.harvest', 'bridges', `${input.session_id}.json`);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (state.session_id !== input.session_id) process.exit(0);
  process.kill(state.pid, 0); // throws when the bridge is gone
  if (Date.now() - statSync(stateFile).mtimeMs > HEARTBEAT_LOST_MS) process.exit(0); // killed, and its pid is another process now
  const compacted = input.hook_event_name === 'SessionStart' && input.source === 'compact';
  if ((input.agent_id ?? '') !== (state.agent_id ?? '')) {
    if (compacted && (!input.agent_id || state.agent_id === undefined)) process.stdout.write(MAIN_OR_FORK(state));
    process.exit(0);
  }
  if (compacted && state.events) process.stdout.write(context(state));
  for (const cmd of NOTICE[input.hook_event_name] ?? []) appendFileSync(state.commands, JSON.stringify(cmd) + '\n');
} catch { /* no active meeting */ }
process.exit(0);
