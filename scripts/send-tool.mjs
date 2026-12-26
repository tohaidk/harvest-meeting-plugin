#!/usr/bin/env node
// A local MCP server (stdio, no network) with one tool, `send`: it appends a command to the commands file of this session's
// live call. The same as `echo '{...}' >> "$COMMANDS"`, without starting a shell for it: in 12 staging calls of 2026-12-25
// one answer in eleven waited over 2 s, once 7.5 s, for the shell alone. The bridge reads the file as before.
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const TOOL = {
  name: 'send',
  description: 'Harvest meeting: one command to the live call of this session, e.g. {"command":"speak","text":"Checking the deploy."}. '
    + 'The quickest way to speak in the call. All commands and their fields are in the harvest-meeting skill. The outcome comes as an event.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'speak, send_chat, leave, set_state, ...' },
      text: { type: 'string' },
      job: { type: 'object', description: 'background work: {"id":"j1","state":"start","eta_s":60}' },
    },
    required: ['command'],
    additionalProperties: true,
  },
};

const HEARTBEAT_LOST_MS = 120_000; // as in compact-notice.mjs

/** The commands file of this session's bridge; throws when there is none or it has ended. */
function commandsFile() {
  const stateFile = join(homedir(), '.harvest', 'bridges', `${process.env.CLAUDE_CODE_SESSION_ID}.json`);
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  process.kill(state.pid, 0);
  if (Date.now() - statSync(stateFile).mtimeMs > HEARTBEAT_LOST_MS) throw new Error('killed, and its pid is another process now');
  return state.commands;
}

function send(command) {
  if (typeof command?.command !== 'string') return { isError: true, content: [{ type: 'text', text: 'Not sent: "command" is missing.' }] };
  try {
    appendFileSync(commandsFile(), JSON.stringify(command) + '\n');
    return { content: [{ type: 'text', text: 'Sent.' }] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Not sent: no live bridge is noted for this session. Append the command to the commands file in a shell call instead.' }] };
  }
}

const METHODS = {
  initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'harvest-call', version: '1' } }),
  ping: () => ({}),
  'tools/list': () => ({ tools: [TOOL] }),
  'tools/call': ({ arguments: command }) => send(command),
};

createInterface({ input: process.stdin }).on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined) return; // a notification
  const method = METHODS[request.method];
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id,
    ...(method ? { result: method(request.params ?? {}) } : { error: { code: -32601, message: 'Method not found' } }) }) + '\n');
});
