import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

import {
  DEFAULT_REGISTRY, UPDATE_ERROR_KINDS, applyPayload, autoUpdateThroughDshHost, classifyRestart, compareVersions,
  createSelfUpdater, describeInstallOwner, describeUpdateError, extractPackageFiles, installDshUpdate,
  isDefaultAllowedPayloadPath, isDshBundleManifest, isPrereleaseVersion, listDshVersions,
  normalizePayloadPath, parseTar, parseVersion, readDependencySpec, resolveDshUpdateRoute, resolveSafePath,
  selfUpdateDelayMs, selfUpdateIntervalMs, verifyPayload,
} from '../src/index.js'

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function octalField(value, length) {
  return value.toString(8).padStart(length - 1, '0') + '\0'
}

function tarHeader(name, size, typeflag, prefix) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(octalField(0o644, 8), 100, 8, 'utf8')
  header.write(octalField(0, 8), 108, 8, 'utf8')
  header.write(octalField(0, 8), 116, 8, 'utf8')
  header.write(octalField(size, 12), 124, 12, 'utf8')
  header.write(octalField(0, 12), 136, 12, 'utf8')
  header.write('        ', 148, 8, 'utf8')
  header.write(typeflag, 156, 1, 'utf8')
  header.write('ustar\0', 257, 6, 'utf8')
  header.write('00', 263, 2, 'utf8')
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8')
  return header
}

function tarEntry(name, data, typeflag = '0', prefix) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const chunks = [tarHeader(name, body.length, typeflag, prefix), body]
  const pad = (512 - (body.length % 512)) % 512
  if (pad > 0) chunks.push(Buffer.alloc(pad))
  return Buffer.concat(chunks)
}

function paxRecord(key, value) {
  const body = key + '=' + value + '\n'
  let length = body.length + 2
  for (let i = 0; i < 6; i++) length = body.length + String(length).length + 1
  return String(length) + ' ' + body
}

