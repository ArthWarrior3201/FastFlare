'use strict'
/* FastFlare Mail app. Everything on screen is drawn here; the Java side (window.Native) only does what a
   page cannot: talk to the mail server, keep the sign-in safe, save files, notify and install updates. */
const $ = id => document.getElementById(id), root = $('root'), layers = $('layers')
const icon = n => `<svg aria-hidden="true"><use href="#ico-${n}"/></svg>`
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]))
const iconButton = (id, title, symbol) => `<button type="button" class="icon" id="${id}" aria-label="${title}">${icon(symbol)}</button>`
const brand = `<div class="brand">${icon('logo')}<b>Fast<span>Flare</span></b><em>Mail</em></div>`

/* ---------- Bridge ---------- */
// On Mac and Windows the same calls go to the desktop app (mailapp/desktop) instead of Java.
if (!window.Native && window.__TAURI__) window.Native = {
  call: (id, op, args) => window.__TAURI__.core.invoke('call', {op, args: JSON.parse(args)})
    .then(d => FF.reply(id, true, d), e => FF.reply(id, false, {status: -1, message: String(e)}))
}
const waiting = new Map()
let calls = 0
const native = (op, args = {}) => new Promise((resolve, reject) => {
  const id = ++calls
  waiting.set(id, {resolve, reject})
  Native.call(id, op, JSON.stringify(args))
})
const OFFLINE = 'You seem to be offline. Check your connection and try again.'
// open: works without being signed in. newPassword: what to remember once the server has accepted it.
async function api(path, data, extra) {
  const res = await native('request', {path, ...(data === undefined ? {} : {body: data}), ...extra})
  return checked(res)
}
function checked(res) {
  if (res.status === 0) throw Object.assign(Error(OFFLINE), {status: 0})
  if (res.status >= 200 && res.status < 300) return res.body || {}
  const detail = typeof res.body?.detail === 'string' ? res.body.detail : ''
  throw Object.assign(Error(detail || 'Something went wrong. Please try again.'), {status: res.status})
}

/* ---------- State ---------- */
let info = {}, user = null, folder = 'inbox', rows = [], more = false, counts = {}, query = '', serial = 0, loading = false, reading = null, openWhenReady = null, offline = false
const names = {inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts'}
const cache = {
  get() { try { return JSON.parse(localStorage.getItem('box')) } catch { return null } },
  set(v) { try { localStorage.setItem('box', JSON.stringify(v)) } catch {} },
  clear() { try { localStorage.clear() } catch {} }
}

/* ---------- Small helpers ---------- */
let toastTimer
function toast(text) {
  clearTimeout(toastTimer)
  $('toast').textContent = text
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden = true, 3600)
}
const person = s => {
  const m = String(s || '').match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/)
  return m ? {name: m[1] || m[2], address: m[2]} : {name: String(s || '').trim(), address: String(s || '').trim()}
}
const avatar = s => {
  const p = person(s), key = [...p.address].reduce((a, c) => a + c.charCodeAt(0), 0)
  return `<span class="avatar c${key % 4}" aria-hidden="true">${esc(([...p.name.replace(/[^\p{L}\p{N}]/gu, '')][0] || '?').toUpperCase())}</span>`
}
function when(s, full) {
  const d = new Date(String(s).replace(' ', 'T') + 'Z'), now = new Date()
  if (full) return d.toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit'})
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? {month: 'short', day: 'numeric'} : {year: 'numeric', month: 'short', day: 'numeric'})
}
const size = n => n < 1048576 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(1) + ' MB'
const landscape = () => `<div class="sky" aria-hidden="true"><svg viewBox="0 0 900 1600" preserveAspectRatio="xMidYMid slice">${Array.from({length: 110}, (_, i) =>
  `<circle cx="${(i * 531 + 41) % 900}" cy="${(i * i * 47 + i * 13) % 1150}" r="${i % 9 === 0 ? 2 : 1.1}" opacity="0.${i % 7 + 2}"/>`).join('')}</svg><svg class="horizon" viewBox="0 0 1600 520" preserveAspectRatio="xMidYMax slice"><use href="#horizon"/></svg></div>`
const empty = (title, text, symbol) => `<div class="empty"><div>${icon(symbol)}</div><h2>${title}</h2><p>${text}</p></div>`

/* ---------- Layers (pages and sheets) with the phone's back button ---------- */
const stack = []
function layer(html, onBack) {
  const el = document.createElement('div')
  el.innerHTML = html
  layers.append(el)
  $('toast').hidden = true
  document.activeElement?.blur()
  const entry = {el, onBack, close() { const i = stack.indexOf(entry); if (i >= 0) stack.splice(i, 1); el.remove() }}
  stack.push(entry)
  return entry
}
const closeAll = () => { while (stack.length) stack[stack.length - 1].close() }
function sheet(html) {
  const l = layer(`<div class="shade"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`)
  l.el.firstChild.onclick = e => { if (e.target === l.el.firstChild) back() }
  return l
}
function back() {
  const top = stack[stack.length - 1]
  if (!top) {
    if (user?.uid > 0 && query) { query = ''; if ($('q')) $('q').value = ''; load(true); return true }
    if (user?.uid > 0 && folder !== 'inbox') { show('inbox'); return true }
    if (!user && ($('stage')?.dataset.mode === 'forgot' || $('entry')?.dataset.mode === 'signup')) { gate('signin'); return true }
    return false
  }
  if (top.locked) return true
  if (top.onBack) top.onBack(); else top.close()
  return true
}

