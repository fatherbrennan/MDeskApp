import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const scratch = resolve('.probe/tauri')
const A = '127.0.0.1:45381'
function page(title, label, appendix = '') {
  return `<!doctype html><title>${title}</title><script>
const socket = new WebSocket('ws://${A}/${label}');
socket.onopen = () => socket.send('fixture outbound');
socket.onmessage = e => {
  if (e.data === 'fixture inbound') document.title = '${label} received';
  socket.close();
};
${appendix}
</script>`
}
if (process.argv[2] === 'stage') {
  mkdirSync(resolve(scratch, 'site/sub'), {recursive: true})
  for (const [name, body] of Object.entries({
    'file-gate.html': page('entry ran', 'entry', `fetch('http://${A}/data').catch(() => {}).finally(() => location.assign('sub/nested.html'));`),
    'sub/nested.html': page('nested ran', 'nested'),
    'file-frame.html': '<!doctype html><title>parent ran</title><iframe src="file-child.html"></iframe>',
    'file-object.html': '<!doctype html><title>parent ran</title><object data="file-child.html" type="text/html"></object>',
    'file-child.html': page('child ran', 'child'),
    'file-remote.html': `<!doctype html><title>local ran</title><script>location.assign('http://${A}/remote.html')</script>`,
    'file-history.html': '<!doctype html><title>history ran</title><script>addEventListener("pageshow", e => { if (e.persisted) document.title = "history restored" })</script>',
    'file-next.html': '<!doctype html><title>next ran</title>',
    'file-sw.html': `<!doctype html><title>worker page</title><script>
      const go = () => location.assign('file-sw-target.html');
      navigator.serviceWorker.addEventListener('controllerchange', go, {once:true});
      navigator.serviceWorker.register('file-sw.js').catch(() => {document.title = 'worker rejected'});
    </script>`,
    'file-sw-target.html': '<!doctype html><title>disk ran</title>',
    'file-sw.js': `
      addEventListener('install', event => event.waitUntil(fetch('http://${A}/data').catch(() => {}).then(() => skipWaiting())));
      addEventListener('activate', event => event.waitUntil(clients.claim()));
      addEventListener('fetch', event => {
        if (event.request.mode === 'navigate' && new URL(event.request.url).pathname === '/file-sw-target.html') {
          event.respondWith(new Response('<title>worker synthetic ran</title>', {headers:{'Content-Type':'text/html'}}));
        }
      });
    `
  })) writeFileSync(resolve(scratch, 'site', name), body)
  process.exit(0)
}

const events = []
const mode = process.argv[2] || 'file'
const record = line => events.push({time: Date.now(), line})
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req, server) {
    const path = new URL(req.url).pathname
    const id = path.slice(1)
    if (['entry', 'nested', 'child', 'remote'].includes(id) && server.upgrade(req, {data: id})) {
      record('server upgraded ' + id)
      return
    }
    if (path === '/remote.html') {
      record('server received document')
      return new Response(page('remote ran', 'remote'), {headers: {'Content-Type': 'text/html'}})
    }
    if (path === '/data') record('server received HTTP')
    return new Response('fixture', {headers: {'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'}})
  },
  websocket: {
    message(socket, message) {
      assert.equal(message, 'fixture outbound')
      record('server received ' + socket.data)
      socket.send('fixture inbound')
    }
  }
})
const transport = createServer(client => {
  record('server TCP')
  const bridge = connect(server.port, '127.0.0.1')
  client.pipe(bridge).pipe(client)
  client.on('error', () => bridge.destroy())
  bridge.on('error', () => client.destroy())
})
transport.listen(45381, '127.0.0.1')
await once(transport, 'listening')

async function probe(path, verify) {
  const offset = events.length
  const child = spawn(resolve(scratch, 'target/release/MDeskApp-tauri-probe.exe'), [path, mode === 'sw-before' ? 'file' : mode], {
    cwd: scratch, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit']
  })
  const closed = once(child, 'close')
  const timeout = setTimeout(() => child.kill(), 15000)
  createInterface({input: child.stdout}).on('line', record)
  const wait = async (line, nth = 1, prefix = false) => {
    const count = () => events.slice(offset).filter(e => prefix ? e.line.startsWith(line) : e.line === line).length
    const end = Date.now() + 4500
    while (count() < nth && Date.now() < end && child.exitCode === null) {
      await delay(25)
    }
    assert(count() >= nth, 'missing ' + line)
  }
  const checkQuiet = async () => {
    await delay(450)
    assert.deepEqual(events.slice(offset).filter(e => e.line.startsWith('server ')), [])
    assert(!events.slice(offset).some(e => e.line.startsWith('title ')))
  }
  try {
    await verify(wait, decision => child.stdin.write(decision + '\n'), checkQuiet, () => events.slice(offset).map(e => e.line))
  } finally {
    child.stdin.end()
    const [exit] = await closed.finally(() => clearTimeout(timeout))
    console.log(JSON.stringify({path, mode, exit, events: events.slice(offset)}))
    assert.equal(exit, 0)
  }
}

