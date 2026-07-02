// End-to-end integration test for the realtime chat function.
//
// It exercises the whole auth path against a *deployed* function:
//   1. an unauthenticated WebSocket is rejected (401)
//   2. a garbage token is rejected (401)
//   3. two clients holding a real Neon Auth JWT connect, and a message from one
//      reaches the other (LISTEN/NOTIFY fan-out)
//   4. that message is persisted in Postgres with the sender's identity
//
// Run it after `neon deploy`:
//   CHAT_WS_URL="wss://<branch>-chat.compute.<region>.aws.neon.tech" node test/integration.mjs
//
// NEON_AUTH_BASE_URL and DATABASE_URL are read from .env.local (written by
// `neon deploy`). CHAT_WS_URL defaults to the local `neon dev` address.

import { config as loadEnv } from 'dotenv';
import { WebSocket } from 'ws';
import { Pool } from 'pg';

loadEnv({ path: '.env.local' });

const WS_URL = process.env.CHAT_WS_URL ?? 'ws://localhost:8787';
const AUTH_BASE = process.env.NEON_AUTH_BASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
const TEST_EMAIL = process.env.TEST_EMAIL ?? 'chat-test@example.com';
const TEST_PASSWORD = process.env.TEST_PASSWORD ?? 'correct-horse-battery-staple';

if (!AUTH_BASE) throw new Error('NEON_AUTH_BASE_URL is not set (run `neon deploy` first)');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const origin = new URL(AUTH_BASE).origin;

let passed = 0;
function ok(msg) { console.log(`✓ ${msg}`); passed += 1; }
function fail(msg) { console.error(`✗ ${msg}`); process.exitCode = 1; }

// Neon Auth is better-auth: sign up (or sign in if the user exists), then
// exchange the session cookie for a JWT the function can verify.
async function getJwt() {
  const headers = { 'content-type': 'application/json', origin };
  let res = await fetch(`${AUTH_BASE}/sign-up/email`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD, name: 'Chat Test' }),
  });
  if (!res.ok) {
    res = await fetch(`${AUTH_BASE}/sign-in/email`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
    });
  }
  if (!res.ok) throw new Error(`auth failed: ${res.status} ${await res.text()}`);

  const cookie = res.headers.get('set-cookie');
  if (!cookie) throw new Error('no session cookie returned');
  const session = cookie.split(';')[0];

  const tokenRes = await fetch(`${AUTH_BASE}/token`, { headers: { origin, cookie: session } });
  const { token } = await tokenRes.json();
  if (!token) throw new Error('no JWT returned from /token');
  return token;
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error('timeout')), 15000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); reject(new Error(`HTTP ${res.statusCode}`)); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function expectRejected(url, label) {
  try {
    const ws = await connect(url);
    ws.close();
    fail(`${label}: connection was accepted but should have been rejected`);
  } catch (e) {
    if (/401/.test(e.message)) ok(`${label}: rejected with 401`);
    else fail(`${label}: rejected but not with 401 (${e.message})`);
  }
}

async function main() {
  await expectRejected(WS_URL, 'no token');
  await expectRejected(`${WS_URL}?token=not-a-real-jwt`, 'garbage token');

  const token = await getJwt();
  ok('minted a Neon Auth JWT');

  const a = await connect(`${WS_URL}?token=${encodeURIComponent(token)}`);
  const b = await connect(`${WS_URL}?token=${encodeURIComponent(token)}`);
  ok('two authenticated clients connected');

  const marker = `it-${token.slice(-8)}-${passed}`;
  const gotOnB = new Promise((resolve) => {
    b.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.body === marker) resolve(m);
    });
  });

  await wait(500);
  a.send(marker);
  const msg = await Promise.race([gotOnB, wait(10000).then(() => null)]);
  if (msg) ok(`message from A reached B (user=${msg.userName})`);
  else fail('B never received A’s message');

  a.close();
  b.close();

  if (DATABASE_URL && msg) {
    // Strip channel_binding (a driver-compat shim for older node-postgres
    // builds); TLS stays fully verified — Neon serves a CA-signed certificate.
    const clean = DATABASE_URL.replace(/channel_binding=require&?/, '').replace(/[?&]$/, '');
    const pool = new Pool({ connectionString: clean });
    const { rows } = await pool.query('select user_name from messages where body = $1', [marker]);
    await pool.end();
    if (rows.length === 1) ok(`message persisted in Postgres as ${rows[0].user_name}`);
    else fail(`expected 1 persisted row, found ${rows.length}`);
  }

  console.log(`\n${passed} checks passed`);
  await wait(200);
}

main().then(() => process.exit(process.exitCode ?? 0)).catch((e) => { console.error(e); process.exit(1); });
