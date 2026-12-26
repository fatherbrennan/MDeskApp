import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'

const cwd = resolve('.probe/tauri')
for (const mode of ['csp', '', 'restricted']) {
  const events = []
  const record = event => events.push({time: Date.now(), event})
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 45381,
    fetch(req, server) {
      if (req.url === 'http://127.0.0.1:45381/echo' && server.upgrade(req)) {
        record('upgraded')
        return
      }
      return new Response(null, {status: 404})
    },
    websocket: {
      message(ws, data) {
        if (data !== 'fixture outbound') return ws.close()
        record('server received')
        ws.send('fixture inbound')
      }
    }
  })
  try {
    const child = spawn(resolve(cwd, 'target/release/MDeskApp-tauri-probe.exe'), ['echo.html', mode],
      {cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit']})
    const timeout = setTimeout(() => child.kill(), 10000)
    const closed = once(child, 'close')
    createInterface({input: child.stdout}).on('line', line => {
      record(line)
      if (line.startsWith('held ')) child.stdin.write('deny\n')
      if (['title echo received', 'title echo blocked', 'deny'].includes(line)) child.stdin.end()
    })
    const [exit] = await closed.finally(() => clearTimeout(timeout))
    console.log(JSON.stringify({mode: mode || 'baseline', exit, events}))
    assert.equal(exit, 0)
    const observed = events.map(row => row.event)
    assert(observed.includes('ready'))
    assert(!observed.includes('allow'))
    if (mode === 'csp') {
      assert(observed.includes('title echo blocked'))
      assert(!observed.includes('upgraded'))
    } else {
      assert(observed.includes('server received'))
      assert(observed.includes('title echo received'))
      assert(!observed.some(line => line.startsWith('held ')))
    }
  } finally {
    await server.stop(true)
  }
}
