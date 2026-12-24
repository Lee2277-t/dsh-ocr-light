/**
 * Package-shape guard: the things a bundle must state to be installable at
 * all, checked without starting DSH or touching the network.
 *
 * This is deliberately a smoke test, not a behaviour test: a plugin's real
 * behaviour needs a host profile, and that belongs in an e2e lane. What can
 * silently rot here is the packaging — a renamed patch file, a locale JSON
 * with a trailing comma, an icon that stopped being listed — and when it rots
 * the failure appears at install time, on someone else's machine.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('package.json names the package and declares a bundle patch', () => {
  assert.equal(typeof manifest.name, 'string')
  assert.match(manifest.name, /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u)
  assert.equal(typeof manifest.version, 'string')
  const declared = manifest.dsh?.bundle?.patch
  const files = typeof declared === 'string' ? [declared] : Array.isArray(declared) ? declared : []
  assert.ok(files.length > 0, 'package.json 必须声明 dsh.bundle.patch（字符串或列表）')
  for (const file of files) {
    assert.ok(existsSync(join(root, file)), `声明的补丁文件不存在：${file}`)
  }
})

test('the bundle patch is written for the loader, not a placeholder', () => {
  const declared = manifest.dsh?.bundle?.patch
  const files = typeof declared === 'string' ? [declared] : Array.isArray(declared) ? declared : []
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.match(text, /^- insert:/mu, `${file} 里没有 insert: 行，host 不会挂载任何东西`)
    assert.doesNotMatch(text, /[A-Za-z]:\\[\\/]/u, `${file} 含本机绝对路径`)
    assert.doesNotMatch(text, /^\s*- id:\s*$/mu, `${file} 有一行 id 为空`)
  }
})

test('the entry file exists and loads without a host', async (t) => {
  const main = manifest.main ?? 'index.js'
  assert.ok(existsSync(join(root, main)), `入口文件不存在：${main}`)
  // A module that throws on import is not a plugin; this catches syntax and
  // top-level mistakes. A host peer that is simply not installed on this
  // machine is a skip, not a failure: the plugin's contract is that the host
  // provides it, and CI for the repo has no DSH install by design.
  try {
    await import(new URL(`../${main}`, import.meta.url).href)
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /@deepseek-ai\//u.test(String(error.message))) {
      t.skip(`宿主 peer 未安装（${String(error.message).slice(0, 80)}）`)
      return
    }
    throw error
  }
})

function walkFiles(directory, suffix) {
  const out = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const full = join(directory, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, suffix))
    else if (entry.name.endsWith(suffix)) out.push(full)
  }
  return out
}

test('declared files that exist as globs resolve to something', () => {
  for (const pattern of manifest.files ?? []) {
    if (pattern.includes('**')) {
      // `src/**/*.js`: the directory before the glob decides where to look.
      const [dir] = pattern.split('/**')
      const suffix = pattern.split('*').pop() ?? ''
      assert.ok(walkFiles(join(root, dir), suffix).length > 0, `files 里的通配 ${pattern} 没有命中任何文件`)
    } else if (pattern.includes('*')) {
      const [dir, filePattern] = pattern.split('/')
      const suffix = filePattern.replace('*', '')
      assert.ok(readdirSync(join(root, dir)).filter(name => name.endsWith(suffix)).length > 0,
        `files 里的通配 ${pattern} 没有命中任何文件`)
    } else {
      assert.ok(existsSync(join(root, pattern)), `files 里的 ${pattern} 不存在`)
    }
  }
})

test('locale JSON files parse and say something', () => {
  const dir = join(root, 'locale')
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return
  for (const file of readdirSync(dir).filter(name => name.endsWith('.json'))) {
    const value = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    assert.ok(value !== null && typeof value === 'object' && Object.keys(value).length > 0, `${file} 是空的`)
  }
})

test('README says what the plugin does and how to install it', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  assert.ok(readme.length > 500, 'README 太短')
  assert.match(readme, /install|安装/iu, 'README 没有安装说明')
})

test('package.json can be installed by the market and by npm', () => {
  // 这些字段缺了不影响本机运行，但会影响发布：仓库地址、作者、npm test、
  // 以及 CHANGELOG 有没有随包发出去（市场审核会看这几样）。
  assert.match(String(manifest.repository?.url ?? ''), /github\.com/iu, '缺 repository')
  assert.equal(typeof manifest.author, 'string', '缺 author')
  assert.equal(manifest.scripts?.test, 'node --test', '缺 npm test')
  assert.ok((manifest.files ?? []).includes('CHANGELOG.md'), 'CHANGELOG 没进 files')
  assert.ok(existsSync(join(root, 'CHANGELOG.md')), 'CHANGELOG.md 不存在')
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  assert.ok(changelog.includes(`## ${manifest.version}`), `CHANGELOG 没有 ${manifest.version} 段落`)
})
