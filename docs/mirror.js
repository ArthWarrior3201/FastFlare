// Download links: serve from the FastFlare CDN when it has the exact current file (same name, size and checksum),
// otherwise from this site's own downloads folder. Used on the GitHub Pages site.
(function () {
  'use strict';
  var state = { ready: false, files: {}, used: [] };
  window.__ffMirror = state;
  if (!/\.github\.io$/.test(location.hostname) && !/[?&]mirror=1/.test(location.search)) return;

  function json(url, ms, key) {
    var ctl = window.AbortController ? new AbortController() : null;
    var t = ctl && setTimeout(function () { ctl.abort(); }, ms || 5000);
    // The CDN only answers when the key comes with the request (never in the address).
    return fetch(url, { cache: 'no-store', signal: ctl && ctl.signal, headers: key ? { 'X-FF-Key': key } : {} })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (j) { if (t) clearTimeout(t); return j; });
  }

  json('downloads/mirror.json').then(function (m) {
    if (!m || !m.base || !m.bundle || !m.key) return;
    state.key = m.key;
    var listUrl = m.base + '/cdn/' + m.bundle + '?list=1';
    return Promise.all([json(listUrl, 6000, m.key), json('downloads/shield.json'), json('downloads/blaze/blaze.json')]).then(function (r) {
      var cdn = {};
      ((r[0] && r[0].files) || []).forEach(function (f) { cdn[f.name.split('/').pop()] = f; });
      [r[1], r[2]].forEach(function (man) {
        ((man && man.files) || []).forEach(function (f) {
          var c = cdn[f.file];
          // Same name, size and checksum: the CDN copy is exactly this build.
          if (c && c.size === f.bytes && typeof c.crc32 === 'number' && typeof f.crc32 === 'number' && (c.crc32 >>> 0) === (f.crc32 >>> 0)) {
            state.files[f.file] = m.base + '/cdn/' + m.bundle + '/' + c.name.split('/').map(encodeURIComponent).join('/');
          }
        });
      });
      state.ready = true;
    });
  });

  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var mm = href.match(/(^|\/)downloads\/(?:[^?#]*\/)?([^/?#]+)$/);
    if (!mm) return;
    var url = state.files[mm[2]];
    if (!url) { state.used.push(mm[2] + ' site'); return; }
    e.preventDefault();
    state.used.push(mm[2] + ' cdn');
    // Post the key to the CDN; it answers with the file as a download.
    var form = document.createElement('form');
    form.method = 'post'; form.action = url; form.style.display = 'none';
    [['key', state.key], ['download', '1']].forEach(function (p) {
      var i = document.createElement('input'); i.type = 'hidden'; i.name = p[0]; i.value = p[1]; form.appendChild(i);
    });
    document.body.appendChild(form); form.submit(); setTimeout(function () { form.remove(); }, 1000);
  }, true);
})();