/* ---------- Pieces the account forms share ---------- */
const MIN = 12
const secret = (id, label, hint = '', use = 'current') => `<label class="t" for="${id}">${label}</label>
  <div class="field">${icon('lock')}<input id="${id}" type="password" autocomplete="${use === 'off' ? 'off' : use + '-password'}" maxlength="${use === 'off' ? 512 : 1024}" placeholder="${hint}">
  <button type="button" class="icon" data-eye="${id}" aria-label="Show what you typed">${icon('eye')}</button></div>`
const contactField = `<label class="t" for="email">Contact email</label><div class="field">${icon('mail')}<input id="email" type="email" autocomplete="email" maxlength="254" placeholder="you@example.com"></div>`
const questionFields = (saved = false) => `<label class="t" for="question">Security question</label>
  <div class="field pick"><select id="question"><option value="">Loading questions…</option></select>${icon('down')}</div>
  ${secret('answer', 'Security answer', 'Enter a private answer', 'off')}
  <small class="hint">${saved ? '' : 'You need this to reset a forgotten password. '}Capital letters don't matter.${saved ? '' : ' Keep the question and answer somewhere private.'}</small>`
document.addEventListener('click', e => {
  const b = e.target.closest('[data-eye]')
  if (!b) return
  const field = $(b.dataset.eye), hide = field.type === 'text'
  field.type = hide ? 'password' : 'text'
  b.innerHTML = icon(hide ? 'eye' : 'hide')
  b.setAttribute('aria-label', hide ? 'Show what you typed' : 'Hide what you typed')
})
let questions = null
async function loadQuestions() {
  const box = $('question')
  try {
    if (!questions) questions = await api('/api/recovery/questions', undefined, {open: true})
    if (!box.isConnected) return
    box.innerHTML = '<option value="">Choose a question</option>' + questions.map(q => `<option>${esc(q)}</option>`).join('')
  } catch {
    if (!box.isConnected) return
    box.innerHTML = '<option value="">Waiting for a connection…</option>'
    setTimeout(() => { if (box.isConnected) loadQuestions() }, 4000)
  }
}
const emailOK = s => /^\S+@\S+\.\S{2,}$/.test(s)
const same = (a, b) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase()
const fail = text => { $('error').textContent = text; $('error').hidden = false; $('error').scrollIntoView({block: 'nearest'}) }
/* Returns what is wrong with a question and answer, or nothing. */
const questionProblem = password => !$('question').value ? 'Choose a security question.' : !$('answer').value.trim() ? 'Enter your security answer.'
  : same($('answer').value, password) ? 'Use an answer that is different from your password.' : ''
const newPasswordProblem = () => $('newPass').value.length < MIN ? `Use a new password of at least ${MIN} characters.` : $('newPass').value !== $('confirmPass').value ? "The two passwords don't match." : ''

/* ---------- Sign in and sign up ---------- */
function gate(mode, message, name = '') {
  user = null
  closeAll()
  const up = mode === 'signup', wait = CONFIG.signup === 'waitlist'
  root.innerHTML = `<div class="gate">${landscape()}<section class="auth">${brand}<div class="card">
    <h1>${up ? (wait ? 'Request an account' : 'Create your account') : 'Welcome back'}</h1>
    <p>${up ? (wait ? 'Choose an address and password. You can sign in to check your request while we review it.' : 'Choose your address and a password.') : 'Sign in to your FastFlare account.'}</p>
    <form id="entry" data-mode="${mode}" novalidate>
    ${up ? `<label class="t" for="name">Full name</label><div class="field">${icon('user')}<input id="name" autocomplete="name" maxlength="80" placeholder="Your name"></div>${contactField}` : ''}
    <label class="t" for="username">${up ? 'Your new address' : 'Email or username'}</label>
    <div class="field">${icon('mail')}<input id="username" autocomplete="username" maxlength="254" value="${esc(name)}" placeholder="${up ? 'username' : 'Enter your username or email'}" autocapitalize="none" autocorrect="off" spellcheck="false">${up ? `<span class="suffix" id="suffix">@${esc(CONFIG.domain)}</span>` : ''}</div>
    ${secret('password', 'Password', up ? `At least ${MIN} characters` : 'Enter your password', up ? 'new' : 'current')}
    ${up ? questionFields() : '<button type="button" class="link" id="forgot">Forgot password?</button>'}
    <label class="check"><span>Keep me signed in</span><input id="stay" class="switch" type="checkbox" checked></label>
    <div id="error" class="error" role="alert" ${message ? '' : 'hidden'}>${esc(message)}</div>
    <button class="primary" id="go">${up ? (wait ? 'Request an account' : 'Create account') : 'Sign in'} ${icon('arrow')}</button></form></div>
    <div class="below">${up ? '<button id="swap">Back to sign in</button>' : CONFIG.signup === 'closed' ? '' : `New to FastFlare? <button id="swap">${wait ? 'Request an account' : 'Create an account'}</button>`}</div></section></div>`
  if ($('swap')) $('swap').onclick = () => gate(up ? 'signin' : 'signup')
  if (up) { $('username').oninput = () => $('suffix').hidden = $('username').value.includes('@'); loadQuestions() }
  else $('forgot').onclick = () => forgot($('username').value.trim())
  if (info.desktop) $(up ? 'name' : name ? 'password' : 'username').focus()
  $('entry').onsubmit = async e => {
    e.preventDefault()
    const data = {username: $('username').value.trim(), password: $('password').value}
    if (up) Object.assign(data, {name: $('name').value.trim(), email: $('email').value.trim(), question: $('question').value, answer: $('answer').value})
    if (up && !data.name) return fail('Enter your name.')
    if (up && !emailOK(data.email)) return fail('Enter a contact email address we can reach you on.')
    if (!data.username) return fail(up ? 'Choose a username.' : 'Enter your email or username.')
    if (!data.password) return fail('Enter your password.')
    if (up && data.password.length < MIN) return fail(`Use a password of at least ${MIN} characters.`)
    if (up && questionProblem(data.password)) return fail(questionProblem(data.password))
    $('go').disabled = true
    $('error').hidden = true
    try {
      checked(await native('signin', {path: up ? CONFIG.signupPath : '/api/login', body: data, stay: $('stay').checked}))
      info.stay = $('stay').checked
      await enter()
    } catch (err) {
      if (!$('entry')) return toast(err.message)
      fail(up && [404, 405, 422].includes(err.status) ? 'Sign-up has changed. Please update the app and try again.' : err.message)
      $('go').disabled = false
    }
  }
}

