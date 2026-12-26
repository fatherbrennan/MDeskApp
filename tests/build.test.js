import { test, expect } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('build refuses missing entry, escaping junctions and unowned output without replacing files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'mdesk-build-'))
  const file = name => join(cwd, name)
  function rejects(message, ...args) {
    const result = spawnSync('node', ['build.mjs', ...args], { cwd, encoding: 'utf8', windowsHide: true })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(message)
    expect(readFileSync(file('release/original'), 'utf8')).toBe('preserve')
  }
  try {
    copyFileSync(join(import.meta.dir, '..', 'build.mjs'), file('build.mjs'))
    mkdirSync(file('src'))
    mkdirSync(file('release'))
    writeFileSync(file('release/original'), 'preserve')
    rejects('Usage: node build.mjs', '--unknown')
    rejects('Missing src/index.html or src/docs/index.html')
    mkdirSync(file('src/docs'))
    writeFileSync(file('src/docs/index.html'), 'docs')
    rejects('Refusing to replace unrecognized')
    rmSync(file('src/docs/index.html'))
    writeFileSync(file('src/index.html'), 'safe')
    symlinkSync(file('release'), file('src/outside'), 'junction')
    rejects('Refusing link')
    rmSync(file('src/outside'))
    rejects('Refusing to replace unrecognized')
    expect(readFileSync(file('src/index.html'), 'utf8')).toBe('safe')
  } finally {
    rmSync(cwd, { recursive: true })
  }
})
