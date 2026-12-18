import test from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { consensus, EnvTime, formatTime } from '../src/envtime.js';
import { queryNtp, startNtpServer } from '../src/ntp.js';
import { localMs } from '../src/clock.js';
import { leadingZeroBits, analyzeTrace } from '../src/captcha.js';
import { makePuzzle } from '../src/puzzle.js';
import { iceServersFor } from '../src/gamecloud.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadWidgetCore() {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, 'docs/fastflare.js'), 'utf8'), ctx);
  return ctx.FastFlare._pow();
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const HUMAN = { wd: false, lg: 2, sw: 1920, sh: 1080, pm: 30, kd: 2, tc: 0, sc: 1, fc: 1, pv: 12, dt: 3000 };

// A wandering, accelerating, wobbling path sampled at roughly display rate.
function humanTrace(n = 60, seed = 7) {
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pts = [];
  let x = 300, y = 300, t = 0, ang = 0.4, speed = 0.4;
  for (let i = 0; i < n; i++) {
    ang += (r() - 0.5) * 0.7;
    speed = Math.max(0.05, Math.min(1.5, speed + (r() - 0.5) * 0.35));
    const dt = 16 + r() * 2;
    x += Math.cos(ang) * speed * dt;
    y += Math.sin(ang) * speed * dt;
    t += dt;
    pts.push([Math.round(x), Math.round(y), Math.round(t * 10) / 10]);
  }
  return pts;
}
// What a cheap script produces: a straight line at constant speed on a fixed timer.
const robotTrace = (n = 40) => Array.from({ length: n }, (_, i) => [100 + i * 8, 200 + i * 3, i * 16]);
function humanDrag(toX, seed = 3) {
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const pts = [];
  let t = 0;
  for (let i = 0; i <= 30; i++) {
    const s = i / 30;
    const e = s < 0.5 ? 2 * s * s : 1 - (-2 * s + 2) ** 2 / 2;
    t += 15 + r() * 6;
    pts.push([Math.round(500 + e * toX + (r() - 0.5) * 2), Math.round(400 + (r() - 0.5) * 4), Math.round(t)]);
  }
  return pts;
}

// ---------------------------------------------------------------------------------------------
test('browser proof-of-work hash matches Node SHA-256', () => {
  const core = loadWidgetCore();
  for (const s of ['abc', '', 'a'.repeat(55), 'abcdef0123456789abcdef01.0123456789abcdef.123456789012']) {
    assert.equal(core.digestHex(s), crypto.createHash('sha256').update(s).digest('hex'), JSON.stringify(s));
  }
  const prefix = 'aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb.';
  const nonce = core.solve(prefix, 12, 0, 1e6);
  assert.ok(nonce >= 0);
  const d = crypto.createHash('sha256').update(prefix + nonce).digest();
  assert.ok(leadingZeroBits(d) >= 12);
});

// ---------------------------------------------------------------------------------------------
test('consensus kicks the provider that disagrees with the majority', () => {
  const r = consensus(
    [
      { host: 'a', offsetMs: 2, rttMs: 20 },
      { host: 'b', offsetMs: 4, rttMs: 30 },
      { host: 'c', offsetMs: 3, rttMs: 25 },
      { host: 'liar', offsetMs: 900, rttMs: 20 },
    ],
    { toleranceMs: 50 },
  );
  assert.deepEqual(r.kicked.map((s) => s.host), ['liar']);
  assert.equal(r.agree.length, 3);
  assert.ok(Math.abs(r.offsetMs - 3) < 1.5);
});

test('consensus refuses to decide without a majority', () => {
  const split = consensus(
    [
      { host: 'a', offsetMs: 0, rttMs: 10 },
      { host: 'b', offsetMs: 500, rttMs: 10 },
      { host: 'c', offsetMs: 1000, rttMs: 10 },
    ],
    { toleranceMs: 50 },
  );
  assert.equal(split, null);
  assert.equal(consensus([{ host: 'solo', offsetMs: 1, rttMs: 5 }]), null);
});

test('EnvTime round leaves a slow provider once enough have answered', async () => {
  const offsets = { g: 10, a: 12, w: 11, liar: 700 };
  const query = (host, { signal }) =>
    host === 'slow'
      ? new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))))
      : Promise.resolve({ offsetMs: offsets[host], rttMs: 15 });
  const et = new EnvTime({
    providers: ['g', 'a', 'w', 'liar', 'slow'].map((host) => ({ host })),
    query,
    graceMs: 20,
    hardTimeoutMs: 5000,
  });
  const t0 = Date.now();
  const s = await et.round();
  assert.ok(Date.now() - t0 < 1000, 'must not wait for the slow provider');
  assert.deepEqual(s.skippedSlow, ['slow']);
  assert.deepEqual(s.kicked.map((x) => x.host), ['liar']);
  assert.equal(s.used.length, 3);
  assert.ok(et.synced);
  assert.ok(Math.abs(et.offset - 11) < 2);
  const a = et.now();
  const b = et.now();
  assert.ok(b >= a, 'time never runs backwards');
});

test('EnvTime ignores a round that has no majority and keeps the old time', async () => {
  let mode = 'good';
  const query = (host) => Promise.resolve({ offsetMs: mode === 'good' ? 5 : { a: 0, b: 400, c: 800 }[host], rttMs: 10 });
  const et = new EnvTime({ providers: ['a', 'b', 'c'].map((host) => ({ host })), query, graceMs: 5 });
  await et.round();
  const before = et.offset;
  mode = 'bad';
  const s = await et.round();
  assert.equal(s.accepted, false);
  assert.equal(et.offset, before);
});

test('formatTime renders other time zones correctly', () => {
  const ms = Date.UTC(2026, 10, 22, 9, 32, 0, 123);
  const k = formatTime(ms, 'Asia/Kolkata');
  assert.equal(k.offsetMinutes, 330);
  assert.equal(k.local, '2026-11-22T15:02:00.123+05:30');
  assert.equal(formatTime(ms, 'America/New_York').offsetMinutes, -300);
  assert.equal(formatTime(ms).local, '2026-11-22T09:32:00.123+00:00');
  assert.throws(() => formatTime(ms, 'Not/AZone'), RangeError);
});

// ---------------------------------------------------------------------------------------------
test('NTP server and client round trip compensates for the clock offset', async () => {
  const skew = 5000;
  const srv = await startNtpServer({
    port: 0,
    host: '127.0.0.1',
    clock: () => ({ ms: localMs() + skew, synced: true, rootDelayMs: 1, dispersionMs: 1, refMs: localMs() + skew }),
  });
  try {
    const r = await queryNtp('127.0.0.1', { port: srv.port, timeoutMs: 1000 });
    assert.ok(Math.abs(r.offsetMs - skew) < 25, `offset ${r.offsetMs}`);
    assert.ok(r.rttMs < 25);
  } finally {
    srv.close();
  }
});

test('an unsynchronized NTP server is rejected by clients', async () => {
  const srv = await startNtpServer({ port: 0, host: '127.0.0.1', clock: () => ({ ms: localMs(), synced: false }) });
  try {
    await assert.rejects(queryNtp('127.0.0.1', { port: srv.port, timeoutMs: 1000 }), /unsynchronized/);
  } finally {
    srv.close();
  }
});

// ---------------------------------------------------------------------------------------------
async function withApp(fn) {
  const offsets = { 'time.a': 1000, 'time.b': 1002, 'time.c': 1001, 'time.liar': 99999 };
  const app = await createApp({
    quiet: true,
    port: 0,
    host: '127.0.0.1',
    captchaBaseBits: 10,
    puzzleMinMs: 0,
    ntp: { enabled: false },
    envtime: { providers: Object.keys(offsets).map((host) => ({ host })), graceMs: 10, pollMs: 60000 },
    timeQuery: (host) => Promise.resolve({ offsetMs: offsets[host], rttMs: 8 }),
  });
  const { port } = await app.start();
  try {
    await fn(`http://127.0.0.1:${port}`, app);
  } finally {
    await app.stop();
  }
}

const j = (base, p, body, headers = {}) =>
  fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA, ...headers }, body: JSON.stringify(body) });

async function challengeAndProof(base) {
  const core = loadWidgetCore();
  const r = await j(base, '/captcha/challenge', { sitekey: 'ff_demo_site' });
  if (r.status !== 200) return { status: r.status, error: (await r.json()).error };
  const { challenge } = await r.json();
  return { challenge, nonce: String(core.solve(`${challenge.id}.${challenge.salt}.`, challenge.difficulty, 0, 1e8)) };
}
const verifyWith = (base, c, extra) =>
  j(base, '/captcha/verify', { sitekey: 'ff_demo_site', challenge: c.challenge, nonce: c.nonce, signals: HUMAN, hp: '', ...extra });

test('pointer path analysis tells a wandering hand from a straight scripted line', () => {
  assert.equal(analyzeTrace(humanTrace()).ok, true, JSON.stringify(analyzeTrace(humanTrace())));
  assert.equal(analyzeTrace(robotTrace()).ok, false);
  assert.equal(analyzeTrace([]).why, 'no-trace');
});