/* A card with one form in it, for the recovery steps below. */
function card(where, title, text, fields, action, onsubmit, below = '') {
  where.innerHTML = `<div class="card"><h1>${title}</h1><p>${text}</p><form id="entry" data-mode="${where.dataset.mode || ''}" novalidate>${fields}
    <div id="error" class="error" role="alert" hidden></div><button class="primary" id="go">${action} ${icon('arrow')}</button></form></div>${below}`
  $('entry').onsubmit = async e => {
    e.preventDefault()
    $('error').hidden = true
    $('go').disabled = true
    try { await onsubmit() }
    catch (err) { if ($('error')) fail(err.message) }
    if ($('go')) $('go').disabled = false
  }
  if (info.desktop) $('entry').querySelector('input').focus()
}
const note = (where, title, text, action, go) => {
  where.innerHTML = `<div class="card"><h1>${title}</h1><p>${esc(text)}</p><button class="primary" id="go">${action}</button></div>`
  $('go').onclick = go
}
function stage(mode) {
  root.innerHTML = `<div class="gate">${landscape()}<section class="auth">${brand}<div id="stage" data-mode="${mode}"></div></section></div>`
  return $('stage')
}

/* Forgot password: name, then question and answer, then a new password. */
function forgot(name = '') {
  user = null
  closeAll()
  const at = stage('forgot'), leave = '<div class="below"><button id="swap">Back to sign in</button></div>'
  const ready = () => { $('swap').onclick = () => gate('signin', '', name) }
  card(at, 'Forgot password?', 'Enter your FastFlare address. You will need the security question and answer you saved.',
    `<label class="t" for="username">Email or username</label><div class="field">${icon('mail')}<input id="username" autocomplete="username" maxlength="254" value="${esc(name)}" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="Enter your username or email"></div>`,
    'Continue', async () => {
      name = $('username').value.trim()
      if (!name) return fail('Enter your email or username.')
      card(at, 'Verify your identity', 'Choose your saved question and enter the answer. Five wrong answers lock password reset for 24 hours.', questionFields(true), 'Verify answer', async () => {
        const problem = questionProblem('')
        if (problem) return fail(problem)
        try { await api('/api/recovery/verify', {username: name, question: $('question').value, answer: $('answer').value}, {open: true}) }
        catch (e) {
          if (e.status === 423) return note(at, 'Reset locked', e.message, 'Back to sign in', () => gate('signin', '', name))
          throw e
        }
        card(at, 'Choose a new password', `Use at least ${MIN} characters. This step expires in 10 minutes.`,
          secret('newPass', 'New password', `At least ${MIN} characters`, 'new') + secret('confirmPass', 'Confirm password', 'Type it again', 'new'), 'Reset password', async () => {
            if (newPasswordProblem()) return fail(newPasswordProblem())
            try { await api('/api/recovery/reset', {username: name, password: $('newPass').value}, {open: true}) }
            catch (e) {
              if (e.status === 403) return note(at, 'Reset expired', 'That took a little too long. Please start again.', 'Start again', () => forgot(name))
              if (e.status === 423) return note(at, 'Reset locked', e.message, 'Back to sign in', () => gate('signin', '', name))
              throw e
            }
            note(at, 'Password updated', 'Sign in with your new password.', 'Sign in', () => gate('signin', '', name))
          }, leave)
        ready()
      }, leave)
      ready()
      loadQuestions()
    }, leave)
  ready()
}

