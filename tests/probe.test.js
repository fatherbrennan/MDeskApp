import { test, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('both engines receive identical synthetic pages on separate loopback ports', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'mdesk-probe-'))
  try {
    function site(engine, port) {
      execFileSync('node', [join(import.meta.dir, 'probe.mjs'), 'stage', engine], { cwd })
      const dir = join(cwd, '.probe', engine, 'site')
      const files = {}
      for (const name of readdirSync(dir)) {
        const page = readFileSync(join(dir, name), 'utf8')
        expect(page).not.toMatch(/PORT_[AB]/)
        for (const [, host, number] of page.matchAll(/(?:https?|ws):\/\/([^/:]+):(\d+)/g)) {
          expect(host).toBe('127.0.0.1')
          expect([port, port + 1]).toContain(Number(number))
        }
        files[name] = page.replaceAll(String(port), 'A').replaceAll(String(port + 1), 'B')
      }
      expect(files['image.html']).toContain('http://127.0.0.1:A/image')
      expect(files['cases.js']).toContain('http://127.0.0.1:B')
      return files
    }
    expect(site('tauri', 45381)).toEqual(site('electron', 45391))
  } finally {
    rmSync(cwd, { recursive: true })
  }
})
