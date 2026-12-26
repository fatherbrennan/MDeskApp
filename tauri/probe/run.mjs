import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { resolve } from 'node:path'

const scratch = resolve('.probe/tauri')
const exe = resolve(scratch, 'target/release/MDeskApp-tauri-probe.exe')
if (process.argv[2] === 'extend') for (const [name, page] of Object.entries({
  'inline.html': '<script>document.title = "inline ran"</script>',
  'socket-check.html': '<script>addEventListener("securitypolicyviolation", () => { document.title = "socket CSP blocked" }); new WebSocket("ws://127.0.0.1:45381/socket"); document.title = "socket started"</script>',
  'turn.html': '<script>const pc = new RTCPeerConnection({iceServers:[{urls:"turn:127.0.0.1:45381?transport=tcp",username:"fixture",credential:"fixture"}]}); pc.createDataChannel("fixture"); pc.createOffer().then(offer => pc.setLocalDescription(offer)).then(() => { document.title = "turn started" }, () => { document.title = "turn rejected" })</script>',
  'worker-check.html': '<script>const w=new Worker("worker.js"); w.onmessage=e=>{document.title=e.data}; w.onerror=()=>{document.title="dedicated worker error"}</script>',
  'shared-check.html': '<script>try {const w=new SharedWorker("shared.js"); w.port.onmessage=e=>{document.title=e.data}; w.onerror=()=>{document.title="shared worker error"}} catch {document.title="shared worker unavailable"}</script>',
  'service-check.html': '<script>navigator.serviceWorker.register("service.js").then(r=>{document.title="service registration succeeded";r.addEventListener("updatefound",()=>{r.installing.onstatechange=()=>{document.title="service "+(r.active?"active":"changed")}})},()=>{document.title="service registration rejected"})</script>',
  'font-check.html': '<script>new FontFace("fixture","url(http://127.0.0.1:45381/font)").load().catch(()=>{document.title="font failed"})</script>',
})) {
  writeFileSync(resolve(scratch, 'site', name), '<!doctype html><meta charset="utf-8"><body>' + page)
}

if (process.argv[2] === 'extend') process.exit(0)

function run(command, args, cwd = process.cwd()) {
  const child = spawn(command, args, {cwd, windowsHide: true})
  const lines = []
  const closed = once(child, 'close')
  createInterface({input: child.stdout}).on('line', line => {
    lines.push({time: Date.now(), line})
  })
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  return {
    lines,
    async close(command) {
      child.stdin.end(command)
      const timer = setTimeout(() => child.kill(), 5000)
      const [code] = await closed.finally(() => clearTimeout(timer))
      assert.equal(code, 0, 'process exit status for ' + args.join(' '))
    },
    send(command) { child.stdin.write(command + '\n') },
    async wait(prefix, timeout = 8000, offset = 0) {
      const end = Date.now() + timeout
      while (!lines.slice(offset).some(event => event.line.startsWith(prefix)) && (child.exitCode === null) && Date.now() < end) {
        await delay(25)
      }
      assert(lines.slice(offset).some(event => event.line.startsWith(prefix)), 'timed out on ' + prefix + ' in ' + JSON.stringify(lines))
    }
  }
}