function tarArchive(entries) {
  const chunks = entries.map((entry) => tarEntry(entry.path, entry.data, entry.typeflag, entry.prefix))
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

function makeTarball(files, options) {
  const opts = options || {}
  const entries = []
  for (const file of files) {
    if (opts.gnuLong === file.path) {
      entries.push({ path: '././@LongLink', data: Buffer.from('package/' + file.path + '\0'), typeflag: 'L' })
      entries.push({ path: 'package/short', data: file.data })
    } else if (opts.paxPath === file.path) {
      entries.push({ path: 'PaxHeader/x', data: Buffer.from(paxRecord('path', 'package/' + file.path)), typeflag: 'x' })
      entries.push({ path: 'package/short', data: file.data })
    } else {
      entries.push({ path: 'package/' + file.path, data: file.data })
    }
  }
  return gzipSync(tarArchive(entries))
}

function integrityOf(buffer) {
  return 'sha512-' + createHash('sha512').update(buffer).digest('base64')
}

function makeFixture(options) {
  const opts = options || {}
  const base = mkdtempSync(join(tmpdir(), 'dsh-update-kit-'))
  const packageDir = join(base, 'node_modules', 'demo-plugin')
  const dataDir = join(base, 'data')
  mkdirSync(join(packageDir, 'lib'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: 'demo-plugin',
    version: opts.version || '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2) + '\n')
  writeFileSync(join(packageDir, 'lib', 'index.js'), '// old\n')
  writeFileSync(join(packageDir, 'cordis.patch.yml'), '- id: demo\n')
  writeFileSync(join(base, 'profile-package.json'), '{"lock":"unchanged"}\n')
  return { base, packageDir, dataDir, cleanup() { rmSync(base, { recursive: true, force: true }) } }
}

function makePayload(version, extra, manifestExtra) {
  const manifest = Object.assign({
    name: 'demo-plugin', version, dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, manifestExtra || {})
  const files = [
    { path: 'package.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') },
    { path: 'lib/index.js', data: Buffer.from('// new ' + version + '\n') },
    { path: 'cordis.patch.yml', data: Buffer.from('- id: demo\n') },
  ].concat(extra || [])
  const tarball = makeTarball(files)
  return { files, tarball, integrity: integrityOf(tarball), manifest }
}

function responseJson(body) {
  return { ok: true, status: 200, json: async () => body, arrayBuffer: async () => Buffer.alloc(0) }
}

function makeUpdater(fixture, payload, options) {
  const opts = options || {}
  const requests = []
  const updater = createSelfUpdater({
    packageDir: fixture.packageDir,
    dataDir: fixture.dataDir,
    runningVersion: opts.runningVersion || '1.0.0',
    packageName: 'demo-plugin',
    registry: DEFAULT_REGISTRY,
    now: () => 1760000000000,
    ...opts.updater,
    fetch: async (url) => {
      requests.push(url)
      if (opts.onFetch) {
        const custom = await opts.onFetch(url, requests.length)
        if (custom) return custom
      }
      if (url.endsWith('/latest')) {
        return responseJson({ version: opts.latestVersion === undefined ? payload.manifest.version : opts.latestVersion, dist: { integrity: payload.integrity } })
      }
      return { ok: true, status: 200, arrayBuffer: async () => payload.tarball }
    },
  })
  return { updater, requests }
}

test('SemVer 2.0 precedence covers prereleases and build metadata', () => {
  assert.deepEqual(parseVersion('1.2.3-rc.1+build.5').prerelease, ['rc', '1'])
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareVersions('1.0.0-beta.11', '1.0.0-beta.2'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0+build.1', '1.0.0+build.2'), 0)
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1)
  assert.equal(parseVersion('1.0.0-01'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.equal(isPrereleaseVersion('2.0.0-next.1'), true)
  assert.equal(isPrereleaseVersion('2.0.0'), false)
  assert.equal(compareVersions('garbage', '1.0.0'), 0)
})

test('delay and interval helpers are bounded and configurable', () => {
  assert.equal(selfUpdateDelayMs({}, () => 0), 30000)
  assert.equal(selfUpdateDelayMs({ DSH_PLUGIN_UPDATE_DELAY_MS: '1200' }, () => 0), 1200)
  assert.equal(selfUpdateDelayMs({ DSH_PLUGIN_UPDATE_DELAY_MS: '1.5' }, () => 0), 30000)
  assert.equal(selfUpdateDelayMs({}, () => 1), 35000)
  assert.equal(selfUpdateDelayMs({}, () => 0, { envVar: 'DEMO_DELAY', defaultDelayMs: 50, jitterMs: 10 }), 50)
  assert.equal(selfUpdateDelayMs({ DEMO_DELAY: '20' }, () => 0, { envVar: 'DEMO_DELAY', defaultDelayMs: 50, jitterMs: 10 }), 20)
  assert.equal(selfUpdateIntervalMs({}, () => 0), 6 * 60 * 60 * 1000)
  assert.equal(selfUpdateIntervalMs({ DSH_PLUGIN_UPDATE_INTERVAL_MS: '0' }, () => 0), 0)
  assert.equal(selfUpdateIntervalMs({ DSH_PLUGIN_UPDATE_INTERVAL_MS: '0' }, () => 1), 0, '0 disables periodic checks even with jitter')
  assert.equal(selfUpdateIntervalMs({ DSH_PLUGIN_UPDATE_INTERVAL_MS: '100000000000' }, () => 0), 7 * 24 * 60 * 60 * 1000)
})

test('payload path policy allows plugin content but blocks install trees and secrets', () => {
  assert.equal(normalizePayloadPath('lib/index.js'), 'lib/index.js')
  assert.equal(normalizePayloadPath('a\\b.js'), 'a/b.js')
  for (const bad of ['', '/etc/passwd', 'C:\\x', '../x', 'a/../b', 'a//b', 'a\0b', null]) {
    assert.equal(normalizePayloadPath(bad), null, String(bad))
  }
  for (const allowed of ['package.json', 'index.js', 'lib/index.js', 'icon.svg', 'locale/en.json', 'docs/DETAIL.md', '.env.example']) {
    assert.equal(isDefaultAllowedPayloadPath(allowed), true, allowed)
  }
  for (const denied of ['node_modules/a/index.js', '.git/config', '.env', '.env.local', '.npmrc', 'pnpm-lock.yaml', 'package-lock.json', 'x/node_modules/y.js']) {
    assert.equal(isDefaultAllowedPayloadPath(denied), false, denied)
  }
  assert.equal(resolveSafePath('/tmp/pkg', 'lib/index.js'), resolve('/tmp/pkg', 'lib/index.js'))
  assert.equal(resolveSafePath('/tmp/pkg', '../escape'), null)
})

test('tar parser validates checksums, handles pax and GNU long names, and rejects unsafe entries', () => {
  const payload = makePayload('1.1.0', [{ path: 'docs/a-very-long-name-that-does-not-fit.txt', data: Buffer.from('pax') }])
  const withPax = extractPackageFiles(makeTarball([{ path: 'lib/x.js', data: Buffer.from('//pax') }], { paxPath: 'lib/x.js' }))
  assert.equal(withPax[0].path, 'lib/x.js')
  const withGnu = extractPackageFiles(makeTarball([{ path: 'lib/gnu-long-name.js', data: Buffer.from('//gnu') }], { gnuLong: 'lib/gnu-long-name.js' }))
  assert.equal(withGnu[0].path, 'lib/gnu-long-name.js')
  assert.ok(extractPackageFiles(payload.tarball).some((file) => file.path === 'docs/a-very-long-name-that-does-not-fit.txt'))

  const badChecksum = Buffer.from(tarArchive([{ path: 'package/package.json', data: Buffer.from('{}') }]))
  badChecksum[10] ^= 0xff
  assert.throws(() => parseTar(badChecksum), /checksum/)

  const link = gzipSync(tarArchive([{ path: 'package/link', data: Buffer.from('target'), typeflag: '2' }]))
  assert.throws(() => extractPackageFiles(link), /unsupported tar entry type/)

  const traversal = gzipSync(tarArchive([{ path: 'package/../../evil.js', data: Buffer.from('x') }]))
  assert.throws(() => extractPackageFiles(traversal), /path escapes/)

  const big = makeTarball([{ path: 'lib/big.js', data: Buffer.alloc(200) }])
  assert.throws(() => extractPackageFiles(big, { maxFileBytes: 100 }), /entry too large/)
  assert.throws(() => extractPackageFiles(big, { maxUnpackedBytes: 10 }), /too large/)
})

test('verifyPayload checks integrity, identity, dependency metadata and DSH bundle preservation', () => {
  const payload = makePayload('1.1.0')
  const files = extractPackageFiles(payload.tarball)
  assert.equal(verifyPayload(files, { packageName: 'demo-plugin', version: '1.1.0', integrity: payload.integrity, tarball: payload.tarball, requireDshBundle: true }).version, '1.1.0')
  assert.throws(() => verifyPayload(files, { packageName: 'other', version: '1.1.0' }), /name mismatch/)
  assert.throws(() => verifyPayload(files, { packageName: 'demo-plugin', version: '9.9.9' }), /version mismatch/)
  assert.throws(() => verifyPayload(files, { packageName: 'demo-plugin', version: '1.1.0', integrity: 'sha512-AAAA', tarball: payload.tarball }), /integrity mismatch/)
  assert.throws(() => verifyPayload(files, { packageName: 'demo-plugin', version: '1.1.0', integrity: 'sha1-AAAA' }), /unsupported algorithm/)

  const changedDeps = makePayload('1.1.0', [], { dependencies: { leftpad: '^1.0.0' } })
  const changedFiles = extractPackageFiles(changedDeps.tarball)
  const current = { name: 'demo-plugin', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }
  assert.throws(() => verifyPayload(changedFiles, { packageName: 'demo-plugin', version: '1.1.0', currentManifest: current }), /changes runtime dependencies/)

  const noBundle = makePayload('1.1.0', [], { dsh: undefined })
  assert.throws(() => verifyPayload(extractPackageFiles(noBundle.tarball), { packageName: 'demo-plugin', version: '1.1.0', currentManifest: current, requireDshBundle: 'preserve' }), /not a DSH bundle/)
  assert.equal(isDshBundleManifest(noBundle.manifest), false)
})

test('full fallback flow: check is read-only, install backs up, rollback restores, unrelated files untouched', async () => {
  const fx = makeFixture()
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, payload)
    const check = await updater.run({ mode: 'check', manual: true })
    assert.equal(check.latest, '1.1.0')
    assert.equal(requests.length, 1)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(existsSync(join(fx.dataDir, 'update-backup', '1.1.0')), false)

    const result = await updater.run()
    assert.equal(result.pendingVersion, '1.1.0')
    assert.equal(requests.length, 3)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// new 1.1.0\n')
    assert.equal(JSON.parse(readFileSync(join(fx.dataDir, 'update-backup', '1.1.0', 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.base, 'profile-package.json'), 'utf8'), '{"lock":"unchanged"}\n')
    assert.equal(updater.getState().runningVersion, '1.0.0')
    assert.equal(updater.getState().diskVersion, '1.1.0')
    assert.equal(updater.getState().updated, true)
    assert.equal(classifyRestart({ diskVersion: '1.1.0', runningVersion: '1.0.0' }), 'update')

    const rolled = updater.rollback()
    assert.equal(rolled.restored, true)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old\n')
    assert.equal(updater.getState().pendingVersion, null)
    assert.equal(classifyRestart({ diskVersion: '1.0.0', runningVersion: '1.1.0', holdVersion: '1.1.0' }), 'rollback')
  } finally { fx.cleanup() }
})

test('fallback refuses prereleases by default, downgrades, and dependency changes before writing', async () => {
  const fx = makeFixture()
  try {
    const stable = makePayload('1.1.0')
    const pre = makeUpdater(fx, makePayload('1.2.0-rc.1'), { latestVersion: '1.2.0-rc.1' })
    const preState = await pre.updater.run({ manual: true })
    assert.equal(preState.latest, null)
    assert.equal(preState.pendingVersion, null)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old\n')

    const changed = makePayload('1.2.0', [], { dependencies: { newdep: '^1.0.0' } })
    const bad = makeUpdater(fx, changed, { latestVersion: '1.2.0' })
    const badState = await bad.updater.run()
    assert.equal(badState.pendingVersion, null)
    assert.equal(badState.lastError, 'dependencies-changed')
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(existsSync(join(fx.dataDir, 'update-backup', '1.2.0')), false)

    const down = makeUpdater(fx, makePayload('0.9.0'), { latestVersion: '0.9.0' })
    const downState = await down.updater.run({ manual: true })
    assert.equal(downState.pendingVersion, null)
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old\n')
  } finally { fx.cleanup() }
})

test('an interrupted multi-file apply is rolled back on the next loadState', async () => {
  const fx = makeFixture()
  try {
    const oldManifest = readFileSync(join(fx.packageDir, 'package.json'))
    const payload = makePayload('1.1.0')
    const backupDir = join(fx.dataDir, 'update-backup', '1.1.0')
    // Simulate a process that wrote the journal and then replaced package.json + lib/index.js.
    writeFileSync(join(fx.dataDir, 'update-journal.json'), JSON.stringify({ version: '1.1.0', backupDir, files: ['package.json', 'lib/index.js'] }))
    mkdirSync(join(backupDir, 'lib'), { recursive: true })
    writeFileSync(join(backupDir, 'package.json'), oldManifest)
    writeFileSync(join(backupDir, 'lib', 'index.js'), '// old\n')
    writeFileSync(join(fx.packageDir, 'lib', 'index.js'), '// half written\n')
    writeFileSync(join(fx.packageDir, 'lib', 'brand-new.js'), '// orphan\n')
    const { updater } = makeUpdater(fx, payload)
    updater.loadState()
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old\n')
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'brand-new.js')), false)
    assert.equal(existsSync(join(fx.dataDir, 'update-journal.json')), false)
    assert.equal(existsSync(backupDir), false)
  } finally { fx.cleanup() }
})

test('concurrent instances use a lock instead of clobbering the same package', async () => {
  const fx = makeFixture()
  try {
    const payload = makePayload('1.1.0')
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const first = makeUpdater(fx, payload, {
      updater: {
        onFetch: null,
      },
    })
    const originalFetch = first.updater._internal.downloadTarball
    // Another updater instance holding the lock means this run must skip before downloading.
    writeFileSync(join(fx.dataDir, 'update.lock'), JSON.stringify({ pid: process.pid, token: 'other', at: Date.now() }))
    const second = makeUpdater(fx, payload)
    const state = await second.updater.run()
    assert.equal(state.skipped, 'busy')
    assert.equal(second.requests.length, 1)
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.ok(originalFetch)
    assert.ok(release)
    assert.ok(gate)
  } finally { fx.cleanup() }
})

test('a lock left by a dead process is reclaimed', async () => {
  const fx = makeFixture()
  try {
    const payload = makePayload('1.1.0')
    writeFileSync(join(fx.dataDir, 'update.lock'), JSON.stringify({ pid: 2147483647, token: 'dead', at: Date.now() }))
    const { updater } = makeUpdater(fx, payload)
    const state = await updater.run()
    assert.equal(state.pendingVersion, '1.1.0')
    assert.equal(existsSync(join(fx.dataDir, 'update.lock')), false)
  } finally { fx.cleanup() }
})

test('scoped packages use the encoded metadata path and the unscoped tarball filename', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-update-scope-'))
  try {
    const packageDir = join(base, 'node_modules', '@acme', 'demo')
    const dataDir = join(base, 'data')
    mkdirSync(join(packageDir, 'lib'), { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@acme/demo', version: '1.0.0' }))
    writeFileSync(join(packageDir, 'lib', 'index.js'), '// old\n')
    const files = [
      { path: 'package.json', data: Buffer.from(JSON.stringify({ name: '@acme/demo', version: '1.1.0' })) },
      { path: 'lib/index.js', data: Buffer.from('// new\n') },
    ]
    const tarball = makeTarball(files)
    const seen = []
    const updater = createSelfUpdater({
      packageDir, dataDir, registry: 'https://npm.example.test/custom',
      fetch: async (url) => {
        seen.push(url)
        if (url.endsWith('/latest')) return responseJson({ version: '1.1.0', dist: { integrity: integrityOf(tarball) } })
        return { ok: true, status: 200, arrayBuffer: async () => tarball }
      },
    })
    const state = await updater.run()
    assert.equal(state.pendingVersion, '1.1.0')
    assert.equal(seen[0], 'https://npm.example.test/custom/@acme%2fdemo/latest')
    assert.equal(seen[1], 'https://npm.example.test/custom/@acme%2fdemo/-/demo-1.1.0.tgz')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('error vocabulary is stable and includes new failure classes', () => {
  for (const kind of UPDATE_ERROR_KINDS) assert.equal(describeUpdateError(kind), kind)
  assert.equal(describeUpdateError('payload changes runtime dependencies; reinstall required'), 'dependencies-changed')
  assert.equal(describeUpdateError('payload is incompatible with this runtime'), 'incompatible')
  assert.equal(describeUpdateError('unexpected end of file'), 'incomplete-download')
})

test('DSH route detection prefers native registry/git updates, skips local links, falls back elsewhere', async () => {
  const makeCtx = (bundle) => ({ get: (name) => name === 'pluginManager' ? { listBundles: async () => [bundle] } : undefined })
  assert.deepEqual(await resolveDshUpdateRoute(makeCtx({ name: 'demo', update: 'registry', version: '1.0.0', source: 'demo' }), 'demo'), { backend: 'host', strategy: 'registry', installed: '1.0.0', source: 'demo' })
  assert.equal((await resolveDshUpdateRoute(makeCtx({ name: 'demo', update: 'git', version: '1.0.0', source: 'github:x/y#<sha>' }), 'demo')).strategy, 'git')
  assert.deepEqual(await resolveDshUpdateRoute(makeCtx({ name: 'demo', source: 'link:/tmp/demo', version: '1.0.0' }), 'demo'), { backend: 'none', reason: 'local-install' })
  assert.deepEqual(await resolveDshUpdateRoute(makeCtx({ name: 'demo', source: 'github:x/y', version: '1.0.0' }), 'demo'), { backend: 'self', reason: 'host-cannot-update' })
  assert.deepEqual(await resolveDshUpdateRoute(makeCtx({ name: 'demo', official: true }), 'demo'), { backend: 'none', reason: 'official-bundle' })
  assert.equal((await resolveDshUpdateRoute({}, 'demo')).backend, 'self')
  assert.equal((await resolveDshUpdateRoute({}, 'demo')).reason, 'host-update-api-unavailable')
})

test('DSH version listing filters prerelease/deprecated/incompatible rows', async () => {
  const rows = [
    { version: '2.0.0', bundle: true, tags: ['latest'], prerelease: false },
    { version: '1.5.0', bundle: true, tags: [], deprecated: 'bad release' },
    { version: '1.4.0', bundle: true, tags: [], prerelease: false, incompatible: { code: 'x' } },
    { version: '1.3.0-beta.1', bundle: true, tags: [], prerelease: true },
    { version: '1.2.0', bundle: true, tags: [], prerelease: false },
    { version: 'not-semver', bundle: true },
  ]
  const ctx = { get: () => ({ listVersions: async () => ({ status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org', versions: rows, attempts: [], omitted: 0 }) }) }
  const listed = await listDshVersions(ctx, 'demo')
  assert.deepEqual(listed.versions, ['2.0.0', '1.2.0'])
  assert.equal(listed.latest, '2.0.0')
  const withPre = await listDshVersions(ctx, 'demo', { allowPrerelease: true })
  assert.deepEqual(withPre.versions, ['2.0.0', '1.3.0-beta.1', '1.2.0'])
  const refused = await listDshVersions({ get: () => ({ listVersions: async () => ({ status: 'refused', problem: 'not-updatable', reason: 'git' }) }) }, 'demo')
  assert.equal(refused.status, 'refused')
  assert.equal(refused.problem, 'not-updatable')
})

test('DSH native install maps success, cancellation and failures', async () => {
  const calls = []
  const ctx = { get: () => ({ updateBundle: async (name, version, options) => { calls.push([name, version, options]); return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: 'restart-required', stage: 'install', target: name } } } }) }
  const done = await installDshUpdate(ctx, 'demo', '1.1.0', { requestId: 'r1' })
  assert.equal(done.ok, true)
  assert.equal(done.restartRequired, true)
  assert.equal(done.application, 'restart-required')
  assert.deepEqual(calls[0], ['demo', '1.1.0', { requestId: 'r1' }])
  const cancelCtx = { get: () => ({ updateBundle: async () => ({ to: '1.1.0', from: '1.0.0', step: 'install', result: { changed: false, application: 'cancelled', stage: 'install', target: 'demo' } }) }) }
  assert.equal((await installDshUpdate(cancelCtx, 'demo', '1.1.0')).ok, false)
  assert.equal((await installDshUpdate({}, 'demo', '1.1.0')).ok, false)
  assert.equal((await installDshUpdate(ctx, 'demo', 'latest')).ok, false)
})

test('DSH host auto cycle installs through updateBundle only when asked', async () => {
  const calls = []
  const rows = [{ version: '1.2.0', bundle: true, prerelease: false }]
  const manager = {
    listBundles: async () => [{ name: 'demo', update: 'registry', installed: true, version: '1.1.0', source: 'demo@1.1.0' }],
    listVersions: async () => ({ status: 'listed', installed: '1.1.0', registry: 'https://registry.npmjs.org', versions: rows, attempts: [], omitted: 0 }),
    updateBundle: async (name, version, options) => { calls.push([name, version, options]); return { from: '1.1.0', to: version, step: 'install', result: { changed: true, application: 'applied', stage: 'install', target: name } } },
  }
  const ctx = { get: () => manager }
  const checkOnly = await autoUpdateThroughDshHost(ctx, 'demo', { autoInstall: false, runningVersion: '1.1.0' })
  assert.equal(checkOnly.handled, true)
  assert.equal(checkOnly.available, true)
  assert.equal(checkOnly.installed, false)
  assert.equal(calls.length, 0)

  const updated = await autoUpdateThroughDshHost(ctx, 'demo', { runningVersion: '1.1.0', requestId: 'host-auto-1' })
  assert.equal(updated.handled, true)
  assert.equal(updated.installed, true)
  assert.equal(updated.latest, '1.2.0')
  assert.deepEqual(calls[0], ['demo', '1.2.0', { requestId: 'host-auto-1', registry: 'https://registry.npmjs.org' }])

  const onDiskWaiting = await autoUpdateThroughDshHost(ctx, 'demo', { runningVersion: '1.2.0' })
  assert.equal(onDiskWaiting.installed, false)
  assert.equal(onDiskWaiting.available, false)
  assert.equal(calls.length, 1)

  const localCtx = { get: () => ({ listBundles: async () => [{ name: 'demo', source: 'link:/tmp/demo', installed: true, version: '1.1.0' }] }) }
  const local = await autoUpdateThroughDshHost(localCtx, 'demo')
  assert.equal(local.handled, false)
  assert.equal(local.route.backend, 'none')
})

test('update source preference defaults to self and persists official across instances', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-update-source-'))
  try {
    const packageDir = join(base, 'node_modules', 'demo')
    const dataDir = join(base, 'data')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }))
    const make = () => createSelfUpdater({ packageDir, dataDir, fetch: async () => { throw new Error('preference test must not fetch') } })
    const first = make()
    first.loadState()
    assert.equal(first.getState().updateSource, 'self')
    assert.equal(first.setUpdateSource('official').updateSource, 'official')
    const second = make()
    second.loadState()
    assert.equal(second.getState().updateSource, 'official')
    assert.equal(second.setUpdateSource('unexpected').updateSource, 'self')
    const third = make()
    third.loadState()
    assert.equal(third.getState().updateSource, 'self')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

// ---------- hardening: install ownership, locked recovery, merged state ----------

function ownerFixture(spec) {
  const fx = makeFixture()
  if (spec !== undefined) {
    writeFileSync(join(fx.base, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'demo-plugin': spec } }))
  }
  return fx
}

test('install owner: pinned sources, exact versions and dist-tags belong to the package manager', () => {
  for (const spec of ['git+https://github.com/songoao25/dsh-plugin-update-kit.git#abc123', 'github:songoao25/dsh-plugin-update-kit', 'github:songoao25/dsh-plugin-update-kit#main', 'link:../dsh-plugin-update-kit', 'file:../dsh-plugin-update-kit', 'npm:other@1.0.0', 'workspace:*', 'catalog:']) {
    const fx = ownerFixture(spec)
    try {
      const owner = describeInstallOwner(fx.packageDir, 'demo-plugin')
      assert.equal(owner.owner, 'package-manager', spec)
      assert.equal(owner.reason, 'pinned-source', spec)
      assert.equal(owner.selfUpdateAllowed, false, spec)
      assert.equal(owner.spec, spec)
    } finally { fx.cleanup() }
  }
  for (const spec of ['0.3.0', 'v0.3.0', '0.3.0-beta.1', '0.3.0+build.1', 'v0.3.0-rc.1+exp']) {
    const fx = ownerFixture(spec)
    try {
      const owner = describeInstallOwner(fx.packageDir, 'demo-plugin')
      assert.equal(owner.reason, 'pinned-version', spec)
      assert.equal(owner.selfUpdateAllowed, false, spec)
    } finally { fx.cleanup() }
  }
  for (const spec of ['beta', 'next', 'canary']) {
    const fx = ownerFixture(spec)
    try {
      const owner = describeInstallOwner(fx.packageDir, 'demo-plugin')
      assert.equal(owner.reason, 'pinned-tag', spec)
      assert.equal(owner.selfUpdateAllowed, false, spec)
    } finally { fx.cleanup() }
  }
})

test('install owner: ranges, latest and unmanaged/unknown layouts stay self-updatable', () => {
  for (const spec of ['^0.3.0', '~0.3.0', '>=0.2.0', '*', 'x', '0.3.x', '^0.2.0 || ^0.3.0', 'latest']) {
    const fx = ownerFixture(spec)
    try {
      const owner = describeInstallOwner(fx.packageDir, 'demo-plugin')
      assert.equal(owner.owner, 'self', spec)
      assert.equal(owner.selfUpdateAllowed, true, spec)
      assert.equal(owner.reason, null, spec)
    } finally { fx.cleanup() }
  }
  const absent = ownerFixture(undefined)
  try {
    assert.equal(readDependencySpec(absent.packageDir, 'demo-plugin'), null)
    const owner = describeInstallOwner(absent.packageDir, 'demo-plugin')
    assert.equal(owner.owner, 'unknown')
    assert.equal(owner.selfUpdateAllowed, true)
    assert.equal(owner.reason, null)
  } finally { absent.cleanup() }
  const other = makeFixture()
  try {
    writeFileSync(join(other.base, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'some-other-plugin': '1.0.0' } }))
    assert.equal(describeInstallOwner(other.packageDir, 'demo-plugin').owner, 'unknown')
    writeFileSync(join(other.base, 'package.json'), '{ not json')
    const owner = describeInstallOwner(other.packageDir, 'demo-plugin')
    assert.equal(owner.owner, 'unknown')
    assert.equal(owner.selfUpdateAllowed, true)
  } finally { other.cleanup() }
})

test('install owner: nested pnpm layout resolves the declaring profile manifest', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-kit-owner-pnpm-'))
  try {
    const packageDir = join(base, 'node_modules', '.pnpm', 'demo-plugin@1.0.0', 'node_modules', 'demo-plugin')
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }))
    writeFileSync(join(base, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'demo-plugin': '1.0.0' } }))
    const dep = readDependencySpec(packageDir, 'demo-plugin')
    assert.equal(dep.spec, '1.0.0')
    assert.equal(dep.manifest, join(base, 'package.json'))
    const owner = describeInstallOwner(packageDir, 'demo-plugin')
    assert.equal(owner.reason, 'pinned-version')
    assert.equal(owner.selfUpdateAllowed, false)
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('install owner gate: pinned github/link/exact/tag specs skip without tarball or writes (auto, manual, force)', async () => {
  for (const spec of ['github:songoao25/dsh-plugin-update-kit#main', 'link:../dsh-plugin-update-kit', '1.0.0', 'beta']) {
    const fx = ownerFixture(spec)
    try {
      const payload = makePayload('1.1.0')
      const { updater, requests } = makeUpdater(fx, payload)
      const auto = await updater.run()
      assert.equal(auto.skipped, 'managed-by-package-manager', spec + ' auto')
      assert.equal(auto.latest, '1.1.0')
      assert.equal(auto.pendingVersion, null)
      const manual = await updater.run({ manual: true })
      assert.equal(manual.skipped, 'managed-by-package-manager', spec + ' manual')
      const forced = await updater.run({ mode: 'install', manual: true, force: true })
      assert.equal(forced.skipped, 'managed-by-package-manager', spec + ' force')
      assert.equal(requests.length, 3, spec + ' should only query metadata')
      assert.equal(requests.filter((url) => !url.endsWith('/latest')).length, 0, spec + ' must not fetch a tarball')
      assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// old\n')
      assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
      assert.equal(existsSync(join(fx.dataDir, 'update-backup')), false)
      assert.equal(updater.getState().pendingVersion, null)
      const owner = updater.getState().installOwner
      assert.equal(owner.owner, 'package-manager')
      assert.equal(owner.selfUpdateAllowed, false)
      const log = readFileSync(join(fx.dataDir, 'update-log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      assert.equal(log.length, 3)
      assert.ok(log.every((entry) => entry.event === 'skipped' && entry.reason === 'managed-by-package-manager'))
    } finally { fx.cleanup() }
  }
})

test('install owner gate: check mode still reports newer versions for pinned installs', async () => {
  const fx = ownerFixture('github:songoao25/dsh-plugin-update-kit#main')
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, payload)
    const checked = await updater.run({ mode: 'check', manual: true })
    assert.equal(checked.checkedOnly, true)
    assert.equal(checked.latest, '1.1.0')
    assert.equal(checked.skipped, undefined)
    assert.equal(requests.length, 1)
    assert.equal(updater.getState().diskVersion, '1.0.0')
    assert.equal(updater.getState().lastCheckAt, 1760000000000)
  } finally { fx.cleanup() }
})

