const A = 'http://127.0.0.1:PORT_A', B = 'http://127.0.0.1:PORT_B'
const url = A + '/data?q=1'
function element(tag, attributes) {
  return document.body.appendChild(Object.assign(document.createElement(tag), attributes))
}
const get = () => fetch(url)
const cases = {
  fetch: get,
  duplicate: () => Promise.allSettled([get(), get()]),
  query: () => fetch(A + '/data?q=2'),
  post: () => fetch(url, {method: 'POST', body: 'fixture'}),
  type: () => element('img', {src: url}),
  alias: () => fetch(url.replace('127.0.0.1', 'localhost')),
  https: () => fetch(url.replace('http:', 'https:')),
  port: () => fetch(B + '/data?q=1'),
  xhr() {
    const x = new XMLHttpRequest()
    x.open('GET', A + '/xhr')
    x.send()
  },
  form() {
    const form = element('form', {action: A + '/form', method: 'post'})
    form.submit()
  },
  link: () => element('a', {href: A + '/link'}).click(),
  popup: () => window.open(A + '/popup'),
  redirect: () => fetch(A + '/redirect'),
  beacon: () => navigator.sendBeacon(A + '/beacon', 'fixture'),
  worker: () => new Worker('worker.js'),
  shared: () => new SharedWorker('shared.js'),
  service: () => navigator.serviceWorker.register('service.js'),
  socket: () => new WebSocket('ws://127.0.0.1:PORT_A/socket'),
  transport: () => new WebTransport('https://127.0.0.1:PORT_A/transport'),
  async rtc() {
    const pc = window.pc = new RTCPeerConnection({
      iceServers: [{urls: 'stun:127.0.0.1:PORT_A'}]
    })
    pc.createDataChannel('fixture')
    await pc.setLocalDescription(await pc.createOffer())
  }
}
function run(name) {
  document.title = name + ' started'
  try {
    window.result = cases[name]()
    window.result?.catch?.(() => { document.title = name + ' rejected' })
  } catch (e) { document.title = name + ' ' + e.name }
}
const selected = new URLSearchParams(location.search).get('case')
if (Object.hasOwn(cases, selected)) run(selected)
else for (const name of Object.keys(cases)) element('button', {textContent: name, onclick: () => run(name)})