/* The server can ask for something before it opens the inbox. */
function required() {
  closeAll()
  if (user.required_action !== 'ADD_SECURITY_QUESTION') {
    note(stage('required'), 'Please update the app', 'Your account needs a step that this version of FastFlare Mail does not have yet.', 'Check for updates', () => checkUpdate(true))
    return
  }
  const at = stage('required'), contact = user.needs_contact
  card(at, 'Secure your account', 'Set a security question and choose a new password to continue.',
    `<b class="address">${esc(user.alias + '@' + user.domain)}</b>` + secret('current', 'Current password', 'Enter your password') + (contact ? contactField : '') + questionFields() +
    secret('newPass', 'New password', `At least ${MIN} characters`, 'new') + secret('confirmPass', 'Confirm new password', 'Type it again', 'new'), 'Save and continue', async () => {
      const now = $('current').value, next = $('newPass').value, email = contact ? $('email').value.trim() : undefined
      if (!now) return fail('Enter your current password.')
      if (contact && !emailOK(email)) return fail('Enter a contact email address we can reach you on.')
      const problem = questionProblem(next) || newPasswordProblem() || (next === now ? 'Choose a new password that is different from your current one.' : '') || questionProblem(now)
      if (problem) return fail(problem)
      try { await api('/api/recovery/setup', {question: $('question').value, answer: $('answer').value, password: now, new_password: next, ...(contact ? {email} : {})}, {newPassword: next}) }
      catch (e) { if (e.status === 401) return signedOut(); throw e }
      await enter()
      toast('Your account is secured')
    }, '<div class="below"><button id="swap">Log out</button></div>')
  $('swap').onclick = logout
  loadQuestions()
}

/* Account security: set or replace the question later on. */
function security() {
  const l = layer(`<section class="page up"><header>${iconButton('shut', 'Close', 'close')}<h2>Account security</h2></header><div class="scroll plain"><div id="stage" data-mode="security"></div></div></section>`)
  l.el.querySelector('#shut').onclick = back
  const at = l.el.querySelector('#stage')
  card(at, 'Password recovery', 'Set or replace the question that lets you reset a forgotten password.', secret('current', 'Current password', 'Enter your password') + questionFields(), 'Save security question', async () => {
    if (!$('current').value) return fail('Enter your current password.')
    if (questionProblem($('current').value)) return fail(questionProblem($('current').value))
    try { await api('/api/recovery/setup', {question: $('question').value, answer: $('answer').value, password: $('current').value}) }
    catch (e) { if (e.status === 401) return signedOut(); throw e }
    l.close()
    toast('Security question saved')
  })
  loadQuestions()
}

/* Decides where a signed-in person belongs: a required step, their inbox, or the page about their request. */
async function enter() {
  user = await api('/api/me')
  if (user.required_action) return required()
  if (user.uid > 0) { cache.set({...(cache.get() || {}), user}); mailbox(); native('ready').catch(() => {}); return }
  review()
}
let reviewTimer
function review() {
  clearTimeout(reviewTimer)
  const denied = user.status === 'denied'
  root.innerHTML = `<div class="gate">${landscape()}<section class="auth">${brand}<div class="card"><p>Request #${esc(user.id)}</p>
    <h1>${denied ? 'Request denied' : 'Your account is being reviewed'}</h1><b class="address">${esc(user.alias + '@' + user.domain)}</b>
    <p>${denied ? 'Your request was denied. No account was created.' : 'Your inbox opens here by itself once your account is approved. You can close the app and come back later.'}</p>
    <button class="quiet" id="safe">${icon('lock')}Account security</button><button class="quiet" id="out">${icon('logout')}Log out</button></div></section></div>`
  $('safe').onclick = security
  $('out').onclick = logout
  if (denied) return
  const id = user.id
  const poll = async () => {
    if (user?.id !== id || user.uid > 0) return
    try {
      const next = await api('/api/me')
      if (user?.id !== id) return
      if (next.required_action) { user = next; return required() }
      if (next.uid > 0) { user = next; toast('Your account is approved'); return enter() }
      if (next.status !== 'pending') { user = next; return review() }
    } catch (e) { if (e.status === 401) return signedOut() }
    reviewTimer = setTimeout(poll, 5000)
  }
  reviewTimer = setTimeout(poll, 5000)
}
async function logout() {
  clearTimeout(reviewTimer)
  await native('logout').catch(() => {})
  cache.clear()
  rows = []; counts = {}; folder = 'inbox'; query = ''; reading = null
  gate('signin')
}
async function signedOut() {
  clearTimeout(reviewTimer)
  await native('forget').catch(() => {})
  cache.clear()
  rows = []; counts = {}; folder = 'inbox'; query = ''; reading = null
  gate('signin', 'Please sign in again.')
}

