// Opens the live Shield page in real Chrome, clicks every download link and checks that each file
// finishes downloading and matches its published SHA-256. Catches "Couldn't download" problems.
//   node tools/verify-downloads.mjs https://arthwarrior3201.github.io/FastFlare
import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs';

const base = (process.argv[2] || 'https://arthwarrior3201.github.io/FastFlare').replace(/\/$/, '');
const manifest = await (await fetch(`${base}/downloads/shield.json`, { cache: 'no-store' })).json();
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true });
const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
await page.goto(`${base}/shield.html`, { waitUntil: 'networkidle' });
let failed = 0;
for (const f of manifest.files) {
  const link = page.locator(`.dl-table a[href="downloads/${f.file}"]`);
  try {
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), link.click()]);
    const err = await dl.failure();
    if (err) throw new Error('browser reported: ' + err);
    const p = await dl.path();
    const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const size = fs.statSync(p).size;
    if (sha !== f.sha256 || size !== f.bytes) throw new Error(`content differs (${size} bytes)`);
    console.log(`OK    ${f.file} (${size} bytes, saved as ${dl.suggestedFilename()})`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${f.file}: ${e.message}`);
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
