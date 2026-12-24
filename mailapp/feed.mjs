// Writes desktop.json, the file the Mac and Windows apps read to find an update: node feed.mjs FOLDER
import fs from 'node:fs'
const dir = process.argv[2], v = fs.readFileSync(new URL('version.properties', import.meta.url), 'utf8')
const get = k => (v.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1]?.trim() || ''
const at = f => ({signature: fs.readFileSync(`${dir}/${f}.sig`, 'utf8').trim(), url: `https://raw.githubusercontent.com/ArthWarrior3201/FastFlare/main/docs/downloads/mail/${f}`})
const mac = at('FastFlare-Mail.app.tar.gz')
fs.writeFileSync(`${dir}/desktop.json`, JSON.stringify({version: get('VERSION_NAME'), notes: get('NOTES'), pub_date: new Date().toISOString(),
  platforms: {'darwin-aarch64': mac, 'darwin-x86_64': mac, 'windows-x86_64': at('FastFlare-Mail-Setup.exe')}}, null, 2))
