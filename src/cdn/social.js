// FastFlare Studio data: titles, descriptions, thumbnails, comments, likes, views, channels and
// subscribers for Live CDN videos and live streams. Small JSON files on disk, no database.
//
// An "item" is an uploaded video (its upload ID) or a live stream (its lv… ID). Anything about an
// item can only be read with the item's key (X-FF-Key), like the video itself, and the private
// parts (description, thumbnail, comments) are stored encrypted with a key derived from it. Only
// the owner (X-FF-Owner: the video's manage token, the stream's publish token, or FF_CDN_TOKEN)
// can change details or remove comments.
//
// Channels are public: a name, a description, a subscriber count, and the titles of the videos the
// owner chose to list (watching them still needs each video's key). There are no accounts: a
// browser is recognised by a random id it keeps, which is enough to count each viewer, like and
// subscriber once.
//
//   POST   /cdn/social/channel                     {name, about}  -> {channel, owner}
//   GET    /cdn/social/channel/ID?client=C
//   PATCH  /cdn/social/channel/ID       X-FF-Owner {name, about}
//   POST   /cdn/social/channel/ID/subscribe        {client, on}
//   GET    /cdn/social/item/ID?client=C X-FF-Key
//   PUT    /cdn/social/item/ID          X-FF-Owner, X-FF-Key  {title, about, channel, channelOwner, link}
//   PUT    /cdn/social/item/ID/thumb    X-FF-Owner, X-FF-Key  image (JPEG/PNG/WebP, up to 2 MB)
//   GET    /cdn/social/item/ID/thumb    X-FF-Key
//   GET    /cdn/social/item/ID/comments X-FF-Key
//   POST   /cdn/social/item/ID/comments X-FF-Key  {name, text, client}
//   DELETE /cdn/social/item/ID/comments/CID  X-FF-Owner
//   POST   /cdn/social/item/ID/like     X-FF-Key  {client, on}
//   POST   /cdn/social/item/ID/view     X-FF-Key  {client}
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as F from './format.js';
import { httpError, send, CORS, readBody, clientIp, coarseIp } from '../util.js';

const ITEM_ID = /^(lv[A-Za-z0-9_-]{14}|[A-Za-z0-9_-]{16})$/;
const CHANNEL_ID = /^ch[A-Za-z0-9_-]{12}$/;
const CLIENT = /^[A-Za-z0-9_-]{16,64}$/;
const COMMENT_ID = /^[A-Za-z0-9_-]{10}$/;
const IMAGE = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1 };

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

