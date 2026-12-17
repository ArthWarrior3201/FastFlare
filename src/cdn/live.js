// FastFlare Live CDN: encrypted live video, relayed and recorded by this server.
//
// A broadcaster's browser records its camera or screen in short pieces (about one second each) and
// sends them here; viewers fetch the pieces and play them as they arrive. Every piece is encrypted
// with a key derived from the stream's key, then saved to disk, so the whole broadcast is kept:
// viewers can rewind to the start while it is live, and after it ends it can be watched as a
// recording. The server keeps only a fingerprint of the key, never the key itself; without the
// matching key nothing is served.
//
//   POST /cdn/live/start                      -> { id, key, publish }   (no captcha, no token)
//   PUT  /cdn/live/ID/SEQ   X-FF-Publish, X-FF-Key, Content-Type   one piece (SEQ 0 starts the stream)
//   POST /cdn/live/ID/end   X-FF-Publish                          the broadcast is over
//   GET  /cdn/live/ID       X-FF-Key         { mime, last, ended, started, times }
//   GET  /cdn/live/ID/SEQ   X-FF-Key         one piece (waits a few seconds for the next one)
//
// Recordings are kept for FF_LIVE_KEEP_DAYS (30) days, and the oldest finished ones are removed
// when all recordings together pass FF_LIVE_MAX_GB (20 GB).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as F from './format.js';
import { httpError, send, CORS } from '../util.js';

