// FastFlare Live CDN: plays protected videos. A <video> element can't add headers to its requests,
// so this worker does it: the page plays "__ffvideo/TOKEN", and each request (seeking included) is
// sent on to the CDN with the key in the X-FF-Key header. The key never appears in an address.
// Tokens live in this worker's cache (so they survive the worker being restarted) and are deleted
// when the page closes.
var CACHE = 'ff-live-tokens';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('message', function (e) {
  var d = e.data || {};
  var reply = function (v) { if (e.ports && e.ports[0]) e.ports[0].postMessage(v); };
  if (d.type === 'video' && /^[A-Za-z0-9_-]{8,64}$/.test(d.token)) {
    e.waitUntil(caches.open(CACHE).then(function (c) {
      return c.put('/__fftoken/' + d.token, new Response(JSON.stringify({ url: d.url, key: d.key })));
    }).then(function () { reply('ok'); }));
  } else if (d.type === 'forget' && /^[A-Za-z0-9_-]{8,64}$/.test(d.token)) {
    e.waitUntil(caches.open(CACHE).then(function (c) { return c.delete('/__fftoken/' + d.token); }).then(function () { reply('ok'); }));
  }
});

self.addEventListener('fetch', function (e) {
  var m = new URL(e.request.url).pathname.match(/\/__ffvideo\/([A-Za-z0-9_-]{8,64})$/);
  if (!m) return;
  e.respondWith(caches.open(CACHE).then(function (c) { return c.match('/__fftoken/' + m[1]); }).then(function (hit) {
    if (!hit) return new Response('', { status: 403 });
    return hit.json().then(function (t) {
      var h = { 'X-FF-Key': t.key };
      var range = e.request.headers.get('range');
      if (range) h.Range = range;
      return fetch(t.url, { headers: h, mode: 'cors', cache: 'no-store', credentials: 'omit' }).then(function (r) {
        var out = new Headers();
        ['content-type', 'content-length', 'content-range'].forEach(function (k) { var v = r.headers.get(k); if (v) out.set(k, v); });
        out.set('accept-ranges', 'bytes');
        return new Response(r.body, { status: r.status, statusText: r.statusText, headers: out });
      });
    });
  }).catch(function () { return new Response('', { status: 502 }); }));
});