/* ---------- Mailbox ---------- */
function mailbox() {
  root.innerHTML = `<div class="app"><header><div class="bar">${brand}<span class="space"></span>${info.desktop ? iconButton('again', 'Refresh', 'refresh') : ''}<button class="icon" id="me" aria-label="Your account">${avatar(user.name)}</button></div>
    <form class="field search" id="find">${icon('search')}<input id="q" type="search" enterkeyhint="search" placeholder="Search inbox" aria-label="Search mail" autocomplete="off">${iconButton('clear', 'Clear search', 'close')}</form></header>
    <div class="notice" id="notice" hidden></div>
    <div class="list" id="list"><div class="pull" id="pull">${icon('refresh')}</div><div id="rows"></div></div>
    <nav class="tabs"><button class="primary fab" id="new">${icon('write')}Compose</button>${Object.entries(names).map(([k, v]) => `<button data-folder="${k}"><span>${icon(k)}<i hidden></i></span>${v}</button>`).join('')}</nav></div>
    <div class="split">${landscape()}${empty('Select a message', 'Choose a message from the list to read it here.', 'mail')}</div>`
  $('clear').hidden = true
  $('me').onclick = account
  if ($('again')) $('again').onclick = async () => { $('again').classList.add('spin'); await load(true); $('again')?.classList.remove('spin') }
  $('new').onclick = () => compose()
  document.querySelectorAll('[data-folder]').forEach(b => b.onclick = () => show(b.dataset.folder))
  let typing
  $('q').oninput = () => { clearTimeout(typing); $('clear').hidden = !$('q').value; typing = setTimeout(() => { query = $('q').value.trim(); load(true) }, 260) }
  $('find').onsubmit = e => { e.preventDefault(); $('q').blur() }
  $('clear').onclick = () => { $('q').value = ''; $('clear').hidden = true; query = ''; load(true) }
  $('list').onscroll = () => { if (more && !loading && $('list').scrollTop + $('list').clientHeight > $('list').scrollHeight - 500) load(false) }
  $('rows').onclick = e => { const b = e.target.closest('.row'); if (b) open(Number(b.dataset.id)) }
  pullToRefresh()
  const saved = cache.get()
  if (folder === 'inbox' && saved?.rows && !rows.length) { rows = saved.rows; counts = saved.counts || {} }
  paint()
  load(true)
  checkUpdate(false)
}
function show(f) {
  if (f === folder && !query) { $('list').scrollTo({top: 0, behavior: 'smooth'}); return load(true) }
  folder = f; query = ''; rows = []; more = false
  $('q').value = ''; $('clear').hidden = true
  $('q').placeholder = 'Search ' + names[f].toLowerCase()
  $('list').scrollTop = 0
  paint(true)
  return load(true)
}
const rowHTML = m => {
  const who = folder === 'inbox' ? m.sender : m.recipient
  return `<button class="row${m.seen ? '' : ' unread'}${reading === m.id ? ' on' : ''}" data-id="${m.id}">${avatar(who)}<span class="sum">
    <span class="line"><b>${folder === 'inbox' ? '' : 'To '}${esc(person(who).name || (folder === 'inbox' ? 'Unknown sender' : 'no one yet'))}</b><time>${when(m.created)}</time></span>
    <span class="line"><strong>${esc(m.subject || '(No subject)')}</strong>${m.attached ? icon('clip') : ''}</span><small>${esc((m.preview || 'No message text').replace(/\s+/g, ' '))}</small></span></button>`
}
function paint(busy) {
  if (!$('rows')) return
  document.querySelectorAll('[data-folder]').forEach(b => {
    b.classList.toggle('active', b.dataset.folder === folder)
    const n = counts[b.dataset.folder], badge = b.querySelector('i')
    badge.hidden = !n
    badge.textContent = n > 99 ? '99+' : n || ''
    b.setAttribute('aria-label', names[b.dataset.folder] + (n ? `, ${n} ${b.dataset.folder === 'inbox' ? 'unread' : 'saved'}` : ''))
  })
  $('rows').innerHTML = rows.length ? rows.map(rowHTML).join('') + (more ? `<div class="more spin">${icon('refresh')}</div>` : '')
    : busy || loading ? '<div class="ghost"><i></i><div><i></i><i></i></div></div>'.repeat(7)
    : offline ? empty("Can't load mail", info.desktop ? 'Choose Retry above.' : 'Pull down to try again.', 'cloud')
    : query ? empty('No results', 'Try another search.', 'search')
    : empty('No messages', {inbox: 'New mail will appear here.', sent: 'Messages you send will appear here.', drafts: 'Saved messages will appear here.'}[folder], folder)
}
async function load(fresh) {
  const id = ++serial, at = {folder, query}
  loading = true
  try {
    const r = await api('/api/mail?' + new URLSearchParams({folder, offset: fresh ? 0 : rows.length, q: query}))
    if (id !== serial) return
    const seen = new Set()
    rows = (fresh ? r.rows : rows.concat(r.rows)).filter(m => !seen.has(m.id) && seen.add(m.id))
    more = r.more
    counts = r.counts
    offline = false
    if (at.folder === 'inbox' && !at.query && fresh) {
      cache.set({user, rows, counts})
      native('listed', {newest: rows[0]?.id || 0}).catch(() => {})
    }
    loading = false
    notice()
    paint()
    if (openWhenReady) { const mid = openWhenReady; openWhenReady = null; open(mid) }
  } catch (e) {
    if (id !== serial) return
    loading = false
    if (e.status === 401) return signedOut()
    if (e.status === 403) { // a required step or a changed account; never loop back into the same refusal
      const me = await api('/api/me').catch(() => null)
      if (me && (me.required_action || me.uid <= 0)) { user = me; closeAll(); return me.required_action ? required() : review() }
    }
    offline = e.status === 0
    notice()
    more = false
    paint()
    if (!offline) toast(e.message)
  }
}
function notice() {
  const el = $('notice')
  if (!el) return
  el.hidden = !offline && !info.update
  if (offline) el.innerHTML = `${icon('cloud')}<span>You're offline. Showing saved mail.</span><button id="retry">Retry</button>`
  else if (info.update) el.innerHTML = `${icon('update')}<span>Version ${esc(info.update.versionName)} is ready</span><button id="see">Update</button>`
  if ($('retry')) $('retry').onclick = () => load(true)
  if ($('see')) $('see').onclick = updateSheet
}
function pullToRefresh() {
  const list = $('list'), pull = $('pull')
  let from = null, moved = 0
  list.addEventListener('touchstart', e => { from = list.scrollTop <= 0 ? e.touches[0].clientY : null; moved = 0 }, {passive: true})
  list.addEventListener('touchmove', e => {
    if (from === null) return
    moved = Math.max(0, Math.min(90, (e.touches[0].clientY - from) * .45))
    if (list.scrollTop > 0) moved = 0
    $('rows').style.transform = moved ? `translateY(${moved}px)` : ''
    pull.style.transform = `translateY(${moved}px) rotate(${moved * 4}deg)`
  }, {passive: true})
  const end = async () => {
    if (from === null) return
    from = null
    const go = moved > 56
    $('rows').style.transition = pull.style.transition = 'transform .2s'
    if (go) {
      $('rows').style.transform = pull.style.transform = 'translateY(48px)'
      pull.classList.add('spin')
      await load(true)
      pull.classList.remove('spin')
    }
    if (!$('rows')) return
    $('rows').style.transform = pull.style.transform = ''
    setTimeout(() => { if ($('rows')) $('rows').style.transition = pull.style.transition = '' }, 220)
  }
  list.addEventListener('touchend', end)
  list.addEventListener('touchcancel', end)
}