test('puzzle image is a valid PNG and the answer is not in the JSON', () => {
  const pz = makePuzzle();
  assert.deepEqual([...pz.png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(pz.png.length < 200_000, `png is ${pz.png.length} bytes`);
  assert.ok(pz.x >= pz.size && pz.x <= pz.width - pz.size);
});

test('CAPTCHA: human path passes invisibly, token verifies once, replay rejected', async () => {
  await withApp(async (base) => {
    const c = await challengeAndProof(base);
    const out = await (await verifyWith(base, c, { trace: humanTrace() })).json();
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.method, 'invisible');

    const check = (token, secret = 'ff_demo_secret') => j(base, '/captcha/siteverify', { secret, response: token }).then((r) => r.json());
    assert.equal((await check(out.token, 'wrong-secret'))['error-codes'][0], 'invalid-input-secret');
    const ok = await check(out.token);
    assert.equal(ok.success, true);
    assert.equal(ok.method, 'invisible');
    assert.equal((await check(out.token)).success, false, 'tokens are single use');
    assert.equal((await verifyWith(base, c, { trace: humanTrace() })).status, 400, 'challenge cannot be reused');
  });
});

test('CAPTCHA: wrong proof, forged challenge, honeypot, automation and faked timing are rejected', async () => {
  await withApp(async (base) => {
    let c = await challengeAndProof(base);
    assert.equal((await (await verifyWith(base, { ...c, nonce: '1' }, {})).json()).error, 'bad_proof');
    c = await challengeAndProof(base);
    assert.equal((await (await verifyWith(base, { ...c, challenge: { ...c.challenge, difficulty: 1 } }, {})).json()).error, 'bad_challenge');
    c = await challengeAndProof(base);
    assert.equal((await verifyWith(base, c, { hp: 'http://spam', trace: humanTrace() })).status, 403);
    c = await challengeAndProof(base);
    assert.equal((await verifyWith(base, c, { signals: { ...HUMAN, wd: true }, trace: humanTrace() })).status, 403);
    c = await challengeAndProof(base);
    assert.equal((await verifyWith(base, c, { signals: { ...HUMAN, dt: 60000 }, trace: humanTrace() })).status, 403);
    c = await challengeAndProof(base);
    const curl = await j(base, '/captcha/verify', { sitekey: 'ff_demo_site', challenge: c.challenge, nonce: c.nonce, signals: HUMAN, trace: humanTrace() }, { 'User-Agent': 'curl/8.0' });
    assert.equal(curl.status, 403, 'non-browser clients are rejected');
    assert.equal((await j(base, '/captcha/challenge', { sitekey: 'nope' })).status, 400);
  });
});

test('CAPTCHA: a scripted pointer gets a puzzle; guessing fails and locks the network', async () => {
  await withApp(async (base) => {
    const results = [];
    for (let i = 0; i < 3; i++) {
      const c = await challengeAndProof(base);
      if (c.status) { results.push(c.error); continue; }
      let v = await (await verifyWith(base, c, { trace: robotTrace() })).json();
      assert.ok(v.puzzle, 'robotic path must be challenged');
      assert.match(v.puzzle.image, /^data:image\/png;base64,/);
      assert.equal(v.puzzle.x, undefined, 'answer must not be sent');
      const r = await j(base, '/captcha/puzzle', { sitekey: 'ff_demo_site', id: v.puzzle.id, x: 0, trace: humanDrag(10) });
      v = await r.json();
      results.push(v.puzzle ? 'retry' : v.error);
      if (v.puzzle) {
        const r2 = await j(base, '/captcha/puzzle', { sitekey: 'ff_demo_site', id: v.puzzle.id, x: 1, trace: humanDrag(10) });
        results.push((await r2.json()).error);
      }
    }
    // 1st puzzle: wrong -> second puzzle; wrong -> failed. 3rd failure locks the network.
    assert.deepEqual(results.slice(0, 2), ['retry', 'failed']);
    assert.ok(results.includes('too_many_failures') || results.at(-1) === 'failed', JSON.stringify(results));
    const after = await j(base, '/captcha/challenge', { sitekey: 'ff_demo_site' });
    assert.equal(after.status, 429);
    assert.equal((await after.json()).error, 'too_many_failures');
  });
});

test('CAPTCHA: solving the puzzle correctly with a human drag passes; a robotic drag does not', async () => {
  await withApp(async (base, app) => {
    const c = await challengeAndProof(base);
    const v = await (await verifyWith(base, c, {})).json();
    assert.ok(v.puzzle);
    const x = app.captcha._puzzleAnswer(v.puzzle.id);
    const robot = await (await j(base, '/captcha/puzzle', { sitekey: 'ff_demo_site', id: v.puzzle.id, x, trace: robotTrace(10) })).json();
    assert.ok(robot.puzzle, 'robotic drag is not accepted even at the right spot');
    const x2 = app.captcha._puzzleAnswer(robot.puzzle.id);
    const ok = await (await j(base, '/captcha/puzzle', { sitekey: 'ff_demo_site', id: robot.puzzle.id, x: x2 + 4, trace: humanDrag(x2) })).json();
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.method, 'puzzle');
  });
});

test('CAPTCHA: one network gets 1 invisible token, then puzzles, then nothing', async () => {
  await withApp(async (base, app) => {
    const seen = [];
    for (let i = 0; i < 10; i++) {
      const c = await challengeAndProof(base);
      if (c.status) { seen.push(c.error); continue; }
      const v = await (await verifyWith(base, c, { trace: humanTrace(60, i + 2) })).json();
      if (v.ok) { seen.push('invisible'); continue; }
      const x = app.captcha._puzzleAnswer(v.puzzle.id);
      const r = await (await j(base, '/captcha/puzzle', { sitekey: 'ff_demo_site', id: v.puzzle.id, x, trace: humanDrag(x, i + 5) })).json();
      seen.push(r.ok ? 'puzzle' : r.error);
    }
    assert.deepEqual(seen, ['invisible', ...Array(7).fill('puzzle'), 'too_many_tokens', 'too_many_tokens']);
  });
});

test('EnvTime HTTP: majority time in the requested zone, outlier kicked', async () => {
  await withApp(async (base) => {
    const before = Date.now();
    const t = await (await fetch(base + '/time?tz=Asia/Kolkata')).json();
    assert.equal(t.synced, true);
    assert.equal(t.offsetMinutes, 330);
    assert.deepEqual(t.sources.kicked, ['time.liar']);
    // The fake providers say true time is ~1001 ms ahead of the local clock.
    assert.ok(Math.abs(t.unixMs - (before + 1001)) < 250, `unixMs off by ${t.unixMs - before - 1001}`);
    assert.match(t.local, /\+05:30$/);
    assert.equal((await fetch(base + '/time?tz=Bad/Zone')).status, 400);

    const status = await (await fetch(base + '/time/status')).json();
    assert.equal(status.lastRound.kicked[0].host, 'time.liar');
  });
});

test('static docs are served and path traversal is blocked', async () => {
  await withApp(async (base) => {
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /FastFlare/);
    assert.equal((await fetch(base + '/fastflare.js')).status, 200);
    const evil = await fetch(base + '/%2e%2e/%2e%2e/package.json');
    assert.ok([403, 404].includes(evil.status));
  });
});