test('install owner gate: range and latest specs still install normally', async () => {
  for (const spec of ['^1.0.0', 'latest']) {
    const fx = ownerFixture(spec)
    try {
      const payload = makePayload('1.1.0')
      const { updater, requests } = makeUpdater(fx, payload)
      const result = await updater.run()
      assert.notEqual(result.skipped, 'managed-by-package-manager', spec)
      assert.equal(result.pendingVersion, '1.1.0', spec)
      assert.equal(requests.length, 2, spec)
      assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0', spec)
      const owner = updater.getState().installOwner
      assert.equal(owner.owner, 'self', spec)
      assert.equal(owner.selfUpdateAllowed, true, spec)
    } finally { fx.cleanup() }
  }
})

test('install owner gate: explicit installOwner override is the escape hatch', async () => {
  const fx = ownerFixture('github:songoao25/dsh-plugin-update-kit#main')
  try {
    const payload = makePayload('1.1.0')
    const { updater, requests } = makeUpdater(fx, payload, {
      updater: { installOwner: { owner: 'self', selfUpdateAllowed: true, reason: 'forced', spec: 'github:override' } },
    })
    const result = await updater.run()
    assert.notEqual(result.skipped, 'managed-by-package-manager')
    assert.equal(result.pendingVersion, '1.1.0')
    assert.equal(requests.length, 2)
    assert.equal(updater.getState().installOwner.reason, 'forced')
    assert.equal(updater.getState().installOwner.selfUpdateAllowed, true)
  } finally { fx.cleanup() }
})

