// Writes the files the Mac and Windows apps read to find an update: node feed.mjs FOLDER
// Each system has its own file, so a build that is missing never affects the other one.
import fs from 'node:fs'
const dir = process.argv[2], v = fs.readFileSync(new URL('version.properties', import.meta.url), 'utf8')
const get = k => (v.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim() || ''
for (const [target, file, names] of [['darwin', 'FastFlare-Mail.app.tar.gz', ['darwin-aarch64', 'darwin-x86_64']], ['windows', 'FastFlare-Mail-Setup.exe', ['windows-x86_64']]]) {
  if (!fs.existsSync(`${dir}/${file}.sig`)) continue
  const p = {signature: fs.readFileSync(`${dir}/${file}.sig`, 'utf8').trim(), url: `https://raw.githubusercontent.com/ArthWarrior3201/FastFlare/main/docs/downloads/mail/${file}`}
  fs.writeFileSync(`${dir}/desktop-${target}.json`, JSON.stringify({version: get('VERSION_NAME'), notes: get('NOTES'), pub_date: new Date().toISOString(), platforms: Object.fromEntries(names.map(n => [n, p]))}, null, 2))
}
