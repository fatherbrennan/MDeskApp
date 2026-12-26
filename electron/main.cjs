const { app, BrowserWindow, Menu, protocol, session } = require('electron')
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { readFile, realpath, stat } = require('node:fs/promises')
const { dirname, extname, isAbsolute, join, relative, sep } = require('node:path')
const {
  assetPath, bundledOrigin, documentTypes, externalProtocols, isBundled, isGenerated,
  isNavigable, isServiceWorkerScript, pageName, parseUrl, requestKey, requestKind, safeText,
} = require('./policy.cjs')

// Electron includes the full URL in failed-navigation warnings.
const warningListeners = process.listeners('warning')
process.removeAllListeners('warning')
process.on('warning', warning => {
  if (warning.name === 'electron' && warning.message.startsWith('Failed to load URL: ')) return
  for (const listener of warningListeners) listener.call(process, warning)
})

const mime = {
  '.html': 'text/html', '.htm': 'text/html', '.xhtml': 'application/xhtml+xml',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.txt': 'text/plain', '.xml': 'application/xml', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm',
}

app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-features', 'BackForwardCache')
protocol.registerSchemesAsPrivileged([{
  scheme: 'mdeskapp',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}])

app.on('window-all-closed', () => app.quit())
app.whenReady().then(start).catch(() => app.exit(1))

function inside(base, file) {
  const location = relative(base, file)
  return location !== '' && location !== '..' && !location.startsWith('..' + sep) && !isAbsolute(location)
}