/* ---------- Reading ---------- */
function bodyHTML(text) {
  const linked = s => {
    let out = '', last = 0
    for (const m of s.matchAll(/https?:\/\/[^\s<>"]+/g)) {
      const url = m[0].replace(/[.,;:!?)\]}'*]+$/, '')
      out += esc(s.slice(last, m.index)) + `<a href="#" data-url="${esc(url)}">${esc(url)}</a>`
      last = m.index + url.length
    }
    return out + esc(s.slice(last))
  }
  return String(text || '').split(/((?:^|\n)(?:>[^\n]*(?:\n|$))+)/).map(p => /^\n?>/.test(p) ? `<span class="q">${linked(p.replace(/^\n/, '').replace(/^> ?/gm, ''))}</span>` : linked(p)).join('')
}
async function open(mid) {
  try {
    const m = await api('/api/mail/' + mid)
    if (m.folder === 'drafts') return compose({draft: m.id, recipient: m.recipient, subject: m.subject, body: m.body})
    stack.filter(l => l.reader).forEach(l => l.close())
    const mine = user.alias + '@' + user.domain, from = person(m.sender)
    const l = layer(`<section class="page read"><header>${iconButton('ret', 'Back', 'back')}<h2>${names[m.folder] || ''}</h2></header>
      <div class="scroll"><h1>${esc(m.subject || '(No subject)')}</h1>
      <div class="meta">${avatar(m.sender)}<div><b>${esc(from.name)}</b>${from.name !== from.address ? `<small>${esc(from.address)}</small>` : ''}<small>To ${esc(m.recipient === mine ? 'me' : m.recipient)} · ${when(m.created, true)}</small></div></div>
      <pre>${bodyHTML(m.body)}</pre>${m.files.map(f => `<button class="file" data-file="${f.id}" data-name="${esc(f.name)}">${icon('clip')}<span>${esc(f.name)}</span><small>${size(f.size)}</small></button>`).join('')}</div>
      ${m.folder === 'inbox' ? `<div class="dock"><button class="quiet" id="reply">${icon('reply')}Reply</button></div>` : ''}</section>`,
      () => { reading = null; l.close(); document.querySelector('.row.on')?.classList.remove('on') })
    l.reader = true
    reading = mid
    document.querySelectorAll('.row').forEach(r => r.classList.toggle('on', Number(r.dataset.id) === mid))
    l.el.querySelector('#ret').onclick = back
    l.el.onclick = async e => {
      const a = e.target.closest('[data-url]'), f = e.target.closest('[data-file]')
      if (a) { e.preventDefault(); native('openUrl', {url: a.dataset.url}).catch(() => toast('No app can open that link.')) }
      if (f) {
        f.disabled = true
        try { const r = await native('saveFile', {id: Number(f.dataset.file), name: f.dataset.name}); if (r.saved) toast('Attachment saved') }
        catch (err) { toast(err.message || 'The attachment could not be saved.') }
        f.disabled = false
      }
    }
    const rep = l.el.querySelector('#reply')
    if (rep) rep.onclick = () => compose({
      title: 'Reply', recipient: from.address, subject: /^re:/i.test(m.subject || '') ? m.subject : 'Re: ' + (m.subject || ''),
      body: `\n\nOn ${when(m.created, true)}, ${from.name} wrote:\n` + String(m.body || '').slice(0, 20000).split('\n').map(x => '> ' + x).join('\n'), start: true
    })
    const row = rows.find(r => r.id === mid)
    if (m.folder === 'inbox' && (!row || !row.seen)) {
      await api('/api/seen/' + mid, {})
      native('seen', {id: mid}).catch(() => {})
      if (row) {
        row.seen = 1
        document.querySelector(`.row[data-id="${mid}"]`)?.classList.remove('unread')
        counts.inbox = Math.max(0, (counts.inbox || 0) - 1)
        if (folder === 'inbox' && !query) cache.set({user, rows, counts})
        const badge = document.querySelector('[data-folder=inbox] i')
        if (badge) { badge.hidden = !counts.inbox; badge.textContent = counts.inbox > 99 ? '99+' : counts.inbox || '' }
      }
    }
  } catch (e) {
    if (e.status === 401) return signedOut()
    toast(e.status === 404 ? 'That message is no longer here.' : e.message)
  }
}

/* ---------- Writing ---------- */
function compose(from = {}) {
  let draft = from.draft ?? null, busy = false
  const before = {recipient: from.recipient || '', subject: from.subject || '', body: from.body || ''}
  const l = layer(`<section class="page up"><header>${iconButton('shut', 'Close', 'close')}<h2>${from.draft ? 'Edit draft' : from.title || 'New message'}</h2>
    ${iconButton('keep', 'Save draft', 'drafts')}<button class="primary" id="send">${icon('sent')}Send</button></header>
    <div class="write"><label><span>From</span><b>${esc(user.alias + '@' + user.domain)}</b></label>
    <label><span>To</span><input id="to" type="email" inputmode="email" maxlength="254" placeholder="name@example.com" autocapitalize="none" autocomplete="off"></label>
    <label><span>Subject</span><input id="subject" maxlength="250" placeholder="Add a subject"></label>
    <div class="error" id="problem" role="alert" hidden></div>
    <textarea id="text" aria-label="Message" placeholder="Write a message…" maxlength="100000"></textarea></div></section>`, close)
  const f = id => l.el.querySelector('#' + id)
  f('to').value = before.recipient; f('subject').value = before.subject; f('text').value = before.body
  const now = () => ({recipient: f('to').value.trim(), subject: f('subject').value, body: f('text').value})
  const lock = on => { busy = l.locked = on; for (const id of ['send', 'keep', 'shut']) f(id).disabled = on }
  const problem = t => { f('problem').textContent = t; f('problem').hidden = !t }
  function close() {
    if (busy) return
    const n = now()
    if (['recipient', 'subject', 'body'].every(k => n[k] === before[k])) return l.close()
    const s = sheet(`<h2>Save this message?</h2><p>You can finish it later from Drafts.</p><button class="primary" id="ys">Save draft</button><button class="quiet" id="no">Discard changes</button><button id="stay2">Keep writing</button>`)
    s.el.querySelector('#ys').onclick = () => { s.close(); submit('draft') }
    s.el.querySelector('#no').onclick = () => { s.close(); l.close() }
    s.el.querySelector('#stay2').onclick = () => s.close()
  }
  async function submit(action) {
    if (busy) return
    const n = now()
    problem('')
    if (action === 'send' && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,63}$/i.test(n.recipient)) { problem(n.recipient ? 'Check the address in To. One recipient at a time.' : 'Add a recipient first.'); return f('to').focus() }
    lock(true)
    f('send').innerHTML = action === 'send' ? 'Sending…' : 'Saving…'
    try {
      const r = await api('/api/' + action, {...n, draft})
      lock(false)
      l.close()
      toast(action === 'send' ? 'Message sent' : 'Draft saved')
      if (action === 'draft') draft = r.id
      if (folder !== 'inbox') load(true)
      else if (from.draft || action === 'draft') load(true)
    } catch (e) {
      lock(false)
      f('send').innerHTML = icon('sent') + 'Send'
      if (e.status === 401) return problem('You were signed out. Copy your message, then sign in again.')
      if (action === 'send' && e.status === 503) return problem("Sending isn't available right now. Save this as a draft and try later.")
      if (action === 'send' && (e.status === 0 || e.status === 502 || e.status === 504)) return problem("We couldn't confirm that this was sent. Check your connection, and look in Sent before you send it again.")
      if (action === 'send' && e.status === 500) return problem('Your message was sent, but no copy could be saved in Sent.')
      problem(e.message)
    }
  }
  f('shut').onclick = back
  f('keep').onclick = () => submit('draft')
  f('send').onclick = () => submit('send')
  const target = before.recipient ? f('text') : f('to')
  target.focus()
  if (from.start) { f('text').setSelectionRange(0, 0); f('text').scrollTop = 0 }
}

