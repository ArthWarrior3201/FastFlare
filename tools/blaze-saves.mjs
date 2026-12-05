// Builds Blaze's save-location table from the Ludusavi manifest (where each game keeps its saves).
//   node tools/blaze-saves.mjs manifest.yaml <out dir>
// Output saves.json.gz: { "<steam appid>": [{ "p": "<winAppData>/Game/*.sav", "os": ["windows"] }, ...] }
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse } from 'yaml';

const [src, outDir] = process.argv.slice(2);
const manifest = parse(fs.readFileSync(src, 'utf8'), { maxAliasCount: -1 });
const out = {};
let games = 0;
let paths = 0;
for (const [, g] of Object.entries(manifest)) {
  const id = g && g.steam && g.steam.id;
  if (!id || !g.files) continue;
  const list = [];
  for (const [p, info] of Object.entries(g.files)) {
    const tags = (info && info.tags) || [];
    if (tags.length && !tags.includes('save') && !tags.includes('config')) continue;
    const whens = (info && info.when) || [];
    let os = [];
    if (whens.length) {
      const ok = whens.filter((w) => !w.store || w.store === 'steam');
      if (!ok.length) continue;
      if (ok.every((w) => w.os)) os = [...new Set(ok.map((w) => w.os))];
    }
    // Registry saves are Windows-only and are not handled; skip paths that are just a root.
    if (/^<(base|root|home|winAppData|winLocalAppData|winDocuments|xdgData|xdgConfig)>\/?$/.test(p)) continue;
    list.push(os.length ? { p, os } : { p });
  }
  if (list.length) {
    out[String(id)] = list;
    games++;
    paths += list.length;
  }
}
fs.mkdirSync(outDir, { recursive: true });
const gz = zlib.gzipSync(JSON.stringify(out), { level: 9 });
fs.writeFileSync(path.join(outDir, 'saves.json.gz'), gz);
fs.writeFileSync(path.join(outDir, 'saves-meta.json'), JSON.stringify({ updated: new Date().toISOString(), games, paths, bytes: gz.length, source: 'Ludusavi manifest (MIT)' }, null, 2));
console.log({ games, paths, bytes: gz.length });
