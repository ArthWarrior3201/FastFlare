import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { CORS, send, readBody, clientIp, httpError } from './util.js';
import { createCaptcha } from './captcha.js';
import { createSiteRegistry } from './sites.js';
import { createCdn } from './cdn/cdn.js';
import { createDataStore } from './data/store.js';
import { createGameCloud } from './gamecloud.js';
import { EnvTime, formatTime } from './envtime.js';
import { startNtpServer } from './ntp.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.dmg': 'application/x-apple-diskimage',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
};

export async function createApp(overrides = {}) {
  const config = loadConfig(overrides);
  const log = overrides.quiet ? () => {} : (...a) => console.log('[fastflare]', ...a);

  // Built-in site key for the CDN upload page's "I'm not a robot" check (public uploads).
  const cdnSite = { key: 'ff_site_cdn', secret: crypto.randomBytes(24).toString('hex') };
  config.sites[cdnSite.key] = { secret: cdnSite.secret, origins: [] };
  const captcha = createCaptcha({
    secret: config.secret,
    sites: config.sites,
    trustProxy: config.trustProxy,
    baseBits: config.captchaBaseBits,
    quotaSoft: config.quotaSoft,
    quotaHard: config.quotaHard,
    puzzleMinMs: config.puzzleMinMs,
  });
  const registry = createSiteRegistry({
    sites: config.sites,
    dataDir: config.dataDir,
    open: config.openSignup,
    perIpPerDay: config.signupsPerIpPerDay,
    log,
  });
  config.cdn.dir = config.cdn.dir || path.join(config.dataDir, 'cdn');
  config.cdn.publicUrl = config.publicUrl;
  // A CDN problem (for example a storage folder it may not write to) must never take the rest of
  // FastFlare down: the CDN answers 503 and everything else keeps running.
  let cdn;
  try {
    cdn = createCdn({ config, log, fetchImpl: overrides.fetchImpl, verifyHuman: (token) => captcha.siteverify({ secret: cdnSite.secret, token }).success === true });
  } catch (e) {
    console.error(`FastFlare CDN is off: ${e.message}. Set FF_DATA_DIR to a folder the service can write to.`);
    cdn = { handle: () => { throw httpError(503, 'cdn_unavailable'); } };
  }
  // FastFlare Data: small things for any site or app (settings, lists, counters, sets).
  let dataStore;
  try {
    dataStore = createDataStore({ dir: path.join(config.dataDir, 'data'), storeMax: (overrides.data || config.data).storeMaxBytes, totalMax: (overrides.data || config.data).totalMaxBytes });
  } catch (e) {
    console.error(`FastFlare Data is off: ${e.message}.`);
    dataStore = { handle: () => { throw httpError(503, 'data_unavailable'); } };
  }
  const gamecloud = createGameCloud({ log, fetchImpl: overrides.fetchImpl, pollMs: overrides.blazePollMs, turn: config.blaze });
  const envtime = new EnvTime({ ...config.envtime, query: overrides.timeQuery, log });

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(config.docsDir, '.' + rel);
    if (file !== config.docsDir && !file.startsWith(config.docsDir + path.sep)) throw httpError(403, 'forbidden');
    let target = file;
    try {
      if (fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
    } catch {
      if (!path.extname(target)) target += '.html';
    }
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      throw httpError(404, 'not_found');
    }
    if (!stat.isFile()) throw httpError(404, 'not_found');
    const type = MIME[path.extname(target)] || 'application/octet-stream';
    // Downloads get an exact length, a file name and resume support, so browsers can tell a
    // finished download from a broken one and pick up where they left off.
    const isDownload = rel.startsWith('/downloads/');
    const headers = {
      'Content-Type': type,
      'Cache-Control': isDownload ? 'public, max-age=600' : 'public, max-age=300',
      'Accept-Ranges': 'bytes',
      'Last-Modified': stat.mtime.toUTCString(),
      ...CORS,
    };
    if (isDownload) headers['Content-Disposition'] = `attachment; filename="${path.basename(target).replace(/"/g, '')}"`;
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    const m = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
    if (m && stat.size > 0 && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      } else start = Math.max(0, stat.size - Number(m[2]));
      if (start > end || start >= stat.size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = stat.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || stat.size === 0) return res.end();
    const stream = fs.createReadStream(target, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async function timeHandler(req, res, url) {
    const tz = url.searchParams.get('tz') || 'UTC';
    // Validate before doing any work.
    let probe;
    try {
      probe = formatTime(0, tz);
    } catch {
      throw httpError(400, 'unknown_timezone');
    }
    void probe;
    if (!envtime.synced) await envtime.ready(1500);
    else if (url.searchParams.get('fresh') === '1') await envtime.refreshIfAllowed();
    else if (envtime.status().lastSyncAgeMs > envtime.staleMs) envtime.round().catch(() => {});

    const ms = envtime.now(); // taken last, so processing above is not part of the answer's age
    const fmt = formatTime(ms, tz);
    const body = {
      unixMs: Math.floor(ms),
      unix: Math.floor(ms / 1000),
      utc: new Date(Math.floor(ms)).toISOString(),
      ...fmt,
      synced: envtime.synced,
      uncertaintyMs: envtime.uncertaintyMs(),
      sources: envtime.lastRound ? { used: envtime.lastRound.used.map((s) => s.host), kicked: envtime.lastRound.kicked.map((s) => s.host) } : null,
    };
    send(res, 200, body, { ...CORS, 'X-FastFlare-Time': String(body.unixMs) });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS);
        return res.end();
      }
      const ip = clientIp(req, config.trustProxy);

      if (req.method === 'GET' && p === '/health') return send(res, 200, { ok: true }, CORS);

      // --- Service 1: bot protection -------------------------------------------------------
      if (p === '/captcha/challenge' && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, captcha.issue({ sitekey: b.sitekey, ip, origin: req.headers.origin }), CORS);
      }
      if (p === '/captcha/verify' && req.method === 'POST') {
        const b = await readBody(req, 64 * 1024);
        const r = captcha.verify({
          sitekey: b.sitekey,
          challenge: b.challenge,
          nonce: b.nonce,
          signals: b.signals,
          trace: b.trace,
          hp: b.hp,
          ip,
          ua: String(req.headers['user-agent'] || ''),
          origin: req.headers.origin,
        });
        return send(res, 200, r, CORS);
      }
      if (p === '/captcha/puzzle' && req.method === 'POST') {
        const b = await readBody(req, 64 * 1024);
        const r = captcha.solvePuzzle({ sitekey: b.sitekey, id: b.id, x: b.x, trace: b.trace, keys: b.keys, ip, origin: req.headers.origin });
        return send(res, 200, r, CORS);
      }
      // --- CDN: encrypted file bundles ---------------------------------------------------------
      if (p.startsWith('/cdn/')) return await cdn.handle(req, res, url);
      if (p.startsWith('/data/')) return await dataStore.handle(req, res, url);

      // --- Blaze: matchmaking and connection set-up for peer-to-peer game streaming ----------
      if (p.startsWith('/blaze/')) return await gamecloud.handle(req, res, url, ip);

      // Self-serve keys: anyone can create a site key for their own website addresses.
      if (p === '/sites/register' && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, { ...registry.register({ name: b.name, origins: b.origins, ip }), api: config.publicUrl || '' }, CORS);
      }
      // Server-to-server only: deliberately no CORS headers (it takes your secret key).
      if (p === '/captcha/siteverify' && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, captcha.siteverify({ secret: b.secret, token: b.response ?? b.token, remoteip: b.remoteip }));
      }

      // --- Service 2: EnvTime ---------------------------------------------------------------
      if (p === '/time' && req.method === 'GET') return await timeHandler(req, res, url);
      if (p === '/time/status') return send(res, 200, envtime.status(), CORS);

      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p);
      throw httpError(404, 'not_found');
    } catch (e) {
      if (res.headersSent) return res.destroy();
      const status = e.status || 500;
      if (status === 500) console.error(e);
      send(res, status, { error: e.code || 'internal_error', ...(e.detail ? { detail: e.detail } : {}), ...(e.reasons && config.debug ? { reasons: e.reasons } : {}) }, CORS);
    }
  });

  // Large CDN uploads and downloads can take longer than Node's default 5 minutes.
  server.requestTimeout = 3 * 60 * 60 * 1000;

  let ntp = null;
  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
    const port = server.address().port;
    envtime.start();
    if (config.ntp.enabled) {
      try {
        ntp = await startNtpServer({
          port: config.ntp.port,
          clock: () => ({
            ms: envtime.now(),
            synced: envtime.synced,
            rootDelayMs: envtime.lastRound?.bestRttMs ?? 0,
            dispersionMs: envtime.uncertaintyMs() ?? 1000,
            refMs: envtime.synced ? envtime.now() - (envtime.status().lastSyncAgeMs || 0) : 0,
          }),
          log,
        });
        log(`NTP server listening on udp/${ntp.port}`);
      } catch (e) {
        log(`NTP server NOT started (${e.code || e.message}). UDP port ${config.ntp.port} needs privileges; set NTP_PORT or FF_NTP=0.`);
      }
    }
    return { port, ntpPort: ntp?.port ?? null };
  }

  async function stop() {
    envtime.stop();
    captcha.close();
    gamecloud.close();
    ntp?.close();
    await new Promise((r) => server.close(r));
    server.closeAllConnections?.();
  }

  return { server, config, captcha, registry, cdn, envtime, start, stop, log };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await createApp();
  for (const w of app.config.warnings) app.log('WARNING:', w);
  const { port } = await app.start();
  app.log(`listening on http://${app.config.host}:${port}  (docs, widget and demos are served at /)`);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.stop().then(() => process.exit(0)));
}
