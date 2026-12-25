// Drives the real app on an emulator: sign in, read, send, alerts, restart, and an in-place update.
import {execFileSync as x, execSync} from 'node:child_process'
import fs from 'node:fs'
import crypto from 'node:crypto'
const [out, v1, v2, release] = process.argv.slice(2), PKG = 'org.fastflare.mail'
const adb = (...a) => x('adb', a, {encoding: 'utf8', maxBuffer: 1 << 26})
const sh = c => adb('shell', c)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const shot = n => fs.writeFileSync(`${out}/${n}.png`, x('adb', ['exec-out', 'screencap', '-p'], {maxBuffer: 1 << 26}))
const pass = n => console.log('ok   ' + n)
async function until(name, f, ms = 45000) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) { try { const v = await f(); if (v) { pass(name); return v } } catch (e) { last = e } await sleep(700) }
  shot('failed'); throw Error('FAIL ' + name + ' ' + (last?.message || ''))
}
let ws, n = 0
async function attach() {
  ws?.close(); ws = null
  await until('app page running', async () => {
    const pid = sh(`pidof ${PKG}`).trim()
    adb('forward', 'tcp:9333', `localabstract:webview_devtools_remote_${pid}`)
    const t = (await (await fetch('http://127.0.0.1:9333/json')).json()).find(t => t.type === 'page')
    ws = new WebSocket(t.webSocketDebuggerUrl)
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no })
    return js('!!window.FF')
  }, 90000)
}
const js = code => new Promise((ok, no) => {
  const id = ++n, t = setTimeout(() => no(Error('timeout ' + code)), 8000)
  ws.addEventListener('message', function h(e) {
    const m = JSON.parse(e.data)
    if (m.id !== id) return
    clearTimeout(t); ws.removeEventListener('message', h)
    m.result?.exceptionDetails ? no(Error(m.result.exceptionDetails.exception?.description)) : ok(m.result.result.value)
  })
  ws.send(JSON.stringify({id, method: 'Runtime.evaluate', params: {expression: code, awaitPromise: true, returnByValue: true}}))
})
const mail = async p => (await fetch('http://127.0.0.1:8025' + p)).json()
const launch = () => sh(`am start -W -n ${PKG}/.MainActivity`)
const rows = () => js('document.querySelectorAll(".row").length')
const sdk = Number(sh('getprop ro.build.version.sdk'))
console.log('Android API', sdk, '| WebView', sh('dumpsys webviewupdate | grep -m1 "Current WebView"').trim())

