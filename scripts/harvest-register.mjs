#!/usr/bin/env node
// Get a Harvest key without leaving the agent: email code sign-up / sign-in.
//
//   node harvest-register.mjs send   --email you@example.com
//   node harvest-register.mjs verify --email you@example.com --code 123456
//
// verify saves {"api_key": "hvst_live_..."} to ~/.harvest/config.json (mode 600) and prints only
// a short confirmation, never the key. Requires Node 18+.
import { chmodSync, closeSync, copyFileSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CONFIG_FILE, readConfig } from './config-file.mjs';

if (typeof fetch !== 'function') {
  console.error(`harvest-register needs Node 18+, and the meeting bridge Node 22+; this is Node ${process.versions.node}.`);
  process.exit(2);
}
const [step, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
function validateBaseUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch {
    console.error('Invalid HARVEST_APP_URL.');
    process.exit(2);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    console.error('Refusing non-HTTPS HARVEST_APP_URL for non-loopback host.');
    process.exit(2);
  }
  return raw.replace(/\/$/, '');
}

const base = validateBaseUrl(process.env.HARVEST_APP_URL || 'https://tryharvest.ai');
const email = flag('email');
if (!['send', 'verify'].includes(step) || !email || (step === 'verify' && !flag('code'))) {
  console.error('usage: harvest-register.mjs send --email E | verify --email E --code 123456');
  process.exit(2);
}

const REQUEST_TIMEOUT_MS = 30_000;
const NEXT_STEP = {
  invalid_or_expired_code: 'The code is wrong or expired. Ask the user to check it (use the newest email); if it is right, run send again for a new code.',
  registration_rate_limited: 'Too many tries. Wait an hour, or get a key at https://tryharvest.ai (Developers).',
  registration_unavailable: 'Sign-up is not available right now. Try again in a few minutes.',
  invalid_email: 'Harvest does not accept this email address. Check it with the user.',
};
// The code works once: find out that the key cannot be saved before it is used up.
if (step === 'verify') checkWritable();
const res = await fetch(`${base}/api/register/${step}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(step === 'send' ? { email } : { email, code: flag('code').replace(/[\s-]/g, '') }),
  signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
}).catch((error) => {
  console.error(`Could not reach ${base} (${error.cause?.code ?? error.name}). Check the network, then run ${step} again.`);
});
const body = await res?.json().catch(() => ({}));
if (!res?.ok) {
  if (res) console.error(`Harvest ${step} failed: HTTP ${res.status} ${body.error ?? ''}. ${NEXT_STEP[body.error] ?? (res.status >= 500 ? NEXT_STEP.registration_unavailable : '')}`);
  process.exitCode = 1;
} else if (step === 'send') {
  console.log(`Code sent to ${email}. Ask the user for the 6-digit code, then run verify.`);
} else {
  saveKey(body.credential?.token);
}

function saveKey(token) {
  if (!token) { console.error('Harvest verify returned no key.'); process.exitCode = 1; return; }
  const { config, error } = readConfig();
  if (error) {
    copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.broken`);
    console.error(`The old ${CONFIG_FILE} ${error}; it is kept as config.json.broken.`);
  }
  writeFileSync(CONFIG_FILE, JSON.stringify({ ...config, api_key: token }, null, 2), { mode: 0o600 });
  try { chmodSync(CONFIG_FILE, 0o600); } catch { /* Windows */ }
  console.log(`Harvest key saved to ${CONFIG_FILE} (${token.slice(0, 14)}…). You can join a meeting now.`);
  if (process.env.HARVEST_API_KEY) console.log('HARVEST_API_KEY is set and wins over the saved key: unset it to use the new one.');
}

function checkWritable() {
  try {
    mkdirSync(dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
    closeSync(openSync(CONFIG_FILE, 'a', 0o600));
  } catch (error) {
    console.error(`Cannot write ${CONFIG_FILE} (${error.code}). Fix its permissions, then run verify again; the code is not used yet.`);
    process.exit(1);
  }
}
