// Run from the workspace root with the shared synthetic fixture staged.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { copyFileSync, readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')

const local = 'mdeskapp://bundled'
const host = '127.0.0.1'
const ports = ['45391', '45392']
const pages = ['image', 'css', 'font', 'script', 'frame', 'preconnect', 'prefetch', 'dns']
const operations = ['fetch', 'duplicate', 'xhr', 'form', 'link', 'redirect', 'popup', 'beacon',
  'worker', 'shared', 'service', 'socket', 'rtc', 'transport']
const swScript = `
  oninstall = event => event.waitUntil(skipWaiting())
  onactivate = event => event.waitUntil(clients.claim())
  onfetch = event => {
    if (!event.request.url.endsWith('/swgenerated.html')) return
    event.respondWith(new Response(
      "<title>swtest generated</title><script>new WebTransport('https://${host}:${ports[0]}/transport')</script>",
      { headers: { 'Content-Type': 'text/html' } }))
  }
`
const swPage = `
  <!doctype html><script>
  navigator.serviceWorker.register('/swtest.js').then(() => navigator.serviceWorker.ready)
    .then(() => {
      if (navigator.serviceWorker.controller) location.href = '/swgenerated.html'
      else navigator.serviceWorker.addEventListener('controllerchange', () => location.href = '/swgenerated.html')
    }).catch(error => { document.title = 'swtest ' + error.name })
  </script>`

if (process.versions.electron) engine().catch(error => {
  console.error(error)
  require('electron').app.exit(1)
})
else run().catch(error => {
  console.error(error)
  process.exitCode = 1
})

async function run() {
  const [mode, ...selected] = process.argv.slice(2)
  assert(['deny', 'once', 'mitigate', 'turn', 'turn-mitigate', 'allowlist', 'allowlist-once',
    'font-two', 'file-deny', 'file-allow', 'file-reload', 'file-back', 'file-object', 'service-nav',
    'service-nav-external', 'service-nav-closed', 'popup-meta'].includes(mode), 'Unknown probe mode')
  const scratch = path.join(__dirname, '..', '.probe', 'electron')
  const script = path.join(scratch, 'probe.cjs')
  copyFileSync(__filename, script)
  const observer = spawn(process.execPath, ['tests/probe.mjs', 'observe', 'electron'], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  })
  const observerClosed = once(observer, 'close')
  const lines = createInterface({ input: observer.stdout })
  const events = []
  const observerReady = new Promise((resolve, reject) => {
    observerClosed.then(() => reject(Error('Observer exited before ready')))
    lines.on('line', line => {
      if (line.startsWith('ready ')) resolve()
      else {
        if (mode.startsWith('file-')) events.push(JSON.parse(line))
        console.log(line)
      }
    })
  })
  let siteServer
  try {
    await observerReady
    if (['service-nav-external', 'service-nav-closed'].includes(mode)) {
      siteServer = createServer((req, res) => {
        console.log(JSON.stringify({time: Date.now(), kind: 'served-http',
          resource: req.url === '/swtest.js' ? 'script' : req.url === '/swtest.html' ? 'page' : 'other'}))
        res.setHeader('Connection', 'close')
        if (req.url === '/swtest.js') {
          res.setHeader('Content-Type', 'text/javascript')
          res.end(swScript)
        } else if (req.url === '/swtest.html') {
          res.setHeader('Content-Type', 'text/html')
          res.end(swPage)
        } else res.writeHead(404).end()
      })
      siteServer.listen(0, host)
      await once(siteServer, 'listening')
      selected.push(String(siteServer.address().port))
    }
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const electron = spawn(path.join(scratch, 'runtime', 'electron.exe'), [script, mode, ...selected], {
      stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
      env,
    })
    const engineLines = createInterface({ input: electron.stdout })
    engineLines.on('line', line => {
      if (mode.startsWith('file-') && line.startsWith('{')) events.push(JSON.parse(line))
      console.log(line)
    })
    const [code] = await once(electron, 'close')
    assert.equal(code, 0, 'Electron probe exit')
  } finally {
    siteServer?.close()
    siteServer?.closeAllConnections()
    observer.stdin.end('stop\n')
    await observerClosed
  }
  if (mode.startsWith('file-')) checkFileProbe(mode, events)
}

