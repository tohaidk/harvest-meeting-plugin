#!/usr/bin/env node
// PreToolUse hook on shell commands: notes which agent of this session is about to start the meeting bridge. A fork and
// any other subagent share the main session's id, and their shell does not know their agent id; the hook input does.
// harvest-bridge.mjs takes the note into its state file, and compact-notice.mjs reads it there. Never blocks: exit 0.
// `harvest-bridge.mjs takeover`: a fork takes over a call that runs already, so the state file itself changes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (/harvest-bridge\.mjs/.test(input.tool_input?.command) && /^[\w-]+$/.test(input.session_id)) {
    const dir = join(homedir(), '.harvest', 'bridges');
    mkdirSync(dir, { recursive: true });
    const agent = { agent_id: input.agent_id ?? null };
    if (/harvest-bridge\.mjs["']?\s+takeover\b/.test(input.tool_input.command)) {
      const stateFile = join(dir, `${input.session_id}.json`);
      writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(readFileSync(stateFile, 'utf8')), ...agent }));
    } else writeFileSync(join(dir, `${input.session_id}.runner.json`), JSON.stringify(agent));
  }
} catch { /* not our command */ }
process.exit(0);
