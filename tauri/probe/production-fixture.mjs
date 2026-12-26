import { mkdirSync, writeFileSync } from 'node:fs'

const site = '.probe/tauri/site'
mkdirSync(site + '/sub', {recursive: true})
mkdirSync(site + '/sub/collision', {recursive: true})
const A = 'http://127.0.0.1:45381'
const B = 'http://127.0.0.1:45382'
for (const [name, body] of Object.entries({
  'index.html': '<!doctype html><title>Fixture entry</title><link rel="stylesheet" href="gate.css">' +
    '<img id="sample" src="gate.svg" alt="fixture"><script src="gate.js"></script><a href="sub/next.html">Next</a>' +
    '<script>addEventListener("load", async () => {' +
    'if (!window.fixtureScript || !document.querySelector("img").naturalWidth || ' +
    'getComputedStyle(document.body).getPropertyValue("--fixture").trim() !== "ready") return;' +
    'if ((await fetch("/missing-fixture.html")).status !== 404) return;' +
    'const get = (q) => fetch("' + A + '/data?q=" + q);' +
    'await Promise.allSettled([get(1), get(1)]); await get(2).catch(()=>{}); location.assign("sub/next.html");' +
    '})</script>',
  'gate.js': 'window.fixtureScript = true',
  'gate.css': 'body { --fixture: ready; }',
  'gate.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="seagreen"/></svg>',
  'sub/next.html': '<!doctype html><title>Fixture next</title><a href="../index.html">Back</a><script>(async () => {' +
    'await fetch("' + A + '/beacon",{method:"POST",body:"synthetic"}).catch(()=>{});' +
    'await fetch("' + A + '/xhr").catch(()=>{});' +
    'await fetch("' + B + '/data").catch(()=>{}); location.assign("collision/");' +
    '})()</script>',
  'sub/collision.html': '<!doctype html><script>location.assign("../../index.html")</script>',
  'sub/collision/index.html': '<!doctype html><title>Unexpected fallback</title>'
})) writeFileSync(site + '/' + name, body)
