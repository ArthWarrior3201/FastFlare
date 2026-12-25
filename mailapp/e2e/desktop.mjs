// Drives the real desktop app (a test copy pointed at mock.py): node desktop.mjs OUT APP [INSTALLER_V2_FEED]
import {spawn, execFileSync, execSync} from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
const [out, app, feed] = process.argv.slice(2), OS = os.platform()
const sleep = ms => new Promise(r => setTimeout(r, ms)), pass = n => console.log('ok   ' + n)
const queue = [], waiting = new Map(); let n = 0
http.createServer((q, r) => {
  if (q.url === '/next') return r.end(queue.shift() || '')
  let b = ''; q.on('data', d => b += d).on('end', () => { const a = JSON.parse(b); waiting.get(a.id)?.(a); r.end() })
}).listen(8027, '127.0.0.1')
const js = code => new Promise((ok, no) => {
  const id = ++n, t = setTimeout(() => { waiting.delete(id); no(Error('no answer')) }, 6000)
  waiting.set(id, a => { clearTimeout(t); waiting.delete(id); a.error ? no(Error(a.error)) : ok(a.value) })
  queue.push(`(async()=>{let o={id:${id}};try{o.value=await(${code})}catch(e){o.error=String(e)};window.__TAURI__.core.invoke('call',{op:'testAnswer',args:o})})()`)
})
function shot(name) {
  const f = `${out}/${name}.png`
  try {
    if (OS === 'darwin') execFileSync('screencapture', ['-x', f])
    else if (OS === 'win32') execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing;$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds;$i=New-Object System.Drawing.Bitmap $b.Width,$b.Height;[System.Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size);$i.Save('${f}')`])
    else execSync(`import -window root "${f}"`)
  } catch (e) { console.log('(no screenshot: ' + String(e.message).split('\n')[0] + ')') }
}
async function until(name, f, ms = 60000) {
  const end = Date.now() + ms; let last
  while (Date.now() < end) { try { const v = await f(); if (v) { pass(name); return v } } catch (e) { last = e } await sleep(500) }
  shot('failed'); console.log('FAIL', name, last?.message || '', '| on screen:', await js('document.body.innerText.slice(0,400)').catch(e => e.message)); process.exit(1)
}
const launch = () => OS === 'darwin' ? spawn('open', ['-n', app], {stdio: 'inherit'}) : spawn(app, [], {stdio: 'inherit', detached: true}).unref()
const quit = () => { try { OS === 'win32' ? execSync('taskkill /IM fastflare-mail.exe /F') : execSync('pkill -x fastflare-mail') } catch {} }
const mail = async p => (await fetch('http://127.0.0.1:8025' + p)).json()
const rows = () => js('document.querySelectorAll(".row").length')

await until('test server ready', async () => (await mail('/_count')).sent === 0, 120000)
launch()
await until('sign-in screen', () => js('!!document.querySelector("#entry")'), 120000)
await sleep(1500); shot('1-signin')
await js('(username.value="nova",password.value="wrong",go.click(),1)')
await until('wrong password explained', () => js('/Incorrect/.test(document.querySelector("#error").textContent)'))
await js('(password.value="correct-horse-1",go.click(),1)')
await until('server asks to secure the account first', () => js('/Secure your account/.test(document.querySelector(".card h1")?.textContent)&&question.options.length===3'))
await sleep(900); shot('1b-secure')
await js('(current.value="correct-horse-1",email.value="n@example.com",question.selectedIndex=2,answer.value="Comet",newPass.value=confirmPass.value="brand-new-pass-2",go.click(),1)')
await until('secured, inbox shows mail', async () => await rows() === 3)
await js('(document.querySelector(".row").click(),1)')
await until('message opens', () => js('/three new directions/i.test(document.querySelector(".page.read pre")?.textContent)'))
await sleep(1200); shot('2-mailbox')
await js('(document.querySelector("#new").click(),1)')
await until('compose opens', () => js('!!document.querySelector("#to")'))
await js('(to.value="amy@example.com",subject.value="Hello",text.value="It works.",1)'); await sleep(500); shot('3-compose')
await js('(send.click(),1)')
await until('mail sent once', async () => (await mail('/_count')).sent === 1)
await mail('/_expire'); await js('(load(true),1)')
await until('expired sign-in renews by itself', async () => (await mail('/_count')).sessions === 1)
await mail('/_new')
await until('new mail appears by itself', async () => await rows() === 4)
await sleep(1000); shot('4-alert')
quit(); await sleep(1500); queue.length = 0; launch()
await until('still signed in after a restart', async () => await rows() === 4, 120000)
if (feed) {
  const v = await js('info.versionName')
  await js('(checkUpdate(true),1)')
  await until('update offered', () => js('!!document.querySelector("#doit")')); await sleep(400); shot('5-update')
  await js('(document.querySelector("#doit").click(),1)')
  await until('updated in place and reopened, from ' + v + ' to 1.1.0', async () => await js('info.versionName') === '1.1.0', 240000)
  await until('same sign-in after the update', async () => await rows() === 4)
  await sleep(1000); shot('6-after-update')
  if (OS === 'win32') {
    const k = execSync('reg query HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall /s /f "FastFlare Mail" /d', {encoding: 'utf8'})
    if ((k.match(/DisplayName/g) || []).length !== 1) { console.log('FAIL more than one app installed', k); process.exit(1) }
    pass('still one app, not two')
  }
}
quit(); console.log('ALL PASSED'); process.exit(0)
