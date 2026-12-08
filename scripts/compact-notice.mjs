#!/usr/bin/env node
// Claude Code PreCompact / PostCompact hook: compaction keeps the agent silent for a long time, so the
// meeting hears why (Anton, 2026-12-08, HAR-501). The bridge of this session writes
// ~/.harvest/bridges/<session_id>.json; no file or a dead bridge = no meeting, nothing to say.
// Never blocks compaction: no stdout (PreCompact stdout becomes summary instructions), always exit 0.
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LINES = { PreCompact: "One moment, I'm compressing my memory.", PostCompact: "I'm back." };
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const text = LINES[input.hook_event_name];
  const state = JSON.parse(readFileSync(join(homedir(), '.harvest', 'bridges', `${input.session_id}.json`), 'utf8'));
  process.kill(state.pid, 0); // throws when the bridge is gone
  if (text) appendFileSync(state.commands, JSON.stringify({ type: 'speak', text }) + '\n');
} catch { /* no active meeting */ }
process.exit(0);
