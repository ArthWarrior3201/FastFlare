(function () {
  'use strict';
  var API = (new URLSearchParams(location.search).get('api') || 'https://129-225-87-247.sslip.io').replace(/\/$/, '');
  var ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  var RELAY_ONLY = /[?&]relay=1/.test(location.search); // testing: connect only through the relay
  var T = window.__TAURI__;
  var $ = function (id) { return document.getElementById(id); };
  // Steam artwork; Epic and Xbox games use the Steam art the server matched by name (if any).
  var art = function (g) { var id = (g && (g.art || g.appid)) || g; return /^\d+$/.test(String(id)) ? 'https://cdn.cloudflare.steamstatic.com/steam/apps/' + id + '/header.jpg' : 'data:,'; };
  var storeOf = function (id) { return /^epic:/.test(id) ? 'Epic Games' : /^xbox:/.test(id) ? 'Xbox app' : 'Steam'; };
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
    img.src = art(g);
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
    $('c-art').src = art(g);
    $('c-title').textContent = g.name;
    $('c-msg').textContent = '';
    ['find', 'launch', 'link'].forEach(function (s) { step(s, ''); });
    step('find', 'on');
    $('connect').classList.remove('hidden');
    $('c-cancel').textContent = 'Cancel';
    api('/blaze/play', { appid: g.appid, name: g.name }).then(function (s) {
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
      // Show each picture as soon as it arrives instead of buffering for smoothness: the biggest
      // single cut in delay. (Browsers without these settings ignore them.)
      try { if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0; } catch (x) {}
      try { e.receiver.playoutDelayHint = 0; } catch (x) {}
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
    // Mouse movement goes on its own channel that never waits for lost packets: a newer position
    // replaces a lost one anyway, and clicks and keys aren't held up behind it.
    mdc = pc.createDataChannel('move', { ordered: false, maxRetransmits: 0 });
    dc.onopen = function () { resetQuality(); };
    dc.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (x) { return; }
      if (m.t === 'p') { rtt = Math.round(performance.now() - m.ts); if (m.enc !== undefined) hostEnc = { name: m.enc, gpu: !!m.gpu }; }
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
    try { if (mdc) mdc.close(); } catch (e) {}
    mdc = null;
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
  var rtt = 0, statsTimer = null, idleTimer = null, mdc = null, hostEnc = null, decodeWarned = false, decodeChecks = 0;
  function send(o) { if (dc && dc.readyState === 'open') dc.send(JSON.stringify(o)); }
  function sendMove(o) { if (mdc && mdc.readyState === 'open') mdc.send(JSON.stringify(o)); else send(o); }

  // ---- picture quality -----------------------------------------------------------------------------
  // Auto: 1080p on Full HD or sharper screens, else 720p, stepping down (to 360p) when the connection
  // struggles and back up when it recovers. A fixed choice keeps its resolution and only adapts bitrate.
  var HEIGHTS = [360, 480, 720, 1080, 1440, 2160];
  var KBPS = { 360: 1200, 480: 2000, 720: 4500, 1080: 8000, 1440: 14000, 2160: 25000 };
  var resChoice = 'auto';
  try { resChoice = localStorage.getItem('blaze.res') || 'auto'; } catch (e) {}
  function autoMax() { return Math.min(screen.width, screen.height) * (window.devicePixelRatio || 1) >= 1000 ? 1080 : 720; }
  function capH() { return resChoice === 'auto' ? autoMax() : +resChoice; }
  var q = { h: 720, kbps: 4500, good: 0, bad: 0, up: 0, lastLost: 0, lastRecv: 0, baseRtt: 0 }, lastQ = '';
  function sendQuality(force) {
    var k = q.h + ':' + Math.round(q.kbps);
    if (!force && k === lastQ) return;
    lastQ = k; send({ t: 'q', h: q.h, kbps: Math.round(q.kbps) }); showRes();
  }
  function resetQuality() { q.h = capH(); q.kbps = KBPS[q.h]; q.good = q.bad = q.up = 0; q.baseRtt = 0; sendQuality(true); }
  function stepRes(dir) { var i = HEIGHTS.indexOf(q.h) + dir; if (i < 0 || i >= HEIGHTS.length || HEIGHTS[i] > capH()) return false; q.h = HEIGHTS[i]; return true; }
  // Once a second: packet loss, and delay growing above its normal level (a queue building up
  // somewhere), mean too much data. React fast to trouble, recover slowly.
  function adapt(rep) {
    var lost = 0, recv = 0;
    rep.forEach(function (r) { if (r.type === 'inbound-rtp' && r.kind === 'video') { lost = r.packetsLost || 0; recv = r.packetsReceived || 0; } });
    var dl = lost - q.lastLost, dr = recv - q.lastRecv; q.lastLost = lost; q.lastRecv = recv;
    if (dr <= 0) return;
    var loss = dl / (dl + dr);
    if (rtt > 0) q.baseRtt = q.baseRtt ? Math.min(q.baseRtt * 1.002 + 0.1, rtt) : rtt;
    var queueing = rtt > 0 && rtt > q.baseRtt + Math.max(40, q.baseRtt);
    if (loss > 0.04 || queueing) {
      q.good = 0; q.up = 0; q.bad++;
      q.kbps = Math.max(300, q.kbps * 0.7);
      if (resChoice === 'auto' && q.bad >= 2 && q.kbps < KBPS[q.h] * 0.5 && stepRes(-1)) { q.kbps = Math.min(q.kbps * 1.3, KBPS[q.h]); q.bad = 0; }
    } else if (loss < 0.01 && !(rtt > q.baseRtt + 25)) {
      q.bad = 0; q.good++;
      if (q.good >= 3 && q.kbps < KBPS[q.h]) { q.kbps = Math.min(KBPS[q.h], q.kbps * 1.15); q.good = 0; }
      if (q.kbps >= KBPS[q.h] && ++q.up >= 10 && resChoice === 'auto' && stepRes(1)) { q.kbps = KBPS[q.h] * 0.6; q.up = 0; }
    }
    sendQuality(false);
  }
  // Is this browser decoding the game on the graphics card? Chrome/Edge say so in their stats
  // (powerEfficientDecoder). If not, hardware acceleration is probably off in the browser.
  var dec = { name: '', gpu: null };
  function checkDecoder(rep) {
    rep.forEach(function (r) {
      if (r.type !== 'inbound-rtp' || r.kind !== 'video' || !r.framesDecoded) return;
      if (typeof r.powerEfficientDecoder === 'boolean') dec.gpu = r.powerEfficientDecoder;
      if (r.decoderImplementation) dec.name = r.decoderImplementation;
    });
    if (dec.gpu === false && ++decodeChecks >= 4 && !decodeWarned) {
      decodeWarned = true;
      toast('Your browser is decoding the game without your graphics card, which adds delay. Turn on hardware acceleration in your browser settings (see the Blaze page for how).', 12000);
    }
    $('h-stats').title = 'Your decoder: ' + (dec.name || 'unknown') + (dec.gpu === null ? '' : dec.gpu ? ' (graphics card)' : ' (CPU)') +
      (hostEnc && hostEnc.name ? '\nHost encoder: ' + hostEnc.name : '');
  }
  function resLabel() { return resChoice === 'auto' ? 'Auto' : resChoice + 'p'; }
  function showRes() { $('h-res').textContent = resLabel(); }
  $('h-res').onclick = function (e) {
    e.stopPropagation();
    var m = $('res-menu');
    if (!m.classList.contains('hidden')) { m.classList.add('hidden'); return; }
    m.innerHTML = '';
    ['auto'].concat(HEIGHTS.slice().reverse().map(String)).forEach(function (v) {
      var b = document.createElement('button');
      b.textContent = v === 'auto' ? 'Auto (' + autoMax() + 'p)' : v + 'p' + (v === '2160' ? ' (4K)' : '');
      if (v === resChoice) b.className = 'on';
      b.onclick = function (ev) {
        ev.stopPropagation(); resChoice = v;
        try { localStorage.setItem('blaze.res', v); } catch (x) {}
        m.classList.add('hidden'); resetQuality();
        if (+v >= 1440) toast('Higher resolutions need a fast host PC. If it can\'t keep up, the picture drops from 60 to 30 fps.');
      };
      m.appendChild(b);
    });
    m.classList.remove('hidden');
  };
  document.addEventListener('pointerdown', function (e) { if (!e.target.closest || !e.target.closest('#res-menu')) $('res-menu').classList.add('hidden'); });

  function showStream() {
    if (!session) return;
    $('connect').classList.add('hidden');
    $('stream').classList.remove('hidden');
    $('h-game').textContent = session.name;
    $('pad').classList.toggle('hidden', !isTouch);
    $('hint').textContent = isPhone ? 'Tap ⛶ to play sideways in full screen. Touch the game to click (hold to keep holding).' : isTouch ? 'Use the on-screen controls, or touch the game to click.' : 'Click the game to control it. Press Esc to free your mouse.';
    showRes();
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
        adapt(rep);
        checkDecoder(rep);
        var vh = $('video').videoHeight;
        var gpuTag = hostEnc && hostEnc.name ? (hostEnc.gpu ? ' · GPU' : ' · CPU') : '';
        if (fps !== null) $('h-stats').textContent = (vh ? vh + 'p · ' : '') + Math.max(0, Math.round(fps)) + ' fps' + (rtt ? ' · ' + rtt + ' ms' : '') + gpuTag + (relayed ? ' · relay' : '');
      });
    }, 1000);
    wake();
  }
  function hideStream() {
    $('stream').classList.add('hidden');
    clearInterval(statsTimer);
    if (document.pointerLockElement) document.exitPointerLock();
    if (landscape) setLandscape(false);
    if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
    if (T && T.window && !isPhone) T.window.getCurrentWindow().setFullscreen(false).catch(function () {});
  }
  function wake() {
    $('stream').classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { $('stream').classList.add('idle'); }, 3000);
  }
  var streaming = function () { return !$('stream').classList.contains('hidden'); };

  // Where in the picture a point is (0..1), allowing for black bars.
  function videoPoint(cx, cy) {
    var v = $('video'), lx, ly, W, H;
    if (rotated()) { lx = cy; ly = innerWidth - cx; W = v.offsetWidth; H = v.offsetHeight; }
    else { var r = v.getBoundingClientRect(); lx = cx - r.left; ly = cy - r.top; W = r.width; H = r.height; }
    var vw = v.videoWidth || 16, vh = v.videoHeight || 9;
    var s = Math.min(W / vw, H / vh), w = vw * s, h = vh * s;
    var x = (lx - (W - w) / 2) / w, y = (ly - (H - h) / 2) / h;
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
    if (document.pointerLockElement) sendMove({ t: 'r', dx: e.movementX, dy: e.movementY });
    else { var p = videoPoint(e.clientX, e.clientY); if (p.inside) sendMove({ t: 'm', x: p.x, y: p.y }); }
  });
  video.addEventListener('wheel', function (e) { e.preventDefault(); send({ t: 'w', dy: -e.deltaY }); }, { passive: false });
  window.addEventListener('keydown', function (e) {
    if (!streaming()) return;
    e.preventDefault();
    if (!e.repeat) send({ t: 'k', c: e.code, d: true });
  });
  window.addEventListener('keyup', function (e) { if (streaming()) { e.preventDefault(); send({ t: 'k', c: e.code, d: false }); } });
  window.addEventListener('blur', function () { /* the host releases held keys when focus changes */ });

  // Touching the picture holds the mouse button for exactly as long as a finger is down, so
  // hold-to-jump games (Geometry Dash) and dragging work. Moving a finger moves the mouse.
  var held = {}, heldCount = 0;
  video.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'touch') return;
    var p = videoPoint(e.clientX, e.clientY); if (!p.inside) return;
    try { video.setPointerCapture(e.pointerId); } catch (x) {}
    held[e.pointerId] = true; heldCount++;
    send({ t: 'm', x: p.x, y: p.y });
    if (heldCount === 1) send({ t: 'b', b: 0, d: true });
  });
  video.addEventListener('pointermove', function (e) {
    if (e.pointerType !== 'touch' || !held[e.pointerId]) return;
    var p = videoPoint(e.clientX, e.clientY); sendMove({ t: 'm', x: p.x, y: p.y });
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (t) {
    video.addEventListener(t, function (e) {
      if (e.pointerType !== 'touch' || !held[e.pointerId]) return;
      delete held[e.pointerId]; heldCount = Math.max(0, heldCount - 1);
      if (!heldCount) send({ t: 'b', b: 0, d: false });
    });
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
      if (rotated()) { var t = dx; dx = dy; dy = -t; }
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
  // ---- landscape full screen on phones -------------------------------------------------------------
  // Real full screen turned sideways where the phone allows it (Android browsers); otherwise (iPhone,
  // the phone apps) the game view itself is turned sideways so it fills the screen horizontally.
  var isPhone = isTouch && Math.min(screen.width, screen.height) < 820;
  var landscape = false;
  function rotated() { return $('stream').classList.contains('rot'); }
  function layout() {
    var st = $('stream'), rot = landscape && innerHeight > innerWidth;
    st.classList.toggle('rot', rot);
    st.style.width = rot ? innerHeight + 'px' : '';
    st.style.height = rot ? innerWidth + 'px' : '';
    st.classList.toggle('land', landscape);
  }
  window.addEventListener('resize', layout);
  window.addEventListener('orientationchange', function () { setTimeout(layout, 150); });
  function setLandscape(on) {
    landscape = on;
    var el = document.documentElement;
    if (on) {
      var p;
      try { p = el.requestFullscreen ? el.requestFullscreen({ navigationUI: 'hide' }) : el.webkitRequestFullscreen ? el.webkitRequestFullscreen() : Promise.reject(); } catch (x) { p = Promise.reject(); }
      Promise.resolve(p).then(function () { return screen.orientation && screen.orientation.lock ? screen.orientation.lock('landscape') : null; })
        .catch(function () {}).then(layout);
    } else {
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (x) {}
      if (document.fullscreenElement) document.exitFullscreen().catch(function () {});
      layout();
    }
    layout();
  }
  $('h-full').onclick = function () {
    if (isPhone) { setLandscape(!landscape); return; }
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
      var stores = st.stores || (st.steam ? ['Steam'] : []);
      if (!stores.length) { $('games-note').textContent = 'No game launcher was found on this PC. Blaze shares games installed through Steam, Epic Games or the Xbox app.'; return; }
      if (!st.games.length) { $('games-note').textContent = 'No installed games were found in ' + stores.join(', ') + '.'; return; }
      $('games-note').textContent = 'Choose which games players can play. Found on this PC: ' + stores.join(', ') + '.';
      st.games.forEach(function (g) {
        var li = document.createElement('li');
        li.innerHTML = '<img alt=""><div><b></b><div class="meta"></div></div><label class="sw"><input type="checkbox"><span></span></label>';
        li.querySelector('img').src = art(g);
        li.querySelector('img').onerror = function () { this.style.visibility = 'hidden'; };
        li.querySelector('b').textContent = g.name;
        var meta = li.querySelector('.meta');
        var from = storeOf(g.appid) + ' · ';
        if (g.saves) meta.textContent = from + 'Saves protected' + (g.lastBackup ? ' · last copy ' + ago(g.lastBackup) : '');
        else { meta.textContent = from + 'Save location unknown: Blaze cannot protect this game\'s progress'; meta.className = 'meta warn'; }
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