adb('install', '-r', v1)
if (sdk >= 33) sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`)
sh(`appops set ${PKG} REQUEST_INSTALL_PACKAGES allow`)
sh('settings put global hide_error_dialogs 1') // the emulator's own apps sometimes freeze
sh('settings put secure immersive_mode_confirmations confirmed')
launch(); await attach()
const releaseStarts = async () => {
  try { adb('uninstall', PKG) } catch {}
  try { adb('logcat', '-c') } catch {} // Android 8 sometimes refuses
  adb('install', release); launch()
  const word = sdk < 28 ? /quick update/ : /Welcome back/
  await until('release build shows its first screen', () => { sh('uiautomator dump /sdcard/u.xml'); return word.test(sh('cat /sdcard/u.xml')) }, 120000)
  shot('8-release')
  if (/FATAL EXCEPTION[^]{0,200}org\.fastflare\.mail/.test(adb('logcat', '-d'))) throw Error('FAIL release build crashed')
}
if (sdk < 28) { // this emulator's web view is from 2017; phones that get Play Store updates have a current one
  await until('an outdated web view gets a clear message and a fix', () => js('/quick update/.test(document.body.textContent)&&!!document.querySelector("#fix")'))
  await sleep(1000); shot('1-old-webview')
  await releaseStarts(); console.log('ALL PASSED'); process.exit(0)
}
await until('sign-in screen', () => js('!!document.querySelector("#entry")'))
await until('room for the status bar', () => js('parseInt(getComputedStyle(document.documentElement).getPropertyValue("--top"))>10'))
await sleep(1500); shot('1-signin')
await js('username.value="nova";password.value="correct-horse-1";go.click()')
await until('server asks to secure the account first', () => js('/Secure your account/.test(document.querySelector(".card h1")?.textContent)&&question.options.length===3'))
await sleep(900); shot('1b-secure')
await js('(current.value="correct-horse-1",email.value="n@example.com",question.selectedIndex=2,answer.value="Comet",newPass.value=confirmPass.value="brand-new-pass-2",go.click(),1)')
await until('secured, inbox shows mail', async () => await rows() === 3)
await sleep(1200); shot('2-inbox')
await js('document.querySelector(".row:last-child").click()')
await until('message opens', () => js('document.querySelector(".page.read pre")?.textContent.includes("booked for Saturday")'))
await sleep(700); shot('3-message')
sh('input keyevent 4'); await until('back button closes the message', async () => await js('document.querySelectorAll(".page").length') === 0)
await js('document.querySelector("#new").click()')
await until('compose opens', () => js('!!document.querySelector("#to")'))
await sleep(600)
const spot = await js('(()=>{const r=document.querySelector("#to").getBoundingClientRect();return [(r.left+60)*devicePixelRatio,(r.top+r.height/2)*devicePixelRatio]})()')
sh(`input tap ${Math.round(spot[0])} ${Math.round(spot[1])}`)
await sleep(2500)
sh('input text amy@example.com'); await until('typing works', async () => await js('to.value') === 'amy@example.com')
shot('4-compose-keyboard')
await js('subject.value="Hello from the emulator";text.value="It works.";send.click()')
await until('mail sent once', async () => (await mail('/_count')).sent === 1)
await until('writing screen closes', async () => await js('document.querySelectorAll(".page").length') === 0)

await mail('/_expire')
await js('load(true)')
await until('expired sign-in renews by itself', async () => (await mail('/_count')).sessions === 1 && await rows() === 3)

sh('input keyevent 3'); await sleep(1000)
const added = await mail('/_new')
await until('new mail raises an alert', () => { sh(`cmd jobscheduler run -f ${PKG} 1`); return sh('dumpsys notification --noredact').includes('Boarding at gate 14') })
await sleep(2500)
if (!new RegExp('NotificationRecord\\([^\\n]*' + PKG).test(sh('dumpsys notification --noredact').split(/Archive|mArchive/)[0])) throw Error('FAIL the alert did not stay up')
pass('the alert stays up')
sh('cmd statusbar expand-notifications'); await sleep(2500); shot('5-alert'); sh('cmd statusbar collapse')
sh(`am start -n ${PKG}/.MainActivity --activity-single-top --el message ${added.id}`)
await until('alert opens its message', () => js('document.querySelector(".page.read h1")?.textContent==="Boarding at gate 14"'))

sh(`am force-stop ${PKG}`); launch(); await attach()
await until('still signed in after a restart', async () => await rows() === 4)

const apk = fs.readFileSync(v2)
fs.copyFileSync(v2, `${out}/feed/v2.apk`)
fs.writeFileSync(`${out}/feed/latest.json`, JSON.stringify({versionCode: 2, versionName: '1.1.0', notes: 'Test update.', file: 'v2.apk', bytes: apk.length, sha256: crypto.createHash('sha256').update(apk).digest('hex')}))
await js('checkUpdate(true)')
await until('update offered', () => js('!!document.querySelector("#doit")')); await sleep(500); shot('6-update')
await js('document.querySelector("#doit").click()')
await until("Android's own update prompt", async () => {
  sh('uiautomator dump /sdcard/u.xml'); const ui = sh('cat /sdcard/u.xml')
  const b = ui.match(/<node[^>]*text="(?:Update|UPDATE|Install|INSTALL)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"[^>]*>/)
  if (!b || !/packageinstaller/.test(ui)) return false
  shot('7-android-prompt')
  sh(`input tap ${(+b[1] + +b[3]) / 2 | 0} ${(+b[2] + +b[4]) / 2 | 0}`)
  return true
})
await until('updated in place to version 2', () => /versionCode=2\b/.test(sh(`dumpsys package ${PKG}`)), 90000)
await sleep(2500); launch(); await attach()
await until('same sign-in after the update', async () => await rows() === 4 && await js('info.versionName') === '1.1.0')
if (sh(`pm list packages ${PKG}`).trim().split('\n').length !== 1) throw Error('FAIL second app installed')
pass('still one app, not two')

await releaseStarts()
console.log('ALL PASSED'); process.exit(0)