try {
  if (mode === 'file-worker' || mode === 'sw-before' || mode === 'file-block-worker') {
    await probe('file-sw.html', async (wait, send, quiet, lines) => {
      await wait('held-file /file-sw.html')
      await quiet()
      send('allow')
      if (mode === 'file-block-worker') {
        await wait('service-worker script denied')
        await wait('title worker rejected')
        await delay(450)
        assert(!lines().some(line => line.startsWith('server ')))
        assert(!lines().includes('title worker synthetic ran'))
        return
      }
      await wait('held 45381 other method 7 4')
      send('deny')
      await wait('deny')
      assert(!lines().includes('server received HTTP'))
      if (mode === 'sw-before') {
        await wait('title worker synthetic ran')
        assert(!lines().includes('held-file /file-sw-target.html'))
      } else {
        await wait('held-file /file-sw-target.html')
        await delay(450)
        assert(!lines().includes('title worker synthetic ran'))
        assert(!lines().includes('title disk ran'))
        send('deny')
        await wait('deny', 2)
        assert(!lines().includes('title disk ran'))
      }
    })
  } else {
  await probe('file-gate.html', async (wait, send, quiet) => {
    await wait('held-file /file-gate.html')
    await quiet()
    send('deny')
    await wait('deny')
    await quiet()
  })
  await probe('file-gate.html', async (wait, send, quiet, lines) => {
    await wait('held-file /file-gate.html')
    await quiet()
    send('allow')
    await wait('server received entry')
    assert(!lines().includes('server received HTTP'))
    // The same approved file can use WS, while its intercepted fetch remains pending.
    await wait('held 45381 ', 1, true)
    send('deny')
    await wait('held-file /sub/nested.html')
    await delay(450)
    assert(!lines().includes('server upgraded nested'))
    send('allow')
    await wait('title nested received')
    send('reload')
    await wait('held-file /sub/nested.html', 2)
    await delay(450)
    assert.equal(lines().filter(line => line === 'server upgraded nested').length, 1)
    send('deny')
    await wait('deny', 2)
    await delay(450)
    assert.equal(lines().filter(line => line === 'server upgraded nested').length, 1)
    assert(!lines().includes('server received HTTP'))
  })
  for (const parent of ['file-frame.html', 'file-object.html']) await probe(parent, async (wait, send, quiet, lines) => {
    await wait('held-file /' + parent)
    await quiet()
    send('allow')
    await wait('title parent ran')
    await wait('held-file /file-child.html')
    await delay(450)
    assert(!lines().includes('server upgraded child'))
    send('deny')
    await wait('deny')
    await delay(450)
    assert(!lines().includes('server upgraded child'))
  })
  for (const approval of ['deny', 'allow']) {
    await probe('file-remote.html', async (wait, send, quiet, lines) => {
      await wait('held-file /file-remote.html')
      await quiet()
      send('allow')
      await wait('held 45381 ', 1, true)
      await delay(450)
      assert(!lines().includes('server received document'))
      send('allow')
      await wait('held-file external')
      await delay(450)
      assert(!lines().includes('server received document'))
      send(approval)
      if (approval === 'allow') {
        await wait('title remote received')
        await wait('held 45381 ', 2, true)
        send('deny')
        await wait('deny')
      } else {
        await wait('deny')
        await delay(450)
        assert(!lines().includes('server received document'))
      }
    })
  }
  await probe('file-history.html', async (wait, send, quiet, lines) => {
    await wait('held-file /file-history.html')
    await quiet()
    send('allow')
    await wait('title history ran')
    send('next')
    await wait('held-file /file-next.html')
    send('allow')
    await wait('title next ran')
    send('back')
    await wait('held-file /file-history.html', 2)
    assert(!lines().includes('title history restored'))
    send('deny')
    await wait('deny')
  })
  }
} finally {
  transport.close()
  await server.stop(true)
}
