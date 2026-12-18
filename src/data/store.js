// FastFlare Data: a small data store any website, app or game can use for the little things that
// don't belong on a CDN: settings, JSON documents, small images (thumbnails), lists (comments,
// chat), counters (views, likes), sets (subscribers, each counted once) and user accounts.
//
// Anyone can create a store (no account, no captcha). A store has two keys, sent as X-FF-Key:
//   - the secret key (ffd_…): everything. Keep it on your own server.
//   - the public key (ffp_…): safe to put in a web page or app. By default it can read, add to
//     lists, change counters by one, join or leave sets, and sign users up and in.
// Users of an app sign up and sign in with a handle and password (no email) and get a user token
// (ffu_…), sent as X-FF-User. The server stamps list items with their author, lets users write
// values only under their own names (users/<their id>/…), add or remove only themselves in sets,
// delete their own items, values and account, and can count each viewer once per time window.
// The server keeps only fingerprints of keys and tokens, passwords only as Argon2id hashes, and
// everything is encrypted on disk with a key unique to each store.
//
//   POST   /data/new                                  -> { store, key, publicKey }
//   GET    /data/STORE                     secret      usage and contents
//   DELETE /data/STORE                     secret      delete the whole store
//   POST   /data/STORE/public  {perms}     secret      a new public key (the old one stops working)
//   POST   /data/STORE/settings {usersOnly} secret     usersOnly: public writes need a signed-in user
//   POST   /data/STORE/users/signup  {handle, password, name}  accounts  -> { user, token }
//   POST   /data/STORE/users/signin  {handle, password}        accounts  -> { user, token }
//   POST   /data/STORE/users/signout                    X-FF-User
//   GET    /data/STORE/users/me                         X-FF-User -> { user }
//   DELETE /data/STORE/users/me  {password, everything}  X-FF-User  delete your account, your values
//                                                       and set memberships (everything: your list items too)
//   GET    /data/STORE/users                   secret   every user
//   DELETE /data/STORE/users/USERID            secret   remove a user (and their sign-ins)
//   PUT    /data/STORE/kv/NAME             secret      any value up to 1 MB (its Content-Type is kept);
//                                         or a signed-in user, under users/<their id>/…
//   GET    /data/STORE/kv/NAME             read
//   GET    /data/STORE/kv?prefix=P         read        names, sizes and types
//   DELETE /data/STORE/kv/NAME             secret, or the signed-in user for their own names
//   POST   /data/STORE/list/NAME  JSON     append      -> { id, t, by }   (up to 16 KB per item)
//   GET    /data/STORE/list/NAME?limit=&before=  read  newest first
//   GET    /data/STORE/list/NAME?after=ID&wait=25  read  items newer than ID, oldest first; waits
//                                                       up to `wait` seconds for new ones (live chat)
//   DELETE /data/STORE/list/NAME/ID        secret, or the item's author (X-FF-User)
//   POST   /data/STORE/count/NAME {by, once, viewer, window}  count   public: +1 or -1; once: each
//                                     user (or viewer id) counts at most once (per `window` seconds)
//   GET    /data/STORE/count/NAME          read
//   POST   /data/STORE/set/NAME {member, on}  set      -> { size, has }  (signed in: member is you)
//   GET    /data/STORE/set/NAME?member=M   read        -> { size, has }   (?list=1 needs the secret key)
//   POST   /data/STORE/get  {kv, kvPrefix, counts, sets, lists}  read  many things in one request
//
// Room: each store holds up to FF_DATA_STORE_MB (1024 MB); all stores together up to
// FF_DATA_TOTAL_GB (20 GB).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { httpError, send, CORS, clientIp, coarseIp } from '../util.js';

const STORE_ID = /^st[A-Za-z0-9_-]{14}$/;
const NAME = /^[A-Za-z0-9._:@\/-]{1,200}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{12}$/;
const USER_ID = /^us[A-Za-z0-9_-]{10}$/;
const USERNAME = /^[a-z0-9_.-]{3,30}$/;
const PERMS = ['read', 'append', 'count', 'set', 'accounts', 'own'];
const DAY_MS = 86400000;

// Argon2id (hash-wasm, bundled in src/vendor; no native build or npm install needed).
const { argon2id, argon2Verify } = createRequire(import.meta.url)('../vendor/hash-wasm-argon2.cjs');
const ARGON = { parallelism: 1, iterations: 2, memorySize: 19456, hashLength: 32 }; // OWASP's recommended minimum
const hashPassword = (password) => argon2id({ ...ARGON, password, salt: crypto.randomBytes(16), outputType: 'encoded' });
const MB = 1048576;
const TOKEN_DAYS = 90;

