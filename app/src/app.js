(function () {
  'use strict';
  var T = window.__TAURI__;
  var invoke = T.core.invoke, listen = T.event.listen;
  var $ = function (id) { return document.getElementById(id); };
  var state = null, threats = [];

  function toast(text) {
    var t = $('toast'); t.textContent = text; t.classList.remove('hidden');
    clearTimeout(toast.t); toast.t = setTimeout(function () { t.classList.add('hidden'); }, 5000);
  }
  function go(page) {
    document.querySelectorAll('.page').forEach(function (p) { p.classList.toggle('on', p.id === 'page-' + page); });
    document.querySelectorAll('.side nav button').forEach(function (b) { b.classList.toggle('on', b.dataset.page === page); });
    if (page === 'vault') loadVault();
  }
  document.querySelectorAll('[data-page]').forEach(function (b) { b.onclick = function () { go(b.dataset.page); }; });
  document.querySelectorAll('[data-go]').forEach(function (b) { b.onclick = function () { go(b.dataset.go); }; });
  document.querySelectorAll('[data-open]').forEach(function (b) { b.onclick = function () { invoke('open_external', { url: b.dataset.open }); }; });
  var n = function (x) { return Number(x || 0).toLocaleString(); };
  function ago(secs) {
    if (!secs) return 'never';
    var d = Date.now() / 1000 - secs;
    if (d < 90) return 'just now';
    if (d < 3600) return Math.round(d / 60) + ' minutes ago';
    if (d < 86400) return Math.round(d / 3600) + ' hours ago';
    return Math.round(d / 86400) + ' days ago';
  }
  function dbDate(v) { if (!v) return ''; var s = String(v); return new Date(s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8)).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }); }

  function render(s) {
    state = s;
    $('t-realtime').checked = s.realtime;
    $('t-scam').checked = s.scam_block;
    $('t-dns').checked = s.safe_dns;
    $('t-auto').checked = s.autostart;
    $('blocked').textContent = n(s.blocked_downloads);
    $('q-count').textContent = s.quarantined ? s.quarantined : '';
    $('scam-count').textContent = s.scam_domains ? n(s.scam_domains) : 'thousands of';
    var web = s.scam_block || s.safe_dns;
    $('web-pill').textContent = s.scam_block && s.safe_dns ? 'Fully on' : web ? 'Partly on' : 'Off';
    $('web-pill').classList.toggle('on', web);
    if (s.signatures) {
      $('db-line').textContent = 'Threat data: ' + dbDate(s.db_version);
      $('db-card').textContent = n(s.signatures) + ' known threats and ' + n(s.scam_domains) + ' scam sites. Updated ' + dbDate(s.db_version) + ', checked ' + ago(s.db_checked) + '.';
    } else {
      $('db-line').textContent = s.updating ? 'Downloading threat data…' : 'Threat data not downloaded yet';
      $('db-card').textContent = s.updating ? 'Downloading the latest threat data…' : 'Not downloaded yet. Check your internet connection.';
    }
    var ls = s.last_scan;
    $('last-scan').textContent = ls ? (ls.kind.charAt(0).toUpperCase() + ls.kind.slice(1) + ' scan ' + ago(ls.finished) + ': ' + n(ls.files) + ' files, ' + (ls.threats ? ls.threats + ' threat(s) found.' : 'no threats.') + (ls.cancelled ? ' (stopped early)' : '')) : 'No scans yet.';

    var hero = $('hero');
    var problems = [];
    if (!s.realtime) problems.push('Real-time protection is off.');
    if (!s.signatures) problems.push('Threat data has not been downloaded yet.');
    hero.className = 'hero' + (problems.length ? (s.realtime ? ' warn' : ' bad') : '');
    $('hero-icon').textContent = problems.length ? '!' : '✓';
    $('hero-title').textContent = problems.length ? (s.realtime ? 'Almost ready' : 'Protection is off') : "You're protected";
    $('hero-text').textContent = problems.length ? problems.join(' ') : (web ? 'Real-time and web protection are on.' : 'Real-time protection is watching your downloads. Turn on web protection to block scam sites.');
  }
  function refresh() { return invoke('get_state').then(render); }

  // ---- toggles
  $('t-realtime').onchange = function () { invoke('set_realtime', { on: this.checked }).then(render); };
  $('t-auto').onchange = function () { var el = this; invoke('set_autostart', { on: el.checked }).then(render, function (e) { el.checked = !el.checked; toast(String(e)); }); };
  function elevated(el, cmd, label) {
    el.onchange = function () {
      var on = el.checked;
      el.disabled = true;
      $('web-msg').className = 'msg'; $('web-msg').textContent = 'Waiting for administrator permission…';
      invoke(cmd, { on: on }).then(function (s) {
        render(s);
        $('web-msg').textContent = label + (on ? ' is on. Reopen your browser if a blocked site is still open.' : ' is off.');
      }, function (e) {
        el.checked = !on;
        $('web-msg').className = 'msg err'; $('web-msg').textContent = String(e);
      }).finally(function () { el.disabled = false; });
    };
  }
  elevated($('t-scam'), 'set_scam_block', 'Scam site blocking');
  elevated($('t-dns'), 'set_safe_dns', 'Safe DNS');

  $('update-now').onclick = function () {
    var b = this; b.disabled = true; b.textContent = 'Checking…';
    invoke('update_now').then(function (s) { render(s); toast('Threat data is up to date.'); }, function (e) { toast(String(e)); })
      .finally(function () { b.disabled = false; b.textContent = 'Check for updates'; });
  };

  // ---- scanning
  function scanView(which) { ['scan-choose', 'scan-run', 'scan-done'].forEach(function (id) { $(id).classList.toggle('hidden', id !== which); }); }
  function startScan(kind, path) {
    go('scan');
    invoke('start_scan', { kind: kind, path: path || null }).then(function () {
      $('scan-title').textContent = { quick: 'Quick scan', full: 'Full scan', custom: 'Scanning folder' }[kind] + ' in progress…';
      $('s-files').textContent = '0'; $('s-threats').textContent = '0'; $('s-time').textContent = '0:00'; $('scan-current').textContent = '';
      scanView('scan-run');
    }, function (e) { toast(String(e)); });
  }
  document.querySelectorAll('[data-kind]').forEach(function (b) {
    b.onclick = function () {
      if (b.dataset.kind !== 'custom') return startScan(b.dataset.kind);
      invoke('pick_folder').then(function (p) { if (p) startScan('custom', p); });
    };
  });
  document.querySelectorAll('[data-quick]').forEach(function (b) { b.onclick = function () { startScan('quick'); }; });
  $('scan-cancel').onclick = function () { invoke('cancel_scan'); this.textContent = 'Stopping…'; };
  $('scan-again').onclick = function () { scanView('scan-choose'); };
  var clock = function (s) { s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  listen('scan-progress', function (e) {
    var p = e.payload;
    $('s-files').textContent = n(p.files); $('s-threats').textContent = n(p.threats); $('s-time').textContent = clock(p.seconds);
    if (p.current) $('scan-current').textContent = p.current;
  });
  function renderThreats() {
    var ul = $('threat-list'); ul.innerHTML = '';
    threats.forEach(function (t, i) {
      var li = document.createElement('li');
      li.innerHTML = '<div><b></b><div class="path"></div></div><button class="btn ghost">Quarantine</button>';
      li.querySelector('b').textContent = t.name;
      li.querySelector('.path').textContent = t.path;
      li.querySelector('button').onclick = function () { quarantine([t]).then(function () { threats.splice(i, 1); renderThreats(); }); };
      ul.appendChild(li);
    });
    $('q-all').classList.toggle('hidden', !threats.length);
    if (!threats.length && !$('scan-done').classList.contains('hidden') && $('done-title').dataset.had === '1') {
      $('done-title').textContent = 'All threats removed';
      $('done-text').textContent = 'Everything found has been moved to quarantine.';
    }
  }
  function quarantine(list) {
    return invoke('quarantine_files', { items: list.map(function (t) { return { path: t.path, name: t.name }; }) }).then(function (errors) {
      if (errors.length) toast(errors[0]); else toast(list.length === 1 ? 'Moved to quarantine.' : list.length + ' threats moved to quarantine.');
      refresh();
    });
  }
  $('q-all').onclick = function () { quarantine(threats).then(function () { threats = []; renderThreats(); }); };
  listen('scan-finished', function (e) {
    var r = e.payload, s = r.summary;
    threats = r.threats;
    $('scan-cancel').textContent = 'Stop Scan';
    $('done-title').dataset.had = threats.length ? '1' : '0';
    $('done-title').textContent = threats.length ? threats.length + (threats.length === 1 ? ' threat found' : ' threats found') : s.cancelled ? 'Scan stopped' : 'No threats found';
    $('done-text').textContent = 'Checked ' + n(s.files) + ' files in ' + clock(s.seconds) + '.' + (threats.length ? ' These files exactly match known malware. Move them to quarantine.' : '');
    renderThreats();
    scanView('scan-done');
    refresh();
  });

  // ---- link check
  $('link-form').onsubmit = function (ev) {
    ev.preventDefault();
    var url = $('link').value.trim(); if (!url) return;
    var v = $('verdict'); v.className = 'verdict'; v.innerHTML = '<p>Checking…</p>';
    invoke('check_link', { url: url }).then(function (r) {
      var title = { safe: 'Looks safe', suspicious: 'Be careful', scam: 'Scam website', dangerous: 'Dangerous website' }[r.verdict];
      v.className = 'verdict ' + r.verdict;
      v.innerHTML = '<h4></h4><div class="path"></div><ul></ul>';
      v.querySelector('h4').textContent = title;
      v.querySelector('.path').textContent = r.host;
      r.reasons.forEach(function (x) { var li = document.createElement('li'); li.textContent = x; v.querySelector('ul').appendChild(li); });
    }, function (e) { v.className = 'verdict suspicious'; v.textContent = String(e); });
  };

  // ---- quarantine page
  function loadVault() {
    invoke('quarantine_list').then(function (list) {
      var ul = $('vault'); ul.innerHTML = '';
      $('vault-empty').classList.toggle('hidden', list.length > 0);
      list.forEach(function (q) {
        var li = document.createElement('li');
        li.innerHTML = '<div><b></b><div class="path"></div></div><div class="row"><button class="btn ghost" data-a="restore">Restore</button><button class="btn" data-a="delete">Delete</button></div>';
        li.querySelector('b').textContent = q.threat;
        li.querySelector('.path').textContent = q.original + ' · ' + ago(q.time);
        li.querySelector('[data-a=delete]').onclick = function () { invoke('quarantine_delete', { id: q.id }).then(function () { loadVault(); refresh(); toast('Deleted permanently.'); }); };
        li.querySelector('[data-a=restore]').onclick = function () {
          if (!confirm('Restore this file? It matches known malware. Only restore it if you are certain it is safe.')) return;
          invoke('quarantine_restore', { id: q.id }).then(function (to) { loadVault(); refresh(); toast('Restored to ' + to); }, function (e) { toast(String(e)); });
        };
        ul.appendChild(li);
      });
    });
  }

  // ---- settings
  $('test-file').onclick = function () {
    invoke('create_test_file').then(function (p) {
      $('test-msg').className = 'msg';
      $('test-msg').textContent = 'Created ' + p + '. Real-time protection should quarantine it in a few seconds' + (state && state.realtime ? '.' : ' (turn real-time protection on first).');
    }, function (e) { $('test-msg').className = 'msg err'; $('test-msg').textContent = String(e); });
  };

  listen('realtime-threat', function (e) {
    toast('Blocked: ' + e.payload.name + ' in ' + e.payload.path.split(/[\\/]/).pop() + '. Moved to quarantine.');
    $('test-msg').textContent = '';
    refresh();
  });
  listen('state-changed', function (e) { render(e.payload); });
  listen('tray-scan', function () { startScan('quick'); });

  refresh();
  setInterval(refresh, 15000);
})();
