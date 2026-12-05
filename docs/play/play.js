(function () {
  'use strict';
  var API = (new URLSearchParams(location.search).get('api') || 'https://129-225-87-247.sslip.io').replace(/\/$/, '');
  var ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  var RELAY_ONLY = /[?&]relay=1/.test(location.search); // testing: connect only through the relay
  var T = window.__TAURI__;
  var $ = function (id) { return document.getElementById(id); };
  var art = function (id) { return 'https://cdn.cloudflare.steamstatic.com/steam/apps/' + id + '/header.jpg'; };
  var isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;

  function toast(t, ms) {
    var el = $('toast'); el.textContent = t; el.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(function () { el.classList.add('hidden'); }, ms || 5000);
  }
  function api(path, body) {
    var o = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
    return fetch(API + path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.error || 'error'); e.code = j.error; e.status = r.status; throw e; } return j; });
    });
  }

  // ---- where are we running? ------------------------------------------------------------------
  var mode = 'web';
  function applyMode() {
    document.querySelectorAll('.host-only').forEach(function (e) { e.classList.toggle('hidden', mode !== 'desktop'); });
    document.querySelectorAll('.web-only').forEach(function (e) { e.classList.toggle('hidden', mode !== 'web'); });
    if (mode === 'desktop') initHost();
  }
  if (T && T.core) T.core.invoke('platform').then(function (p) { mode = p; applyMode(); }, function () { mode = 'mobile'; applyMode(); });
  else applyMode();

  function showTab(name) {
    document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('on', t.id === 'tab-' + name); });
    document.querySelectorAll('.tabs button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === name); });
  }
  document.querySelectorAll('[data-tab]').forEach(function (b) { b.addEventListener('click', function (e) { e.preventDefault(); showTab(b.dataset.tab); }); });

  // ---- game cards ------------------------------------------------------------------------------
  function card(g) {
    var el = document.createElement('div');
    el.className = 'game';
    el.innerHTML = '<div class="art"><img alt="" loading="lazy"></div><div class="body"><b></b><div class="foot"><span class="badge"></span><button class="btn"></button></div></div>';
    var img = el.querySelector('img');
    img.src = art(g.appid);
    img.onerror = function () { var s = document.createElement('span'); s.textContent = g.name; img.replaceWith(s); };
    el.querySelector('b').textContent = g.name;
    var badge = el.querySelector('.badge'), btn = el.querySelector('button');
    if (g.hosts > 0) { badge.textContent = g.hosts === 1 ? '1 host ready' : g.hosts + ' hosts ready'; btn.textContent = 'Play'; }
    else { badge.textContent = 'No host online'; badge.classList.add('none'); btn.textContent = 'Play'; btn.classList.add('ghost'); }
    btn.onclick = function () { play(g); };
    return el;
  }
  function loadAvailable() {
    api('/blaze/available').then(function (j) {
      var box = $('available'); box.innerHTML = '';
      if (!j.games.length) { box.innerHTML = '<p class="muted">No games are being hosted right now. Search for a game to check, or come back soon.</p>'; return; }
      j.games.forEach(function (g) { box.appendChild(card(g)); });
      $('avail-note').textContent = 'Games on volunteer PCs that are online right now.';
    }).catch(function () { $('available').innerHTML = '<p class="muted">Could not reach Blaze. Check your connection.</p>'; });
  }
  loadAvailable();
  setInterval(function () { if (!session) loadAvailable(); }, 20000);

  $('search-form').onsubmit = function (e) {
    e.preventDefault();
    var q = $('q').value.trim(); if (!q) return;
    $('results-wrap').classList.remove('hidden');
    $('results-title').textContent = 'Results for "' + q + '"';
    var box = $('results'); box.innerHTML = '<p class="muted">Searching…</p>';
    api('/blaze/search?q=' + encodeURIComponent(q)).then(function (j) {
      box.innerHTML = '';
      if (!j.games.length) { box.innerHTML = '<p class="muted">No games found. Check the spelling.</p>'; return; }
      j.games.sort(function (a, b) { return b.hosts - a.hosts; }).forEach(function (g) { box.appendChild(card(g)); });
    }).catch(function () { box.innerHTML = '<p class="muted">Search is unavailable right now.</p>'; });
  };

  // ---- a play session ----------------------------------------------------------------------------
  var session = null, pc = null, dc = null, pollAbort = null;
  var REASONS = {
    ended: 'The host ended the session.', host_ended: 'The host ended the session.', connection_lost: 'The connection was lost.',
    time_limit: 'The session reached the host\'s time limit.', game_closed: 'The game was closed.', timeout: 'The session timed out.',
    host_unavailable: 'The host became unavailable.', game_did_not_start: 'The game did not start on the host\'s PC.', host_needs_permission: 'The host\'s PC isn\'t ready to share games yet. Try again later or choose another game.',
    player_did_not_answer: 'The connection could not be set up.', cancelled: 'The session was cancelled.',
  };
  function step(name, state) { var el = document.querySelector('[data-step=' + name + ']'); if (el) el.className = state || ''; }

  function play(g) {
    if (session) return;
    $('c-art').style.visibility = 'visible';
    $('c-art').onerror = function () { this.style.visibility = 'hidden'; };
    $('c-art').src = art(g.appid);
    $('c-title').textContent = g.name;
    $('c-msg').textContent = '';
    ['find', 'launch', 'link'].forEach(function (s) { step(s, ''); });
    step('find', 'on');
    $('connect').classList.remove('hidden');
    $('c-cancel').textContent = 'Cancel';
    api('/blaze/play', { appid: g.appid }).then(function (s) {
      session = { id: s.session, key: s.key, name: s.name || g.name, appid: g.appid, ice: s.iceServers && s.iceServers.length ? s.iceServers : ICE };
      step('find', 'done'); step('launch', 'on');
      $('c-msg').textContent = 'A host was found. Starting ' + session.name + ' on their PC…';
      startPeer();
      poll();
    }).catch(function (e) {
      step('find', '');
      $('c-msg').textContent = e.code === 'no_host' ? 'No host found. Nobody is offering this game right now. Try again later or choose another game.' : e.code === 'too_many_requests' ? 'Too many tries. Wait a minute and try again.' : 'Could not reach Blaze. Check your connection.';
      $('c-cancel').textContent = 'Close';
    });
  }

  function poll() {
    if (!session) return;
    var s = session;
    pollAbort = new AbortController();
    fetch(API + '/blaze/session/' + s.id + '/poll?key=' + encodeURIComponent(s.key), { signal: pollAbort.signal, cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('gone'); return r.json(); })
      .then(function (j) { j.messages.forEach(handle); if (session === s) poll(); })
      .catch(function (e) { if (session === s && e.name !== 'AbortError') setTimeout(poll, 2000); });
  }

  function handle(m) {
    if (m.type === 'status' && m.state === 'live') { step('launch', 'done'); step('link', 'on'); }
    if (m.type === 'status' && m.state === 'launching') $('c-msg').textContent = 'Starting ' + session.name + ' on the host\'s PC. Big games can take a minute…';
    if (m.type === 'signal' && m.data && m.data.type === 'ready') offer();
    if (m.type === 'signal' && m.data && m.data.type === 'answer') pc.setRemoteDescription({ type: 'answer', sdp: m.data.sdp }).catch(function () { finish('Could not set up the connection.'); });
    if (m.type === 'end') finish(REASONS[m.reason] || 'The session ended.');
  }

  var DEBUG = /[?&]debug=1/.test(location.search);
  function startPeer() {
    pc = new RTCPeerConnection({ iceServers: session.ice, iceTransportPolicy: RELAY_ONLY ? 'relay' : 'all' });
    if (DEBUG) {
      window.__blazePc = pc;
      pc.addEventListener('track', function (e) { console.log('[blaze] track ' + e.track.kind + ' streams ' + e.streams.length); });
      pc.oniceconnectionstatechange = function () { console.log('[blaze] ICE ' + pc.iceConnectionState); };
      pc.onicecandidate = function (e) { console.log('[blaze] local candidate ' + (e.candidate ? e.candidate.candidate : 'done')); };
    }
    pc.ontrack = function (e) {
      if (e.track.kind === 'audio') {
        var a = $('sound');
        a.srcObject = new MediaStream([e.track]);
        a.muted = soundOff;
        a.play().catch(function () { toast('Tap the game to turn on sound.'); });
        return;
      }
      var v = $('video');
      v.srcObject = e.streams[0] || new MediaStream([e.track]);
      v.play().catch(function () {});
    };
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.addTransceiver('video', { direction: 'recvonly' });
    dc = pc.createDataChannel('input', { ordered: true });
    dc.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (x) { return; }
      if (m.t === 'p') rtt = Math.round(performance.now() - m.ts);
      if (m.t === 'bye') finish(REASONS[m.reason] || 'The session ended.');
    };
    pc.onconnectionstatechange = function () { if (pc && pc.connectionState === 'failed') finish('Could not connect to the host. Their network may block direct connections.'); };
    $('video').onloadeddata = showStream;
  }

  // The host is ready: send our offer (video to receive, plus the input channel).
  function offer() {
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () {
      return new Promise(function (res) {
        if (pc.iceGatheringState === 'complete') return res();
        var t = setTimeout(res, 4000);
        pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
      });
    }).then(function () {
      step('launch', 'done'); step('link', 'on');
      $('c-msg').textContent = 'Connecting to the host…';
      return api('/blaze/signal', { session: session.id, role: 'player', key: session.key, data: { type: 'offer', sdp: pc.localDescription.sdp } });
    }).catch(function () { finish('Could not set up the connection.'); });
  }

  function leave() {
    if (!session) { $('connect').classList.add('hidden'); return; }
    api('/blaze/session/' + session.id + '/end', { key: session.key }).catch(function () {});
    finish('You left the game.');
  }
  $('c-cancel').onclick = leave;
  $('h-leave').onclick = leave;
  window.addEventListener('pagehide', function () {
    if (session && navigator.sendBeacon) navigator.sendBeacon(API + '/blaze/session/' + session.id + '/end', JSON.stringify({ key: session.key }));
  });

  function finish(msg) {
    if (!session) return;
    session = null;
    if (pollAbort) pollAbort.abort();
    try { if (dc) dc.close(); } catch (e) {}
    try { if (pc) pc.close(); } catch (e) {}
    pc = dc = null;
    $('video').srcObject = null;
    $('sound').srcObject = null;
    $('connect').classList.add('hidden');
    hideStream();
    toast(msg, 7000);
    loadAvailable();
  }

  // ---- the stream and input --------------------------------------------------------------------------
  var rtt = 0, statsTimer = null, idleTimer = null;
  function send(o) { if (dc && dc.readyState === 'open') dc.send(JSON.stringify(o)); }

  function showStream() {
    if (!session) return;
    $('connect').classList.add('hidden');
    $('stream').classList.remove('hidden');
    $('h-game').textContent = session.name;
    $('pad').classList.toggle('hidden', !isTouch);
    $('hint').textContent = isTouch ? 'Use the on-screen controls, or tap the game to click.' : 'Click the game to control it. Press Esc to free your mouse.';
    $('hint').style.opacity = 1;
    setTimeout(function () { $('hint').style.opacity = 0; }, 6000);
    var lastFrames = 0, lastT = performance.now();
    statsTimer = setInterval(function () {
      send({ t: 'p', ts: performance.now() });
      if (!pc) return;
      pc.getStats().then(function (rep) {
        var fps = null, pair = null, relayed = false;
        rep.forEach(function (r) {
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            var now = performance.now();
            fps = (r.framesDecoded - lastFrames) / ((now - lastT) / 1000);
            lastFrames = r.framesDecoded; lastT = now;
          }
          if (r.type === 'transport' && r.selectedCandidatePairId) pair = rep.get(r.selectedCandidatePairId);
        });
        if (pair) {
          var l = rep.get(pair.localCandidateId), rm = rep.get(pair.remoteCandidateId);
          relayed = (l && l.candidateType === 'relay') || (rm && rm.candidateType === 'relay');
        }
        if (fps !== null) $('h-stats').textContent = Math.max(0, Math.round(fps)) + ' fps' + (rtt ? ' · ' + rtt + ' ms' : '') + (relayed ? ' · relay' : '');
      });
    }, 1000);
    wake();
  }
  function hideStream() {
    $('stream').classList.add('hidden');
    clearInterval(statsTimer);
    if (document.pointerLockElement) document.exitPointerLock();
    if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    if (T && T.window) T.window.getCurrentWindow().setFullscreen(false).catch(function () {});
  }
  function wake() {
    $('stream').classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { $('stream').classList.add('idle'); }, 3000);
  }
  var streaming = function () { return !$('stream').classList.contains('hidden'); };

  // Where in the picture a point is (0..1), allowing for black bars.
  function videoPoint(cx, cy) {
    var v = $('video'), r = v.getBoundingClientRect();
    var vw = v.videoWidth || 16, vh = v.videoHeight || 9;
    var s = Math.min(r.width / vw, r.height / vh), w = vw * s, h = vh * s;
    var x = (cx - r.left - (r.width - w) / 2) / w, y = (cy - r.top - (r.height - h) / 2) / h;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  }

  var video = $('video');
  video.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'touch') return;
    wake();
    if (!document.pointerLockElement && !isTouch) {
      var p = videoPoint(e.clientX, e.clientY);
      if (p.inside) send({ t: 'm', x: p.x, y: p.y });
      video.requestPointerLock && video.requestPointerLock();
    }
    send({ t: 'b', b: e.button, d: true });
  });
  window.addEventListener('pointerup', function (e) { if (streaming() && e.pointerType !== 'touch') send({ t: 'b', b: e.button, d: false }); });
  video.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  window.addEventListener('pointermove', function (e) {
    if (!streaming() || e.pointerType === 'touch') return;
    wake();
    if (document.pointerLockElement) send({ t: 'r', dx: e.movementX, dy: e.movementY });
    else { var p = videoPoint(e.clientX, e.clientY); if (p.inside) send({ t: 'm', x: p.x, y: p.y }); }
  });
  video.addEventListener('wheel', function (e) { e.preventDefault(); send({ t: 'w', dy: -e.deltaY }); }, { passive: false });
  window.addEventListener('keydown', function (e) {
    if (!streaming()) return;
    e.preventDefault();
    if (!e.repeat) send({ t: 'k', c: e.code, d: true });
  });
  window.addEventListener('keyup', function (e) { if (streaming()) { e.preventDefault(); send({ t: 'k', c: e.code, d: false }); } });
  window.addEventListener('blur', function () { /* the host releases held keys when focus changes */ });

  // Taps on the picture are mouse clicks (touch screens).
  video.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'touch') return;
    var p = videoPoint(e.clientX, e.clientY); if (!p.inside) return;
    send({ t: 'm', x: p.x, y: p.y }); send({ t: 'b', b: 0, d: true });
    setTimeout(function () { send({ t: 'b', b: 0, d: false }); }, 60);
  });

  // ---- controllers: real gamepads and the on-screen pad ----------------------------------------------
  var vpad = { a: [0, 0, 0, 0], b: new Array(17).fill(false) };
  var lastPad = '';
  function padLoop() {
    requestAnimationFrame(padLoop);
    if (!streaming()) return;
    var a = vpad.a.slice(), b = vpad.b.slice();
    var gps = navigator.getGamepads ? navigator.getGamepads() : [];
    for (var i = 0; i < gps.length; i++) {
      var g = gps[i]; if (!g) continue;
      for (var k = 0; k < 4; k++) { var v = g.axes[k] || 0; if (Math.abs(v) > Math.abs(a[k])) a[k] = v; }
      for (var j = 0; j < Math.min(17, g.buttons.length); j++) b[j] = b[j] || g.buttons[j].pressed;
      break;
    }
    a = a.map(function (v) { return Math.abs(v) < 0.12 ? 0 : Math.round(v * 100) / 100; });
    var s = JSON.stringify([a, b]);
    if (s !== lastPad) { lastPad = s; send({ t: 'g', a: a, b: b }); wake(); }
  }
  requestAnimationFrame(padLoop);

  document.querySelectorAll('.pad [data-b]').forEach(function (btn) {
    var i = +btn.dataset.b;
    btn.addEventListener('pointerdown', function (e) { e.preventDefault(); vpad.b[i] = true; btn.classList.add('on'); btn.setPointerCapture(e.pointerId); });
    ['pointerup', 'pointercancel'].forEach(function (t) { btn.addEventListener(t, function () { vpad.b[i] = false; btn.classList.remove('on'); }); });
  });
  document.querySelectorAll('.pad .stick').forEach(function (st) {
    var idx = +st.dataset.stick * 2, knob = st.querySelector('i'), id = null;
    function move(e) {
      var r = st.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, rad = r.width / 2;
      var dx = (e.clientX - cx) / rad, dy = (e.clientY - cy) / rad, m = Math.hypot(dx, dy);
      if (m > 1) { dx /= m; dy /= m; }
      vpad.a[idx] = dx; vpad.a[idx + 1] = dy;
      knob.style.transform = 'translate(' + dx * rad * 0.6 + 'px,' + dy * rad * 0.6 + 'px)';
    }
    st.addEventListener('pointerdown', function (e) { e.preventDefault(); id = e.pointerId; st.setPointerCapture(id); move(e); });
    st.addEventListener('pointermove', function (e) { if (e.pointerId === id) move(e); });
    ['pointerup', 'pointercancel'].forEach(function (t) { st.addEventListener(t, function (e) { if (e.pointerId !== id) return; id = null; vpad.a[idx] = vpad.a[idx + 1] = 0; knob.style.transform = ''; }); });
  });
  $('h-pad').onclick = function () { $('pad').classList.toggle('hidden'); };
  var soundOff = false;
  try { soundOff = localStorage.getItem('blaze.sound') === 'off'; } catch (e) {}
  function showSound() { $('h-sound').textContent = soundOff ? '🔇' : '🔊'; $('h-sound').title = soundOff ? 'Sound off' : 'Sound on'; }
  showSound();
  $('h-sound').onclick = function () {
    soundOff = !soundOff;
    try { localStorage.setItem('blaze.sound', soundOff ? 'off' : 'on'); } catch (e) {}
    var a = $('sound'); a.muted = soundOff; if (!soundOff) a.play().catch(function () {});
    showSound();
  };
  // Browsers may block sound until the player interacts; any click on the game unblocks it.
  $('stream').addEventListener('pointerdown', function () { var a = $('sound'); if (a.srcObject && a.paused && !soundOff) a.play().catch(function () {}); });
  $('h-full').onclick = function () {
    if (T && T.window) { var w = T.window.getCurrentWindow(); w.isFullscreen().then(function (f) { w.setFullscreen(!f); }); return; }
    var el = $('stream');
    if (document.fullscreenElement) document.exitFullscreen(); else if (el.requestFullscreen) el.requestFullscreen().catch(function () {});
  };
  $('stream').addEventListener('pointermove', wake);

  // ---- hosting (desktop app) ----------------------------------------------------------------------------
  var hostReady = false, sessionSince = 0, sessTimer = null;
  function initHost() {
    if (hostReady) return; hostReady = true;
    var inv = T.core.invoke;
    function render(st) {
      $('t-host').checked = st.status.hosting;
      $('t-auto').checked = st.autostart;
      $('max-min').value = String(st.maxMinutes);
      renderStatus(st.status);
      var miss = st.missing || [];
      $('perm-card').classList.toggle('hidden', !miss.length);
      $('perm-screen').classList.toggle('hidden', miss.indexOf('screen') < 0);
      $('perm-access').classList.toggle('hidden', miss.indexOf('accessibility') < 0);
      $('perm-text').textContent = (miss.indexOf('screen') >= 0 ? 'Screen Recording lets Blaze show the game to players. ' : '') +
        (miss.indexOf('accessibility') >= 0 ? 'Accessibility lets players control the game. ' : '') +
        'In System Settings → Privacy & Security, remove Blaze from the list with –, add it again with + and switch it on. Then quit Blaze (menu bar → Quit) and open it again.';
      var ul = $('games'); ul.innerHTML = '';
      if (!st.steam) { $('games-note').textContent = 'Steam was not found on this PC. Blaze shares games installed through Steam.'; return; }
      if (!st.games.length) { $('games-note').textContent = 'No installed Steam games were found.'; return; }
      $('games-note').textContent = 'Choose which games players can play. Blaze finds games installed through Steam.';
      st.games.forEach(function (g) {
        var li = document.createElement('li');
        li.innerHTML = '<img alt=""><div><b></b><div class="meta"></div></div><label class="sw"><input type="checkbox"><span></span></label>';
        li.querySelector('img').src = art(g.appid);
        li.querySelector('img').onerror = function () { this.style.visibility = 'hidden'; };
        li.querySelector('b').textContent = g.name;
        var meta = li.querySelector('.meta');
        if (g.saves) meta.textContent = 'Saves protected' + (g.lastBackup ? ' · last copy ' + ago(g.lastBackup) : '');
        else { meta.textContent = 'Save location unknown: Blaze cannot protect this game\'s progress'; meta.className = 'meta warn'; }
        var cb = li.querySelector('input'); cb.checked = g.offered;
        cb.onchange = function () { inv('set_offered', { appid: g.appid, on: cb.checked }); };
        ul.appendChild(li);
      });
    }
    function renderStatus(s) {
      var text = {
        off: 'Hosting is off. Turn it on to let players stream your selected games.',
        waiting: 'Hosting is on. Waiting for players.',
        launching: 'A player is starting ' + s.game + '…',
        live: 'Someone is playing ' + s.game + '.',
        ending: 'Closing ' + s.game + ' and restoring your saves…',
        error: s.message || 'Cannot reach the Blaze service. Retrying…',
      }[s.state] || '';
      $('host-status').textContent = text;
      var inSession = s.state === 'launching' || s.state === 'live';
      $('session-card').classList.toggle('hidden', !inSession);
      if (inSession) {
        $('sess-title').textContent = (s.state === 'live' ? 'Playing: ' : 'Starting: ') + s.game;
        sessionSince = s.since;
        clearInterval(sessTimer);
        sessTimer = setInterval(function () { var d = Math.max(0, Math.floor(Date.now() / 1000 - sessionSince)); $('sess-time').textContent = ' · ' + Math.floor(d / 60) + ':' + String(d % 60).padStart(2, '0'); }, 1000);
      } else clearInterval(sessTimer);
    }
    function ago(t) { var d = Date.now() / 1000 - t; return d < 120 ? 'just now' : d < 7200 ? Math.round(d / 60) + ' min ago' : d < 172800 ? Math.round(d / 3600) + ' h ago' : Math.round(d / 86400) + ' days ago'; }
    function refresh() { inv('host_state').then(render); }
    $('t-host').onchange = function () { inv('set_hosting', { on: this.checked }).then(refresh); };
    $('t-auto').onchange = function () { var el = this; inv('set_autostart', { on: el.checked }).catch(function (e) { el.checked = !el.checked; toast(String(e)); }); };
    $('max-min').onchange = function () { inv('set_max_minutes', { minutes: +this.value }); };
    $('end-session').onclick = function () { inv('end_session'); };
    $('refresh-games').onclick = function () { inv('refresh_games').then(refresh); };
    $('perm-screen').onclick = function () { inv('request_permission', { kind: 'screen' }); };
    $('perm-access').onclick = function () { inv('request_permission', { kind: 'accessibility' }); };
    var lastFocus = 0;
    window.addEventListener('focus', function () { if (Date.now() - lastFocus > 3000) { lastFocus = Date.now(); refresh(); } });
    T.event.listen('host-status', function (e) { renderStatus(e.payload); });
    refresh();
  }
})();
