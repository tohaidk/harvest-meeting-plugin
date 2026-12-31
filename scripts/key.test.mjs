// Getting the key and reading it back, with the files and answers real users have. Never touches the real ~/.harvest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeGateway, joined, startBridge, until } from './fake-gateway.mjs';

const registerPath = fileURLToPath(new URL('./harvest-register.mjs', import.meta.url));
const KEY = 'hvst_live_abcdef0123456789';
const newHome = () => { const home = mkdtempSync(join(tmpdir(), 'harvest-key-')); return { home, file: join(home, '.harvest', 'config.json') }; };
const put = (file, content) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content); };

async function app(reply) {
  const bodies = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    bodies.push(JSON.parse(raw));
    res.writeHead(reply[0], { 'content-type': 'application/json', ...reply[2] }); res.end(JSON.stringify(reply[1]));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { bodies, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
async function register(args, home, url, env = {}) {
  const child = spawn(process.execPath, [registerPath, ...args], { env: { ...process.env, HARVEST_API_KEY: '', HOME: home, USERPROFILE: home, HARVEST_APP_URL: url, ...env } });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.once('close', r));
  return { code, out, err };
}
const verify = ['verify', '--email', 'a@example.com', '--code', '123456'];
const ok = [200, { credential: { token: KEY } }];

test('register: every refusal says what to do next', async () => {
  for (const [reply, step, words] of [
    [[400, { error: 'invalid_or_expired_code' }], verify, /wrong or expired.*run send again/is],
    [[429, { error: 'registration_rate_limited' }], verify, /too many tries.*wait an hour/is],
    [[429, { error: 'registration_rate_limited' }, { 'retry-after': '700' }], verify, /too many tries.*wait 12 minutes/is],
    [[429, { error: 'registration_daily_limit' }, { 'retry-after': '49500' }], ['send', '--email', 'a@example.com'], /codes for today.*wait 14 hours/is],
    [[403, { error: 'use_google_signin' }], verify, /sign in with Google at https:\/\/tryharvest\.ai/i],
    [[403, { error: 'account_closed' }], verify, /account is closed.*may not be finished.*https:\/\/tryharvest\.ai and delete it again, wait until the site says it is deleted.*another email/is],
    [[503, { error: 'registration_unavailable' }], ['send', '--email', 'a@example.com'], /not available.*few minutes/is],
    [[503, { error: 'registration_unavailable' }, { 'retry-after': '1500' }], ['send', '--email', 'a@example.com'], /not available.*wait 25 minutes.*sign in with Google at https:\/\/tryharvest\.ai/is],
    [[400, { error: 'invalid_email' }], ['send', '--email', 'nope'], /email address/i],
  ]) {
    const a = await app(reply); const { home, file } = newHome();
    const r = await register(step, home, a.url); a.close();
    assert.equal(r.code, 1); assert.match(r.err, words); assert.ok(!existsSync(file) || readFileSync(file, 'utf8') === '');
  }
});

test('register: no network is one clear line, not a stack trace', async () => {
  const { home } = newHome();
  const r = await register(['send', '--email', 'a@example.com'], home, 'http://127.0.0.1:9');
  assert.equal(r.code, 1);
  assert.match(r.err, /Could not reach/);
  assert.ok(!/\n\s+at /.test(r.err), r.err);
});

test('register: a code pasted with spaces or a dash works', async () => {
  const a = await app(ok); const { home, file } = newHome();
  const r = await register(['verify', '--email', 'a@example.com', '--code', ' 123-4 56 '], home, a.url); a.close();
  assert.equal(r.code, 0, r.err);
  assert.equal(a.bodies[0].code, '123456');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).api_key, KEY);
  assert.ok(!(r.out + r.err).includes(KEY));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('register: a config that cannot be written is found before the code is used up', async () => {
  const a = await app(ok); const { home } = newHome();
  writeFileSync(join(home, '.harvest'), 'a file where the folder should be');
  const r = await register(verify, home, a.url);
  assert.equal(r.code, 1); assert.match(r.err, /Cannot write/); assert.equal(a.bodies.length, 0);
  const other = newHome(); put(other.file, '{}'); chmodSync(other.file, 0o400);
  const s = await register(verify, other.home, a.url); a.close();
  if (process.getuid?.() !== 0) { assert.equal(s.code, 1); assert.match(s.err, /Cannot write/); assert.equal(a.bodies.length, 0); }
});

test('register: other settings survive, also from a PowerShell file; a broken file is kept aside', async () => {
  const a = await app(ok);
  for (const content of ['\uFEFF{"theme":"dark"}', Buffer.from('\uFEFF{"theme":"dark"}', 'utf16le')]) {
    const { home, file } = newHome(); put(file, content);
    const r = await register(verify, home, a.url);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { theme: 'dark', api_key: KEY });
  }
  const { home, file } = newHome(); put(file, '{"theme": dark}');
  const r = await register(verify, home, a.url); a.close();
  assert.equal(r.code, 0);
  assert.equal(readFileSync(`${file}.broken`, 'utf8'), '{"theme": dark}');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).api_key, KEY);
});

test('register: HARVEST_API_KEY in the environment wins over the saved key, so say it', async () => {
  const a = await app(ok); const { home } = newHome();
  const r = await register(verify, home, a.url, { HARVEST_API_KEY: 'old' }); a.close();
  assert.match(r.out, /HARVEST_API_KEY is set/);
});

test('bridge: a config.json saved by PowerShell or Notepad works', async () => {
  for (const content of [`\uFEFF{"api_key":"${KEY}"}`, Buffer.from(`\uFEFF{"api_key":" ${KEY}\\r\\n"}`, 'utf16le')]) {
    const { home, file } = newHome(); put(file, content);
    let auth;
    const g = await fakeGateway({ onHttp: (req) => { auth = req.headers.authorization; return joined(req); } });
    const b = startBridge(g.api, { env: { HARVEST_API_KEY: '', HOME: home, USERPROFILE: home } });
    try {
      assert.ok(await until(() => b.of('call.bot_ready').length === 1), b.stderr());
      assert.equal(auth, `Bearer ${KEY}`);
    } finally { b.child.kill(); g.close(); }
  }
});

test('bridge: a broken config or a key with stray characters stops before the join, and the key is not printed', async () => {
  const g = await fakeGateway();
  try {
    const { home, file } = newHome(); put(file, `{"api_key": ${KEY}}`);
    const broken = startBridge(g.api, { env: { HARVEST_API_KEY: '', HOME: home, USERPROFILE: home } });
    assert.equal(await broken.exited, 2);
    assert.match(broken.stderr(), /config\.json.*not valid JSON/s);
    assert.ok(!broken.stderr().includes(KEY));
    for (const bad of [`"${KEY}"`, `${KEY} ${KEY}`, `${KEY}…`]) {
      const b = startBridge(g.api, { env: { HARVEST_API_KEY: bad } });
      assert.equal(await b.exited, 2);
      assert.match(b.stderr(), /HARVEST_API_KEY.*not a Harvest key/s);
      assert.ok(!b.stderr().includes(KEY));
    }
    assert.equal(g.seen.http.length, 0);
  } finally { g.close(); }
});
