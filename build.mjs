import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, openSync, readSync, createWriteStream, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const sha = data => createHash('sha256').update(data).digest('hex')
// Only the complete, reviewed offline guide may skip file prompts.
const example = '6389acaf0c3d593d90fdf1b8d0d621715aedfaac2a43ce27fa145089656d7738'
const archive = 'electron-v44.5.1-win32-x64.zip'
const archiveHash = '9b382492dcfee91f8f9e92c91f7972550a1b95d2299cac72279dab33a600d7db'
const work = '.mdesk-building'
const state = '.mdesk-outputs.json'
const outputs = ['tauri/site', 'electron/site', 'release']

function inspect(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
    throw Error('Refusing link or special file: ' + path)
  return stat
}

// Large assets and portable runtimes share one bounded hash buffer.
const buffer = Buffer.allocUnsafe(1024 * 1024)
function fileHash(path) {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    let size
    while ((size = readSync(fd, buffer))) hash.update(buffer.subarray(0, size))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function tree(root) {
  if (!inspect(root)?.isDirectory()) throw Error('Expected directory: ' + root)
  const files = []
  function walk(prefix) {
    for (const name of readdirSync(join(root, prefix))) {
      const file = prefix + name
      const path = join(root, file)
      if (inspect(path).isDirectory()) walk(file + '/')
      else files.push([file, fileHash(path)])
    }
  }
  walk('')
  return Object.fromEntries(files.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
}

const digest = files => sha(JSON.stringify(files))

function copySite(files, dest) {
  for (const file of Object.keys(files)) {
    const target = join(dest, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join('src', file), target)
  }
}

async function runtime() {
  const path = resolve(work, 'runtime.zip')
  const cache = join(process.env.LOCALAPPDATA, 'electron', 'Cache')
  for (const dir of inspect(cache) ? readdirSync(cache, { withFileTypes: true }) : []) {
    if (!dir.isDirectory()) continue
    const cached = join(cache, dir.name, archive)
    if (!inspect(cached)?.isFile()) continue
    copyFileSync(cached, path)
    if (fileHash(path) === archiveHash) return path
    rmSync(path)
  }
  const response = await fetch('https://github.com/electron/electron/releases/download/v44.5.1/' + archive)
  if (!response.ok) throw Error('Electron download failed: HTTP ' + response.status)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(path, { flags: 'wx' }))
  if (fileHash(path) !== archiveHash) throw Error('Electron archive checksum mismatch')
  return path
}

function run(command, args, options) {
  execFileSync(command, args, { stdio: 'inherit', windowsHide: true, ...options })
}

function compile(zip, files, entry, dir) {
  const reviewed = digest(files) === example
  const manifest = resolve(work, 'example.json')
  if (reviewed) writeFileSync(manifest, JSON.stringify(files))
  const csc = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(version) || version !== JSON.parse(readFileSync('tauri/tauri.conf.json', 'utf8')).version)
    throw Error('Expected matching numeric MDeskApp versions in package.json and tauri/tauri.conf.json')
  const metadata = resolve(work, 'Version.cs')
  writeFileSync(metadata, `using System.Reflection;
[assembly: AssemblyProduct("MDeskApp")]
[assembly: AssemblyVersion("${version}")]
[assembly: AssemblyFileVersion("${version}")]
[assembly: AssemblyInformationalVersion("${version}")]
`)
  const flags = ['/nologo', '/target:winexe', '/platform:x64', '/optimize+',
    '/win32icon:' + resolve('tauri/icons/icon.ico')]
  const target = resolve('tauri/target')
  inspect(target)
  // Rust includes source paths in panic locations. Keep local directories out of public builds.
  const rustFlags = process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS?.trim().replace(/\s+/g, '\x1f')
  const flagsForCargo = [rustFlags, `--remap-path-prefix=${homedir()}=/home`,
    process.env.CARGO_HOME && `--remap-path-prefix=${process.env.CARGO_HOME}=/cargo`,
    `--remap-path-prefix=${resolve('.')}=/MDeskApp`].filter(Boolean).join('\x1f')
  run('cargo', ['build', '--locked', '--release', '--target-dir', target], {
    cwd: 'tauri', env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flagsForCargo,
      MDESK_ENTRY: entry, MDESK_EXAMPLE: reviewed ? '1' : '0', MDESK_SITE_HASH: digest(files) }
  })
  mkdirSync(dir)
  const tauri = join(dir, 'MDeskApp-tauri-windows-x64.exe')
  const electron = resolve(dir, 'MDeskApp-electron-windows-x64.exe')
  copyFileSync(join(target, 'release/MDeskApp.exe'), tauri)
  const unpacked = resolve(work, 'electron')
  const payload = resolve(work, 'app.zip')
  run(process.execPath, ['electron/package.mjs', entry, zip, unpacked, ...(reviewed ? [manifest] : [])])
  run(csc, [...flags, '/r:System.Web.Extensions.dll', '/out:' + join(unpacked, 'Permission.exe'), metadata, 'Consent.cs'])
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    '[IO.Compression.ZipFile]::CreateFromDirectory($env:MDESK_RUNTIME, $env:MDESK_PAYLOAD)'],
    { env: { ...process.env, MDESK_RUNTIME: unpacked, MDESK_PAYLOAD: payload } })
  run(csc, [...flags, '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
    '/resource:runtime.zip,runtime.zip', '/resource:app.zip,app.zip', '/out:' + electron, metadata, resolve('electron/Portable.cs')],
    { cwd: work })
  if (readdirSync(dir).length !== 2 || !inspect(tauri)?.size || !inspect(electron)?.size)
    throw Error('Expected both Windows executables in ' + dir)
  copyFileSync('THIRD-PARTY-NOTICES.txt', join(dir, 'THIRD-PARTY-NOTICES.txt'))
  const sums = Object.entries(tree(dir)).map(([name, hash]) => hash + '  ' + name + '\n')
  writeFileSync(join(dir, 'SHA256SUMS.txt'), sums.join(''))
}