test('site signup: creates a working key bound to its origins, saved across restarts', async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ff-sites-'));
  const boot = () => createApp({ quiet: true, port: 0, host: '127.0.0.1', captchaBaseBits: 10, ntp: { enabled: false }, dataDir: dir, envtime: { providers: [{ host: 'a' }, { host: 'b' }, { host: 'c' }], pollMs: 60000 }, timeQuery: () => Promise.resolve({ offsetMs: 0, rttMs: 5 }) });
  let app = await boot();
  let { port } = await app.start();
  let base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await j(base, '/sites/register', { name: 'x', origins: ['javascript:alert(1)'] })).status, 400);
    assert.equal((await j(base, '/sites/register', { name: 'x', origins: ['http://example.com'] })).status, 400, 'plain http only for localhost');
    assert.equal((await j(base, '/sites/register', { name: '', origins: ['example.com'] })).status, 400);
    const r = await (await j(base, '/sites/register', { name: 'My Shop', origins: 'shop.example.com\nhttp://localhost:3000/' })).json();
    assert.match(r.sitekey, /^ff_site_/);
    assert.match(r.secret, /^ff_secret_/);
    assert.deepEqual(r.origins, ['https://shop.example.com', 'http://localhost:3000']);
    assert.equal((await j(base, '/captcha/challenge', { sitekey: r.sitekey }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await j(base, '/captcha/challenge', { sitekey: r.sitekey }, { Origin: 'http://localhost:3000' })).status, 200);
    for (let i = 0; i < 4; i++) await j(base, '/sites/register', { name: 'n' + i, origins: ['a.example.com'] });
    assert.equal((await j(base, '/sites/register', { name: 'over', origins: ['a.example.com'] })).status, 429, 'five signups per network per day');
    await app.stop();

    app = await boot();
    ({ port } = await app.start());
    base = `http://127.0.0.1:${port}`;
    assert.equal((await j(base, '/captcha/challenge', { sitekey: r.sitekey }, { Origin: 'http://localhost:3000' })).status, 200, 'key survives a restart');
    const sv = await (await j(base, '/captcha/siteverify', { secret: r.secret, response: 'x.y' })).json();
    assert.equal(sv['error-codes'][0], 'invalid-input-response', 'secret is recognised');
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gate: a passed token sets a pass cookie and redirects; bad or reused tokens do not', async () => {
  const { createGate } = await import('../docs/kit/fastflare-gate.mjs');
  await withApp(async (base) => {
    const gate = createGate({ sitekey: 'ff_demo_site', secret: 'ff_demo_secret', api: base, redirect: '/welcome' });
    const { port } = await gate.listen(0, '127.0.0.1');
    const g = `http://127.0.0.1:${port}`;
    try {
      const home = await (await fetch(g + '/')).text();
      assert.match(home, /data-verify="\/fastflare\/verify"/);
      assert.match(home, /data-redirect="\/welcome"/);
      assert.equal((await fetch(g + '/welcome', { redirect: 'manual' })).status, 302, 'welcome needs a pass');

      const bad = await j(g, '/fastflare/verify', { token: 'forged.token' });
      assert.equal(bad.status, 403);
      assert.equal((await bad.json()).success, false);

      const c = await challengeAndProof(base);
      const { token } = await (await verifyWith(base, c, { trace: humanTrace() })).json();
      const ok = await j(g, '/fastflare/verify', { token, redirect: '//evil.example' });
      const body = await ok.json();
      assert.equal(body.success, true);
      assert.equal(body.redirect, '/welcome', 'off-site redirects are replaced');
      const cookie = ok.headers.get('set-cookie').split(';')[0];
      assert.equal((await fetch(g + '/welcome', { headers: { cookie } })).status, 200);
      assert.equal((await j(g, '/fastflare/verify', { token })).status, 403, 'token is single use');
      assert.equal((await fetch(g + '/welcome', { headers: { cookie: 'ff_pass=9999999999999.forged' }, redirect: 'manual' })).status, 302);
    } finally {
      await gate.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// CDN: mock GitHub (Git Data API + raw) so the GitHub tier is exercised.
function mockCloud() {
  const blobs = new Map();
  const trees = new Map(); // tree sha -> Map(path -> blob sha)
  const commits = new Map(); // commit sha -> { tree }
  const sha = () => crypto.randomBytes(20).toString('hex');
  const t0 = sha();
  trees.set(t0, new Map());
  const c0 = sha();
  commits.set(c0, { tree: t0 });
  let head = c0;
  const calls = { rawGet: 0 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://x');
    const p = decodeURIComponent(u.pathname);
    const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (p.startsWith('/repos/me/repo/')) {
      if (req.headers.authorization !== 'Bearer gh-token') return json(401, {});
      const r = p.slice('/repos/me/repo'.length);
      const b = body.length ? JSON.parse(body) : null;
      if (req.method === 'GET' && r === '/git/ref/heads/cdn') return json(200, { object: { sha: head } });
      if (req.method === 'GET' && r.startsWith('/git/commits/')) return json(200, { tree: { sha: commits.get(r.split('/').pop()).tree } });
      if (req.method === 'POST' && r === '/git/blobs') { const s = sha(); blobs.set(s, Buffer.from(b.content, 'base64')); return json(201, { sha: s }); }
      if (req.method === 'POST' && r === '/git/trees') {
        const t = new Map(trees.get(b.base_tree));
        for (const e of b.tree) e.sha === null ? t.delete(e.path) : t.set(e.path, e.sha);
        const s = sha(); trees.set(s, t); return json(201, { sha: s });
      }
      if (req.method === 'POST' && r === '/git/commits') { const s = sha(); commits.set(s, { tree: b.tree }); return json(201, { sha: s }); }
      if (req.method === 'PATCH' && r === '/git/refs/heads/cdn') { head = b.sha; return json(200, {}); }
    }
    let m;
    if ((m = p.match(/^\/raw\/me\/repo\/([0-9a-f]{40})\/(.+)$/))) {
      calls.rawGet++;
      const t = trees.get(commits.get(m[1])?.tree);
      const s = t && t.get(m[2]);
      if (!s) { res.writeHead(404); return res.end(); }
      res.writeHead(200);
      return res.end(blobs.get(s));
    }
    json(404, { error: 'mock: ' + req.method + ' ' + p });
  });
  return {
    server, blobs, calls,
    ghFiles: () => [...trees.get(commits.get(head).tree).keys()],
    tamperGithub(prefix) {
      for (const [p, s] of trees.get(commits.get(head).tree)) if (p.startsWith(prefix)) { const c = Buffer.from(blobs.get(s)); c[5] ^= 1; blobs.set(s, c); }
    },
  };
}

async function withCdn(fn, { data, ...extra } = {}) {
  const cloud = mockCloud();
  await new Promise((r) => cloud.server.listen(0, '127.0.0.1', r));
  const mock = `http://127.0.0.1:${cloud.server.address().port}`;
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ff-cdn-'));
  const boot = async () => {
    const app = await createApp({
      quiet: true, port: 0, host: '127.0.0.1', ntp: { enabled: false }, dataDir: dir,
      envtime: { providers: [{ host: 'a' }, { host: 'b' }, { host: 'c' }], pollMs: 60000 },
      timeQuery: () => Promise.resolve({ offsetMs: 0, rttMs: 5 }),
      cdn: {
        token: 'owner-token',
        github: { repo: 'me/repo', branch: 'cdn', token: 'gh-token', api: mock, raw: mock + '/raw' },
        ...extra,
      },
      ...(data ? { data } : {}),
    });
    const { port } = await app.start();
    return { app, base: `http://127.0.0.1:${port}` };
  };
  let cur = await boot();
  try {
    await fn({ get base() { return cur.base; }, get app() { return cur.app; }, cloud, restart: async () => { await cur.app.stop(); cur = await boot(); } });
  } finally {
    await cur.app.stop();
    cloud.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readZip(buf) {
  const out = {};
  let o = 0;
  while (buf.readUInt32LE(o) === 0x04034b50) {
    const crc = buf.readUInt32LE(o + 14);
    let size = buf.readUInt32LE(o + 18);
    const n = buf.readUInt16LE(o + 26);
    const x = buf.readUInt16LE(o + 28);
    const name = buf.subarray(o + 30, o + 30 + n).toString('utf8');
    o += 30 + n + x;
    out[name] = { data: buf.subarray(o, o + size), crc };
    o += size;
  }
  assert.equal(buf.readUInt32LE(o), 0x02014b50, 'central directory follows the entries');
  return out;
}

test('CDN: upload to the server and GitHub, download with the key, ranges, zip, wrong key, tamper, delete, restart', { timeout: 120000 }, async () => {
  await withCdn(async (env) => {
    const put = (name, data, { bundle, key, tier, token = 'owner-token' } = {}) =>
      fetch(`${env.base}/cdn/upload?name=${encodeURIComponent(name)}${bundle ? '&bundle=' + bundle : ''}${tier ? '&tier=' + tier : ''}`, {
        method: 'PUT', headers: { Authorization: 'Bearer ' + token, ...(key ? { 'X-FF-Key': key } : {}) }, body: data,
      });

    assert.equal((await put('x.txt', 'hi', { token: 'nope' })).status, 401);

    const logo = crypto.randomBytes(30_000);
    const r1 = await put('logo.png', logo);
    assert.equal(r1.status, 201);
    const a = await r1.json();
    assert.equal(a.key, undefined, 'the key is not given until the batch is finished');
    const fin = await (await fetch(`${env.base}/cdn/finish`, { method: 'POST', headers: { 'X-FF-Ticket': a.ticket } })).json();
    a.key = fin.key;
    assert.match(a.key, /^ffk_/);
    assert.equal(a.file.tier, 'vm', 'small files stay on the server');
    const { bundle, key } = a;

    const mid = crypto.randomBytes(6 * 1024 * 1024 + 123);
    assert.equal((await put('app/setup.bin', mid, { bundle, key: 'ffk_' + 'A'.repeat(43) })).status, 403, 'adding needs the bundle key');
    const b = await (await put('app/setup.bin', mid, { bundle, key })).json();
    assert.equal(b.file.tier, 'github', 'medium and large files go to GitHub');
    assert.equal(b.key, undefined, 'the key is only shown at the end');

    const big = crypto.randomBytes(50 * 1024 * 1024 + 9);
    const c = await (await put('main.iso', big, { bundle, key, tier: 'vm' })).json();
    assert.equal(c.file.tier, 'vm');
    assert.equal(c.file.parts, 2);
    assert.ok(env.cloud.ghFiles().every((f) => f.endsWith('.ffencrypted')), 'only encrypted parts on GitHub');
    for (const v of env.cloud.blobs.values()) assert.equal(v.indexOf(mid.subarray(0, 64)), -1, 'GitHub never sees plaintext');

    const get = (p, headers = {}) => fetch(env.base + p, { headers });
    assert.equal((await get(`/cdn/${bundle}/logo.png`)).status, 403, 'no key, no file');
    assert.equal((await get(`/cdn/${bundle}`)).status, 403, 'opening the link alone gives nothing');
    assert.equal((await get(`/cdn/${bundle}/logo.png?key=${key}`)).status, 403, 'a key in the address is not accepted');
    // A browser form posting the key gets the file as a download; a wrong posted key gets 403.
    const form = (p, k) => fetch(env.base + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: k }).toString() });
    let fr = await form(`/cdn/${bundle}/logo.png`, key);
    assert.equal(fr.status, 200);
    assert.match(fr.headers.get('content-disposition'), /^attachment/);
    assert.ok(Buffer.from(await fr.arrayBuffer()).equals(logo));
    assert.equal((await form(`/cdn/${bundle}/logo.png`, `ffk_${'B'.repeat(43)}`)).status, 403, 'wrong posted key');
    assert.equal((await get(`/cdn/${bundle}/logo.png`, { 'X-FF-Key': `ffk_${'B'.repeat(43)}` })).status, 403, 'wrong key');
    assert.equal((await get(`/cdn/AAAAAAAAAAAAAAAA`, { 'X-FF-Key': key })).status, 404);

    let res = await get(`/cdn/${bundle}/logo.png`, { 'X-FF-Key': key });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(logo));
    res = await get(`/cdn/${bundle}/app/setup.bin`, { 'X-FF-Key': key });
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(mid), 'key in a header works too');
    res = await get(`/cdn/${bundle}/main.iso`, { 'X-FF-Key': key,  Range: 'bytes=46137300-46137400' });
    assert.equal(res.status, 206);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(big.subarray(46137300, 46137401)), 'range across a part boundary');

    const list = await (await get(`/cdn/${bundle}?list=1`, { 'X-FF-Key': key })).json();
    assert.deepEqual(list.files.map((f) => f.name).sort(), ['app/setup.bin', 'logo.png', 'main.iso']);

    res = await get(`/cdn/${bundle}?files=logo.png,app/setup.bin`, { 'X-FF-Key': key });
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const zbuf = Buffer.from(await res.arrayBuffer());
    assert.equal(Number(res.headers.get('content-length')), zbuf.length);
    const z = readZip(zbuf);
    assert.ok(z['logo.png'].data.equals(logo) && z['app/setup.bin'].data.equals(mid));
    const all = readZip(Buffer.from(await (await get(`/cdn/${bundle}`, { 'X-FF-Key': key })).arrayBuffer()));
    assert.ok(all['main.iso'].data.equals(big), 'no selection = every file');

    const gets = env.cloud.calls.rawGet;
    await (await get(`/cdn/${bundle}/app/setup.bin`, { 'X-FF-Key': key })).arrayBuffer();
    assert.equal(env.cloud.calls.rawGet, gets, 'repeat downloads come from the VM cache');

    const d = await (await fetch(`${env.base}/cdn/upload?name=fresh.txt&done=1&tier=github`, { method: 'PUT', headers: { Authorization: 'Bearer owner-token' }, body: 'tamper me' })).json();
    env.cloud.tamperGithub(d.bundle + '/');
    assert.equal((await get(`/cdn/${d.bundle}/fresh.txt`, { 'X-FF-Key': d.key })).status, 502, 'altered storage is detected');

    await env.restart();
    res = await get(`/cdn/${bundle}/app/setup.bin`, { 'X-FF-Key': key });
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(mid), 'survives a restart');
    const st = await (await get('/cdn/status', { Authorization: 'Bearer owner-token' })).json();
    assert.ok(st.tiers.github.usedBytes > mid.length && st.tiers.vm.usedBytes > big.length);

    const del = await fetch(`${env.base}/cdn/${bundle}/app/setup.bin`, { method: 'DELETE', headers: { Authorization: 'Bearer owner-token' } });
    assert.equal(del.status, 200);
    assert.equal(env.cloud.ghFiles().filter((f) => f.startsWith(bundle)).length, 0, 'GitHub parts removed from the branch');
    assert.equal((await get(`/cdn/${bundle}/app/setup.bin`, { 'X-FF-Key': key })).status, 404);
    await fetch(`${env.base}/cdn/${bundle}`, { method: 'DELETE', headers: { Authorization: 'Bearer owner-token' } });
    assert.equal((await get(`/cdn/${bundle}?list=1`, { 'X-FF-Key': key })).status, 404);
    assert.ok(!env.cloud.ghFiles().some((k) => k.startsWith(bundle)), 'GitHub parts removed');
  });
});