const channels = {
  inline: ['inline.html', null],
  image: ['image.html', '/image'],
  css: ['css.html', '/css'],
  font: ['font-check.html', '/font'],
  script: ['script.html', '/script'],
  frame: ['frame.html', '/frame'],
  fetch: ['index.html?case=fetch', '/data'],
  xhr: ['index.html?case=xhr', '/xhr'],
  form: ['index.html?case=form', '/form'],
  link: ['index.html?case=link', '/link'],
  redirect: ['index.html?case=redirect', '/redirect'],
  duplicate: ['index.html?case=duplicate', '/data'],
  popup: ['index.html?case=popup', null],
  beacon: ['index.html?case=beacon', '/beacon'],
  worker: ['worker-check.html', '/worker'],
  shared: ['shared-check.html', '/shared'],
  service: ['service-check.html', '/service'],
  alias: ['index.html?case=alias', null],
  socket: ['socket-check.html', null],
  rtc: ['index.html?case=rtc', null],
  turn: ['turn.html', null],
  transport: ['index.html?case=transport', null],
  preconnect: ['preconnect.html', null],
  prefetch: ['prefetch.html', '/prefetch'],
  dns: ['dns.html', null],
}
const selected = process.argv.slice(2)
const cases = selected.length ? selected : Object.keys(channels)
const observer = run(process.execPath, ['tests/probe.mjs', 'observe', 'tauri'])
let errors = 0
try {
  await observer.wait('ready')
  for (const name of cases) {
    assert(Object.hasOwn(channels, name), name)
    const [page, route] = channels[name]
    const modes = name === 'socket' ? ['', 'restricted', 'csp'] : ['rtc', 'preconnect', 'transport', 'turn'].includes(name) ? ['', 'restricted'] : ['']
    const decisions = route ? ['deny', 'allow'] : ['deny']
    for (const mode of modes) for (const decision of decisions) {
      const child = run(exe, [page, mode], scratch)
      const traceStart = observer.lines.length
      let decided, beforeDecision = [], beforeQueueDenial = []
      try {
        await child.wait('ready')
        if (route) await child.wait('held', 3500)
        // Observe the independent listeners for a bounded hold interval.
        await delay(route ? 650 : ['rtc', 'turn', 'transport', 'preconnect'].includes(name) ? 5200 : 1700)
        beforeDecision = observer.lines.slice(traceStart).filter(event => event.line.startsWith('{'))
        decided = Date.now()
        if (child.lines.some(event => event.line.startsWith('held '))) {
          child.send(decision)
          await child.wait(decision)
          // Give an allowed request time to reach the listener while the queue stays paused.
          await delay(750)
          beforeQueueDenial = observer.lines.slice(traceStart).filter(event => event.line.startsWith('{'))
        }
        const hostLines = prefix => child.lines.filter(event => event.line.startsWith(prefix)).length
        while (hostLines('held ') > hostLines('allow') + hostLines('deny')) {
          const offset = child.lines.length
          child.send('deny')
          await child.wait('deny', 3500, offset)
          await delay(500)
        }
      } catch (error) {
        errors++
        console.error(name, mode, decision, error.message)
      } finally {
        await child.close()
        await delay(500)
      }
      const events = observer.lines.slice(traceStart).filter(event => event.line.startsWith('{')).map(event => JSON.parse(event.line))
      const held = child.lines.filter(event => event.line.startsWith('held '))
      const requests = events.filter(event => event.kind === 'http')
      try {
        if (route) assert(held.length > 0)
        assert.equal(beforeDecision.length, 0, 'destination contact while held or unmediated')
        if (decision === 'allow') {
          assert.deepEqual(requests.map(event => [event.port, event.route]), [[45381, route]])
          if (['css', 'redirect', 'script'].includes(name)) assert(held.some(event => event.line.startsWith('held 45382 ')))
          if (name === 'duplicate') assert(held.filter(event => event.line.startsWith('held 45381 ')).length >= 2)
          if (name === 'form') assert.equal(requests[0].method, 'POST')
        } else {
          assert.equal(events.length, 0, 'destination contact with no permission')
        }
        if (name === 'inline') assert(child.lines.some(event => event.line === 'title inline ran'))
        if (mode === 'csp') assert(child.lines.some(event => event.line === 'title socket CSP blocked'))
      } catch (error) {
        errors++
        console.error(name, mode, decision, error.message)
      }
      console.log(JSON.stringify({name, mode, decision, decided, beforeDecision: beforeDecision.length, beforeQueueDenial: beforeQueueDenial.length, events, host: child.lines}))
    }
  }
} finally {
  await observer.close('stop\n')
}
process.exitCode = Number(errors > 0)
