// Opens the live Shield and Blaze pages in real Chrome, clicks every download link and checks that each file
// finishes downloading and matches its published SHA-256. Catches "Couldn't download" problems.
//   node tools/verify-downloads.mjs https://arthwarrior3201.github.io/FastFlare
import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs';

const base = (process.argv[2] || 'https://arthwarrior3201.github.io/FastFlare').replace(/\/$/, '');
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true });
const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
let failed = 0;
for (const [html, json, dir] of [['shield.html', 'downloads/shield.json', 'downloads/'], ['blaze.html', 'downloads/blaze/blaze.json', 'downloads/blaze/'], ['shield.html', 'downloads/android/shield-android.json', 'downloads/android/']]) {
  const manifest = await (await fetch(`${base}/${json}`, { cache: 'no-store' })).json();
  await page.goto(`${base}/${html}`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__ffMirror && window.__ffMirror.ready, null, { timeout: 10000 }).catch(() => {});
  console.log(`${html}: CDN has ${await page.evaluate(() => Object.keys((window.__ffMirror || {}).files || {}).length)} current file(s)`);
  for (const f of manifest.files) {
    const link = page.locator(`a[href="${dir}${f.file}"]`).first();
    try {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), link.click()]);
      const err = await dl.failure();
      if (err) throw new Error('browser reported: ' + err);
      const p = await dl.path();
      const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      const size = fs.statSync(p).size;
      if (sha !== f.sha256 || size !== f.bytes) throw new Error(`content differs (${size} bytes)`);
      const from = await page.evaluate(() => ((window.__ffMirror || {}).used || []).slice(-1)[0] || '').catch(() => '');
      console.log(`OK    ${f.file} (${size} bytes, saved as ${dl.suggestedFilename()}, from ${from.split(' ')[1] || 'site'})`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${f.file}: ${e.message}`);
    }
  }
}
await browser.close();

// The Android app's threat database: both files reachable, and the checksum matches.
try {
  const sum = (await (await fetch(`${base}/shielddb/sha256`, { cache: 'no-store' })).text()).trim().split(/\s+/)[0];
  const r = await fetch(`${base}/shielddb/shield.db.gz`, { cache: 'no-store' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const db = Buffer.from(await r.arrayBuffer());
  if (crypto.createHash('sha256').update(db).digest('hex') !== sum) throw new Error('checksum differs');
  console.log(`OK    shielddb/shield.db.gz (${db.length} bytes, checksum matches shielddb/sha256)`);
} catch (e) {
  failed++;
  console.log(`FAIL  shielddb/shield.db.gz: ${e.message}`);
}
process.exit(failed ? 1 : 0);