test('loadState: a live update.lock defers crash recovery; deleting the lock lets it recover', () => {
  const fx = makeFixture()
  try {
    const oldManifest = readFileSync(join(fx.packageDir, 'package.json'))
    const oldIndex = readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8')
    const backupDir = join(fx.dataDir, 'update-backup', '1.1.0')
    mkdirSync(join(backupDir, 'lib'), { recursive: true })
    writeFileSync(join(backupDir, 'package.json'), oldManifest)
    writeFileSync(join(backupDir, 'lib', 'index.js'), oldIndex)
    writeFileSync(join(fx.dataDir, 'update-journal.json'), JSON.stringify({ version: '1.1.0', backupDir, files: ['package.json', 'lib/index.js'] }))
    writeFileSync(join(fx.packageDir, 'package.json'), JSON.stringify({ name: 'demo-plugin', version: '1.1.0' }))
    writeFileSync(join(fx.packageDir, 'lib', 'index.js'), '// half written')
    writeFileSync(join(fx.packageDir, 'lib', 'brand-new.js'), '// orphan')
    const lockFile = join(fx.dataDir, 'update.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'live-holder', at: Date.now() }))
    const { updater } = makeUpdater(fx, makePayload('1.1.0'))
    updater.loadState()
    // Live lock: another updater is mid-apply. Do not touch files, backup or journal.
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.1.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), '// half written')
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'brand-new.js')), true)
    assert.equal(existsSync(backupDir), true)
    assert.equal(existsSync(join(fx.dataDir, 'update-journal.json')), true)
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, 'live-holder')
    const logFile = join(fx.dataDir, 'update-log.jsonl')
    assert.equal(existsSync(logFile), false)
    // Lock gone: the next load recovers the interrupted apply and leaves no lock behind.
    rmSync(lockFile)
    updater.loadState()
    assert.equal(JSON.parse(readFileSync(join(fx.packageDir, 'package.json'), 'utf8')).version, '1.0.0')
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), oldIndex)
    assert.equal(existsSync(join(fx.packageDir, 'lib', 'brand-new.js')), false)
    assert.equal(existsSync(backupDir), false)
    assert.equal(existsSync(join(fx.dataDir, 'update-journal.json')), false)
    assert.equal(existsSync(lockFile), false)
    assert.equal(JSON.parse(readFileSync(logFile, 'utf8').trim().split('\n').at(-1)).event, 'recovered')
  } finally { fx.cleanup() }
})

