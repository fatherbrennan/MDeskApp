import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { createInterface } from 'node:readline'

const [, , cmd, engine] = process.argv
const host = '127.0.0.1'
const port = engine === 'tauri' ? 45381 : engine === 'electron' ? 45391 : 0
assert(port && ['stage', 'observe', 'check'].includes(cmd), 'stage|observe|check tauri|electron')
const A = 'http://' + host + ':' + port
const B = 'http://' + host + ':' + (port + 1)

function stage() {
  const dir = '.probe/' + engine + '/site'
  const files = {
    'index.html': '<script src="cases.js"></script>',
    'image.html': '<img src="' + A + '/image">',
    'script.html': '<script src="' + A + '/script"></script>',
    'frame.html': '<iframe src="' + A + '/frame"></iframe>',
    'css.html': '<style>@import "' + A + '/css";</style>fixture',
    'font.html': '<style>@font-face{font-family:f;src:url(' + A + '/font)}body{font-family:f}</style>fixture',
    'preconnect.html': '<link rel="preconnect" href="' + A + '">',
    'prefetch.html': '<link rel="prefetch" href="' + A + '/prefetch">',
    'dns.html': '<link rel="dns-prefetch" href="//localhost">',
    'cases.js': readFileSync(new URL('cases.js', import.meta.url), 'utf8')
      .replaceAll('PORT_A', port).replaceAll('PORT_B', port + 1),
    'worker.js': 'fetch("' + A + '/worker")',
    'shared.js': 'onconnect = () => fetch("' + A + '/shared")',
    'service.js': 'oninstall = e => e.waitUntil(fetch("' + A + '/service"))'
  }
  mkdirSync('.probe', {recursive: true})
  mkdirSync('.probe/' + engine)
  mkdirSync(dir)
  for (const [name, data] of Object.entries(files)) {
    const prefix = name.endsWith('.html') ? '<!doctype html><meta charset="utf-8"><body>' : ''
    writeFileSync(dir + '/' + name, prefix + data, {flag: 'wx'})
  }
  console.log(dir, Object.keys(files).length, A, B)
}

async function observe() {
  const events = [], listeners = []
  const reached = (kind, p, method, route) => {
    events.push(kind)
    console.log(JSON.stringify({time: Date.now(), kind, port: p, method, route}))
  }
  try {
    for (const p of [port, port + 1]) {
      const server = http.createServer((req, res) => {
        const path = req.url.split('?')[0]
        const route = /^\/(data|xhr|form|link|popup|redirect|beacon|worker|shared|service|socket|image|frame|css|font|script|prefetch|next|follow|background|check)$/.test(path) ? path : 'other'
        reached('http', p, req.method, route)
        req.resume()
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Connection', 'close')
        if (path === '/redirect') res.writeHead(302, {Location: B + '/next'})
        if (path === '/script') {
          res.setHeader('Content-Type', 'application/javascript')
          return res.end('fetch("' + B + '/follow")')
        }
        if (path === '/css') {
          res.setHeader('Content-Type', 'text/css')
          return res.end('body{background:url(' + B + '/background)}')
        }
        res.end('fixture')
      })
      server.on('connection', socket => {
        reached('tcp', p)
        socket.on('error', () => socket.destroy())
      })
      server.on('clientError', (_, socket) => socket.destroy())
      server.listen(p, host)
      await once(server, 'listening')
      listeners.push(server)
      const udp = createSocket('udp4')
      udp.on('message', () => reached('udp', p))
      udp.bind(p, host)
      await once(udp, 'listening')
      listeners.push(udp)
    }
    console.log('ready', A, B)
    if (cmd === 'observe') {
      for await (const line of createInterface({input: process.stdin})) if (line === 'stop') break
      return
    }
    assert.deepEqual(events, [])
    const socket = net.connect(port, host)
    await once(socket, 'connect')
    socket.end()
    await once(socket, 'close')
    assert.deepEqual(events, ['tcp'])
    const response = await fetch(A + '/check')
    assert.equal(await response.text(), 'fixture')
    assert.deepEqual(events, ['tcp', 'tcp', 'http'])
    const packet = once(listeners[3], 'message')
    listeners[1].send('test', port + 1, host)
    await packet
    assert.deepEqual(events, ['tcp', 'tcp', 'http', 'udp'])
  } finally {
    for (const server of listeners) {
      server.close()
      server.closeAllConnections?.()
    }
  }
}

if (cmd === 'stage') stage()
else await observe()
