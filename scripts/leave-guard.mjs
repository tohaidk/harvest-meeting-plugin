#!/usr/bin/env node
// Started by harvest-bridge.mjs before its join. A bridge that is killed outright cannot make its bot leave: the bot
// would stay in the meeting, deaf, until everyone else is gone. This process outlives the bridge and sends that leave.
//
// `owner` is a file, one per meeting and key: {pid, bot_id, operation_id, grace_ms} of the bridge that has the bot. The
// bridge removes it when the bot has left, and a new bridge for the same meeting writes its own pid before it joins: in
// both cases there is nothing to do here. A new bridge on another machine cannot write it. When that one started a new
// join, the operation id differs and the bot stays; when it took over the very same bot, this guard removes it.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { meetingOf } from './meeting-link.mjs';

const GIVE_UP_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

if (process.argv[2] === 'launch') {
  // Two steps, so the guard is no child of the bridge: killing the bridge's process tree does not reach it.
  // The job comes on stdin and goes on in the environment: it holds the key, which a command line would show.
  const job = readFileSync(0, 'utf8');
  spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, HARVEST_LEAVE_GUARD_JOB: job } }).unref();
} else {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => {});
  await guard(JSON.parse(process.env.HARVEST_LEAVE_GUARD_JOB));
}

/** job: { api, headers, meeting, owner, pid, checkMs, graceMs, retryMs } */
async function guard({ api, headers, meeting, owner, pid, checkMs, graceMs, retryMs }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let claim = { pid };
  /** False when the bridge removed the file or a new bridge has it. A file that is just being written still counts. */
  const isOurs = () => {
    try { claim = JSON.parse(readFileSync(owner, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return false; }
    return claim.pid === pid;
  };
  const isAlive = () => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
  const ask = async (method, path) => {
    try {
      const res = await fetch(api + path, { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      const json = await res.json().catch(() => ({}));
      // Refused once because somebody in the call had just asked for it: the next one leaves.
      const refused = json.reason === 'leave_asked_by_participant';
      return { answered: res.status !== 429 && res.status < 500 && !refused, json };
    } catch { return { answered: false, json: {} }; }
  };
  /** The bridge died before it knew its bot. The list has a bot once it is in, so this is asked again and again. */
  const findBot = async () => {
    const { json } = await ask('GET', '/bots');
    return json.sessions?.find((s) => s.session?.url && meetingOf(s.session.url) === meeting)?.session_id;
  };
  /** True when there is nothing more to do. */
  const makeLeave = async () => {
    const { operation_id: operation } = claim;
    const bot = claim.bot_id ?? await findBot();
    if (!bot) return false;
    if (operation) {
      const { answered, json } = await ask('GET', `/bots/${bot}`);
      if (!answered) return false;
      if (json.operation_id && json.operation_id !== operation) return true; // a later join, not our bot any more
    }
    return isOurs() && (await ask('DELETE', `/bots/${bot}`)).answered;
  };

  while (isOurs() && isAlive()) await sleep(checkMs);
  if (!isOurs()) return;
  await sleep(claim.grace_ms ?? graceMs); // for a new bridge on the same link
  for (const end = Date.now() + GIVE_UP_MS; Date.now() < end && isOurs(); await sleep(retryMs)) if (await makeLeave()) break;
  if (isOurs()) rmSync(owner, { force: true });
}
