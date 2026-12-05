// Plays the test game through the Blaze web player and checks video and input end to end.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const base = 'http://127.0.0.1:8787';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.text().startsWith('[blaze]')) console.log('page:', m.text()); });
const fail = async (msg) => {
  console.log('FAIL:', msg);
  const st = await page.evaluate(async () => {
    const pc = window.__blazePc; if (!pc) return 'no pc';
    const out = [];
    (await pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' || r.type === 'transport' || r.type === 'codec') out.push(JSON.stringify(r)); });
    out.push('transceivers: ' + pc.getTransceivers().map((t) => t.mid + ':' + t.currentDirection + ':' + (t.receiver.track && t.receiver.track.readyState)).join(', '));
    return out.join('\n');
  }).catch((e) => 'stats error ' + e);
  console.log('STATS', st);
  await page.screenshot({ path: 'fail.png' }).catch(() => {});
  if (fs.existsSync('fail.png')) console.log('SCREENSHOT ' + fs.readFileSync('fail.png').toString('base64'));
  await browser.close();
  process.exit(1);
};

await page.goto(`${base}/play/index.html?debug=1&relay=1&api=${encodeURIComponent(base)}`);
const card = page.locator('.game', { hasText: 'Spacewar' }).first();
await card.waitFor({ timeout: 30000 }).catch(() => fail('the hosted game is not listed'));
console.log('listed:', (await card.innerText()).replace(/\s+/g, ' '));
await card.locator('button').click();

// The host launches the game, then the stream starts.
await page.waitForFunction(() => { const v = document.getElementById('video'); return v && v.videoWidth > 0 && !document.getElementById('stream').classList.contains('hidden'); }, null, { timeout: 120000 })
  .catch(async () => fail('no video: ' + (await page.locator('#c-msg').innerText().catch(() => '')) + ' / ' + (await page.locator('#toast').innerText().catch(() => ''))));
const size = await page.evaluate(() => [document.getElementById('video').videoWidth, document.getElementById('video').videoHeight]);
console.log('video playing at', size.join('x'));

// The connection must go through the relay (both sides were told to use only the relay).
const route = await page.evaluate(async () => {
  const rep = await window.__blazePc.getStats();
  let pair = null;
  rep.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = rep.get(r.selectedCandidatePairId); });
  if (!pair) return 'no selected pair';
  const l = rep.get(pair.localCandidateId), r = rep.get(pair.remoteCandidateId);
  return `${l.candidateType} ${l.protocol} ${l.address}:${l.port} -> ${r.candidateType} ${r.address}:${r.port}`;
});
console.log('route:', route);
if (!route.startsWith('relay')) await fail('the stream did not use the relay: ' + route);

// Game sound: the host's tone must arrive with real energy (not silence).
let sound = null;
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(500);
  sound = await page.evaluate(async () => {
    let a = null;
    (await window.__blazePc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') a = r; });
    return a && { packets: a.packetsReceived, energy: a.totalAudioEnergy, level: a.audioLevel, codec: a.codecId, playing: !document.getElementById('sound').paused };
  });
  if (sound && sound.packets > 50 && (sound.energy > 0.01 || sound.level > 0.01)) break;
}
console.log('sound:', JSON.stringify(sound));
if (!sound || !(sound.packets > 50) || !(sound.energy > 0.01 || sound.level > 0.01)) await fail('no game sound: ' + JSON.stringify(sound));

// Type into the game through the stream.
await page.mouse.click(640, 360);
await page.waitForTimeout(800);
// Type like a person on a real keyboard: Shift is held for capitals and symbols.
const SHIFTED = { '>': 'Period', '_': 'Minus' };
const PLAIN = { ' ': 'Space', '.': 'Period', '/': 'Slash', '-': 'Minus' };
for (const ch of 'echo BLAZE_INPUT_OK > /tmp/blaze-input.txt') {
  let key;
  if (SHIFTED[ch]) key = 'Shift+' + SHIFTED[ch];
  else if (PLAIN[ch]) key = PLAIN[ch];
  else if (/[A-Z]/.test(ch)) key = 'Shift+Key' + ch;
  else if (/[a-z]/.test(ch)) key = 'Key' + ch.toUpperCase();
  else key = ch;
  await page.keyboard.press(key, { delay: 25 });
}
await page.keyboard.press('Enter');
await page.waitForTimeout(2500);
await page.screenshot({ path: 'stream.png' });
console.log('SCREENSHOT ' + fs.readFileSync('stream.png').toString('base64'));
const decoded = await page.evaluate(() => document.getElementById('h-stats').textContent);
console.log('stats:', decoded);

// The host's own screen must show what the player typed, in the game window.
execSync('import -window root host.png');
console.log('HOSTSHOT ' + fs.readFileSync('host.png').toString('base64'));

const typed = fs.existsSync('/tmp/blaze-input.txt') ? fs.readFileSync('/tmp/blaze-input.txt', 'utf8').trim() : '(no file)';
console.log('typed into the game:', JSON.stringify(typed));
if (typed !== 'BLAZE_INPUT_OK') await fail('input did not arrive exactly: ' + typed);

// Leave (free the mouse first, like a player pressing Esc): the host should close the game.
await page.evaluate(() => document.exitPointerLock && document.exitPointerLock());
await page.waitForTimeout(300);
await page.locator('#h-leave').click();
let still = '';
for (let i = 0; i < 30; i++) {
  await page.waitForTimeout(1000);
  still = execSync("pgrep -f '[b]laze-test-game' || true").toString().trim();
  if (!still) break;
}
console.log('game process after leaving:', still ? 'STILL RUNNING ' + still + '\n' + execSync('ps -o pid,ppid,stat,args -p ' + still.split(/\s+/).join(',') + ' || true').toString() : 'closed');
await browser.close();
if (still) process.exit(1);
console.log('PASS: listed, streamed through the relay with sound, typed, and closed after leaving');