test('CDN edge function: decrypts at the edge from direct GitHub links, ranges, zip, wrong key, large-file handoff', { timeout: 120000 }, async () => {
  const { default: edge } = await import('../vercel/api/cdn.js');
  await withCdn(async (env) => {
    process.env.FF_ORIGIN = env.base;
    const put = (name, data, q = '', h = {}) =>
      fetch(`${env.base}/cdn/upload?name=${encodeURIComponent(name)}${q}`, { method: 'PUT', headers: { Authorization: 'Bearer owner-token', ...h }, body: data }).then((r) => r.json());
    const logo = crypto.randomBytes(40_000);
    const mid = crypto.randomBytes(7 * 1024 * 1024 + 5);
    const big = crypto.randomBytes(46 * 1024 * 1024);
    const a = await put('logo.png', logo, '&done=1');
    await put('dl/setup.bin', mid, `&bundle=${a.bundle}`, { 'X-FF-Key': a.key });
    await put('main.iso', big, `&bundle=${a.bundle}&tier=vm`, { 'X-FF-Key': a.key });
    const call = (p, headers = {}) => edge(new Request('https://edge.example' + p, { headers }));
    assert.equal((await call(`/cdn/${a.bundle}`)).status, 403, 'edge: the link alone gives nothing');
    assert.equal((await call(`/cdn/${a.bundle}/logo.png?key=${a.key}`)).status, 403, 'edge: a key in the address is not accepted');
    const post = (p, k) => edge(new Request('https://edge.example' + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: k }).toString() }));
    assert.equal((await post(`/cdn/${a.bundle}/logo.png`, `ffk_${'D'.repeat(43)}`)).status, 403, 'edge: wrong posted key');
    const pr = await post(`/cdn/${a.bundle}/logo.png`, a.key);
    assert.equal(pr.status, 200, 'edge: a posted key downloads');
    assert.match(pr.headers.get('content-disposition'), /^attachment/);
    assert.ok(Buffer.from(await pr.arrayBuffer()).equals(logo));

    let r = await call(`/cdn/${a.bundle}/logo.png`, { 'X-FF-Key': a.key });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-fastflare-edge'), '1');
    assert.match(r.headers.get('cache-control'), /no-store/, 'nothing is cached where a request without the key could reach it');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(logo));

    const raws = env.cloud.calls.rawGet;
    r = await call(`/cdn/${a.bundle}/dl/setup.bin`, { 'X-FF-Key': a.key, Range: 'bytes=1048570-1048590' });
    assert.equal(r.status, 206);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(mid.subarray(1048570, 1048591)));
    assert.ok(env.cloud.calls.rawGet > raws, 'the edge read GitHub directly');

    r = await call(`/cdn/${a.bundle}/main.iso`, { 'X-FF-Key': a.key, Range: 'bytes=46137300-46137400' });
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(big.subarray(46137300, 46137401)), 'server-stored parts via signed links');

    r = await call(`/cdn/${a.bundle}?files=logo.png,dl/setup.bin`, { 'X-FF-Key': a.key });
    const z = readZip(Buffer.from(await r.arrayBuffer()));
    assert.ok(z['logo.png'].data.equals(logo) && z['dl/setup.bin'].data.equals(mid));

    const list = await (await call(`/cdn/${a.bundle}?list=1`, { 'X-FF-Key': a.key })).json();
    assert.equal(list.files.length, 3);
    assert.equal((await call(`/cdn/${a.bundle}/logo.png`, { 'X-FF-Key': `ffk_${'C'.repeat(43)}` })).status, 403);
    assert.equal((await call(`/cdn/${a.bundle}/logo.png`)).status, 403);
    assert.equal((await call(`/cdn/${a.bundle}/nope.png`, { 'X-FF-Key': a.key })).status, 404);

    r = await call(`/cdn/${a.bundle}/main.iso`, { 'X-FF-Key': a.key });
    assert.equal(r.status, 307, 'normal-size files are sent to the server');
    assert.equal(r.headers.get('location'), `${env.base}/cdn/${a.bundle}/main.iso?route=native`);

    const t = await put('t.txt', 'tamper', '&done=1&tier=github');
    env.cloud.tamperGithub(t.bundle + '/');
    assert.equal((await call(`/cdn/${t.bundle}/t.txt`, { 'X-FF-Key': t.key })).status, 502, 'altered parts are refused at the edge');
    assert.equal((await fetch(`${env.base}/cdn/part/${a.bundle}/x/0?exp=${Date.now() + 1e5}&sig=bad`)).status, 403, 'part links must be signed');
    delete process.env.FF_ORIGIN;
  });
});

