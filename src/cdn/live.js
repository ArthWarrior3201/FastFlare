// FastFlare Live CDN: encrypted live video, relayed through this server.
//
// A broadcaster's browser records its camera or screen in short pieces (about one second each) and
// sends them here; viewers fetch the pieces and play them as they arrive. Every piece is encrypted
// with a key derived from the stream's key before it is kept (in memory only), and the server keeps
// only a fingerprint of the key, never the key itself. Without the matching key nothing is served.
//
//   POST /cdn/live/start                      -> { id, key, publish }   (no captcha, no token)
//   PUT  /cdn/live/ID/SEQ   X-FF-Publish, X-FF-Key, Content-Type   one piece (SEQ 0 starts the stream)
//   POST /cdn/live/ID/end   X-FF-Publish                          the broadcast is over
//   GET  /cdn/live/ID       X-FF-Key         { mime, first, last, ended, started }
//   GET  /cdn/live/ID/SEQ   X-FF-Key         one piece (waits a few seconds for the next one)
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as F from './format.js';
import { httpError, send, CORS } from '../util.js';

export const LIVE_ID = /^lv[A-Za-z0-9_-]{14}$/;
const MIME_RE = /^(video|audio)\/(webm|mp4|x-matroska)(;[ a-z0-9=.,"-]*)?$/i;

export function createLive({ maxStreams = 50, keep = 90, pieceMax = 16 * 1048576, totalMax = 1024 * 1048576, idleMs = 10 * 60 * 1000, waitMs = 8000 } = {}) {
  const streams = new Map();
  const events = new EventEmitter();
  events.setMaxListeners(0);
  let total = 0;

  const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  function drop(id) {
    const s = streams.get(id);
    if (!s) return;
    for (const p of s.pieces.values()) total -= p.data.length;
    if (s.init) total -= s.init.data.length;
    streams.delete(id);
    events.emit(id);
  }
  // Streams nobody sends to for a while are removed (with everything they held).
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of streams) if (now - s.touched > (s.ended ? 60000 : idleMs)) drop(id);
  }, 30000);
  sweep.unref();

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
  function seal(key, seq, data) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(String(seq)));
    return { iv, data: Buffer.concat([c.update(data), c.final()]), tag: c.getAuthTag() };
  }
  function open(key, seq, p) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, p.iv);
    d.setAAD(Buffer.from(String(seq)));
    d.setAuthTag(p.tag);
    return Buffer.concat([d.update(p.data), d.final()]);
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
    if (streams.size >= maxStreams) throw httpError(503, 'too_many_streams');
    let id;
    do id = 'lv' + crypto.randomBytes(11).toString('base64url').slice(0, 14);
    while (streams.has(id));
    const key = F.newKey();
    const publish = 'ffp_' + crypto.randomBytes(24).toString('base64url');
    streams.set(id, { check: F.keyCheck(key.raw), publish: hash(publish), mime: '', init: null, pieces: new Map(), first: -1, last: -1, ended: false, started: Date.now(), touched: Date.now() });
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
    }
    const data = await readAll(req, pieceMax);
    if (!data.length) throw httpError(400, 'empty');
    const sealed = seal(pieceKey(raw, id), seq, data);
    // The first piece holds the video's header, which every late viewer needs: it is never dropped.
    if (seq === 0) s.init = sealed;
    else s.pieces.set(seq, sealed);
    total += sealed.data.length;
    s.last = seq;
    if (s.first < 0) s.first = seq;
    s.touched = Date.now();
    // Keep the most recent pieces only (about a minute and a half), and stay under the memory cap.
    while (s.pieces.size > keep) {
      const oldest = Math.min(...s.pieces.keys());
      total -= s.pieces.get(oldest).data.length;
      s.pieces.delete(oldest);
    }
    s.first = s.pieces.size ? Math.min(...s.pieces.keys()) : s.last;
    while (total > totalMax) {
      let victim = null;
      for (const [vid, v] of streams) if (vid !== id && (!victim || v.touched < victim[1].touched)) victim = [vid, v];
      if (!victim) break;
      drop(victim[0]);
    }
    events.emit(id);
    send(res, 201, { seq }, CORS);
  }

  function info(req, res, id) {
    const { s } = streamFor(id, req);
    send(res, 200, { mime: s.mime, first: s.first, last: s.last, ended: s.ended, started: s.started }, { ...CORS, 'Cache-Control': 'no-store' });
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
    const p = seq === 0 ? s.init : s.pieces.get(seq);
    if (!p) {
      if (seq > s.last) throw httpError(s.ended ? 410 : 425, s.ended ? 'ended' : 'not_yet');
      throw httpError(410, 'gone'); // fell out of the window: jump ahead
    }
    const data = open(pieceKey(raw, id), seq, p);
    res.writeHead(200, { ...CORS, 'Content-Type': s.mime || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  }

  function end(req, res, id) {
    const s = publisher(id, req);
    s.ended = true;
    s.touched = Date.now();
    events.emit(id);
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

  return { handle, streams, close: () => clearInterval(sweep) };
}
