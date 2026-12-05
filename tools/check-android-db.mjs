// Checks the Android threat database exactly the way FastFlare Shield for Android loads it.
//   node tools/check-android-db.mjs <folder with shield.db.gz and sha256>
// Same rules as FastFlare Shield for Android's ShieldDatabase.parseGzipDb / updateNow (decoded from the app).
import fs from 'node:fs'; import zlib from 'node:zlib'; import crypto from 'node:crypto';
const [dir] = process.argv.slice(2);
const gz = fs.readFileSync(dir + '/shield.db.gz');
const want = fs.readFileSync(dir + '/sha256', 'utf8').trim().split(/\s+/)[0].toLowerCase();
if (want.length !== 64 || crypto.createHash('sha256').update(gz).digest('hex') !== want) throw new Error('integrity check fails');
const isHex = (s) => /^[0-9a-f]*$/.test(s);
const sha = new Map(), md5 = new Map(), doms = new Set(); let section = '', version = '';
for (let line of zlib.gunzipSync(gz).toString('utf8').split('\n')) {
  line = line.trim();
  if (!line || line.startsWith('#')) { if (line.startsWith('# version:')) version = line.slice(10).trim(); continue; }
  if (line.startsWith('[') && line.endsWith(']')) { section = line.slice(1, -1).toLowerCase(); continue; }
  if (line.startsWith('VERSION=')) { version = line.slice(8).trim(); continue; }
  if (line.includes(':')) {
    const p = line.split(':').slice(0, 3); // Java split(":", 3)
    const k = p[0].trim().toLowerCase(); let n = (p.length === 3 ? p[2] : p[1]).trim(); if (!n) n = 'Malware.Generic';
    if (k.length === 64 && isHex(k)) { sha.set(k, n); continue; }
    if (k.length === 32 && isHex(k)) { md5.set(k, n); continue; }
  }
  const l = line.toLowerCase();
  if (l.length === 64 && isHex(l)) { sha.set(l, 'Malware.Detected'); continue; }
  if (l.length === 32 && isHex(l)) { md5.set(l, 'Malware.Detected'); continue; }
  if (section === 'hashes') continue;
  const d = l.replace(/^0\.0\.0\.0\s+/, '').replace(/^127\.0\.0\.1\s+/, '').trim();
  if (d.includes('.') && !d.includes(' ')) doms.add(d);
}
const eicar = md5.get('44d88612fea8a8f36de82e1278abb02f'), eicar2 = sha.get('275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f');
console.log(`app would load: version ${version}, ${sha.size} SHA-256 + ${md5.size} MD5 fingerprints, ${doms.size} scam domains; EICAR: ${eicar} / ${eicar2}`);
if (!version || !md5.size || !doms.size || !eicar || !eicar2) throw new Error('database would load incompletely');
