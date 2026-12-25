import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.HARVEST_LEAVE_GUARD = 'off'; // leave-guard.test.mjs covers it
const scriptsDir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const bridgePath = join(scriptsDir, 'harvest-bridge.mjs');
const registerPath = join(scriptsDir, 'harvest-register.mjs');

test('harvest-bridge refuses non-HTTPS remote --api URL before sending key', () => {
  const res = spawnSync(
    process.execPath,
    [bridgePath, 'https://meet.google.com/abc-defg-hij', '--api', 'http://untrusted.example/v1'],
    { env: { ...process.env, HARVEST_API_KEY: 'hvst_live_testkey' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 2);
  assert.match(res.stderr, /non-HTTPS/i);
});

test('harvest-register refuses non-HTTPS remote HARVEST_APP_URL', () => {
  const res = spawnSync(
    process.execPath,
    [registerPath, 'send', '--email', 'user@example.com'],
    { env: { ...process.env, HARVEST_APP_URL: 'http://untrusted.example' }, encoding: 'utf8' },
  );
  assert.equal(res.status, 2);
  assert.match(res.stderr, /non-HTTPS/i);
});

test('harvest-bridge rejects path-traversal bot_id returned by API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harvest-bridge-sec-'));
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/bots') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bot_id: '../admin/wipe', state: 'joining' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const eventsFile = join(dir, 'events.jsonl');
    const commandsFile = join(dir, 'commands.jsonl');
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const child = spawn(
        process.execPath,
        [
          bridgePath,
          'https://meet.google.com/abc-defg-hij',
          '--api',
          `http://127.0.0.1:${port}/v1`,
          '--output',
          eventsFile,
          '--commands',
          commandsFile,
        ],
        { env: { ...process.env, HARVEST_API_KEY: 'hvst_live_testkey' }, stdio: 'ignore' },
      );
      child.once('error', rejectExit);
      child.once('close', (code) => resolveExit(code));
    });
    assert.equal(exitCode, 1);
    const lines = readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.at(-1)?.reason, 'invalid_bot_id');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
