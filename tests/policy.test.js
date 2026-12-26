import { expect, test } from 'bun:test'
import { assetPath, isNavigable, isServiceWorkerScript, pageName, parseUrl, requestKey } from '../electron/policy.cjs'

test('the packaged origin confines local asset names', () => {
  expect(assetPath(parseUrl('mdeskapp://bundled/folder/today%20photo.png?cache=1'))).toBe('folder/today photo.png')
  expect(assetPath(parseUrl('mdeskapp://bundled/'))).toBe('index.html')
  for (const url of ['mdeskapp://bundled.evil/x', 'mdeskapp://bundled:123/x', 'mdeskapp://user@bundled/x',
    'mdeskapp://bundled/%2Foutside', 'mdeskapp://bundled/..%5Coutside',
    'mdeskapp://bundled/file.txt%3Acontent', 'mdeskapp://bundled/COM1', 'mdeskapp://bundled/%C0']) {
    expect(assetPath(parseUrl(url))).toBeNull()
  }
  for (const url of ['https://user:secret@example.com/path', 'file:///C:/private.txt', 'mailto:abc@example.com', 'ms-appinstaller:?source=abc']) {
    expect(isNavigable(parseUrl(url))).toBe(false)
  }
})

test('request keys preserve query, method and type at an exact normalized origin', () => {
  const original = parseUrl('https://EXAMPLE.com:443/charts?chart=1#tab')
  const key = requestKey(original, 'GET', 'script')
  expect(key).toBe(requestKey(parseUrl('https://example.com/charts?chart=1'), 'GET', 'script'))
  for (const [url, method, type] of [
    ['https://example.com/charts?chart=2', 'GET', 'script'],
    ['https://example.com/charts?chart=1', 'POST', 'script'],
    ['https://example.com/charts?chart=1', 'GET', 'image'],
    ['https://example.com.evil/charts?chart=1', 'GET', 'script'],
    ['https://example.com:444/charts?chart=1', 'GET', 'script'],
    ['http://example.com/charts?chart=1', 'GET', 'script'],
  ]) expect(requestKey(parseUrl(url), method, type)).not.toBe(key)
  expect(pageName(parseUrl('https://user:secret@example.com/charts?card=private'))).toBe('charts')
})

test('normal workers and scripts do not carry the browser registration markers', () => {
  expect(isServiceWorkerScript({ 'Service-Worker': 'script' })).toBe(true)
  expect(isServiceWorkerScript({ 'Sec-Fetch-Dest': 'serviceworker' })).toBe(true)
  expect(isServiceWorkerScript({ 'Sec-Fetch-Dest': 'worker' })).toBe(false)
  expect(isServiceWorkerScript({ 'Sec-Fetch-Dest': 'script' })).toBe(false)
})
