#!/usr/bin/env node
// Claude Code compaction hooks. The bridge of this session writes ~/.harvest/bridges/<session_id>.json;
// no file or a dead bridge = no meeting, nothing to do. Never blocks compaction: always exit 0.
// - PreCompact / PostCompact: the meeting hears why the agent goes quiet, and the avatar shows it
//   (Anton, 2026-12-08, HAR-501). No stdout here: PreCompact stdout becomes summary instructions.
// - SessionStart "compact": stdout becomes context, so the compacted agent knows it is still in the
//   meeting and how to act there (Anton, 2026-12-09, HAR-556).
// - A fork of the main session (bridge --fork) shares its session id. Only the agent that runs the call speaks or gets
//   the meeting back; the compacted main session only hears that its fork is still in there.
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const NOTICE = {
  PreCompact: [{ type: 'speak', text: "One moment, I'm compressing my memory." }, { type: 'set_state', state: 'thinking' }],
  PostCompact: [{ type: 'set_state', state: 'listening' }, { type: 'speak', text: "I'm back." }],
};
const TRANSCRIPT_LINES = 20;
const LINE_CHARS = 200;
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

const MAIN_CONTEXT = (state) => `Your context was just compacted. Your meeting fork is STILL IN A LIVE HARVEST MEETING: ${state.url}
The call belongs to the fork: do not join, do not start a bridge, do not watch ${state.events} and do not answer the room.
Answer its JOB messages with one RESULT each, and wait for "MEETING FINAL: <path>" (harvest-meeting skill, "Who joins").
`;

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const state = JSON.parse(readFileSync(join(homedir(), '.harvest', 'bridges', `${input.session_id}.json`), 'utf8'));
  process.kill(state.pid, 0); // throws when the bridge is gone
  const runsTheCall = state.fork ? input.agent_type === 'fork' : !input.agent_id;
  if (!runsTheCall) {
    if (state.fork && !input.agent_id && input.hook_event_name === 'SessionStart' && input.source === 'compact') process.stdout.write(MAIN_CONTEXT(state));
    process.exit(0);
  }
  if (input.hook_event_name === 'SessionStart' && input.source === 'compact' && state.events) process.stdout.write(context(state));
  for (const cmd of NOTICE[input.hook_event_name] ?? []) appendFileSync(state.commands, JSON.stringify(cmd) + '\n');
} catch { /* no active meeting */ }
process.exit(0);