// Keep prior outputs until both packages and all snapshot comparisons succeed.
async function build() {
  if (process.argv.length !== 2) throw Error('Usage: node build.mjs')
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Windows x64 required')
  const files = tree('src')
  const entry = ['index.html', 'docs/index.html'].find(name => Object.hasOwn(files, name))
  if (!entry) throw Error('Missing src/index.html or src/docs/index.html')
  const siteHash = digest(files)
  for (const parent of ['tauri', 'electron']) {
    if (!inspect(parent)) mkdirSync(parent)
    if (!inspect(parent).isDirectory()) throw Error('Expected directory: ' + parent)
  }
  mkdirSync(work)
  const undo = []
  let safeToClean = true
  try {
    const previous = inspect(state) ? JSON.parse(readFileSync(state, 'utf8')) : {}
    function checkOwned(path) {
      if (inspect(path) && previous[path] !== digest(tree(path)))
        throw Error('Refusing to replace unrecognized or modified output: ' + path)
    }
    for (const path of outputs) checkOwned(path)
    const zip = await runtime()
    function replace(index) {
      const path = outputs[index]
      const backup = join(work, 'previous-' + index)
      const next = join(work, 'new-' + index)
      checkOwned(path)
      if (inspect(path)) {
        renameSync(path, backup)
        undo.push(() => renameSync(backup, path))
      }
      renameSync(next, path)
      undo.push(() => renameSync(path, next))
    }
    for (const index of [0, 1]) {
      const current = outputs[index]
      if (previous[current] === siteHash && inspect(current)) continue
      copySite(files, join(work, 'new-' + index))
      if (digest(tree(join(work, 'new-' + index))) !== siteHash) throw Error('Invalid staging copy')
      replace(index)
    }
    const release = join(work, 'new-2')
    compile(zip, files, entry, release)
    for (const path of ['src', 'tauri/site', 'electron/site', join(work, 'electron/resources/app/site')]) {
      if (digest(tree(path)) !== siteHash) throw Error('Snapshot mismatch: ' + path)
    }
    const next = { 'tauri/site': siteHash, 'electron/site': siteHash, release: digest(tree(release)) }
    replace(2)
    writeFileSync(join(work, 'state'), JSON.stringify(next, null, 2))
    renameSync(join(work, 'state'), state)
  } catch (error) {
    safeToClean = false
    for (const restore of undo.reverse()) restore()
    safeToClean = true
    throw error
  } finally {
    if (safeToClean) rmSync(work, { recursive: true })
    else console.error('Rollback interrupted. Previous files preserved in ' + work)
  }
  console.log('Built both Windows x64 apps, checksums and third-party notices in release/.')
}

process.chdir(import.meta.dirname)
try { await build() }
catch (error) { console.error(error.message); process.exitCode = 1 }
