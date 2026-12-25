#!/usr/bin/env node
// Started by harvest-bridge.mjs. A bridge that is killed outright cannot make its bot leave: the bot would stay in the
// meeting, deaf, until everyone else is gone. This process outlives the bridge and sends that leave.
//
// `owner` is a file with the pid of the bridge that has the bot. The bridge removes it when the bot has left, and a new
// bridge that takes the bot over writes its own pid: in both cases there is nothing to do here.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

/** job: { url, headers, owner, pid, checkMs, graceMs, retryMs } */
async function guard({ url, headers, owner, pid, checkMs, graceMs, retryMs }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isOurs = () => { try { return readFileSync(owner, 'utf8') === String(pid); } catch { return false; } };
  const isAlive = () => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
  while (isOurs() && isAlive()) await sleep(checkMs);
  if (!isOurs()) return;
  await sleep(graceMs); // for a new bridge on the same link
  for (const end = Date.now() + GIVE_UP_MS; Date.now() < end && isOurs(); await sleep(retryMs)) {
    const status = await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).then((r) => r.status, () => 0);
    if (status !== 0 && status !== 429 && status < 500) break;
  }
  if (isOurs()) rmSync(owner, { force: true });
}