test('CDN smart routing: small to the edge, normal from the server, extra-large to the chunked downloader', { timeout: 60000 }, async () => {
  const { default: edge } = await import('../vercel/api/cdn.js');
  await withCdn(async (env) => {
    process.env.FF_ORIGIN = env.base;
    process.env.FF_ROUTE_SMALL_MB = '1';
    process.env.FF_ROUTE_XL_MB = '5';
    try {
      const put = (name, data, q = '', h = {}) =>
        fetch(`${env.base}/cdn/upload?name=${encodeURIComponent(name)}${q}`, { method: 'PUT', headers: { Authorization: 'Bearer owner-token', ...h }, body: data }).then((r) => r.json());
      const logo = crypto.randomBytes(40_000);
      const mid = crypto.randomBytes(3 * 1024 * 1024);
      const big = crypto.randomBytes(7 * 1024 * 1024);
      const a = await put('logo.png', logo, '&done=1');
      await put('mid.bin', mid, `&bundle=${a.bundle}`, { 'X-FF-Key': a.key });
      await put('big.bin', big, `&bundle=${a.bundle}`, { 'X-FF-Key': a.key });
      const HTML = { Accept: 'text/html,application/xhtml+xml' };
      const vm = (p, h = {}) => fetch(env.base + p, { headers: h, redirect: 'manual' });

      // Server side
      let r = await vm(`/cdn/${a.bundle}/logo.png`, { 'X-FF-Key': a.key });
      assert.equal(r.status, 307);
      assert.equal(r.headers.get('location'), `https://edge.example/cdn/${a.bundle}/logo.png?route=edge`);
      r = await vm(`/cdn/${a.bundle}/mid.bin`, { 'X-FF-Key': a.key, ...HTML });
      assert.equal(r.status, 200, 'normal files stream from the server');
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(mid));
      r = await vm(`/cdn/${a.bundle}/big.bin`, { 'X-FF-Key': a.key, ...HTML });
      assert.equal(r.status, 200, 'the server streams extra-large files itself (the edge serves the downloader page)');
      await r.arrayBuffer();
      r = await vm(`/cdn/${a.bundle}/big.bin`, { 'X-FF-Key': a.key });
      assert.equal(r.status, 200, 'tools that are not browsers get the file directly');
      await r.arrayBuffer();
      r = await vm(`/cdn/${a.bundle}/big.bin`, { 'X-FF-Key': a.key, Range: 'bytes=10-99', ...HTML });
      assert.equal(r.status, 206, 'a chunk is served where it is asked');
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(big.subarray(10, 100)));
      r = await vm(`/cdn/${a.bundle}/logo.png?route=native`, { 'X-FF-Key': a.key });
      assert.equal(r.status, 200, 'route=native is honoured (no redirect loop)');
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(logo));

      // Edge side
      const call = (p, headers = {}) => edge(new Request('https://edge.example' + p, { headers }));
      r = await call(`/cdn/${a.bundle}/logo.png?route=edge`, { 'X-FF-Key': a.key });
      assert.equal(r.status, 200);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(logo));
      r = await call(`/cdn/${a.bundle}/mid.bin`, { 'X-FF-Key': a.key, ...HTML });
      assert.equal(r.status, 307);
      assert.equal(r.headers.get('location'), `${env.base}/cdn/${a.bundle}/mid.bin?route=native`);
      // A browser posting the key for an extra-large file gets the parallel downloader page, with the
      // key inside the page and never in an address.
      const pageFetch = globalThis.fetch;
      globalThis.fetch = (u, o) => (String(u) === 'https://edge.example/get.html' ? Promise.resolve(new Response(fs.readFileSync('vercel/get.html', 'utf8'))) : pageFetch(u, o));
      try {
        r = await edge(new Request(`https://edge.example/cdn/${a.bundle}/big.bin`, { method: 'POST', headers: { ...HTML, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `key=${a.key}` }));
      } finally {
        globalThis.fetch = pageFetch;
      }
      assert.equal(r.status, 200);
      const pageHtml = await r.text();
      const cfg = JSON.parse(pageHtml.match(/window\.FF_GET=(\{.*?\});<\/script>/)[1]);
      assert.equal(cfg.k, a.key);
      assert.equal(cfg.f, 'big.bin');
      assert.equal(cfg.s, big.length);
      assert.match(cfg.native, /route=native/);
      assert.match(cfg.native, /download=1/);
      assert.ok(!cfg.native.includes(a.key), 'the key is not in any address');
      // What the chunked downloader does: parallel Range requests with the key in a header.
      const parts = await Promise.all([0, 1, 2, 3, 4, 5, 6].map(async (i) => {
        const x = await call(`/cdn/${a.bundle}/big.bin`, { 'X-FF-Key': a.key, Range: `bytes=${i * 1048576}-${(i + 1) * 1048576 - 1}` });
        assert.equal(x.status, 206);
        return Buffer.from(await x.arrayBuffer());
      }));
      assert.ok(Buffer.concat(parts).equals(big), 'chunks reassemble into the file');
    } finally {
      delete process.env.FF_ORIGIN;
      delete process.env.FF_ROUTE_SMALL_MB;
      delete process.env.FF_ROUTE_XL_MB;
    }
  }, { edgeUrl: 'https://edge.example', routeSmallBytes: 1024 * 1024, routeXlBytes: 5 * 1024 * 1024 });
});

test('the chunked downloader page is identical on the server and on Vercel', () => {
  assert.equal(fs.readFileSync(path.join(root, 'docs/get.html'), 'utf8'), fs.readFileSync(path.join(root, 'vercel/get.html'), 'utf8'));
});

test('CDN public uploads: no token or captcha needed, key only at the end, limits per network', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const up = (name, body, h = {}, q = '') => fetch(`${env.base}/cdn/upload?name=${name}${q}`, { method: 'PUT', headers: h, body });

    const r = await up('a.txt', 'first file');
    assert.equal(r.status, 201, 'anyone can start an upload');
    const first = await r.json();
    assert.equal(first.key, undefined);
    assert.match(first.ticket, /^fft_/);
    assert.equal((await up('b.txt', 'second file', { 'X-FF-Ticket': first.ticket })).status, 201, 'the rest of the batch uses the ticket');
    assert.equal((await up('c.txt', 'x', { 'X-FF-Ticket': first.ticket }, '&tier=vm')).status, 403, 'choosing a store is for the owner');
    assert.equal((await up('c.txt', 'x', { 'X-FF-Ticket': 'fft_' + 'A'.repeat(80) })).status, 403, 'forged tickets are refused');
    assert.equal((await up('big.bin', crypto.randomBytes(3000), { 'X-FF-Ticket': first.ticket })).status, 413, 'public file size limit');

    const fin = await (await fetch(`${env.base}/cdn/finish`, { method: 'POST', headers: { 'X-FF-Ticket': first.ticket } })).json();
    assert.match(fin.key, /^ffk_/);
    assert.deepEqual(fin.files.map((f) => f.name).sort(), ['a.txt', 'b.txt']);
    const got = await fetch(`${env.base}/cdn/${fin.bundle}/b.txt`, { headers: { 'X-FF-Key': fin.key } });
    assert.equal(await got.text(), 'second file');

    assert.equal((await up('d.txt', 'x', { 'X-FF-Ticket': first.ticket })).status, 429, 'daily file limit per network');
    assert.equal((await up('d.txt', 'owner is not limited', { Authorization: 'Bearer owner-token' })).status, 201);
  }, { publicFileMaxBytes: 2000, publicDayFiles: 2 });
});

test('Live CDN: encrypted pieces need the key, only the broadcaster can send, viewers wait for new pieces, the whole stream is kept as a recording; videos skip the 1 GB cap', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const b = env.base;
    const st = await (await fetch(`${b}/cdn/live/start`, { method: 'POST' })).json();
    assert.match(st.id, /^lv/);
    assert.match(st.key, /^ffk_/);
    const put = (seq, body, h = {}) => fetch(`${b}/cdn/live/${st.id}/${seq}`, { method: 'PUT', headers: { 'X-FF-Publish': st.publish, 'X-FF-Key': st.key, 'Content-Type': 'video/webm;codecs=vp8,opus', ...h }, body });
    const view = (path, key = st.key) => fetch(`${b}/cdn/live/${st.id}${path}`, { headers: key ? { 'X-FF-Key': key } : {} });

    assert.equal((await put(0, 'HEADER', { 'X-FF-Publish': 'ffp_wrong' })).status, 403, 'only the broadcaster can send');
    assert.equal((await put(0, 'HEADER', { 'Content-Type': 'text/html' })).status, 415, 'only video');
    assert.equal((await put(0, 'HEADER')).status, 201);
    assert.equal((await put(5, 'x')).status, 409, 'pieces come in order');
    assert.equal((await put(1, 'piece one')).status, 201);

    assert.equal((await view('')).status, 200);
    assert.equal((await view('', null)).status, 403, 'no key, nothing');
    assert.equal((await view('/1', `ffk_${'C'.repeat(43)}`)).status, 403, 'wrong key, nothing');
    const info = await (await view('')).json();
    assert.equal(info.mime, 'video/webm;codecs=vp8,opus');
    assert.equal(info.last, 1);
    assert.equal(await (await view('/0')).text(), 'HEADER');
    assert.equal(await (await view('/1')).text(), 'piece one');

    // Pieces are saved encrypted: the file on disk doesn't contain the video.
    const saved = fs.readFileSync(path.join(env.app.config.cdn.dir, 'live', st.id, '1'));
    assert.ok(!saved.toString().includes('piece one'), 'pieces are kept encrypted');

    // A viewer asking for the next piece waits for it.
    const t0 = Date.now();
    const waiting = view('/2');
    setTimeout(() => put(2, 'piece two'), 300);
    const w = await waiting;
    assert.equal(await w.text(), 'piece two');
    assert.ok(Date.now() - t0 >= 250, 'it waited for the piece');

    // No time limit on what is kept: after 120 more pieces the very first ones are still there.
    for (let i = 3; i < 123; i++) assert.equal((await put(i, `piece ${i}`)).status, 201);
    assert.equal(await (await view('/1')).text(), 'piece one', 'the start of the stream is still there');
    const times = (await (await view('')).json()).times;
    assert.equal(times.length, 123, 'every piece has its time (for seeking)');

    assert.equal((await fetch(`${b}/cdn/live/${st.id}/end`, { method: 'POST', headers: { 'X-FF-Publish': st.publish } })).status, 200);
    assert.equal((await view('/123')).status, 410, 'ended');
    assert.equal((await put(123, 'late')).status, 409);
    // After the broadcast it is a recording: watchable from the start, also after a server restart.
    await env.restart();
    const rec = await (await fetch(`${env.base}/cdn/live/${st.id}`, { headers: { 'X-FF-Key': st.key } })).json();
    assert.equal(rec.ended, true);
    assert.equal(rec.last, 122);
    assert.equal(await (await fetch(`${env.base}/cdn/live/${st.id}/60`, { headers: { 'X-FF-Key': st.key } })).text(), 'piece 60');
    assert.equal((await fetch(`${env.base}/cdn/live/${st.id}/60`)).status, 403, 'still needs the key');

    // Video uploads are not held to the public per-file size limit.
    const up = (name, body, q = '') => fetch(`${env.base}/cdn/upload?name=${name}${q}`, { method: 'PUT', body });
    assert.equal((await up('clip.bin', crypto.randomBytes(3000))).status, 413, 'ordinary files keep the limit');
    assert.equal((await up('clip.mp4', crypto.randomBytes(3000), '&video=1&done=1')).status, 201, 'videos do not');
  }, { publicFileMaxBytes: 2000 });
});

