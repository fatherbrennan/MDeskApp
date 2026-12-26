const a = 'http://127.0.0.1:45431'
const b = 'http://127.0.0.1:45432'
const key = a + '/request?q=VERIFY_PRIVATE_QUERY'
const send = (url, options) => fetch(url, {cache: 'no-store', ...options}).catch(() => null)
function img(url) {
  return new Promise(done => {
    const node = document.createElement('img')
    node.onload = node.onerror = done
    node.src = url
    document.body.append(node)
  })
}
function script(url) {
  return new Promise(done => {
    const node = document.createElement('script')
    node.onload = node.onerror = done
    node.src = url
    document.body.append(node)
  })
}
async function run() {
  try {
    const transport = new WebTransport('https://127.0.0.1:45434/transport')
    transport.ready.catch(() => {})
    transport.closed.catch(() => {})
    window.transport = transport
  } catch (_) {}
  await Promise.all([send(a + '/duplicate'), send(a + '/duplicate')])
  await send(key)
  await send(key)
  await send(key + '_CHANGED')
  await send(key, {method: 'POST', body: 'request-body'})
  await img(key)
  await send(key.replace('127.0.0.1', 'localhost'))
  await send(key.replace('http:', 'https:'))
  await send(key.replace('45431', '45432'))
  await send(a + '/redirect')
  await script(a + '/script')
  await send(a + '/source')
  await send(a + '/upload', {method: 'POST', body: 'fixture-data'})
  await img(a + '/image')
  await send(b + '/other')
  await send(b + '/hostile/%3Cimg%20src%3Dx%3E%26%E2%80%AE' + 'a'.repeat(280) + '?secret=VERIFY_PRIVATE_QUERY')
  await send('http://127.0.0.1:45433/unavailable')
  location.href = 'nested.html'
}
run()