test('loadState: a stale lock left by a dead process is reclaimed and recovery proceeds', () => {
  const fx = makeFixture()
  try {
    const oldIndex = readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8')
    const backupDir = join(fx.dataDir, 'update-backup', '1.1.0')
    mkdirSync(join(backupDir, 'lib'), { recursive: true })
    writeFileSync(join(backupDir, 'package.json'), readFileSync(join(fx.packageDir, 'package.json')))
    writeFileSync(join(backupDir, 'lib', 'index.js'), oldIndex)
    writeFileSync(join(fx.dataDir, 'update-journal.json'), JSON.stringify({ version: '1.1.0', backupDir, files: ['package.json', 'lib/index.js'] }))
    writeFileSync(join(fx.packageDir, 'package.json'), JSON.stringify({ name: 'demo-plugin', version: '1.1.0' }))
    writeFileSync(join(fx.packageDir, 'lib', 'index.js'), '// half written')
    const lockFile = join(fx.dataDir, 'update.lock')
    writeFileSync(lockFile, JSON.stringify({ pid: 2147483647, token: 'dead-holder', at: Date.now() }))
    const { updater } = makeUpdater(fx, makePayload('1.1.0'))
    updater.loadState()
    assert.equal(readFileSync(join(fx.packageDir, 'lib', 'index.js'), 'utf8'), oldIndex)
    assert.equal(existsSync(backupDir), false)
    assert.equal(existsSync(join(fx.dataDir, 'update-journal.json')), false)
    assert.equal(existsSync(lockFile), false)
  } finally { fx.cleanup() }
})

