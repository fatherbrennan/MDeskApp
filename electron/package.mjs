import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [entry, inputZip, output, example, ...extra] = process.argv.slice(2)
assert(process.platform === 'win32' && process.arch === 'x64', 'Windows x64 required')
assert(inputZip && output && !extra.length, 'Usage: node electron/package.mjs <entry> <zipPath> <fresh-directory> [example.json]')
const zip = resolve(inputZip)
const destination = resolve(output)
const source = dirname(fileURLToPath(import.meta.url))
const site = join(source, 'site')
const hash = createHash('sha256')
for await (const chunk of createReadStream(zip)) hash.update(chunk)
assert.equal(hash.digest('hex'), '9b382492dcfee91f8f9e92c91f7972550a1b95d2299cac72279dab33a600d7db',
  'Expected the pinned Electron 44.5.1 Windows x64 runtime archive')

const manifest = example ? JSON.parse(readFileSync(resolve(example), 'utf8')) : null
const files = new Set()
function inspect(directory, prefix = '') {
  assert(lstatSync(directory).isDirectory(), 'Bundled site directories must be regular directories')
  for (const name of readdirSync(directory)) {
    const absolute = join(directory, name)
    const relative = prefix + name
    const stat = lstatSync(absolute)
    if (stat.isDirectory()) inspect(absolute, relative + '/')
    else {
      assert(stat.isFile(), 'Bundled site files must be regular files')
      files.add(relative)
      if (manifest) assert.equal(manifest[relative], createHash('sha256').update(readFileSync(absolute)).digest('hex'),
        'Bundled example differs from the trusted manifest')
    }
  }
}
inspect(site)
assert.equal(entry, files.has('index.html') ? 'index.html' : 'docs/index.html', 'Staged start page changed')
assert(files.has(entry), 'Bundled site must contain index.html or docs/index.html')
if (manifest) assert.equal(files.size, Object.keys(manifest).length, 'Trusted example manifest must match the entire site')

mkdirSync(destination)
const packaged = join(destination, 'resources', 'app')
mkdirSync(packaged, { recursive: true })
cpSync(join(source, '../tauri/icons/icon.ico'), join(packaged, 'icon.ico'))
for (const file of ['main.cjs', 'policy.cjs']) cpSync(join(source, file), join(packaged, file))
const { productName: name, version } = JSON.parse(readFileSync(join(source, '../tauri/tauri.conf.json'), 'utf8'))
writeFileSync(join(packaged, 'package.json'), JSON.stringify({ name, version, main: 'main.cjs', entry }))
if (manifest) writeFileSync(join(packaged, 'example.json'), JSON.stringify(manifest))
cpSync(site, join(packaged, 'site'), { recursive: true, force: false, errorOnExist: true })
