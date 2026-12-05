// Builds the FastFlare Shield threat database from ClamAV's public signature files.
//
//   node tools/shield-db.mjs <folder with main/daily .cvd or .cld files> <output folder> [scam-domains.txt] [android folder]
//
// With an android folder, the same data is also written for FastFlare Shield for Android:
//   shield.db.gz  gzipped text: "VERSION=<n>", "[hashes]" then "<md5 or sha256 hex>:<name>" lines,
//                 "[domains]" then "0.0.0.0 <domain>" lines
//   sha256        "<sha256 of shield.db.gz>  shield.db.gz" (the app checks the download against it)
//
// Only exact file fingerprints are used (MD5, SHA-1 and SHA-256 of whole files, each tied to a
// file size): a file is reported only when it is byte-for-byte a known malware sample. There are
// no guesses from file type or behaviour, which is what makes other scanners flag ordinary .exe
// and .bat files. "Potentially unwanted" signatures (.hdu/.hsu) are left out, and ClamAV's own
// false-positive list (.fp/.sfp) is subtracted.
//
// Output: shield.db.gz (binary, described below), meta.json, scam-domains.txt
//   "FFSHLD01" | u32 version (YYYYMMDD) | u32 names | names (u16 length + UTF-8)...
//   then 3 sections (MD5, SHA-1, SHA-256): u32 count | records sorted by key:
//     8-byte hash prefix | u32 file size (0xFFFFFFFF = any) | u32 name index
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const [cvdDir, outDir, scamFile, androidDir] = process.argv.slice(2);
if (!cvdDir || !outDir) {
  console.error('usage: shield-db.mjs <cvd dir> <out dir> [scam domains]');
  process.exit(2);
}

