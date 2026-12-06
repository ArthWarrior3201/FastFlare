// Blaze (internal name: GameCloud): matchmaking and connection set-up for peer-to-peer game
// streaming. Volunteer hosts tell this server which of their games they offer; a player asks for a
// game; the server pairs them and relays the few messages needed to open a direct WebRTC
// connection. Video and input then flow directly between the two computers, never through here.
//
//   POST /blaze/host/hello   {hostId?, secret?, games:[{id,name}], accepting}  -> {hostId, secret}
//   GET  /blaze/host/poll    ?hostId&secret      long-poll: session requests and signals for the host
//   POST /blaze/play         {appid}             -> {session, key, name} or 404 no_host
//   GET  /blaze/session/ID/poll ?key             long-poll: status and signals for the player
//   POST /blaze/signal       {session, role, key|hostId+secret, data}
//   POST /blaze/session/ID/state {hostId, secret, state}
//   POST /blaze/session/ID/end   {key | hostId+secret, reason}
//   GET  /blaze/available    games offered right now, GET /blaze/search?q=  Steam search + availability
import crypto from 'node:crypto';
import { httpError, send, readBody, CORS, coarseIp } from './util.js';

const HOST_TIMEOUT = 60_000; // a host that has not polled for this long is offline
const SESSION_IDLE = 90_000; // a session with no activity from either side for this long ends
const SESSION_MAX = 3 * 60 * 60 * 1000;
const POLL_MS = 25_000;
const QUEUE_MAX = 64;

const rand = (n = 16) => crypto.randomBytes(n).toString('base64url');
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// A mailbox that a long-poll can wait on.
function mailbox() {
  return { items: [], waiters: [] };
}
function deliver(box, msg) {
  box.items.push(msg);
  if (box.items.length > QUEUE_MAX) box.items.splice(0, box.items.length - QUEUE_MAX);
  const w = box.waiters.splice(0);
  for (const fn of w) fn();
}
function waitFor(box, res, ms) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      const i = box.waiters.indexOf(finish);
      if (i >= 0) box.waiters.splice(i, 1);
      const items = box.items.splice(0);
      if (!res.writableEnded) send(res, 200, { messages: items }, { ...CORS, 'Cache-Control': 'no-store' });
      resolve();
    };
    if (box.items.length) return finish();
    timer = setTimeout(finish, ms);
    box.waiters.push(finish);
    res.on('close', () => {
      clearTimeout(timer);
      const i = box.waiters.indexOf(finish);
      if (i >= 0) box.waiters.splice(i, 1);
      resolve();
    });
  });
}

const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];

// Connection servers for one session. With a relay (TURN) configured, both sides also get a
// short-lived login for it, so players and hosts behind strict networks can still connect.
// The login uses the standard TURN REST scheme: user "<expiry>:blaze", password HMAC-SHA1(secret, user).
export function iceServersFor({ secret, urls }, nowMs, ttlSec = 4 * 3600) {
  const list = [{ urls: STUN }];
  if (secret && urls && urls.length) {
    const username = `${Math.floor(nowMs / 1000) + ttlSec}:blaze`;
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    list.push({ urls, username, credential });
  }
  return list;
}

