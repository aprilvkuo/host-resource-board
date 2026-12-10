import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('orca-plugin.json stays on minimal settings:own capability with exact 5 settings for v0.5.1', async () => {
  const raw = await readFile(resolve(ROOT_DIR, 'orca-plugin.json'), 'utf8')
  const manifest = JSON.parse(raw) as {
    version: string
    capabilities: Array<{ kind: string }>
    contributes: { settings: Array<{ key: string }> }
  }

  assert.equal(manifest.version, '0.5.1')
  assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])
  assert.deepEqual(
    manifest.contributes.settings.map((s) => s.key),
    ['remoteHosts', 'refreshIntervalSec', 'sshTimeoutSec', 'localHostLabel', 'showStatusBar']
  )
})

test('panel assets are pure offline CSP compliant (zero external URLs and zero inline style attrs)', async () => {
  const [html, css, js] = await Promise.all([
    readFile(resolve(ROOT_DIR, 'panel/index.html'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/styles.css'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  ])

  for (const [name, content] of [
    ['panel/index.html', html],
    ['panel/styles.css', css],
    ['panel/app.js', js]
  ] as const) {
    assert.ok(!/https?:\/\//i.test(content), `${name} must not reference external URLs`)
  }

  assert.ok(!/\sstyle\s*=/i.test(html), 'panel/index.html must not contain inline style attributes')
  assert.ok(!/\sstyle\s*=/i.test(js), 'panel/app.js must not generate inline style attributes')

  // Quantified width utility classes w-0 .. w-100 present for CSP-safe Tremor bars
  assert.ok(css.includes('.w-0 { width: 0%; }'))
  assert.ok(css.includes('.w-100 { width: 100%; }'))
})

test('panel implements Plan A Linear declutter architecture and Matte Obsidian dark tokens', async () => {
  const [css, js] = await Promise.all([
    readFile(resolve(ROOT_DIR, 'panel/styles.css'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  ])

  // Matte Obsidian tokens strictly scoped inside html.dark
  const darkBlockStart = css.indexOf('html.dark {')
  assert.ok(darkBlockStart > 0, 'html.dark block must exist')
  const darkBlockEnd = css.indexOf('}', darkBlockStart)
  const darkBlock = css.slice(darkBlockStart, darkBlockEnd)
  assert.ok(darkBlock.includes('--hrb-canvas: #0b0c0e'))
  assert.ok(darkBlock.includes('--hrb-surface-1: #121417'))
  assert.ok(darkBlock.includes('--hrb-surface-2: #181a1f'))
  assert.ok(darkBlock.includes('--hrb-inset: #0e1013'))

  // Plan A components & Keyed DOM Morphing preserved
  for (const token of [
    'status-banner',
    'host-list',
    'gpu-matrix',
    'tremor-track',
    'gpu-table',
    'legend-bar',
    'A2 4s 缓存',
    'morphHtml',
    'data-morph-key',
    'syncLoadingUi',
    'SNAPSHOT_STORAGE_KEY',
    'readCachedSnapshot',
    'writeCachedSnapshot',
    'localStorage',
    'v0.5.1'
  ]) {
    assert.ok(js.includes(token), `panel/app.js should include ${token}`)
  }
})