async function start() {
  const moduleRoot = await realpath(__dirname)
  const site = await realpath(join(moduleRoot, 'site'))
  if (!inside(moduleRoot, site)) throw Error('Bundled site escaped the app directory')
  const { entry } = require('./package.json')
  if (entry !== 'index.html' && entry !== 'docs/index.html') throw Error('Invalid entry page')
  const readAsset = async (name, head = false) => {
    const path = await realpath(join(site, name))
    if (!inside(site, path)) throw Error('Asset escaped the bundled site')
    if (head) return (await stat(path)).isFile() ? Buffer.alloc(0) : null
    return readFile(path)
  }
  const audited = await auditedAssets(readAsset, entry)
  const permissionExe = join(dirname(process.execPath), 'Permission.exe')
  const ses = session.fromPartition('mdeskapp', { cache: false })
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_, __, callback) => callback(false))
  ses.setDevicePermissionHandler(() => false)
  ses.on('will-download', event => event.preventDefault())
  ses.protocol.handle('mdeskapp', async req => {
    const url = parseUrl(req.url)
    const name = assetPath(url)
    if (!name || !['GET', 'HEAD'].includes(req.method)) return new Response(null, { status: 404 })
    try {
      const bytes = audited ? audited.get(name) : await readAsset(name, req.method === 'HEAD')
      if (!bytes) return new Response(null, { status: 404 })
      return new Response(req.method === 'HEAD' ? null : bytes, {
        headers: {
          'Content-Type': mime[extname(name).toLowerCase()] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  })

  Menu.setApplicationMenu(null)
  const win = new BrowserWindow({
    title: 'MDeskApp',
    icon: join(moduleRoot, 'icon.ico'),
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      spellcheck: false,
    },
  })

  const requests = new Set()
  const sources = new Set()
  const pending = new Map()
  let queue = Promise.resolve()
  let promptProcess
  const valid = (id, attempt) => !win.isDestroyed() && pending.get(id) === attempt
  const ask = async (payload, id, attempt) => {
    if (!valid(id, attempt)) return 0
    const owner = Number(win.getNativeWindowHandle().readBigUInt64LE())
    if (!Number.isSafeInteger(owner) || owner <= 0) return 0
    const code = await new Promise(resolve => {
      const child = spawn(permissionExe, [], { stdio: ['pipe', 'ignore', 'ignore'] })
      promptProcess = child
      let inputFailed = false
      child.once('error', () => resolve(0))
      child.stdin.on('error', () => { inputFailed = true })
      child.once('close', code => {
        if (promptProcess === child) promptProcess = undefined
        resolve(inputFailed ? 0 : code)
      })
      child.stdin.end(JSON.stringify({ owner, ...payload }))
    })
    return valid(id, attempt) ? code : 0
  }

  async function decide(details, url, name, attempt) {
    const { id, method, resourceType } = details
    const path = safeText(url.pathname)
    const needsFile = documentTypes.has(resourceType) && !(name && audited?.has(name))
    if (name) {
      return !needsFile || (await ask({ page: pageName(url), origin: '', method, path, kind: 'file' }, id, attempt)) === 71
    }
    const origin = url.origin
    if (origin === 'null' || !valid(id, attempt)) return false
    const key = requestKey(url, method, resourceType)
    let code = 71
    if (!sources.has(origin) && !requests.has(key)) {
      const page = initiatingPage(details, win.webContents)
      code = await ask({ page, origin, method, path, kind: requestKind(method, resourceType) }, id, attempt)
      if (![71, 72, 73].includes(code)) return false
    }
    if (needsFile && (await ask({ page: pageName(url), origin, method, path, kind: 'file' }, id, attempt)) !== 71) return false
    if (!valid(id, attempt)) return false
    if (code === 72) requests.add(key)
    if (code === 73) sources.add(origin)
    return true
  }

  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = parseUrl(details.url)
    if (isGenerated(url)) return callback({})
    const name = assetPath(url)
    if (!name && (!externalProtocols.has(url?.protocol) || url.origin === 'null' || url.username || url.password))
      return callback({ cancel: true })
    if (name && (!documentTypes.has(details.resourceType) || audited?.has(name))) return callback({})
    const attempt = {}
    pending.set(details.id, attempt)
    const complete = (allow) => {
      const accepted = allow && valid(details.id, attempt)
      if (pending.get(details.id) === attempt) pending.delete(details.id)
      callback({ cancel: !accepted })
    }
    queue = queue.then(() => decide(details, url, name, attempt)).then(complete, () => complete(false)).catch(() => {})
  })
  ses.webRequest.onErrorOccurred(({ id }) => pending.delete(id))
  // Service worker-generated documents can skip the file-load request hook.
  ses.webRequest.onBeforeSendHeaders(({ requestHeaders }, callback) => {
    callback({ cancel: isServiceWorkerScript(requestHeaders) })
  })

  const preventUnsafeNavigation = event => {
    if (!isNavigable(parseUrl(event.url))) event.preventDefault()
  }
  win.webContents.on('will-frame-navigate', preventUnsafeNavigation)
  win.webContents.on('will-redirect', preventUnsafeNavigation)
  win.webContents.on('will-attach-webview', event => event.preventDefault())
  win.webContents.on('will-prevent-unload', event => event.preventDefault())
  win.webContents.setWindowOpenHandler(({ url, postBody }) => {
    const target = parseUrl(url)
    if (postBody == null && target && isNavigable(target) && !isGenerated(target)) setImmediate(() => {
      if (!win.isDestroyed()) win.loadURL(url).catch(() => {})
    })
    return { action: 'deny' }
  })
  win.on('closed', () => {
    pending.clear()
    promptProcess?.kill()
  })
  win.loadURL(bundledOrigin + '/' + entry).catch(() => {})
}

function initiatingPage(details, contents) {
  try {
    const frame = parseUrl(details.frame?.url)
    if (frame && !isGenerated(frame)) return pageName(frame)
  } catch {
    // A detached frame's source can outlive the frame itself.
  }
  const initiator = parseUrl(details.initiatorOrigin)
  if (details.webContentsId == null) {
    if (isBundled(initiator)) return 'Bundled background code'
    return initiator?.origin && initiator.origin !== 'null' ? safeText(initiator.origin) : 'Background code'
  }
  if (initiator && !isBundled(initiator)) return pageName(initiator)
  return pageName(parseUrl(contents.getURL()))
}

async function auditedAssets(readAsset, entry) {
  try {
    const manifest = JSON.parse(await readFile(join(__dirname, 'example.json'), 'utf8'))
    const files = new Map()
    for (const [name, sha] of Object.entries(manifest)) {
      const url = parseUrl(bundledOrigin + '/' + name.split('/').map(encodeURIComponent).join('/'))
      if (assetPath(url) !== name) return null
      const bytes = await readAsset(name)
      if (sha !== createHash('sha256').update(bytes).digest('hex')) return null
      files.set(name, bytes)
    }
    return files.has(entry) ? files : null
  } catch {
    return null
  }
}