export function createSocial({ dir, secret, keyCheckFor, ownerOk, isAdmin = () => false, limits = {} }) {
  const L = { channelsPerDay: 10, commentsPer10Min: 20, ...limits };
  for (const d of ['items', 'channels', 'thumbs']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const file = (kind, id) => path.join(dir, kind, id + '.json');
  const cache = new Map();
  function load(kind, id) {
    const k = kind + '/' + id;
    if (cache.has(k)) return cache.get(k);
    let v = null;
    try { v = JSON.parse(fs.readFileSync(file(kind, id), 'utf8')); } catch {}
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    cache.set(k, v);
    return v;
  }
  function save(kind, id, v) {
    const f = file(kind, id);
    fs.writeFileSync(f + '.tmp', JSON.stringify(v));
    fs.renameSync(f + '.tmp', f);
    cache.set(kind + '/' + id, v);
  }
  // Browsers are counted by a keyed hash of their random id (the id itself is never stored).
  const who = (client) => crypto.createHmac('sha256', secret).update('ff-social|' + client).digest('base64url').slice(0, 22);
  const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
  const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

  // ---- Per-network limits on creating channels and posting comments ----
  const use = new Map();
  function limit(req, what, max, windowMs) {
    const k = what + '|' + coarseIp(clientIp(req));
    let u = use.get(k);
    if (!u || u.reset < Date.now()) use.set(k, (u = { n: 0, reset: Date.now() + windowMs }));
    if (++u.n > max) throw httpError(429, 'slow_down');
    if (use.size > 50000) use.clear();
  }

  // ---- Encryption of the private parts, with a key derived from the item's key ----
  const itemKey = (raw, id) => F.fileKey(raw, id, 'social');
  function seal(key, label, data) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(label));
    const body = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  }
  function open(key, label, blob) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    d.setAAD(Buffer.from(label));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
  }
  const sealText = (key, label, s) => seal(key, label, Buffer.from(s, 'utf8')).toString('base64');
  const openText = (key, label, s) => { try { return open(key, label, Buffer.from(s, 'base64')).toString('utf8'); } catch { return ''; } };

  async function viewer(req, id) {
    if (!ITEM_ID.test(id)) throw httpError(404, 'not_found');
    const check = await keyCheckFor(id);
    if (!check) throw httpError(404, 'not_found');
    const raw = F.parseKey(String(req.headers['x-ff-key'] || ''));
    if (!F.keyMatches(raw, check)) throw httpError(403, 'invalid_key');
    return raw;
  }
  async function owner(req, id) {
    const t = String(req.headers['x-ff-owner'] || '');
    if (isAdmin(req) || (t && (await ownerOk(id, t)))) return;
    throw httpError(403, 'not_owner');
  }
  const blankItem = () => ({ title: '', about: '', channel: null, likes: {}, views: {}, viewCount: 0, comments: [], thumb: '', updated: Date.now() });
  const itemOf = (id) => load('items', id) || blankItem();
  const body = async (req) => { const b = await readBody(req, 64 * 1024); return b && typeof b === 'object' ? b : {}; };

  function channelPublic(id, c, client) {
    return {
      channel: id, name: c.name, about: c.about, created: c.created,
      subscribers: Object.keys(c.subs).length,
      subscribed: client && CLIENT.test(client) ? !!c.subs[who(client)] : false,
      items: c.items.slice().sort((a, b) => b.added - a.added),
    };
  }

  // ---- Channels ----
  async function channelCreate(req, res) {
    limit(req, 'channel', L.channelsPerDay, 24 * 60 * 60 * 1000);
    const b = await body(req);
    const name = clean(b.name, 60);
    if (!name) throw httpError(400, 'name_required');
    let id;
    do id = 'ch' + crypto.randomBytes(9).toString('base64url').slice(0, 12);
    while (load('channels', id));
    const ownerToken = 'ffc_' + crypto.randomBytes(24).toString('base64url');
    save('channels', id, { name, about: clean(b.about, 1000), owner: tokenHash(ownerToken), created: Date.now(), subs: {}, items: [] });
    send(res, 201, { channel: id, owner: ownerToken }, CORS);
  }
  function channelOwner(c, token) { return c && token && same(tokenHash(token), c.owner); }
  async function channelGet(req, res, id, url) {
    const c = load('channels', id);
    if (!c) throw httpError(404, 'not_found');
    send(res, 200, channelPublic(id, c, url.searchParams.get('client')), { ...CORS, 'Cache-Control': 'no-store' });
  }
  async function channelEdit(req, res, id) {
    const c = load('channels', id);
    if (!c) throw httpError(404, 'not_found');
    if (!channelOwner(c, req.headers['x-ff-owner']) && !isAdmin(req)) throw httpError(403, 'not_owner');
    const b = await body(req);
    if (b.name !== undefined) { const n = clean(b.name, 60); if (!n) throw httpError(400, 'name_required'); c.name = n; }
    if (b.about !== undefined) c.about = clean(b.about, 1000);
    save('channels', id, c);
    send(res, 200, channelPublic(id, c), CORS);
  }
  async function subscribe(req, res, id) {
    const c = load('channels', id);
    if (!c) throw httpError(404, 'not_found');
    const b = await body(req);
    if (!CLIENT.test(String(b.client || ''))) throw httpError(400, 'bad_client');
    if (b.on === false) delete c.subs[who(b.client)];
    else c.subs[who(b.client)] = Date.now();
    save('channels', id, c);
    send(res, 200, { subscribers: Object.keys(c.subs).length, subscribed: b.on !== false }, CORS);
  }

  // ---- Items ----
  async function itemGet(req, res, id, url) {
    const raw = await viewer(req, id);
    const it = itemOf(id);
    const key = itemKey(raw, id);
    const client = url.searchParams.get('client');
    const me = client && CLIENT.test(client) ? who(client) : null;
    const ch = it.channel ? load('channels', it.channel) : null;
    send(res, 200, {
      title: it.title ? openText(key, 'title', it.title) : '',
      about: it.about ? openText(key, 'about', it.about) : '',
      channel: ch ? { channel: it.channel, name: ch.name, subscribers: Object.keys(ch.subs).length, subscribed: me ? !!ch.subs[me] : false } : null,
      likes: Object.keys(it.likes).length, liked: me ? !!it.likes[me] : false,
      views: it.viewCount, comments: it.comments.length, thumb: !!it.thumb,
    }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  async function itemEdit(req, res, id) {
    await owner(req, id);
    const raw = await viewer(req, id);
    const key = itemKey(raw, id);
    const b = await body(req);
    // Check a new channel first, so a refused change leaves everything as it was.
    if (b.channel) {
      const target = CHANNEL_ID.test(String(b.channel)) ? load('channels', b.channel) : null;
      if (!target) throw httpError(404, 'channel_not_found');
      if (!channelOwner(target, b.channelOwner) && !isAdmin(req)) throw httpError(403, 'not_channel_owner');
    }
    const it = itemOf(id);
    if (b.title !== undefined) it.title = sealText(key, 'title', clean(b.title, 120));
    if (b.about !== undefined) it.about = sealText(key, 'about', clean(b.about, 5000));
    const plainTitle = b.title !== undefined ? clean(b.title, 120) : openText(key, 'title', it.title || '');
    // Listing on a channel: needs the channel's owner token too. The channel shows the title and
    // the link publicly; watching still needs the key.
    if (b.channel !== undefined) {
      if (it.channel) {
        const old = load('channels', it.channel);
        if (old) { old.items = old.items.filter((x) => x.item !== id); save('channels', it.channel, old); }
        it.channel = null;
      }
      if (b.channel) {
        const c = load('channels', b.channel);
        const link = clean(b.link, 300);
        c.items = c.items.filter((x) => x.item !== id).concat({ item: id, title: plainTitle || 'Untitled', kind: id.startsWith('lv') ? 'live' : 'video', link, added: Date.now() });
        save('channels', b.channel, c);
        it.channel = b.channel;
      }
    } else if (it.channel && b.title !== undefined) {
      const c = load('channels', it.channel);
      if (c) { for (const x of c.items) if (x.item === id) x.title = plainTitle || 'Untitled'; save('channels', it.channel, c); }
    }
    it.updated = Date.now();
    save('items', id, it);
    return itemGet(req, res, id, new URL('http://x/'));
  }
  async function thumbPut(req, res, id) {
    await owner(req, id);
    const raw = await viewer(req, id);
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE[type]) throw httpError(415, 'unsupported_type');
    const parts = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 2 * 1048576) throw httpError(413, 'too_large'); parts.push(c); }
    if (!n) throw httpError(400, 'empty');
    const blob = seal(itemKey(raw, id), 'thumb|' + type, Buffer.concat(parts));
    fs.writeFileSync(path.join(dir, 'thumbs', id), blob);
    const it = itemOf(id);
    it.thumb = type;
    save('items', id, it);
    send(res, 200, { thumb: true }, CORS);
  }
  async function thumbGet(req, res, id) {
    const raw = await viewer(req, id);
    const it = itemOf(id);
    if (!it.thumb) throw httpError(404, 'no_thumbnail');
    let data;
    try { data = open(itemKey(raw, id), 'thumb|' + it.thumb, fs.readFileSync(path.join(dir, 'thumbs', id))); } catch { throw httpError(404, 'no_thumbnail'); }
    res.writeHead(200, { ...CORS, 'Content-Type': it.thumb, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  }
  async function commentsGet(req, res, id) {
    const raw = await viewer(req, id);
    const key = itemKey(raw, id);
    const it = itemOf(id);
    const list = it.comments.slice(-500).reverse().map((c) => {
      const d = openText(key, 'comment|' + c.id, c.enc);
      let v = {};
      try { v = JSON.parse(d); } catch {}
      return { id: c.id, t: c.t, name: v.name || 'Viewer', text: v.text || '' };
    });
    send(res, 200, { comments: list }, { ...CORS, 'Cache-Control': 'no-store' });
  }
  async function commentPost(req, res, id) {
    const raw = await viewer(req, id);
    limit(req, 'comment', L.commentsPer10Min, 10 * 60 * 1000);
    const b = await body(req);
    const text = clean(b.text, 1000);
    if (!text) throw httpError(400, 'text_required');
    const name = clean(b.name, 40) || 'Viewer';
    const it = itemOf(id);
    const cid = crypto.randomBytes(8).toString('base64url').slice(0, 10);
    it.comments.push({ id: cid, t: Date.now(), enc: sealText(itemKey(raw, id), 'comment|' + cid, JSON.stringify({ name, text })) });
    if (it.comments.length > 5000) it.comments.splice(0, it.comments.length - 5000);
    save('items', id, it);
    send(res, 201, { id: cid, t: Date.now(), name, text }, CORS);
  }
  async function commentDelete(req, res, id, cid) {
    await owner(req, id);
    const it = itemOf(id);
    const before = it.comments.length;
    it.comments = it.comments.filter((c) => c.id !== cid);
    if (it.comments.length === before) throw httpError(404, 'not_found');
    save('items', id, it);
    send(res, 200, { removed: cid }, CORS);
  }
  async function like(req, res, id) {
    await viewer(req, id);
    const b = await body(req);
    if (!CLIENT.test(String(b.client || ''))) throw httpError(400, 'bad_client');
    const it = itemOf(id);
    if (b.on === false) delete it.likes[who(b.client)];
    else it.likes[who(b.client)] = Date.now();
    save('items', id, it);
    send(res, 200, { likes: Object.keys(it.likes).length, liked: b.on !== false }, CORS);
  }
  // A view counts once per browser per day.
  async function view(req, res, id) {
    await viewer(req, id);
    const b = await body(req);
    if (!CLIENT.test(String(b.client || ''))) throw httpError(400, 'bad_client');
    const it = itemOf(id);
    const day = Math.floor(Date.now() / 86400000);
    const w = who(b.client);
    if (it.views[w] !== day) {
      it.views[w] = day;
      it.viewCount++;
      // Forget who watched on earlier days (the count stays).
      for (const k of Object.keys(it.views)) if (it.views[k] < day - 1) delete it.views[k];
      save('items', id, it);
    }
    send(res, 200, { views: it.viewCount }, CORS);
  }
  // Removing a video or stream removes its details too.
  function forget(id) {
    const it = load('items', id);
    if (!it) return;
    if (it.channel) {
      const c = load('channels', it.channel);
      if (c) { c.items = c.items.filter((x) => x.item !== id); save('channels', it.channel, c); }
    }
    fs.rmSync(file('items', id), { force: true });
    fs.rmSync(path.join(dir, 'thumbs', id), { force: true });
    cache.delete('items/' + id);
  }

  // segs: ['social', kind, id, what, sub]
  async function handle(req, res, segs, url) {
    const [, kind, id, what, sub] = segs;
    const m = req.method;
    if (kind === 'channel') {
      if (!id && m === 'POST') return channelCreate(req, res);
      if (!CHANNEL_ID.test(id || '')) throw httpError(404, 'not_found');
      if (!what && m === 'GET') return channelGet(req, res, id, url);
      if (!what && m === 'PATCH') return channelEdit(req, res, id);
      if (what === 'subscribe' && m === 'POST') return subscribe(req, res, id);
    }
    if (kind === 'item' && ITEM_ID.test(id || '')) {
      if (!what && m === 'GET') return itemGet(req, res, id, url);
      if (!what && m === 'PUT') return itemEdit(req, res, id);
      if (what === 'thumb' && m === 'PUT') return thumbPut(req, res, id);
      if (what === 'thumb' && m === 'GET') return thumbGet(req, res, id);
      if (what === 'comments' && !sub && m === 'GET') return commentsGet(req, res, id);
      if (what === 'comments' && !sub && m === 'POST') return commentPost(req, res, id);
      if (what === 'comments' && COMMENT_ID.test(sub || '') && m === 'DELETE') return commentDelete(req, res, id, sub);
      if (what === 'like' && m === 'POST') return like(req, res, id);
      if (what === 'view' && m === 'POST') return view(req, res, id);
    }
    throw httpError(404, 'not_found');
  }

  return { handle, forget };
}
