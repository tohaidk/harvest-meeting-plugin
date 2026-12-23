#!/usr/bin/env node
// PreToolUse hook on shell commands: notes which agent of this session is about to start the meeting bridge. A fork and
// any other subagent share the main session's id, and their shell does not know their agent id; the hook input does.
// harvest-bridge.mjs takes the note into its state file, and compact-notice.mjs reads it there. Never blocks: exit 0.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (/harvest-bridge\.mjs/.test(input.tool_input?.command) && /^[\w-]+$/.test(input.session_id)) {
    const dir = join(homedir(), '.harvest', 'bridges');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${input.session_id}.runner.json`), JSON.stringify({ agent_id: input.agent_id ?? null }));
  }
} catch { /* not our command */ }
process.exit(0);