/* ---------- Account, notifications and updates ---------- */
function account() {
  const l = sheet(`<div class="who">${avatar(user.name)}<div><h2>${esc(user.name)}</h2><small>${esc(user.alias + '@' + user.domain)}</small></div></div>
    <label class="item">${icon('bell')}<span>New mail alerts<small id="alertNote">${info.desktop ? 'While FastFlare Mail is open' : info.stay ? 'Checks about every 15 minutes' : 'Works while “Keep me signed in” is on'}</small></span><input type="checkbox" class="switch" id="alerts" ${info.notify ? 'checked' : ''}></label>
    <button class="item" id="safe">${icon('lock')}<span>Account security<small>Password recovery question</small></span></button>
    <button class="item" id="upd">${icon('update')}<span>${info.update ? 'Update available' : 'Check for updates'}<small>Version ${esc(info.versionName)}</small></span></button>
    <button class="item" id="bye">${icon('logout')}<span>Log out</span></button>`)
  l.el.querySelector('#alerts').onchange = async e => {
    const r = await native('notify', {on: e.target.checked}).catch(() => ({on: false}))
    info.notify = r.on
    if (e.target.checked && !r.on) toast('Allow notifications for FastFlare Mail in your phone settings.')
    e.target.checked = r.on
  }
  l.el.querySelector('#safe').onclick = () => { l.close(); security() }
  l.el.querySelector('#upd').onclick = () => { l.close(); checkUpdate(true) }
  l.el.querySelector('#bye').onclick = () => { l.close(); logout() }
}
async function checkUpdate(asked) {
  try {
    const u = await native('checkUpdate')
    info.update = u.versionCode > info.versionCode ? u : null
    notice()
    if (asked) info.update ? updateSheet() : toast('You have the latest version')
  } catch (e) { if (asked) toast(e.message || OFFLINE) }
}
function updateSheet() {
  const u = info.update
  const l = sheet(`<h2>Update to ${esc(u.versionName)}</h2><p>${esc(u.notes || 'Improvements and fixes.')}</p><div class="track" hidden><i></i></div>
    <button class="primary" id="doit">${icon('update')}Update</button><button id="later">Not now</button>`)
  const go = l.el.querySelector('#doit')
  l.el.querySelector('#later').onclick = () => back()
  go.onclick = async () => {
    go.disabled = true
    go.textContent = 'Downloading…'
    l.el.querySelector('.track').hidden = false
    try { await native('installUpdate', u); go.textContent = 'Opening the installer…' }
    catch (e) { toast(e.message || 'The update could not be downloaded.') }
    setTimeout(() => { go.disabled = false; go.innerHTML = icon('update') + 'Update' }, 1500)
  }
}