function checkFileProbe(mode, events) {
  const select = kind => events.filter(event => event.kind === kind)
  const hits = select('udp')
  assert.equal(select('http').length + select('tcp').length, 0, 'No ordinary request was approved')
  if (mode === 'file-deny') {
    assert.equal(hits.length + select('served').length, 0, 'Denied document cannot run')
    assert.equal(select('file-deny').length, 1)
    return
  }
  const denyNested = ['file-allow', 'file-object'].includes(mode)
  const expected = denyNested ? ['/file.html'] : ['/file.html', '/nested.html']
  assert.deepEqual(select('served').map(event => event.file), expected)
  for (const [index, file] of expected.entries()) {
    const approval = select('file-allow').find(event => event.file === file)
    const served = select('served').find(event => event.file === file)
    assert(approval.time <= served.time)
  }
  const main = select('served')[0]
  assert(hits.length > 0 && hits.every(event => event.time >= main.time &&
    String(event.port) === ports[0]), 'Datagrams only from the first authorized load')
  assert.equal(select('held').length, expected.length, 'Ordinary fetch still needs independent consent')
  if (denyNested) {
    assert.equal(select('file-deny')[0].file, '/nested.html')
  } else {
    const reload = select('reload')[0]
    assert.equal(select('file-held').find(event => event.count === 2).file, '/file.html')
    assert.equal(select('file-deny')[0].file, '/file.html')
    assert(select('file-deny')[0].time >= reload.time)
  }
}