function members(file) {
  const raw = fs.readFileSync(file);
  if (!raw.subarray(0, 10).toString('latin1').startsWith('ClamAV-VDB')) throw new Error(file + ' is not a ClamAV database');
  let body = raw.subarray(512);
  if (body[0] === 0x1f && body[1] === 0x8b) body = zlib.gunzipSync(body);
  const out = new Map();
  for (let o = 0; o + 512 <= body.length; ) {
    const name = body.subarray(o, o + 100).toString('latin1').replace(/\0.*$/s, '');
    if (!name) break;
    const size = parseInt(body.subarray(o + 124, o + 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    out.set(name, body.subarray(o + 512, o + 512 + size));
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

function* lines(buf) {
  let s = 0;
  for (;;) {
    const e = buf.indexOf(10, s);
    const line = buf.subarray(s, e === -1 ? buf.length : e).toString('latin1').trim();
    if (line && !line.startsWith('#')) yield line;
    if (e === -1) return;
    s = e + 1;
  }
}

const family = (n) => n.replace(/\.UNOFFICIAL$/, '').replace(/(-\d+)+$/, '');
const names = new Map();
const nameId = (n) => {
  const f = family(n);
  if (!names.has(f)) names.set(f, names.size);
  return names.get(f);
};

const sets = { md5: new Map(), sha1: new Map(), sha256: new Map() };
const falsePositive = new Set();
const typeOf = (h) => (h.length === 32 ? 'md5' : h.length === 40 ? 'sha1' : h.length === 64 ? 'sha256' : null);
const stats = { files: [], hdb: 0, hsb: 0, skippedPua: 0, removedFp: 0 };

const dbFiles = fs.readdirSync(cvdDir).filter((f) => /^(main|daily)\.(cvd|cld)$/.test(f));
if (!dbFiles.length) throw new Error('no main/daily database in ' + cvdDir);
for (const f of dbFiles) {
  stats.files.push(f);
  for (const [name, data] of members(path.join(cvdDir, f))) {
    const ext = path.extname(name);
    if (ext === '.hdu' || ext === '.hsu') {
      stats.skippedPua++;
      continue;
    }
    if (ext === '.fp' || ext === '.sfp') {
      for (const l of lines(data)) falsePositive.add(l.split(':')[0].toLowerCase());
      continue;
    }
    if (ext !== '.hdb' && ext !== '.hsb') continue;
    for (const l of lines(data)) {
      const [hash, size, sig] = l.split(':');
      if (!hash || !sig) continue;
      const h = hash.toLowerCase();
      const t = typeOf(h);
      if (!t || !/^[0-9a-f]+$/.test(h)) continue;
      if (/^PUA\./i.test(sig)) {
        stats.skippedPua++;
        continue;
      }
      sets[t].set(h, { size: size === '*' ? 0xffffffff : Number(size) >>> 0, name: nameId(sig) });
      stats[ext.slice(1)]++;
    }
  }
}
for (const h of falsePositive) for (const t of Object.keys(sets)) if (sets[t].delete(h)) stats.removedFp++;

// The standard antivirus test file, so anyone can check that detection works.
const eicar = nameId('EICAR-Test-File (not a virus)');
sets.md5.set('44d88612fea8a8f36de82e1278abb02f', { size: 68, name: eicar });
sets.sha1.set('3395856ce81f2b7382dee72602f798b642f14140', { size: 68, name: eicar });
sets.sha256.set('275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f', { size: 68, name: eicar });

const now = new Date();
const version = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
const parts = [Buffer.from('FFSHLD01')];
const head = Buffer.alloc(8);
head.writeUInt32LE(version, 0);
head.writeUInt32LE(names.size, 4);
parts.push(head);
for (const n of names.keys()) {
  const b = Buffer.from(n.slice(0, 200), 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16LE(b.length);
  parts.push(l, b);
}
const counts = {};
for (const t of ['md5', 'sha1', 'sha256']) {
  const recs = [...sets[t]].map(([h, v]) => [Buffer.from(h.slice(0, 16), 'hex'), v]);
  recs.sort((a, b) => Buffer.compare(a[0], b[0]));
  const sec = Buffer.alloc(4 + recs.length * 16);
  sec.writeUInt32LE(recs.length, 0);
  recs.forEach(([k, v], i) => {
    const o = 4 + i * 16;
    k.copy(sec, o);
    sec.writeUInt32LE(v.size, o + 8);
    sec.writeUInt32LE(v.name, o + 12);
  });
  parts.push(sec);
  counts[t] = recs.length;
}
fs.mkdirSync(outDir, { recursive: true });
const gz = zlib.gzipSync(Buffer.concat(parts), { level: 9 });
fs.writeFileSync(path.join(outDir, 'shield.db.gz'), gz);

let scam = 0;
let doms = [];
if (scamFile && fs.existsSync(scamFile)) {
  doms = [...new Set(fs.readFileSync(scamFile, 'utf8').split('\n').map((l) => l.trim().toLowerCase().replace(/^\*\./, '').replace(/^(0\.0\.0\.0|127\.0\.0\.1)\s+/, ''))
    .filter((d) => d && !d.startsWith('#') && !d.startsWith('!') && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))].sort();
  fs.writeFileSync(path.join(outDir, 'scam-domains.txt'), doms.join('\n') + '\n');
  scam = doms.length;
}

const meta = {
  version,
  updated: now.toISOString(),
  signatures: counts,
  families: names.size,
  scamDomains: scam,
  db: { file: 'shield.db.gz', bytes: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') },
  sources: ['ClamAV signature database (GPL-2.0)', 'jarelllama Scam Blocklist (light)'],
};
fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));

if (androidDir) {
  const nameOf = [...names.keys()];
  const lines = ['# FastFlare Shield threat database for Android', `# version: ${version}`, `VERSION=${version}`, '[hashes]'];
  for (const t of ['sha256', 'md5']) for (const [h, v] of sets[t]) lines.push(`${h}:${nameOf[v.name] || ''}`);
  lines.push('[domains]');
  for (const dm of doms) lines.push(`0.0.0.0 ${dm}`);
  const agz = zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8'), { level: 9 });
  fs.mkdirSync(androidDir, { recursive: true });
  fs.writeFileSync(path.join(androidDir, 'shield.db.gz'), agz);
  const sum = crypto.createHash('sha256').update(agz).digest('hex');
  fs.writeFileSync(path.join(androidDir, 'sha256'), `${sum}  shield.db.gz\n`);
  console.log(`android database: ${agz.length} bytes, ${sets.sha256.size + sets.md5.size} hashes, ${doms.length} domains, sha256 ${sum}`);
}
console.log(JSON.stringify({ ...meta, stats }, null, 2));
