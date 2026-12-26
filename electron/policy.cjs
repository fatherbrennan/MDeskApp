const bundledOrigin = 'mdeskapp://bundled'
const externalProtocols = new Set(['http:', 'https:', 'ws:', 'wss:'])
const documentTypes = new Set(['mainFrame', 'subFrame', 'object'])

function parseUrl(value) {
  try {
    const url = new URL(value)
    url.hash = ''
    return url
  } catch {
    return null
  }
}

function isBundled(url) {
  return url?.protocol === 'mdeskapp:' && url.host === 'bundled' && !url.username && !url.password
}

function assetPath(url) {
  if (!isBundled(url)) return null
  try {
    const name = url.pathname.slice(1) + (url.pathname.endsWith('/') || !url.pathname ? 'index.html' : '')
    const parts = name.split('/').map(part => decodeURIComponent(part))
    if (parts.some(part => !part || /[<>:"/\\|?*\u0000-\u001f]|[. ]$/u.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) return null
    return parts.join('/')
  } catch {
    return null
  }
}

function isGenerated(url) {
  return ['blob:', 'data:'].includes(url?.protocol) ||
    (url?.protocol === 'about:' && ['blank', 'srcdoc'].includes(url.pathname))
}

function isNavigable(url) {
  return isGenerated(url) || Boolean(assetPath(url)) ||
    (['http:', 'https:'].includes(url?.protocol) && !url.username && !url.password)
}

function requestKey(url, method, type) {
  return JSON.stringify([url.href, method, type])
}

function safeText(value) {
  return value.split(/[?#]/u, 1)[0].replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100)
}

function pageName(url) {
  if (!url) return 'This page'
  return safeText(assetPath(url) ?? url.pathname.split('/').filter(Boolean).pop() ?? url.host) || 'This page'
}

function requestKind(method, type) {
  if (method !== 'GET' && method !== 'HEAD') return 'upload'
  if (documentTypes.has(type)) return 'document'
  if (type === 'stylesheet') return 'style'
  return ['script', 'image', 'font'].includes(type) ? type : 'request'
}

function isServiceWorkerScript(headers) {
  return Object.entries(headers).some(([key, value]) =>
    (key.toLowerCase() === 'service-worker' && value === 'script') ||
    (key.toLowerCase() === 'sec-fetch-dest' && value === 'serviceworker'))
}

module.exports = {
  assetPath, bundledOrigin, documentTypes, externalProtocols, isBundled, isGenerated,
  isNavigable, isServiceWorkerScript, pageName, parseUrl, requestKey, requestKind, safeText,
}