async function engine() {
  const { app, BrowserWindow, protocol, session } = require('electron')
  process.on('uncaughtException', error => { console.error(error); app.exit(1) })
  const [mode, ...selected] = process.argv.slice(2)
  const mitigate = mode.includes('mitigate')
  const allow = mode.endsWith('once')
  const fileProbe = mode.startsWith('file-')
  const serviceNav = mode.startsWith('service-nav')
  const popupMeta = mode === 'popup-meta'
  const servicePort = serviceNav ? selected[0] : undefined
  const startOrigin = servicePort ? 'http://' + host + ':' + servicePort : local
  const cases = fileProbe ? ['file'] : serviceNav ? ['swtest'] : popupMeta ? ['popupmeta'] :
    selected.length ? selected : [...pages, ...operations]
  assert(cases.every(name => pages.includes(name) || operations.includes(name) || ['file', 'swtest', 'popupmeta'].includes(name)))
  if (mode === 'font-two') assert.deepEqual(cases, ['font'])
  const profile = path.join(__dirname, 'profile')
  require('node:fs').mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.commandLine.appendSwitch('disable-background-networking')
  if (fileProbe) app.commandLine.appendSwitch('disable-features', 'BackForwardCache')
  if (mitigate) {
    app.commandLine.appendSwitch('disable-preconnect')
    app.commandLine.appendSwitch('dns-prefetch-disable')
    app.commandLine.appendSwitch('disable-quic')
  }
  protocol.registerSchemesAsPrivileged([{
    scheme: 'mdeskapp',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, allowServiceWorkers: true },
  }])
  const emit = (kind, extra = {}) => console.log(JSON.stringify({ time: Date.now(), kind, ...extra }))
  await app.whenReady()
  app.on('window-all-closed', () => {})
  emit('engine', { mode, electron: process.versions.electron, chrome: process.versions.chrome })

  for (const name of cases) {
    const ses = session.fromPartition('probe-' + name, { cache: false })
    await ses.setProxy({ mode: 'direct' })
    ses.setPermissionCheckHandler(() => false)
    ses.setPermissionRequestHandler((_, __, callback) => callback(false))
    if (servicePort) {
      ses.webRequest.onBeforeSendHeaders((details, callback) => {
        const sw = Object.entries(details.requestHeaders).some(([key, value]) =>
          (key.toLowerCase() === 'service-worker' && value === 'script') ||
          (key.toLowerCase() === 'sec-fetch-dest' && value === 'serviceworker'))
        emit('headers', { sw, type: details.resourceType })
        callback({ cancel: mode === 'service-nav-closed' && sw })
      })
    }
    ses.protocol.handle('mdeskapp', req => {
      const url = new URL(req.url)
      if (popupMeta && isBundled(url) && url.pathname === '/popupmeta.html') {
        return new Response(`<!doctype html><body><script>
          const origin = 'http://${host}:${ports[0]}'
          const link = document.body.appendChild(document.createElement('a'))
          Object.assign(link, {href: origin + '/link', target: '_blank'})
          link.click()
          for (const field of [false,true]) {
            const form = document.body.appendChild(document.createElement('form'))
            Object.assign(form, {action: origin + (field ? '/form-data' : '/form-empty'), method: 'post', target: '_blank'})
            if (field) Object.assign(form.appendChild(document.createElement('input')), {name: 'test', value: 'fixture'})
            form.submit()
          }
        </script>`, { headers: { 'Content-Type': 'text/html' } })
      }
      if (serviceNav && isBundled(url) && ['/swtest.html', '/swtest.js'].includes(url.pathname)) {
        emit('served', { file: url.pathname, destination: req.destination })
        return url.pathname === '/swtest.js' ?
          new Response(swScript, { headers: { 'Content-Type': 'text/javascript' } }) :
          new Response(swPage, { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } })
      }
      if (fileProbe && isBundled(url) && ['/file.html', '/nested.html'].includes(url.pathname)) {
        const port = url.pathname === '/file.html' ? ports[0] : ports[1]
        emit('served', { file: url.pathname, destination: req.destination })
        const script = `<script>
          const marker = sessionStorage.getItem('loaded')
          if (location.pathname === '/file.html') sessionStorage.setItem('loaded', 'yes')
          const transportPort = ${JSON.stringify(['file-reload', 'file-back'].includes(mode))} ?
            (marker && location.pathname === '/file.html' ? ${ports[1]} : ${ports[0]}) : ${port}
          const transport = new WebTransport('https://${host}:' + transportPort + '/transport')
          transport.closed.catch(() => {})
          transport.ready.catch(() => {})
          setTimeout(() => transport.close(), 800)
          fetch('http://${host}:${port}/xhr')
        </script>`
        const frame = url.pathname !== '/file.html' ? '' : mode === 'file-object' ?
          '<object type="text/html" data="nested.html"></object>' : '<iframe src="nested.html"></iframe>'
        return new Response('<!doctype html>' + script + frame,
          { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' } })
      }
      if (!isBundled(url) || !/^\/[a-z]+\.(html|js)$/.test(url.pathname)) return new Response(null, { status: 404 })
      const entry = path.join(__dirname, 'site', url.pathname.slice(1))
      let body
      try {
        body = readFileSync(entry, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return new Response(null, { status: 404 })
      }
      if (mode.startsWith('turn') && entry.endsWith('cases.js')) {
        body = body.replace("urls: 'stun:127.0.0.1:45391'", "urls: 'turn:127.0.0.1:45391?transport=tcp', username:'fixture', credential:'fixture'")
      }
      const headers = { 'Content-Type': entry.endsWith('.js') ? 'text/javascript' : 'text/html' }
      if (mitigate) headers['X-DNS-Prefetch-Control'] = 'off'
      if (mode.startsWith('allowlist')) headers['Connection-Allowlist'] = '(response-origin)'
      return new Response(body, { headers })
    })
    const children = []
    let held = 0
    let firstUrl
    const fileLoads = new Map()
    const pending = new Map()
    ses.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      if (serviceNav && (isBundled(url) || url.origin === startOrigin) &&
          ['/swtest.html', '/swtest.js', '/swgenerated.html'].includes(url.pathname)) {
        emit('document-hook', {
          file: url.pathname, type: details.resourceType,
          frame: Boolean(details.frame), contents: typeof details.webContentsId === 'number',
          initiator: Boolean(details.initiatorOrigin),
        })
        return callback({ cancel: url.pathname === '/swgenerated.html' })
      }
      if (fileProbe && isBundled(url) && ['/file.html', '/nested.html'].includes(url.pathname)) {
        const count = (fileLoads.get(url.pathname) ?? 0) + 1
        fileLoads.set(url.pathname, count)
        const accept = count === 1 &&
          (['file-reload', 'file-back'].includes(mode) || url.pathname === '/file.html' && mode !== 'file-deny')
        emit('file-held', { file: url.pathname, id: details.id, type: details.resourceType, count })
        const timer = setTimeout(() => {
          pending.delete(timer)
          emit(accept ? 'file-allow' : 'file-deny', { file: url.pathname, id: details.id })
          callback({ cancel: !accept })
        }, 500)
        pending.set(timer, callback)
        return
      }
      if (isBundled(url) || ['about:', 'blob:', 'data:'].includes(url.protocol)) return callback({})
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) ||
          url.hostname !== host || !ports.includes(url.port)) return callback({ cancel: true })
      firstUrl ??= url.href
      emit('held', {
        name, id: details.id, port: url.port, type: details.resourceType, method: details.method,
        sameUrlAsFirst: url.href === firstUrl, frame: Boolean(details.frame),
        contents: typeof details.webContentsId === 'number', initiator: Boolean(details.initiatorOrigin),
      })
      const request = ++held
      const timeout = setTimeout(() => {
        pending.delete(timeout)
        const accepted = (allow && request === 1) || (mode === 'font-two' && request <= 2)
        emit(accepted ? 'allow' : 'deny', { name, id: details.id })
        callback({ cancel: !accepted })
      }, 500 + (request === 2 && name === 'duplicate' ? 350 : 0))
      pending.set(timeout, callback)
    })
    const options = {
      show: false, focusable: false, skipTaskbar: true,
      webPreferences: {
        session: ses, offscreen: true, sandbox: true, contextIsolation: true,
        nodeIntegration: false, backgroundThrottling: false,
      },
    }
    const win = new BrowserWindow(options)
    if (mitigate) win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    win.webContents.setWindowOpenHandler(({ url, postBody, method }) => {
      const target = new URL(url)
      if (target.hostname !== host || !ports.includes(target.port)) return { action: 'deny' }
      if (popupMeta) {
        emit('popup-meta', { route: target.pathname, hasPost: postBody != null, method: method ?? null })
        return { action: 'deny' }
      }
      emit('popup', { name })
      return { action: 'allow', overrideBrowserWindowOptions: options }
    })
    win.webContents.on('did-create-window', child => {
      child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      if (mitigate) child.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      children.push(child)
    })
    win.webContents.on('page-title-updated', (_, title) => {
      if (title.startsWith(name + ' ')) emit('title', { name, result: title.slice(name.length + 1) })
    })
    emit('begin', { name })
    const entry = fileProbe || serviceNav || popupMeta || pages.includes(name) ? '/' + name + '.html' : '/index.html?case=' + name
    win.loadURL(startOrigin + entry).catch(() => {})
    if (['file-reload', 'file-back'].includes(mode)) {
      await delay(3500)
      if (mode === 'file-back') await win.loadURL('about:blank')
      emit('reload', { name })
      if (mode === 'file-back') win.webContents.navigationHistory.goBack()
      else win.webContents.reload()
    }
    // Observe bounded negative windows, then cancel remaining callbacks before destroying the renderer.
    await delay(['rtc', 'swtest'].includes(name) ? 4500 : (['file', 'transport', 'service'].includes(name) ? 2300 : 1700))
    for (const [timeout, callback] of pending) {
      clearTimeout(timeout)
      callback({ cancel: true })
    }
    for (const child of children) if (!child.isDestroyed()) child.destroy()
    if (!win.isDestroyed()) win.destroy()
    emit('end', { name, held })
  }
  app.exit(0)
}

function isBundled(url) {
  return url.protocol === 'mdeskapp:' && url.host === 'bundled' && !url.username && !url.password
}