export const LIVE_ID = /^lv[A-Za-z0-9_-]{14}$/;
const MIME_RE = /^(video|audio)\/(webm|mp4|x-matroska)(;[ a-z0-9=.,"-]*)?$/i;
const DAY = 24 * 60 * 60 * 1000;

export function createLive({ dir, onDrop = () => {}, maxActive = 50, pieceMax = 16 * 1048576, keepDays = 30, maxBytes = 20 * 1073741824, idleMs = 2 * 60 * 1000, waitMs = 8000 } = {}) {
  if (!dir) throw new Error('live: dir is required');
  fs.mkdirSync(dir, { recursive: true });
  const streams = new Map();
  const events = new EventEmitter();
  events.setMaxListeners(0);
  let total = 0;

  const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const folder = (id) => path.join(dir, id);
  const saveMeta = (id, s) => fs.writeFileSync(path.join(folder(id), 'meta.json'), JSON.stringify({ check: s.check, publish: s.publish, mime: s.mime, started: s.started, ended: s.ended, endedAt: s.endedAt }));

  // Streams saved before a restart: active ones are treated as finished.
  for (const id of fs.readdirSync(dir)) {
    if (!LIVE_ID.test(id)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(folder(id), 'meta.json'), 'utf8'));
      const times = [];
      let bytes = 0;
      const idx = fs.existsSync(path.join(folder(id), 'index')) ? fs.readFileSync(path.join(folder(id), 'index'), 'utf8') : '';
      for (const line of idx.split('\n')) {
        const [seq, t, n] = line.split(',').map(Number);
        if (Number.isInteger(seq) && seq === times.length) { times.push(t); bytes += n || 0; }
      }
      const s = { ...m, times, last: times.length - 1, bytes, touched: Date.now() };
      if (!s.ended) { s.ended = true; s.endedAt = Date.now(); saveMeta(id, s); }
      streams.set(id, s);
      total += bytes;
    } catch {
      fs.rmSync(folder(id), { recursive: true, force: true });
    }
  }

  function drop(id) {
    const s = streams.get(id);
    if (!s) return;
    total -= s.bytes;
    streams.delete(id);
    fs.rmSync(folder(id), { recursive: true, force: true });
    events.emit(id);
    try { onDrop(id); } catch {}
  }
  function finish(id, s) {
    if (s.ended) return;
    s.ended = true;
    s.endedAt = Date.now();
    saveMeta(id, s);
    events.emit(id);
  }
  // Housekeeping: silent broadcasts end; old recordings go, oldest first when over the size cap.
  function sweep() {
    const now = Date.now();
    for (const [id, s] of streams) {
      if (!s.ended && now - s.touched > idleMs) finish(id, s);
      if (s.ended && now - (s.endedAt || s.started) > keepDays * DAY) drop(id);
    }
    if (total > maxBytes) {
      const done = [...streams].filter(([, s]) => s.ended).sort((a, b) => (a[1].endedAt || 0) - (b[1].endedAt || 0));
      for (const [id] of done) {
        if (total <= maxBytes) break;
        drop(id);
      }
    }
  }
  const timer = setInterval(sweep, 30000);
  timer.unref();

  function streamFor(id, req) {
    const s = streams.get(id);
    if (!s) throw httpError(404, 'not_found');
    const raw = F.parseKey(String(req.headers['x-ff-key'] || ''));
    if (!F.keyMatches(raw, s.check)) throw httpError(403, 'invalid_key');
    return { s, raw };
  }
  function publisher(id, req) {
    const s = streams.get(id);
    if (!s) throw httpError(404, 'not_found');
    if (!same(hash(req.headers['x-ff-publish'] || ''), s.publish)) throw httpError(403, 'not_publisher');
    return s;
  }
  const pieceKey = (raw, id) => F.fileKey(raw, id, 'live');
  // A saved piece: 12-byte nonce, 16-byte tag, then the encrypted bytes.
  function seal(key, seq, data) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(String(seq)));
    const body = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }
  function open(key, seq, blob) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    d.setAAD(Buffer.from(String(seq)));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
  }

  async function readAll(req, max) {
    const parts = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > max) throw httpError(413, 'too_large');
      parts.push(c);
    }
    return Buffer.concat(parts);
  }

  async function start(req, res) {
    let active = 0;
    for (const s of streams.values()) if (!s.ended) active++;
    if (active >= maxActive) throw httpError(503, 'too_many_streams');
    sweep();
    let id;
    do id = 'lv' + crypto.randomBytes(11).toString('base64url').slice(0, 14);
    while (streams.has(id));
    const key = F.newKey();
    const publish = 'ffp_' + crypto.randomBytes(24).toString('base64url');
    const s = { check: F.keyCheck(key.raw), publish: hash(publish), mime: '', times: [], last: -1, bytes: 0, ended: false, endedAt: 0, started: Date.now(), touched: Date.now() };
    fs.mkdirSync(folder(id), { recursive: true });
    saveMeta(id, s);
    streams.set(id, s);
    send(res, 201, { id, key: key.text, publish }, { ...CORS, 'Cache-Control': 'no-store' });
  }

  async function put(req, res, id, seq) {
    const s = publisher(id, req);
    const raw = F.parseKey(String(req.headers['x-ff-key'] || ''));
    if (!F.keyMatches(raw, s.check)) throw httpError(403, 'invalid_key');
    if (s.ended) throw httpError(409, 'ended');
    if (seq !== s.last + 1) throw httpError(409, 'out_of_order');
    if (seq === 0) {
      const mime = String(req.headers['content-type'] || '');
      if (!MIME_RE.test(mime)) throw httpError(415, 'unsupported_type');
      s.mime = mime;
      saveMeta(id, s);
    }
    const data = await readAll(req, pieceMax);
    if (!data.length) throw httpError(400, 'empty');
    if (total + data.length > maxBytes) {
      sweep();
      if (total + data.length > maxBytes) throw httpError(507, 'storage_full');
    }
    const blob = seal(pieceKey(raw, id), seq, data);
    await fs.promises.writeFile(path.join(folder(id), String(seq)), blob);
    const t = Date.now() - s.started;
    await fs.promises.appendFile(path.join(folder(id), 'index'), `${seq},${t},${blob.length}\n`);
    s.times.push(t);
    s.last = seq;
    s.bytes += blob.length;
    total += blob.length;
    s.touched = Date.now();
    events.emit(id);
    send(res, 201, { seq }, CORS);
  }

  function info(req, res, id) {
    const { s } = streamFor(id, req);
    send(res, 200, { mime: s.mime, first: 0, last: s.last, ended: s.ended, started: s.started, times: s.times }, { ...CORS, 'Cache-Control': 'no-store' });
  }

  async function get(req, res, id, seq) {
    let { s, raw } = streamFor(id, req);
    // The next piece isn't here yet: wait for it (this is what keeps viewers close to live).
    if (seq > s.last && !s.ended) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(t); events.off(id, check); resolve(); };
        const check = () => { const cur = streams.get(id); if (!cur || cur.last >= seq || cur.ended) done(); };
        const t = setTimeout(done, waitMs);
        events.on(id, check);
        req.on('close', done);
      });
      s = streams.get(id);
      if (!s) throw httpError(404, 'not_found');
    }
    if (seq > s.last) throw httpError(s.ended ? 410 : 425, s.ended ? 'ended' : 'not_yet');
    const blob = await fs.promises.readFile(path.join(folder(id), String(seq))).catch(() => null);
    if (!blob) throw httpError(410, 'gone');
    const data = open(pieceKey(raw, id), seq, blob);
    // Finished pieces never change: browsers may keep them while the viewer rewinds.
    res.writeHead(200, { ...CORS, 'Content-Type': s.mime || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=3600' });
    res.end(data);
  }

  function end(req, res, id) {
    const s = publisher(id, req);
    finish(id, s);
    send(res, 200, { ended: true }, CORS);
  }

  // segs: ['live', ...]
  async function handle(req, res, segs) {
    const [, id, what] = segs;
    if (id === 'start' && req.method === 'POST' && segs.length === 2) return start(req, res);
    if (!LIVE_ID.test(id || '')) throw httpError(404, 'not_found');
    if (segs.length === 2 && req.method === 'GET') return info(req, res, id);
    if (what === 'end' && req.method === 'POST') return end(req, res, id);
    if (/^\d{1,9}$/.test(what || '') && segs.length === 3) {
      const seq = Number(what);
      if (req.method === 'PUT' || req.method === 'POST') return put(req, res, id, seq);
      if (req.method === 'GET') return get(req, res, id, seq);
    }
    throw httpError(405, 'method_not_allowed');
  }

  return { handle, streams, sweep, close: () => clearInterval(timer) };
}