test('FastFlare Data: key-value, lists, counters and sets; secret and public keys; encrypted; survives restarts', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const call = (m, p, body, key, type) => fetch(env.base + '/data/' + p, {
      method: m,
      headers: { ...(key ? { 'X-FF-Key': key } : {}), ...(body !== undefined ? { 'Content-Type': type || 'application/json' } : {}) },
      body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const st = await (await call('POST', 'new')).json();
    assert.match(st.store, /^st/);
    assert.match(st.key, /^ffd_/);
    assert.match(st.publicKey, /^ffp_/);
    const S = st.key, P = st.publicKey, id = st.store;

    // Key-value: any small value, its type kept. Only the secret key writes; the public key reads.
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    assert.equal((await call('PUT', `${id}/kv/videos/123/thumb.png`, png, S, 'image/png')).status, 200);
    assert.equal((await call('PUT', `${id}/kv/settings`, { theme: 'nebula' }, S)).status, 200);
    assert.equal((await call('PUT', `${id}/kv/settings`, { theme: 'x' }, P)).status, 401, 'public key alone cannot write values (sign in first)');
    assert.equal((await call('GET', `${id}/kv/settings`)).status, 403, 'no key, nothing');
    let r = await call('GET', `${id}/kv/videos/123/thumb.png`, undefined, P);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(png));
    assert.deepEqual(await (await call('GET', `${id}/kv/settings`, undefined, P)).json(), { theme: 'nebula' });
    assert.deepEqual((await (await call('GET', `${id}/kv?prefix=videos/`, undefined, P)).json()).items.map((x) => x.name), ['videos/123/thumb.png']);
    assert.equal((await call('PUT', `${id}/kv/big`, Buffer.alloc(1048577), S, 'application/octet-stream')).status, 413, 'values up to 1 MB');

    // Lists (comments): the public key appends and reads; only the secret key deletes.
    const c1 = await (await call('POST', `${id}/list/videos/123/comments`, { name: 'Ravi', text: 'Nice drift' }, P)).json();
    await call('POST', `${id}/list/videos/123/comments`, { name: 'Asha', text: 'Second' }, P);
    let list = await (await call('GET', `${id}/list/videos/123/comments?limit=1`, undefined, P)).json();
    assert.deepEqual([list.items[0].value.text, list.more], ['Second', true], 'newest first, paged');
    list = await (await call('GET', `${id}/list/videos/123/comments?before=${list.items[0].id}`, undefined, P)).json();
    assert.equal(list.items[0].value.text, 'Nice drift');
    assert.equal((await call('DELETE', `${id}/list/videos/123/comments/${c1.id}`, undefined, P)).status, 401, 'public key alone cannot delete (sign in first)');
    assert.equal((await call('DELETE', `${id}/list/videos/123/comments/${c1.id}`, undefined, S)).status, 200);
    assert.equal((await (await call('GET', `${id}/list/videos/123/comments`, undefined, P)).json()).items.length, 1);

    // Counters (views, likes): public key moves them by one only.
    await call('POST', `${id}/count/videos/123/views`, {}, P);
    await call('POST', `${id}/count/videos/123/views`, { by: 1 }, P);
    assert.equal((await call('POST', `${id}/count/videos/123/views`, { by: 1000 }, P)).status, 403, 'public: one at a time');
    assert.equal((await (await call('POST', `${id}/count/videos/123/views`, { by: 10 }, S)).json()).value, 12);
    assert.equal((await (await call('GET', `${id}/count/videos/123/views`, undefined, P)).json()).value, 12);

    // Sets (subscribers): each member once; only the secret key lists members.
    for (const u of ['user1', 'user1', 'user2']) await call('POST', `${id}/set/channel/subscribers`, { member: u }, P);
    let set = await (await call('GET', `${id}/set/channel/subscribers?member=user1`, undefined, P)).json();
    assert.deepEqual([set.size, set.has], [2, true]);
    await call('POST', `${id}/set/channel/subscribers`, { member: 'user1', on: false }, P);
    assert.equal((await call('GET', `${id}/set/channel/subscribers?list=1`, undefined, P)).status, 403);
    assert.deepEqual((await (await call('GET', `${id}/set/channel/subscribers?list=1`, undefined, S)).json()).members, ['user2']);

    // Everything is encrypted on disk.
    const dataDir = path.join(env.app.config.dataDir, 'data', id);
    const all = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : all.push(fs.readFileSync(path.join(d, e.name))); };
    walk(dataDir);
    const disk = Buffer.concat(all).toString('latin1');
    for (const secret of ['nebula', 'Second', 'user2', 'thumb.png', 'subscribers']) assert.ok(!disk.includes(secret), `"${secret}" is not readable on disk`);

    // Store overview (secret only), a new public key (the old one stops), restart, delete.
    assert.equal((await call('GET', id, undefined, P)).status, 403);
    const inf = await (await call('GET', id, undefined, S)).json();
    assert.deepEqual([inf.kv, inf.lists['videos/123/comments'], inf.counts['videos/123/views'], inf.sets['channel/subscribers']], [2, 1, 12, 1]);
    const rot = await (await call('POST', `${id}/public`, { perms: ['read'] }, S)).json();
    assert.equal((await call('GET', `${id}/kv/settings`, undefined, P)).status, 403, 'old public key no longer works');
    assert.equal((await call('GET', `${id}/kv/settings`, undefined, rot.publicKey)).status, 200);
    assert.equal((await call('POST', `${id}/count/x`, {}, rot.publicKey)).status, 403, 'read-only public key');
    await env.restart();
    assert.deepEqual(await (await call('GET', `${id}/kv/settings`, undefined, S)).json(), { theme: 'nebula' }, 'survives a restart');
    assert.equal((await call('DELETE', id, undefined, S)).status, 200);
    assert.equal((await call('GET', `${id}/kv/settings`, undefined, S)).status, 404);
  });
});