export function createDataStore({ dir, valueMax = MB, itemMax = 16 * 1024, storeMax = 1024 * MB, totalMax = 20 * 1024 * MB, storesPerDay = 20, publicWritesPerMin = 120, signupsPerHour = 30, signinsPerMin = 10, maxWait = 30 }) {
  fs.mkdirSync(dir, { recursive: true });
  // The store's own master key, made once and kept in a private file (not the server's FF_SECRET,
  // which may change on restart and would make saved data unreadable).
  const masterFile = path.join(dir, '.master');
  if (!fs.existsSync(masterFile)) fs.writeFileSync(masterFile, crypto.randomBytes(32), { mode: 0o600 });
  const secret = fs.readFileSync(masterFile);
  const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const fileName = (name) => hash(name).slice(0, 40);
  const folder = (id) => path.join(dir, id);
  const events = new EventEmitter();
  events.setMaxListeners(0);
  let totalBytes = null; // all stores together (worked out on first use)

  // ---- Encryption at rest: a key per store ----
  const storeKey = (id) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from(id), Buffer.from('ffdata'), 32));
  function seal(id, label, data) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', storeKey(id), iv);
    c.setAAD(Buffer.from(label));
    const body = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }
  function open(id, label, blob) {
    const d = crypto.createDecipheriv('aes-256-gcm', storeKey(id), blob.subarray(0, 12));
    d.setAAD(Buffer.from(label));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
  }
  function writeSealed(id, rel, label, data) {
    const f = path.join(folder(id), rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', seal(id, label, data));
    fs.renameSync(f + '.tmp', f);
  }
  function readSealed(id, rel, label) {
    try { return open(id, label, fs.readFileSync(path.join(folder(id), rel))); } catch { return null; }
  }
  const readJsonFile = (id, rel, label, empty) => { const b = readSealed(id, rel, label); return b ? JSON.parse(b.toString('utf8')) : empty; };
  const writeJsonFile = (id, rel, label, v) => writeSealed(id, rel, label, Buffer.from(JSON.stringify(v)));

  // ---- A store's description: key fingerprints, settings, what it holds and how big it is ----
  const metas = new Map();
  function meta(id) {
    if (metas.has(id)) return metas.get(id);
    const m = readJsonFile(id, 'meta', 'meta', null);
    if (m && !m.perms.includes('accounts') && !m.permsSet) m.perms.push('accounts'); // stores made before accounts existed
    if (metas.size > 1000) metas.delete(metas.keys().next().value);
    if (m) metas.set(id, m);
    return m;
  }
  const saveMeta = (id, m) => { writeJsonFile(id, 'meta', 'meta', m); metas.set(id, m); };
  function total() {
    if (totalBytes === null) {
      totalBytes = 0;
      for (const sid of fs.readdirSync(dir)) if (STORE_ID.test(sid)) { const m = meta(sid); if (m) totalBytes += m.bytes || 0; }
    }
    return totalBytes;
  }

  // ---- A store's users: { users: {id: {...}}, names: {username: id}, tokens: {fingerprint: {...}} } ----
  const userCache = new Map();
  function usersOf(id) {
    if (userCache.has(id)) return userCache.get(id);
    const u = readJsonFile(id, 'users', 'users', { users: {}, names: {}, tokens: {} });
    if (userCache.size > 500) userCache.delete(userCache.keys().next().value);
    userCache.set(id, u);
    return u;
  }
  const saveUsers = (id, u) => { writeJsonFile(id, 'users', 'users', u); userCache.set(id, u); };
  const publicUser = (uid, x) => ({ id: uid, handle: x.username, username: x.username, name: x.name, created: x.created });
  // The signed-in user making this request (X-FF-User), or null.
  function signedIn(req, id) {
    const t = String(req.headers['x-ff-user'] || '');
    if (!t) return null;
    const u = usersOf(id);
    const s = u.tokens[hash(t)];
    if (!s || s.expires < Date.now() || !u.users[s.user]) throw httpError(401, 'signed_out');
    return publicUser(s.user, u.users[s.user]);
  }

  // ---- Limits per network ----
  const use = new Map();
  function limit(req, what, max, windowMs) {
    const k = what + '|' + coarseIp(clientIp(req));
    let u = use.get(k);
    if (!u || u.reset < Date.now()) use.set(k, (u = { n: 0, reset: Date.now() + windowMs }));
    if (++u.n > max) throw httpError(429, 'slow_down');
    if (use.size > 50000) use.clear();
  }

  // Who is asking: the secret key, or the public key (with its permissions), plus the signed-in user.
  function access(req, id, need) {
    if (!STORE_ID.test(id)) throw httpError(404, 'not_found');
    const m = meta(id);
    if (!m) throw httpError(404, 'not_found');
    const k = hash(String(req.headers['x-ff-key'] || ''));
    if (same(k, m.secret)) { req.ff = { secret: true, user: signedIn(req, id) }; return m; }
    if (m.public && same(k, m.public)) {
      if (need === 'secret' || !m.perms.includes(need)) throw httpError(403, 'not_allowed');
      const user = signedIn(req, id);
      if (need !== 'read' && need !== 'accounts') {
        if (m.usersOnly && !user) throw httpError(401, 'sign_in_required');
        limit(req, 'w|' + id, publicWritesPerMin, 60000);
      }
      req.ff = { secret: false, user };
      return m;
    }
    throw httpError(403, 'invalid_key');
  }
  function grow(m, by) {
    if (by > 0 && m.bytes + by > storeMax) throw httpError(507, 'store_full');
    if (by > 0 && total() + by > totalMax) throw httpError(507, 'storage_full');
    const before = m.bytes;
    m.bytes = Math.max(0, m.bytes + by);
    totalBytes = total() + (m.bytes - before);
  }
  async function readAll(req, max) {
    const parts = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > max) throw httpError(413, 'too_large'); parts.push(c); }
    return Buffer.concat(parts);
  }
  async function readJson(req, max) {
    const b = await readAll(req, max);
    if (!b.length) return {};
    try { return JSON.parse(b.toString('utf8')); } catch { throw httpError(400, 'bad_json'); }
  }

  // ---- Stores ----
  async function create(req, res) {
    limit(req, 'new', storesPerDay, 24 * 60 * 60 * 1000);
    let id;
    do id = 'st' + crypto.randomBytes(11).toString('base64url').slice(0, 14);
    while (fs.existsSync(folder(id)));
    const key = 'ffd_' + crypto.randomBytes(32).toString('base64url');
    const pub = 'ffp_' + crypto.randomBytes(24).toString('base64url');
    saveMeta(id, { secret: hash(key), public: hash(pub), perms: PERMS.slice(), usersOnly: false, created: Date.now(), bytes: 0, kv: {}, lists: {}, counts: {}, sets: {} });
    send(res, 201, { store: id, key, publicKey: pub, perms: PERMS }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function info(req, res, id) {
    const m = access(req, id, 'secret');
    const sets = {};
    for (const [n, s] of Object.entries(m.sets)) sets[n] = s.size;
    send(res, 200, {
      store: id, created: m.created, bytes: m.bytes, limit: storeMax, perms: m.perms, usersOnly: !!m.usersOnly,
      users: Object.keys(usersOf(id).users).length,
      kv: Object.keys(m.kv).length, lists: Object.fromEntries(Object.entries(m.lists).map(([n, l]) => [n, l.count])), counts: m.counts, sets,
    }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function remove(req, res, id) {
    const m = access(req, id, 'secret');
    totalBytes = Math.max(0, total() - (m.bytes || 0));
    fs.rmSync(folder(id), { recursive: true, force: true });
    metas.delete(id);
    userCache.delete(id);
    send(res, 200, { deleted: id }, CORS);
  }
  async function rotatePublic(req, res, id) {
    const m = access(req, id, 'secret');
    const b = await readJson(req, 4096);
    const perms = Array.isArray(b.perms) ? b.perms.filter((p) => PERMS.includes(p)) : m.perms;
    const pub = 'ffp_' + crypto.randomBytes(24).toString('base64url');
    m.public = hash(pub);
    m.perms = [...new Set(perms)];
    m.permsSet = true;
    saveMeta(id, m);
    send(res, 200, { publicKey: pub, perms: m.perms }, CORS);
  }
  async function settings(req, res, id) {
    const m = access(req, id, 'secret');
    const b = await readJson(req, 4096);
    if (b.usersOnly !== undefined) m.usersOnly = !!b.usersOnly;
    saveMeta(id, m);
    send(res, 200, { usersOnly: !!m.usersOnly }, CORS);
  }

  // ---- Accounts (passwords as Argon2id; accounts made before that used scrypt and are upgraded
  // to Argon2id at their next sign-in) ----
  const scrypt = (password, salt) => new Promise((resolve, reject) => crypto.scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? reject(e) : resolve(k.toString('base64')))));
  let dummyHash = null;
  async function passwordOk(x, password) {
    if (!x) {
      // Same work whether or not the handle exists, so timing doesn't tell.
      dummyHash = dummyHash || (await hashPassword('not-a-real-password'));
      await argon2Verify({ password, hash: dummyHash });
      return false;
    }
    if (x.argon) return argon2Verify({ password, hash: x.argon });
    return same(await scrypt(password, x.salt), x.pass);
  }
  const handleOf = (b) => String(b.handle ?? b.username ?? '').trim().toLowerCase();
  function issue(id, u, uid) {
    const token = 'ffu_' + crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    for (const [h, s] of Object.entries(u.tokens)) if (s.expires < now) delete u.tokens[h];
    u.tokens[hash(token)] = { user: uid, created: now, expires: now + TOKEN_DAYS * 86400000 };
    saveUsers(id, u);
    return token;
  }
  async function signup(req, res, id) {
    access(req, id, 'accounts');
    limit(req, 'signup|' + id, signupsPerHour, 60 * 60 * 1000);
    const b = await readJson(req, 4096);
    const username = handleOf(b);
    const password = String(b.password || '');
    if (!USERNAME.test(username)) throw httpError(400, 'bad_handle');
    if (password.length < 8 || password.length > 200) throw httpError(400, 'weak_password');
    const u = usersOf(id);
    if (u.names[username]) throw httpError(409, 'handle_taken');
    if (Object.keys(u.users).length >= 100000) throw httpError(507, 'store_full');
    const argon = await hashPassword(password);
    if (u.names[username]) throw httpError(409, 'handle_taken');
    let uid;
    do uid = 'us' + crypto.randomBytes(8).toString('base64url').slice(0, 10);
    while (u.users[uid]);
    const name = String(b.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) || username;
    u.users[uid] = { username, name, argon, created: Date.now() };
    u.names[username] = uid;
    const token = issue(id, u, uid);
    send(res, 201, { user: publicUser(uid, u.users[uid]), token }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  async function signin(req, res, id) {
    access(req, id, 'accounts');
    const b = await readJson(req, 4096);
    const username = handleOf(b);
    limit(req, 'signin|' + id + '|' + username, signinsPerMin, 60000);
    const u = usersOf(id);
    const uid = u.names[username];
    const x = uid && u.users[uid];
    const password = String(b.password || '');
    if (!(await passwordOk(x, password))) throw httpError(401, 'wrong_password');
    if (!x.argon) { x.argon = await hashPassword(password); delete x.salt; delete x.pass; }
    send(res, 200, { user: publicUser(uid, x), token: issue(id, u, uid) }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function signout(req, res, id) {
    access(req, id, 'accounts');
    const u = usersOf(id);
    delete u.tokens[hash(String(req.headers['x-ff-user'] || ''))];
    saveUsers(id, u);
    send(res, 200, { signedOut: true }, CORS);
  }
  function me(req, res, id) {
    access(req, id, 'accounts');
    const user = req.ff.user;
    if (!user) throw httpError(401, 'signed_out');
    send(res, 200, { user }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  // Delete your own account: your values (users/<id>/…), your set memberships, your sign-ins, and
  // with `everything` your list items too. Needs the password again.
  async function deleteMe(req, res, id) {
    const m = access(req, id, 'accounts');
    const user = req.ff.user;
    if (!user) throw httpError(401, 'signed_out');
    const b = await readJson(req, 4096);
    const u = usersOf(id);
    if (!(await passwordOk(u.users[user.id], String(b.password || '')))) throw httpError(401, 'wrong_password');
    const removed = { values: 0, sets: 0, items: 0 };
    for (const name of Object.keys(m.kv)) if (name.startsWith('users/' + user.id + '/')) { dropValue(id, m, name); removed.values++; }
    for (const name of Object.keys(m.sets)) {
      const members = setMembers(id, name);
      const h = memberHash(id, user.id);
      if (members[h] !== undefined) {
        delete members[h];
        writeJsonFile(id, 'set/' + fileName(name), 'set|' + name, members);
        m.sets[name].size = Object.keys(members).length;
        removed.sets++;
      }
    }
    if (b.everything) {
      for (const name of Object.keys(m.lists)) {
        for (const x of listRead(id, name)) {
          if (itemOpen(id, name, x).by?.id === user.id) {
            fs.appendFileSync(path.join(folder(id), listFile(name)), `d ${x.id}\n`);
            m.lists[name].count = Math.max(0, m.lists[name].count - 1);
            removed.items++;
          }
        }
      }
    }
    saveMeta(id, m);
    delete u.names[u.users[user.id].username];
    delete u.users[user.id];
    for (const [h, s] of Object.entries(u.tokens)) if (s.user === user.id) delete u.tokens[h];
    saveUsers(id, u);
    send(res, 200, { deleted: user.id, removed }, CORS);
  }
  function userList(req, res, id) {
    access(req, id, 'secret');
    const u = usersOf(id);
    send(res, 200, { users: Object.entries(u.users).map(([uid, x]) => publicUser(uid, x)) }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function userDelete(req, res, id, uid) {
    access(req, id, 'secret');
    const u = usersOf(id);
    const x = u.users[uid];
    if (!x) throw httpError(404, 'not_found');
    delete u.names[x.username];
    delete u.users[uid];
    for (const [h, s] of Object.entries(u.tokens)) if (s.user === uid) delete u.tokens[h];
    saveUsers(id, u);
    send(res, 200, { deleted: uid }, CORS);
  }

  // ---- Key-value ----
  // A signed-in user (with the public key) writes only under their own names: users/<their id>/…
  function kvWriter(req, id, name) {
    const k = hash(String(req.headers['x-ff-key'] || ''));
    const mm = meta(id);
    if (mm && same(k, mm.secret)) return access(req, id, 'secret');
    const m = access(req, id, 'own');
    if (!req.ff.user) throw httpError(401, 'sign_in_required');
    if (!name.startsWith('users/' + req.ff.user.id + '/')) throw httpError(403, 'not_yours');
    return m;
  }
  function dropValue(id, m, name) {
    const e = m.kv[name];
    if (!e) return;
    fs.rmSync(path.join(folder(id), 'kv/' + fileName(name)), { force: true });
    delete m.kv[name];
    grow(m, -e.size);
  }
  async function kvPut(req, res, id, name) {
    const m = kvWriter(req, id, name);
    const data = await readAll(req, valueMax);
    const type = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 100);
    const old = m.kv[name];
    grow(m, data.length - (old ? old.size : 0));
    writeSealed(id, 'kv/' + fileName(name), 'kv|' + name, data);
    m.kv[name] = { size: data.length, type, updated: Date.now() };
    saveMeta(id, m);
    send(res, 200, { name, size: data.length, type }, CORS);
  }
  function kvRead(id, m, name) {
    const e = m.kv[name];
    if (!e) return null;
    const data = readSealed(id, 'kv/' + fileName(name), 'kv|' + name);
    return data ? { e, data } : null;
  }
  function kvGet(req, res, id, name) {
    const m = access(req, id, 'read');
    const v = kvRead(id, m, name);
    if (!v) throw httpError(404, 'not_found');
    res.writeHead(200, { ...CORS, 'Content-Type': v.e.type, 'Content-Length': v.data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    res.end(v.data);
  }
  function kvList(req, res, id, url) {
    const m = access(req, id, 'read');
    const prefix = url.searchParams.get('prefix') || '';
    const names = Object.entries(m.kv).filter(([n]) => n.startsWith(prefix)).slice(0, 1000).map(([n, e]) => ({ name: n, ...e }));
    send(res, 200, { items: names }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function kvDelete(req, res, id, name) {
    const m = kvWriter(req, id, name);
    if (!m.kv[name]) throw httpError(404, 'not_found');
    dropValue(id, m, name);
    saveMeta(id, m);
    send(res, 200, { deleted: name }, CORS);
  }

  // ---- Lists (append-only file; each item encrypted on its own line, with its author) ----
  const listFile = (name) => 'list/' + fileName(name);
  function listRead(id, name) {
    const f = path.join(folder(id), listFile(name));
    if (!fs.existsSync(f)) return [];
    const items = [];
    const gone = new Set();
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line) continue;
      const [kind, itemId, t, blob] = line.split(' ');
      if (kind === 'd') { gone.add(itemId); continue; }
      items.push({ id: itemId, t: Number(t), blob });
    }
    return items.filter((x) => !gone.has(x.id));
  }
  function itemOpen(id, name, x) {
    try {
      const v = JSON.parse(open(id, 'list|' + name + '|' + x.id, Buffer.from(x.blob, 'base64')).toString('utf8'));
      // Items saved before authors were recorded hold just the value.
      return v && typeof v === 'object' && 'v' in v && 'by' in v ? { id: x.id, t: x.t, value: v.v, by: v.by } : { id: x.id, t: x.t, value: v, by: null };
    } catch {
      return { id: x.id, t: x.t, value: null, by: null };
    }
  }
  async function listAdd(req, res, id, name) {
    const m = access(req, id, 'append');
    const value = await readJson(req, itemMax);
    const itemId = crypto.randomBytes(9).toString('base64url');
    const t = Date.now();
    // The author is set by the server from the sign-in, never taken from the request.
    const by = req.ff.user ? { id: req.ff.user.id, handle: req.ff.user.handle, username: req.ff.user.username, name: req.ff.user.name } : null;
    const blob = seal(id, 'list|' + name + '|' + itemId, Buffer.from(JSON.stringify({ v: value, by }))).toString('base64');
    grow(m, blob.length + 40);
    fs.mkdirSync(path.join(folder(id), 'list'), { recursive: true });
    fs.appendFileSync(path.join(folder(id), listFile(name)), `a ${itemId} ${t} ${blob}\n`);
    m.lists[name] = { count: ((m.lists[name] && m.lists[name].count) || 0) + 1, updated: t };
    saveMeta(id, m);
    events.emit(id + '|' + name);
    send(res, 201, { id: itemId, t, by }, CORS);
  }
  function listPage(id, name, { limit: limitN = 50, before, after }) {
    const all = listRead(id, name);
    if (after) {
      // Newer than `after`, oldest first (for following a live chat). An unknown id means "from now".
      const i = all.findIndex((x) => x.id === after);
      const items = i >= 0 ? all.slice(i + 1) : [];
      return { items: items.slice(0, limitN).map((x) => itemOpen(id, name, x)), more: items.length > limitN };
    }
    let items = all.reverse();
    if (before) { const i = items.findIndex((x) => x.id === before); items = i >= 0 ? items.slice(i + 1) : []; }
    return { items: items.slice(0, limitN).map((x) => itemOpen(id, name, x)), more: items.length > limitN };
  }
  async function listGet(req, res, id, name, url) {
    access(req, id, 'read');
    const q = url.searchParams;
    const opts = { limit: Math.min(500, Math.max(1, Number(q.get('limit')) || 50)), before: q.get('before'), after: q.get('after') };
    let page = listPage(id, name, opts);
    // Live chat: nothing new yet, so wait (up to `wait` seconds) for the next item.
    const wait = Math.min(maxWait, Math.max(0, Number(q.get('wait')) || 0));
    if (opts.after && wait && !page.items.length) {
      await new Promise((resolve) => {
        const ev = id + '|' + name;
        const done = () => { clearTimeout(t); events.off(ev, done); resolve(); };
        const t = setTimeout(done, wait * 1000);
        events.on(ev, done);
        req.on('close', done);
      });
      page = listPage(id, name, opts);
    }
    send(res, 200, page, { ...CORS, 'Cache-Control': 'no-store' });
  }
  function listDelete(req, res, id, name, itemId) {
    const m = access(req, id, 'read');
    const x = listRead(id, name).find((i) => i.id === itemId);
    if (!x) throw httpError(404, 'not_found');
    // The secret key removes anything; a signed-in user removes their own items.
    if (!req.ff.secret) {
      const item = itemOpen(id, name, x);
      if (!req.ff.user) throw httpError(401, 'sign_in_required');
      if (!item.by || item.by.id !== req.ff.user.id) throw httpError(403, 'not_yours');
    }
    fs.appendFileSync(path.join(folder(id), listFile(name)), `d ${itemId}\n`);
    if (m.lists[name]) m.lists[name].count = Math.max(0, m.lists[name].count - 1);
    saveMeta(id, m);
    send(res, 200, { deleted: itemId }, CORS);
  }

  // ---- Counters ----
  const memberHash = (id, member) => crypto.createHmac('sha256', storeKey(id)).update(String(member)).digest('base64url').slice(0, 22);
  async function countAdd(req, res, id, name) {
    const m = access(req, id, 'count');
    const b = await readJson(req, 1024);
    const by = b.by === undefined ? 1 : Number(b.by);
    if (!Number.isSafeInteger(by)) throw httpError(400, 'bad_amount');
    if (!req.ff.secret && by !== 1 && by !== -1) throw httpError(403, 'not_allowed');
    if (!(name in m.counts) && Object.keys(m.counts).length >= 10000) throw httpError(507, 'store_full');
    // once: each viewer counts only once (the signed-in user, else the viewer id the app sends).
    let counted = true;
    if (b.once) {
      const who = req.ff.user ? 'u:' + req.ff.user.id : b.viewer != null && String(b.viewer).length <= 200 && String(b.viewer) ? 'v:' + String(b.viewer) : null;
      if (!who) throw httpError(400, 'viewer_required');
      // window: seconds before the same viewer counts again (none: only ever once).
      const win = b.window == null ? 0 : Number(b.window);
      if (!(win === 0 || (Number.isFinite(win) && win >= 60 && win <= 365 * 86400))) throw httpError(400, 'bad_window');
      const now = Date.now();
      const seen = readJsonFile(id, 'once/' + fileName(name), 'once|' + name, {});
      const h = memberHash(id, who);
      const last = seen[h];
      if (last && (!win || now - (last === 1 ? 0 : last) < win * 1000)) counted = false;
      else {
        if (!last) grow(m, 30);
        seen[h] = now;
        // Forget viewers whose window has long passed (keeps the file small).
        if (win) for (const [k, t] of Object.entries(seen)) if (t !== 1 && now - t > win * 1000) { delete seen[k]; grow(m, -30); }
        if (!seen[h]) { seen[h] = now; grow(m, 30); }
        writeJsonFile(id, 'once/' + fileName(name), 'once|' + name, seen);
      }
    }
    if (counted) m.counts[name] = (m.counts[name] || 0) + by;
    saveMeta(id, m);
    send(res, 200, { name, value: m.counts[name] || 0, counted }, CORS);
  }
  function countGet(req, res, id, name) {
    const m = access(req, id, 'read');
    send(res, 200, { name, value: m.counts[name] || 0 }, { ...CORS, 'Cache-Control': 'no-store' });
  }

  // ---- Sets: each member once (subscribers, followers). Signed-in users change only themselves. ----
  const setMembers = (id, name) => readJsonFile(id, 'set/' + fileName(name), 'set|' + name, {});
  async function setChange(req, res, id, name) {
    const m = access(req, id, 'set');
    const b = await readJson(req, 2048);
    let member = String(b.member == null ? '' : b.member);
    if (!req.ff.secret && req.ff.user) member = req.ff.user.id;
    if (!member || member.length > 200) throw httpError(400, 'bad_member');
    const s = (m.sets[name] = m.sets[name] || { size: 0 });
    const members = setMembers(id, name);
    const h = memberHash(id, member);
    if (b.on === false) { if (members[h] !== undefined) { delete members[h]; grow(m, -(member.length + 30)); } }
    else if (members[h] === undefined) { grow(m, member.length + 30); members[h] = member; }
    s.size = Object.keys(members).length;
    writeJsonFile(id, 'set/' + fileName(name), 'set|' + name, members);
    saveMeta(id, m);
    send(res, 200, { name, size: s.size, has: b.on !== false, member }, CORS);
  }
  function setGet(req, res, id, name, url) {
    const listAll = url.searchParams.get('list') === '1';
    access(req, id, listAll ? 'secret' : 'read');
    const members = setMembers(id, name);
    let member = url.searchParams.get('member');
    if (member == null && req.ff.user) member = req.ff.user.id;
    const out = { name, size: Object.keys(members).length };
    if (member != null) out.has = members[memberHash(id, member)] !== undefined;
    if (listAll) out.members = Object.values(members).slice(0, 10000);
    send(res, 200, out, { ...CORS, 'Cache-Control': 'no-store' });
  }

  // ---- Several things in one request ----
  async function batch(req, res, id) {
    const m = access(req, id, 'read');
    const b = await readJson(req, 64 * 1024);
    const arr = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    const out = { kv: {}, counts: {}, sets: {}, lists: {} };
    // kvPrefix: every value whose name starts with it (a page of videos in one call), up to 200.
    const names = arr(b.kv, 500);
    if (typeof b.kvPrefix === 'string' && b.kvPrefix) for (const n of Object.keys(m.kv)) if (n.startsWith(b.kvPrefix) && names.length < 700) names.push(n);
    let budget = 8 * MB; // total size of values in one answer
    for (const name of names) {
      if (!NAME.test(String(name))) continue;
      if (m.kv[name] && m.kv[name].size > budget) { out.kv[name] = { type: m.kv[name].type, size: m.kv[name].size, skipped: 'too_big_for_batch' }; continue; }
      const v = kvRead(id, m, name);
      if (!v) { out.kv[name] = null; continue; }
      budget -= v.e.size;
      const text = /^(application\/json|text\/)/.test(v.e.type);
      let value = text ? v.data.toString('utf8') : v.data.toString('base64');
      if (/^application\/json/.test(v.e.type)) { try { value = JSON.parse(value); } catch {} }
      out.kv[name] = { type: v.e.type, size: v.e.size, value, encoding: text ? 'text' : 'base64' };
    }
    for (const name of arr(b.counts, 1000)) if (NAME.test(String(name))) out.counts[name] = m.counts[name] || 0;
    for (const s of arr(b.sets, 500)) {
      const name = typeof s === 'string' ? s : s && s.name;
      if (!NAME.test(String(name))) continue;
      const members = setMembers(id, name);
      const r = { size: Object.keys(members).length };
      const member = s && s.member != null ? String(s.member) : req.ff.user ? req.ff.user.id : null;
      if (member != null) r.has = members[memberHash(id, member)] !== undefined;
      out.sets[name] = r;
    }
    for (const l of arr(b.lists, 50)) {
      const name = typeof l === 'string' ? l : l && l.name;
      if (!NAME.test(String(name))) continue;
      out.lists[name] = listPage(id, name, { limit: Math.min(100, Math.max(1, Number(l && l.limit) || 20)) });
    }
    send(res, 200, out, { ...CORS, 'Cache-Control': 'no-store' });
  }

  // path: /data/...
  async function handle(req, res, url) {
    const segs = url.pathname.split('/').slice(2).map((s) => { try { return decodeURIComponent(s); } catch { throw httpError(400, 'bad_path'); } });
    const [id, kind, ...rest] = segs;
    const name = rest.join('/');
    const m = req.method;
    if (id === 'new' && segs.length === 1 && m === 'POST') return create(req, res);
    if (!STORE_ID.test(id || '')) throw httpError(404, 'not_found');
    if (!kind) {
      if (m === 'GET') return info(req, res, id);
      if (m === 'DELETE') return remove(req, res, id);
    }
    if (kind === 'public' && !name && m === 'POST') return rotatePublic(req, res, id);
    if (kind === 'settings' && !name && m === 'POST') return settings(req, res, id);
    if (kind === 'get' && !name && m === 'POST') return batch(req, res, id);
    if (kind === 'users') {
      if (name === 'signup' && m === 'POST') return signup(req, res, id);
      if (name === 'signin' && m === 'POST') return signin(req, res, id);
      if (name === 'signout' && m === 'POST') return signout(req, res, id);
      if (name === 'me' && m === 'GET') return me(req, res, id);
      if (name === 'me' && m === 'DELETE') return deleteMe(req, res, id);
      if (!name && m === 'GET') return userList(req, res, id);
      if (USER_ID.test(name) && m === 'DELETE') return userDelete(req, res, id, name);
    }
    if (kind === 'kv') {
      if (!name && m === 'GET') return kvList(req, res, id, url);
      if (!NAME.test(name)) throw httpError(400, 'bad_name');
      if (m === 'PUT') return kvPut(req, res, id, name);
      if (m === 'GET') return kvGet(req, res, id, name);
      if (m === 'DELETE') return kvDelete(req, res, id, name);
    }
    if (kind === 'list') {
      // DELETE /list/NAME/ID: the last part is the item id.
      if (m === 'DELETE' && rest.length >= 2 && ITEM_ID.test(rest[rest.length - 1])) {
        const ln = rest.slice(0, -1).join('/');
        if (!NAME.test(ln)) throw httpError(400, 'bad_name');
        return listDelete(req, res, id, ln, rest[rest.length - 1]);
      }
      if (!NAME.test(name)) throw httpError(400, 'bad_name');
      if (m === 'POST') return listAdd(req, res, id, name);
      if (m === 'GET') return listGet(req, res, id, name, url);
    }
    if (kind === 'count' && NAME.test(name)) {
      if (m === 'POST') return countAdd(req, res, id, name);
      if (m === 'GET') return countGet(req, res, id, name);
    }
    if (kind === 'set' && NAME.test(name)) {
      if (m === 'POST') return setChange(req, res, id, name);
      if (m === 'GET') return setGet(req, res, id, name, url);
    }
    throw httpError(404, 'not_found');
  }

  return { handle };
}