export function createGameCloud({ log = () => {}, fetchImpl = fetch, now = Date.now, pollMs = POLL_MS, turn = {} } = {}) {
  const hosts = new Map();
  const sessions = new Map();
  const searchCache = new Map();
  const limits = new Map();

  function limit(ip, kind, max, windowMs) {
    const key = kind + '|' + coarseIp(ip);
    const t = now();
    let e = limits.get(key);
    if (!e || e.reset < t) limits.set(key, (e = { n: 0, reset: t + windowMs }));
    if (++e.n > max) throw httpError(429, 'too_many_requests');
  }

  const online = (h) => now() - h.lastSeen < HOST_TIMEOUT;

  function authHost(hostId, secret) {
    const h = hosts.get(String(hostId || ''));
    if (!h || !safeEq(h.secretHash, hash(secret))) throw httpError(403, 'unknown_host');
    h.lastSeen = now();
    return h;
  }

  function endSession(s, reason, notifyHost = true, notifyPlayer = true) {
    if (s.state === 'ended') return;
    s.state = 'ended';
    s.ended = now();
    const h = hosts.get(s.hostId);
    if (h && h.busy === s.id) h.busy = null;
    if (notifyHost && h) deliver(h.inbox, { type: 'end', session: s.id, reason });
    if (notifyPlayer) deliver(s.toPlayer, { type: 'end', reason });
    log(`blaze: session ${s.id} ended (${reason})`);
  }

  // Housekeeping: end silent sessions, forget long-gone hosts and old sessions.
  const timer = setInterval(() => {
    const t = now();
    for (const s of sessions.values()) {
      if (s.state !== 'ended' && (t - Math.max(s.hostSeen, s.playerSeen) > SESSION_IDLE || t - s.created > SESSION_MAX)) endSession(s, 'timeout');
      if (s.state !== 'ended' && t - s.playerSeen > SESSION_IDLE) endSession(s, 'player_left');
      if (s.state === 'ended' && t - s.ended > 10 * 60_000) sessions.delete(s.id);
    }
    for (const [id, h] of hosts) if (t - h.lastSeen > 24 * 3600_000) hosts.delete(id);
  }, 10_000);
  timer.unref?.();

  // Game ids: Steam app ids ("570"), Epic games ("epic:<AppName>") and Xbox app games ("xbox:<PackageFamilyName>").
  const GAME_ID = /^(\d{1,10}|(epic|xbox):[A-Za-z0-9._!~-]{1,120})$/;
  // The same game from different stores counts as one when the names match ("Forza Horizon 5").
  const sameName = (n) => String(n || '').toLowerCase().replace(/[™®©:'’\-]/g, '').replace(/\b(pc|windows|game of the year|goty|edition|standard)\b/g, '').replace(/[^a-z0-9]+/g, '');
  // Steam artwork for Epic/Xbox games, found by name (null when Steam has no match).
  const artIds = new Map();
  async function resolveArt(name) {
    const key = sameName(name);
    if (!key || artIds.has(key)) return;
    artIds.set(key, null);
    const r = await fetchImpl(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name)}&l=english&cc=US`, { headers: { 'User-Agent': 'Blaze/1.0' }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    const j = r && r.ok ? await r.json().catch(() => null) : null;
    const hit = (j && Array.isArray(j.items) ? j.items : []).find((x) => sameName(x.name) === key);
    if (hit) artIds.set(key, String(hit.id));
    if (artIds.size > 5000) artIds.delete(artIds.keys().next().value);
  }
  const artFor = (id, name) => (/^\d+$/.test(id) ? id : artIds.get(sameName(name)) || null);

  function offered() {
    const games = new Map();
    for (const h of hosts.values()) {
      if (!online(h) || !h.accepting) continue;
      for (const [id, name] of h.games) {
        const g = games.get(id) || { appid: id, name, hosts: 0, free: 0, art: artFor(id, name) };
        g.hosts++;
        if (!h.busy) g.free++;
        games.set(id, g);
      }
    }
    return games;
  }

  async function search(q) {
    const term = String(q || '').trim().slice(0, 80);
    if (!term) return [];
    const key = term.toLowerCase();
    const hit = searchCache.get(key);
    let items;
    if (hit && now() - hit.t < 10 * 60_000) items = hit.items;
    else {
      const r = await fetchImpl(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=english&cc=US`, {
        headers: { 'User-Agent': 'Blaze/1.0' },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      const j = r && r.ok ? await r.json().catch(() => null) : null;
      items = (j && Array.isArray(j.items) ? j.items : []).filter((x) => x.type === 'app' || x.type === undefined).map((x) => ({ appid: String(x.id), name: x.name }));
      searchCache.set(key, { t: now(), items });
      if (searchCache.size > 2000) searchCache.delete(searchCache.keys().next().value);
    }
    const avail = offered();
    // Games offered by hosts whose name matches also count, even if Steam search missed them.
    const seen = new Set(items.map((i) => i.appid));
    const extra = [...avail.values()].filter((g) => !seen.has(g.appid) && g.name.toLowerCase().includes(key)).map((g) => ({ appid: g.appid, name: g.name }));
    // A Steam result also counts as available when a host offers the same game from Epic or Xbox.
    const freeByName = new Map();
    for (const g of avail.values()) freeByName.set(sameName(g.name), (freeByName.get(sameName(g.name)) || 0) + g.free);
    return [...extra, ...items].map((i) => ({ ...i, art: i.art || artFor(i.appid, i.name), hosts: avail.get(i.appid)?.free || (/^\d+$/.test(i.appid) ? freeByName.get(sameName(i.name)) || 0 : 0) }));
  }

  async function handle(req, res, url, ip) {
    const p = url.pathname;
    const seg = p.split('/').filter(Boolean); // ['blaze', ...]

    if (p === '/blaze/host/hello' && req.method === 'POST') {
      const b = await readBody(req, 256 * 1024);
      let h;
      if (b.hostId) h = authHost(b.hostId, b.secret);
      else {
        limit(ip, 'host', 20, 3600_000);
        const id = rand(12);
        const secret = rand(24);
        h = { id, secretHash: hash(secret), games: new Map(), busy: null, inbox: mailbox(), lastSeen: now(), accepting: true, served: 0 };
        hosts.set(id, h);
        h.newSecret = secret;
      }
      h.games = new Map((Array.isArray(b.games) ? b.games : []).slice(0, 5000).filter((g) => g && GAME_ID.test(String(g.id))).map((g) => [String(g.id), String(g.name || '').slice(0, 120)]));
      for (const [id, name] of h.games) if (!/^\d+$/.test(id)) resolveArt(name).catch(() => {});
      h.accepting = b.accepting !== false;
      const out = { hostId: h.id, games: h.games.size };
      if (h.newSecret) {
        out.secret = h.newSecret;
        delete h.newSecret;
      }
      return send(res, 200, out, CORS);
    }

    if (p === '/blaze/host/poll' && req.method === 'GET') {
      const h = authHost(url.searchParams.get('hostId'), url.searchParams.get('secret'));
      if (h.busy) {
        const s = sessions.get(h.busy);
        if (s) s.hostSeen = now();
      }
      return waitFor(h.inbox, res, pollMs);
    }

    if (p === '/blaze/play' && req.method === 'POST') {
      limit(ip, 'play', 30, 10 * 60_000);
      const b = await readBody(req);
      const asked = String(b.appid || '');
      if (!GAME_ID.test(asked)) throw httpError(400, 'bad_game');
      const free = [...hosts.values()].filter((h) => online(h) && h.accepting && !h.busy);
      let candidates = free.filter((h) => h.games.has(asked));
      // Nobody has that exact copy: a host with the same game from another store will do.
      let wantName = String(b.name || '');
      if (!wantName) for (const h of hosts.values()) if (h.games.has(asked)) wantName = h.games.get(asked);
      const key = sameName(wantName);
      if (!candidates.length && key) candidates = free.filter((h) => [...h.games.values()].some((n) => sameName(n) === key));
      if (!candidates.length) throw httpError(404, 'no_host');
      candidates.sort((a, b2) => a.served - b2.served || Math.random() - 0.5);
      const h = candidates[0];
      // The host's own id for the game (it may be the Epic or Xbox copy).
      const appid = h.games.has(asked) ? asked : [...h.games.entries()].find(([, n]) => sameName(n) === key)[0];
      const s = {
        id: rand(12),
        key: rand(18),
        appid,
        name: h.games.get(appid),
        hostId: h.id,
        state: 'waiting',
        created: now(),
        hostSeen: now(),
        playerSeen: now(),
        toPlayer: mailbox(),
      };
      sessions.set(s.id, s);
      h.busy = s.id;
      h.served++;
      const iceServers = iceServersFor(turn, now());
      deliver(h.inbox, { type: 'session', session: s.id, appid, name: s.name, iceServers });
      deliver(s.toPlayer, { type: 'status', state: 'waiting' });
      log(`blaze: session ${s.id} for ${appid} on host ${h.id}`);
      return send(res, 200, { session: s.id, key: s.key, name: s.name, appid, iceServers }, CORS);
    }

    if (seg[1] === 'session' && seg[2]) {
      const s = sessions.get(seg[2]);
      if (!s) throw httpError(404, 'no_session');
      if (seg[3] === 'poll' && req.method === 'GET') {
        if (!safeEq(s.key, url.searchParams.get('key') || '')) throw httpError(403, 'bad_key');
        s.playerSeen = now();
        return waitFor(s.toPlayer, res, pollMs);
      }
      if (seg[3] === 'state' && req.method === 'POST') {
        const b = await readBody(req);
        const h = authHost(b.hostId, b.secret);
        if (s.hostId !== h.id) throw httpError(403, 'not_your_session');
        s.hostSeen = now();
        const state = String(b.state || '');
        if (!['launching', 'live', 'failed'].includes(state)) throw httpError(400, 'bad_state');
        if (state === 'failed') endSession(s, String(b.reason || 'host_failed').slice(0, 60), false);
        else if (s.state !== 'ended') {
          s.state = state;
          deliver(s.toPlayer, { type: 'status', state });
        }
        return send(res, 200, { ok: true }, CORS);
      }
      if (seg[3] === 'end' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.key && safeEq(s.key, b.key)) endSession(s, 'player_left', true, false);
        else {
          const h = authHost(b.hostId, b.secret);
          if (s.hostId !== h.id) throw httpError(403, 'not_your_session');
          endSession(s, String(b.reason || 'host_ended').slice(0, 60), false, true);
        }
        return send(res, 200, { ok: true }, CORS);
      }
    }

    if (p === '/blaze/signal' && req.method === 'POST') {
      const b = await readBody(req, 64 * 1024);
      const s = sessions.get(String(b.session || ''));
      if (!s || s.state === 'ended') throw httpError(404, 'no_session');
      if (b.role === 'player') {
        if (!safeEq(s.key, b.key || '')) throw httpError(403, 'bad_key');
        s.playerSeen = now();
        const h = hosts.get(s.hostId);
        if (h) deliver(h.inbox, { type: 'signal', session: s.id, data: b.data });
      } else {
        const h = authHost(b.hostId, b.secret);
        if (s.hostId !== h.id) throw httpError(403, 'not_your_session');
        s.hostSeen = now();
        deliver(s.toPlayer, { type: 'signal', data: b.data });
      }
      return send(res, 200, { ok: true }, CORS);
    }

    if (p === '/blaze/available' && req.method === 'GET') {
      const list = [...offered().values()].sort((a, b) => b.free - a.free || b.hosts - a.hosts || a.name.localeCompare(b.name)).slice(0, 200);
      return send(res, 200, { games: list.map((g) => ({ appid: g.appid, name: g.name, hosts: g.free, art: artFor(g.appid, g.name) })) }, { ...CORS, 'Cache-Control': 'no-store' });
    }

    if (p === '/blaze/search' && req.method === 'GET') {
      limit(ip, 'search', 120, 60_000);
      return send(res, 200, { games: await search(url.searchParams.get('q')) }, { ...CORS, 'Cache-Control': 'no-store' });
    }

    if (p === '/blaze/stats' && req.method === 'GET') {
      const on = [...hosts.values()].filter(online);
      return send(res, 200, { hostsOnline: on.length, hostsFree: on.filter((h) => !h.busy && h.accepting).length, sessionsLive: [...sessions.values()].filter((s) => s.state !== 'ended').length, games: offered().size }, CORS);
    }

    throw httpError(404, 'not_found');
  }

  return { handle, close: () => clearInterval(timer), _hosts: hosts, _sessions: sessions };
}