test('FastFlare Data accounts: sign up and in, authors stamped by the server, delete your own, views once per viewer, batch reads, live chat', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const call = (m, p, body, h = {}) => fetch(env.base + '/data/' + p, {
      method: m, headers: { ...h, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const st = await (await call('POST', 'new')).json();
    const id = st.store, P = { 'X-FF-Key': st.publicKey }, S = { 'X-FF-Key': st.key };

    // Sign up and sign in (public key), each giving a user token.
    let r = await call('POST', `${id}/users/signup`, { username: 'Ravi', password: 'drift-king-1', name: 'Ravi K' }, P);
    assert.equal(r.status, 201);
    const ravi = await r.json();
    assert.equal(ravi.user.username, 'ravi');
    assert.match(ravi.token, /^ffu_/);
    assert.equal((await call('POST', `${id}/users/signup`, { username: 'ravi', password: 'another-pass' }, P)).status, 409, 'username taken');
    assert.equal((await call('POST', `${id}/users/signup`, { username: 'x', password: 'short' }, P)).status, 400);
    const asha = await (await call('POST', `${id}/users/signup`, { username: 'asha', password: 'asha-password' }, P)).json();
    assert.equal((await call('POST', `${id}/users/signin`, { username: 'ravi', password: 'wrong-password' }, P)).status, 401);
    const again = await (await call('POST', `${id}/users/signin`, { username: 'RAVI', password: 'drift-king-1' }, P)).json();
    const R = { ...P, 'X-FF-User': again.token }, A = { ...P, 'X-FF-User': asha.token };
    assert.equal((await (await call('GET', `${id}/users/me`, undefined, R)).json()).user.name, 'Ravi K');
    assert.equal((await call('GET', `${id}/users/me`, undefined, { ...P, 'X-FF-User': 'ffu_fake' })).status, 401);
    // Passwords are not stored, not even encrypted.
    const usersFile = fs.readFileSync(path.join(env.app.config.dataDir, 'data', id, 'users')).toString('latin1');
    assert.ok(!usersFile.includes('drift-king-1') && !usersFile.includes('ravi'), 'users file is encrypted and has no passwords');

    // Items are stamped by the server with their author; a client can't pretend to be someone else.
    const c1 = await (await call('POST', `${id}/list/chat`, { text: 'hello', by: { id: 'usFAKEFAKE00', name: 'Admin' } }, R)).json();
    assert.equal(c1.by.username, 'ravi');
    const c2 = await (await call('POST', `${id}/list/chat`, { text: 'hi ravi' }, A)).json();
    let items = (await (await call('GET', `${id}/list/chat`, undefined, P)).json()).items;
    assert.deepEqual(items.map((x) => [x.by.username, x.value.text]), [['asha', 'hi ravi'], ['ravi', 'hello']]);

    // Delete your own items only.
    assert.equal((await call('DELETE', `${id}/list/chat/${c2.id}`, undefined, R)).status, 403, "can't delete someone else's");
    assert.equal((await call('DELETE', `${id}/list/chat/${c1.id}`, undefined, R)).status, 200, 'can delete your own');
    assert.equal((await call('DELETE', `${id}/list/chat/${c2.id}`, undefined, S)).status, 200, 'the secret key deletes anything');

    // Views once per viewer: signed-in users, or a viewer id from the app.
    for (const h of [R, R, A]) await call('POST', `${id}/count/videos/1/views`, { once: true }, h);
    for (const v of ['device-1', 'device-1', 'device-2']) await call('POST', `${id}/count/videos/1/views`, { once: true, viewer: v }, P);
    r = await (await call('POST', `${id}/count/videos/1/views`, { once: true }, R)).json();
    assert.deepEqual([r.value, r.counted], [4, false]);
    assert.equal((await call('POST', `${id}/count/videos/1/views`, { once: true }, P)).status, 400, 'needs a user or viewer id');

    // Signed-in users subscribe as themselves (the member they send is ignored).
    await call('POST', `${id}/set/channel/subs`, { member: 'someone-else' }, R);
    await fetch(`${env.base}/data/${id}/kv/videos/1/meta`, { method: 'PUT', headers: { ...S, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Drift' }) });

    // Several things in one request (with the signed-in user's own set membership).
    await call('POST', `${id}/list/videos/1/comments`, { text: 'first' }, A);
    const bt = await (await call('POST', `${id}/get`, { kv: ['videos/1/meta', 'missing'], counts: ['videos/1/views'], sets: ['channel/subs'], lists: [{ name: 'videos/1/comments', limit: 5 }] }, R)).json();
    assert.deepEqual(bt.kv['videos/1/meta'].value, { title: 'Drift' });
    assert.equal(bt.kv.missing, null);
    assert.equal(bt.counts['videos/1/views'], 4);
    assert.deepEqual(bt.sets['channel/subs'], { size: 1, has: true });
    assert.equal(bt.lists['videos/1/comments'].items[0].by.username, 'asha');

    // Live chat: wait for messages newer than the last one seen.
    const last = (await (await call('POST', `${id}/list/live`, { text: 'one' }, R)).json()).id;
    const t0 = Date.now();
    const waiting = call('GET', `${id}/list/live?after=${last}&wait=10`, undefined, A);
    setTimeout(() => call('POST', `${id}/list/live`, { text: 'two' }, A), 300);
    const got = await (await waiting).json();
    assert.deepEqual(got.items.map((x) => x.value.text), ['two']);
    assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 5000, 'answered as soon as the message came');

    // Owner settings: only signed-in users may write; the owner lists and removes users.
    await call('POST', `${id}/settings`, { usersOnly: true }, S);
    assert.equal((await call('POST', `${id}/list/live`, { text: 'anon' }, P)).status, 401, 'signed-in users only');
    assert.equal((await call('POST', `${id}/list/live`, { text: 'ok' }, R)).status, 201);
    const users = (await (await call('GET', `${id}/users`, undefined, S)).json()).users;
    assert.deepEqual(users.map((u) => u.username).sort(), ['asha', 'ravi']);
    assert.equal((await call('GET', `${id}/users`, undefined, P)).status, 403);
    assert.equal((await call('DELETE', `${id}/users/${ravi.user.id}`, undefined, S)).status, 200);
    assert.equal((await call('GET', `${id}/users/me`, undefined, R)).status, 401, 'a removed user is signed out');
    await call('POST', `${id}/users/signout`, undefined, A);
    assert.equal((await call('GET', `${id}/users/me`, undefined, A)).status, 401, 'signed out');
  });
});

test('FastFlare Data v2: Argon2id handles, values under your own names, delete your account, once per window, big batches, room', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const call = (m, p, body, h = {}) => fetch(env.base + '/data/' + p, {
      method: m, headers: { ...h, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const st = await (await call('POST', 'new')).json();
    const id = st.store, P = { 'X-FF-Key': st.publicKey }, S = { 'X-FF-Key': st.key };
    // Handles and passwords; no email.
    const ravi = await (await call('POST', `${id}/users/signup`, { handle: 'ravi', password: 'drift-king-1' }, P)).json();
    assert.equal(ravi.user.handle, 'ravi');
    const asha = await (await call('POST', `${id}/users/signup`, { handle: 'asha', password: 'asha-password' }, P)).json();
    assert.equal((await call('POST', `${id}/users/signup`, { handle: 'Ravi', password: 'whatever-pass' }, P)).status, 409);
    const R = { ...P, 'X-FF-User': ravi.token }, A = { ...P, 'X-FF-User': asha.token };
    assert.equal((await call('POST', `${id}/users/signin`, { handle: 'ravi', password: 'drift-king-1' }, P)).status, 200);

    // Argon2id: what's saved is an Argon2id hash (checked by opening the store's encrypted file).
    const dataDir = path.join(env.app.config.dataDir, 'data');
    const master = fs.readFileSync(path.join(dataDir, '.master'));
    const key = Buffer.from(crypto.hkdfSync('sha256', master, Buffer.from(id), Buffer.from('ffdata'), 32));
    const blob = fs.readFileSync(path.join(dataDir, id, 'users'));
    const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    d.setAAD(Buffer.from('users')); d.setAuthTag(blob.subarray(12, 28));
    const saved = JSON.parse(Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString());
    const rec = saved.users[ravi.user.id];
    assert.match(rec.argon, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    assert.equal(rec.pass, undefined);

    // Values: a signed-in user writes and deletes only under users/<their id>/.
    const mine = `users/${ravi.user.id}/profile`;
    assert.equal((await fetch(`${env.base}/data/${id}/kv/${mine}`, { method: 'PUT', headers: { ...R, 'Content-Type': 'application/json' }, body: '{"bio":"drifter"}' })).status, 200);
    assert.equal((await fetch(`${env.base}/data/${id}/kv/users/${asha.user.id}/profile`, { method: 'PUT', headers: { ...R, 'Content-Type': 'application/json' }, body: '{"bio":"hacked"}' })).status, 403, "not someone else's names");
    assert.equal((await fetch(`${env.base}/data/${id}/kv/site/banner`, { method: 'PUT', headers: R, body: 'x' })).status, 403, 'not shared names');
    assert.equal((await call('DELETE', `${id}/kv/${mine}`, undefined, A)).status, 403);
    await fetch(`${env.base}/data/${id}/kv/users/${ravi.user.id}/video-1`, { method: 'PUT', headers: R, body: 'v1' });
    assert.equal((await call('DELETE', `${id}/kv/users/${ravi.user.id}/video-1`, undefined, R)).status, 200, 'delete your own values');

    // Once per viewer per time window.
    const view = (h, extra = {}) => call('POST', `${id}/count/v/1/views`, { once: true, window: 3600, ...extra }, h).then((r) => r.json());
    assert.equal((await view(R)).counted, true);
    assert.equal((await view(R)).counted, false, 'not again within the hour');
    const realNow = Date.now;
    Date.now = () => realNow() + 3601 * 1000;
    try { assert.equal((await view(R)).counted, true, 'counts again after the window'); } finally { Date.now = realNow; }
    assert.equal((await view(P, { viewer: 'device-9' })).value, 3);
    assert.equal((await call('POST', `${id}/count/v/1/views`, { once: true, window: 5 }, R)).status, 400, 'window at least a minute');

    // A page of videos in one call: every value under a prefix, plus their counters.
    for (let i = 0; i < 30; i++) await fetch(`${env.base}/data/${id}/kv/videos/${String(i).padStart(2, '0')}`, { method: 'PUT', headers: { ...S, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Video ' + i }) });
    const page = await (await call('POST', `${id}/get`, { kvPrefix: 'videos/', counts: ['v/1/views'] }, P)).json();
    assert.equal(Object.keys(page.kv).length, 30);
    assert.equal(page.kv['videos/29'].value.title, 'Video 29');
    assert.equal(page.counts['v/1/views'], 3);

    // Delete your account: values, set memberships, and (everything) your posts go.
    await call('POST', `${id}/set/channel/subs`, {}, R);
    await call('POST', `${id}/set/channel/subs`, {}, A);
    await call('POST', `${id}/list/comments`, { text: 'by ravi' }, R);
    await call('POST', `${id}/list/comments`, { text: 'by asha' }, A);
    assert.equal((await call('DELETE', `${id}/users/me`, { password: 'wrong-password' }, R)).status, 401, 'needs the password');
    const gone = await (await call('DELETE', `${id}/users/me`, { password: 'drift-king-1', everything: true }, R)).json();
    assert.deepEqual(gone.removed, { values: 1, sets: 1, items: 1 });
    assert.equal((await call('GET', `${id}/kv/${mine}`, undefined, P)).status, 404);
    assert.equal((await (await call('GET', `${id}/set/channel/subs`, undefined, P)).json()).size, 1);
    assert.deepEqual((await (await call('GET', `${id}/list/comments`, undefined, P)).json()).items.map((x) => x.value.text), ['by asha']);
    assert.equal((await call('GET', `${id}/users/me`, undefined, R)).status, 401);
    assert.equal((await call('POST', `${id}/users/signin`, { handle: 'ravi', password: 'drift-king-1' }, P)).status, 401);
  });
});

test('FastFlare Data: room per store and in total', { timeout: 60000 }, async () => {
  await withCdn(async (env) => {
    const call = (m, p, body, h = {}) => fetch(env.base + '/data/' + p, { method: m, headers: h, body });
    const a = await (await call('POST', 'new')).json();
    const b = await (await call('POST', 'new')).json();
    const put = (st, name, n) => call('PUT', `${st.store}/kv/${name}`, Buffer.alloc(n), { 'X-FF-Key': st.key, 'Content-Type': 'application/octet-stream' });
    assert.equal((await put(a, 'one', 900000)).status, 200);
    assert.equal((await put(a, 'two', 900000)).status, 507, 'store full (limit set to 1.5 MB here)');
    assert.equal((await put(b, 'one', 900000)).status, 200);
    assert.equal((await put(b, 'two', 400000)).status, 507, 'all stores together full (2 MB here)');
    assert.equal((await call('DELETE', `${a.store}/kv/one`, undefined, { 'X-FF-Key': a.key })).status, 200);
    assert.equal((await put(b, 'two', 400000)).status, 200, 'room again after deleting');
  }, { data: { storeMaxBytes: 1.5 * 1048576, totalMaxBytes: 2 * 1048576 } });
});

test('Blaze: host offers games, player is matched, signals relay both ways, sessions end cleanly', { timeout: 30000 }, async () => {
  const fakeSteam = async (u) => ({ ok: true, json: async () => ({ items: [{ id: 570, name: 'Dota 2', type: 'app' }, { id: 730, name: 'Counter-Strike 2', type: 'app' }] }) });
  const app = await createApp({ quiet: true, port: 0, host: '127.0.0.1', ntp: { enabled: false }, blazePollMs: 400, fetchImpl: fakeSteam, envtime: { providers: [{ host: 'a' }, { host: 'b' }, { host: 'c' }], pollMs: 60000 }, timeQuery: () => Promise.resolve({ offsetMs: 0, rttMs: 5 }) });
  const { port } = await app.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const get = (p) => fetch(base + p).then((r) => r.json());
  try {
    assert.equal((await post('/blaze/play', { appid: '570' })).status, 404, 'no hosts online: no_host');

    const hello = await (await post('/blaze/host/hello', { games: [{ id: 570, name: 'Dota 2' }, { id: 'x', name: 'bad' }] })).json();
    assert.ok(hello.hostId && hello.secret);
    assert.equal(hello.games, 1, 'invalid game ids are dropped');
    assert.equal((await post('/blaze/host/hello', { hostId: hello.hostId, secret: 'wrong', games: [] })).status, 403);

    const avail = await get('/blaze/available');
    assert.deepEqual(avail.games, [{ appid: '570', name: 'Dota 2', hosts: 1, art: '570' }]);
    const found = await get('/blaze/search?q=dota');
    assert.equal(found.games.find((g) => g.appid === '570').hosts, 1);
    assert.equal(found.games.find((g) => g.appid === '730').hosts, 0);

    assert.equal((await post('/blaze/play', { appid: '730' })).status, 404, 'nobody offers that game');
    const play = await (await post('/blaze/play', { appid: '570' })).json();
    assert.ok(play.session && play.key);
    assert.equal(play.name, 'Dota 2');
    assert.ok(play.iceServers[0].urls.length && !play.iceServers.some((x) => x.username), 'no relay configured: STUN only');
    assert.equal((await post('/blaze/play', { appid: '570' })).status, 404, 'the only host is busy now');

    const hp = `/blaze/host/poll?hostId=${hello.hostId}&secret=${hello.secret}`;
    let m = await get(hp);
    assert.equal(m.messages[0].type, 'session');
    assert.equal(m.messages[0].session, play.session);

    await post(`/blaze/session/${play.session}/state`, { hostId: hello.hostId, secret: hello.secret, state: 'launching' });
    await post('/blaze/signal', { session: play.session, role: 'host', hostId: hello.hostId, secret: hello.secret, data: { sdp: 'offer' } });
    const pp = `/blaze/session/${play.session}/poll?key=${play.key}`;
    m = await get(pp);
    assert.deepEqual(m.messages.map((x) => x.type), ['status', 'status', 'signal']);
    assert.equal(m.messages[2].data.sdp, 'offer');
    assert.equal((await fetch(base + `/blaze/session/${play.session}/poll?key=nope`)).status, 403);

    assert.equal((await post('/blaze/signal', { session: play.session, role: 'player', key: 'nope', data: {} })).status, 403);
    await post('/blaze/signal', { session: play.session, role: 'player', key: play.key, data: { sdp: 'answer' } });
    m = await get(hp);
    assert.equal(m.messages[0].data.sdp, 'answer');

    const t0 = Date.now();
    m = await get(hp);
    assert.equal(m.messages.length, 0, 'long-poll times out empty');
    assert.ok(Date.now() - t0 >= 350);

    await post(`/blaze/session/${play.session}/end`, { key: play.key });
    m = await get(hp);
    assert.equal(m.messages[0].type, 'end');
    assert.equal((await post('/blaze/signal', { session: play.session, role: 'player', key: play.key, data: {} })).status, 404, 'ended sessions take no more signals');
    const again = await (await post('/blaze/play', { appid: '570' })).json();
    assert.ok(again.session, 'the host is free again');

    // Epic and Xbox games: accepted ids, artwork found on Steam by name, and a Steam pick reaches
    // a host that has the same game from another store.
    const xb = await (await post('/blaze/host/hello', { games: [{ id: 'xbox:Microsoft.624F8B84B80_8wekyb3d8bbwe', name: 'Counter-Strike 2' }, { id: 'epic:Fortnite', name: 'Fortnite' }, { id: 'epic:bad id', name: 'x' }] })).json();
    assert.equal(xb.games, 2, 'bad ids are dropped');
    await new Promise((r) => setTimeout(r, 50));
    const av = (await get('/blaze/available')).games;
    assert.equal(av.find((g) => g.appid.startsWith('xbox:')).art, '730', 'Steam artwork by name');
    assert.equal((await get('/blaze/search?q=counter')).games.find((g) => g.appid === '730').hosts, 1, 'the Steam result shows the Xbox copy as available');
    const cross = await (await post('/blaze/play', { appid: '730', name: 'Counter-Strike 2' })).json();
    assert.equal(cross.appid, 'xbox:Microsoft.624F8B84B80_8wekyb3d8bbwe', 'the host gets its own id for the game');
    m = await get(`/blaze/host/poll?hostId=${xb.hostId}&secret=${xb.secret}`);
    assert.equal(m.messages[0].appid, 'xbox:Microsoft.624F8B84B80_8wekyb3d8bbwe');
    assert.equal((await post('/blaze/play', { appid: 'epic:Fortnite' })).status, 404, 'that host is busy now');
  } finally {
    await app.stop();
  }
});

test('Blaze relay logins follow the TURN REST scheme and expire', () => {
  assert.equal(iceServersFor({ secret: '', urls: ['turn:x'] }, 0).length, 1, 'no secret, no relay');
  const t = 1_800_000_000_000;
  const [, relay] = iceServersFor({ secret: 's3cret', urls: ['turn:203.0.113.5:3478?transport=udp'] }, t);
  assert.deepEqual(relay.urls, ['turn:203.0.113.5:3478?transport=udp']);
  assert.equal(relay.username, `${t / 1000 + 4 * 3600}:blaze`);
  assert.equal(relay.credential, crypto.createHmac('sha1', 's3cret').update(relay.username).digest('base64'));
});