/* ---------- Messages from the Java side ---------- */
window.FF = {
  reply(id, ok, data) {
    const w = waiting.get(id)
    waiting.delete(id)
    if (w) ok ? w.resolve(data) : w.reject(Object.assign(Error(data.message), {status: data.status}))
  },
  event(name, d) {
    if (name === 'insets') { document.documentElement.style.setProperty('--top', d.top + 'px'); document.documentElement.style.setProperty('--bottom', d.bottom + 'px') }
    if (name === 'progress') { const bar = document.querySelector('.track i'); if (bar) bar.style.width = d.percent + '%' }
    if (name === 'resume' && user?.uid > 0 && !stack.some(l => !l.reader) && !query && $('rows') && $('list').scrollTop < 200) load(true)
    if (name === 'openMessage') { if (user?.uid > 0 && $('rows')) { stack.filter(l => l.reader).forEach(l => l.close()); open(d.id) } else openWhenReady = d.id }
  },
  back
}

/* Keyboard, for computers and tablets with one */
addEventListener('keydown', e => {
  const cmd = e.ctrlKey || e.metaKey, writing = document.querySelector('#text')
  if (e.key === 'Escape' && (stack.length || query)) { e.preventDefault(); back() }
  else if (cmd && e.key === 'Enter' && writing) { e.preventDefault(); $('send').click() }
  else if (cmd && e.key.toLowerCase() === 'n' && $('new') && !stack.some(l => !l.reader)) { e.preventDefault(); compose() }
  else if (cmd && e.key.toLowerCase() === 'f' && $('q') && !stack.some(l => !l.reader)) { e.preventDefault(); $('q').focus() }
  else if (cmd && e.key.toLowerCase() === 'r') { e.preventDefault(); if ($('rows')) load(true) }
})

async function start() {
  root.innerHTML = `<div class="splash">${icon('logo')}</div>`
  info = await native('start')
  if (info.message) openWhenReady = info.message
  if (!info.signedIn) return gate('signin')
  const saved = cache.get()
  if (saved?.user?.uid > 0) { user = saved.user; mailbox(); native('ready').catch(() => {}); return }
  try { await enter() }
  catch (e) {
    if (e.status === 401) return signedOut()
    root.innerHTML = `<div class="gate">${landscape()}<section class="auth">${brand}<div class="card"><h1>Can't connect</h1><p>${esc(e.message)}</p><button class="primary" id="again">Try again</button></div></section></div>`
    $('again').onclick = start
  }
}
start()