test('state merge: updateSource and autoUpdate changed by different instances are both preserved', () => {
  const fx = makeFixture()
  try {
    const payload = makePayload('1.1.0')
    const a = makeUpdater(fx, payload).updater
    const b = makeUpdater(fx, payload).updater
    const c = makeUpdater(fx, payload).updater
    a.loadState()
    b.loadState()
    a.setUpdateSource('official')
    b.setAutoUpdate(false)
    const disk = JSON.parse(readFileSync(join(fx.dataDir, 'update-state.json'), 'utf8'))
    assert.equal(disk.updateSource, 'official')
    assert.equal(disk.autoUpdate, false)
    c.loadState()
    assert.equal(c.getState().updateSource, 'official')
    assert.equal(c.getState().autoUpdate, false)
  } finally { fx.cleanup() }
})

test('state merge: a failed check from a stale instance preserves a newer updateSource', async () => {
  const fx = makeFixture()
  try {
    const payload = makePayload('1.1.0')
    const a = makeUpdater(fx, payload).updater
    const b = makeUpdater(fx, payload, { onFetch: async (url) => { if (url.endsWith('/latest')) throw new Error('network down') } }).updater
    a.loadState()
    b.loadState()
    a.setUpdateSource('official')
    const state = await b.run()
    assert.equal(state.latest, null)
    const disk = JSON.parse(readFileSync(join(fx.dataDir, 'update-state.json'), 'utf8'))
    assert.equal(disk.updateSource, 'official')
    assert.equal(disk.lastCheckAt, 1760000000000)
    const c = makeUpdater(fx, payload).updater
    c.loadState()
    assert.equal(c.getState().updateSource, 'official')
    assert.equal(c.getState().lastCheckAt, 1760000000000)
  } finally { fx.cleanup() }
})
