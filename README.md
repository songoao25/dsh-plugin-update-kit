# dsh-plugin-update-kit

Update kit for DeepSeek Harness (DSH) plugins. It provides two engines and one recommended way to choose between them:

**Automatic updates should be scheduled by the integrating plugin, and the scheduler should pick the engine from the install source: host-managed registry installs go through DSH's official update bridge (`updateBundle`); the self-updater is a fallback only for installs the host cannot manage (and whose profile spec tolerates a newer version).**

1. **DSH official update bridge (default for registry / host-managed installs).** `resolveDshUpdateRoute`, `listDshVersions`, `installDshUpdate` and `autoUpdateThroughDshHost` call DSH's `pluginManager.listVersions` / `updateBundle`. DSH owns dependency installation, `engines.dsh` checks, the profile manifest/lockfile, cancellation and failure restoration; the kit writes no package files on this path.
2. **Self-update engine (fallback for host-unmanaged installs).** `createSelfUpdater` checks an npm-compatible registry, verifies the release, and replaces files inside a physical package directory. It has no runtime dependencies and keeps local backups, but it cannot make a package-manager-owned install durable (see below). It carries an install-owner gate that refuses pinned profile specs.

DSH has a native update engine and plugin-page UI, but **no background polling or automatic installation on its own**. This kit does not pretend otherwise: the integrating plugin owns the timer and user consent, and the scheduler decides which engine runs each cycle.

### Why the self-updater is no longer the default recommendation (measured)

On 2026-12-26 an isolated DSH profile had `dsh-bottom-info-bar` installed from npm at `1.46.0`. With `1.47.0` code running, the self-updater replaced the files in `node_modules/dsh-bottom-info-bar` with `1.47.0`, wrote `pendingVersion: 1.47.0` to `update-state.json` and logged `updated` for `1.47.0`. The profile `package.json` dependency and `pnpm-lock.yaml` stayed at `1.46.0`. Running `dsh plugin --profile web add dsh-gitgit@0.2.3` then triggered pnpm, which **silently restored the `dsh-bottom-info-bar` files to `1.46.0`**, while `update-state.json` and `update-log.jsonl` still reported `1.47.0`.

In-place self-update only works while the package manager will not restore its own resolution. Registry pins, exact versions, dist-tags, `link:`/`file:` and `github:`/`git+` specs are resolved and restored by pnpm; GitHub branch installs are exposed to the same reconciliation on a later pnpm transaction (the registry exact pin was measured; verify a branch/Git install on its target profile before ever enabling self-update there). **For registry installs, use the official bridge by default.** The install-owner gate below also refuses self-writes for every pinned spec.

Reference integration: [dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) vendors `src/index.js`. Its scheduler should use the official bridge for host-managed registry installs and the self-updater only as the host-unmanaged fallback.

This is **not** a universal updater for every plugin layout. Read [Choosing a path](#choosing-a-path) and [Limitations](#limitations) first.

## Install

The package has no runtime dependencies and is a single ESM module (`src/index.js`), including the install-owner helpers `readDependencySpec` and `describeInstallOwner`.

- Add this repository as a dependency pinned to a tag or commit that contains the hardening you need, or copy `src/index.js` into your plugin. Keep the whole file together: the helpers live in the same module.
- For a self-update fallback, vendor `src/index.js` into your own package so the fallback still ships it. Do not make it depend on a separate package that only a package manager can upgrade; a fallback update cannot install new dependency versions.
- An npm release is not published yet. The `v0.4.0` release tarball contains the install-owner gate and this bridge-first recommendation; pin the tag or commit you audited.

## Choosing a path

| Install situation | Engine the scheduler should call | What owns the files |
| --- | --- | --- |
| Registry install, DSH 0.2.2-rc.1+ host can manage it (the normal npm install) | **Official bridge, scheduled** (`autoUpdateThroughDshHost` / `installDshUpdate`) — **default for automatic updates** | DSH/pnpm: package files, profile `package.json`, `pnpm-lock.yaml`, compatibility checks, rollback |
| User wants DSH's native update page only | **Official bridge, manual** (`listDshVersions` + confirmed `installDshUpdate`) or just the DSH plugin page | DSH/pnpm |
| Old DSH without the host update API, and the profile spec is a range or `latest` (or the copy is unmanaged) | Self-update fallback (`createSelfUpdater`), subject to the install-owner gate | The plugin's own files; no profile/lock edit |
| GitHub branch or pinned Git spec (`github:`, `git+`, `git:`) | Package manager or official bridge where supported. Self-update returns `managed-by-package-manager` and must not be the default | pnpm restores the profile spec |
| Exact version or bare dist-tag (`1.46.0`, `beta`, `next`) | Package manager or official bridge | pnpm restores the pinned version/tag |
| `link:`, `file:`, `workspace:`, `portal:`, `catalog:`, `npm:` alias | Package manager or local checkout; no automatic replacement | The declared source; self-update skips |
| `link:` / `file:` source checkout on a current host | No automatic replacement | Never rewrite the checkout |
| Official DSH bundle | Let DSH update it | DSH (`backend: 'none'` from the route helper) |
| New release changes `dependencies` / `optionalDependencies` / `peerDependencies`, runs install scripts, or adds native/build steps | Official bridge or reinstall | Self-update refuses with `dependencies-changed` before writing |
| New release cannot load at all | Reinstall or roll back outside the plugin | Self-updater recovery runs on the next successful load; it cannot rescue a plugin that never loads |

## Dual-path preference and scheduling

`createSelfUpdater` stores the user's update-source preference in `update-state.json`. The kit default remains `'self'` for backward compatibility; `setUpdateSource('official' | 'self')` only persists the choice and never invokes either engine. Do not treat `updateSource === 'self'` as an instruction to run the self-updater on a registry install: the recommended scheduler resolves the route on every tick and picks the engine by install ownership.

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost, createSelfUpdater, resolveDshUpdateRoute } from './update-kit.js'

const route = await resolveDshUpdateRoute(ctx, PACKAGE_NAME)
if (route.backend === 'host' && route.strategy === 'registry') {
  // Recommended default automatic path for registry installs: DSH/pnpm owns the profile and lockfile.
  await autoUpdateThroughDshHost(ctx, PACKAGE_NAME, {
    runningVersion,
    autoInstall: userWantsAutomaticUpdates,
    requestId: randomUUID(),
  })
} else if (route.backend === 'self') {
  // Host cannot manage this install. The install-owner gate may still skip pinned specs.
  await updater.run()
}
```

If your product keeps an explicit `updateSource` switch: `official` should stop this plugin's automatic self updates and leave the DSH plugin page (or a separately opted-in official schedule) in charge; switching back to automatic should reschedule and re-evaluate the route instead of assuming the self-updater is safe everywhere.

## Self-update path (host-unmanaged fallback)

```js
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSelfUpdater, describeInstallOwner, readDependencySpec } from './update-kit.js'

const packageDir = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const updater = createSelfUpdater({
  packageDir,                    // physical package root, never a symlink
  dataDir,                       // plugin-owned directory outside the package
  runningVersion,                // version captured when the host loaded the code
  registry: 'https://registry.npmjs.org',
  requireDshBundle: true,        // refuse a tarball that is not a DSH bundle
  autoInstallAllowed: () => !settingsPageOpened,
})
updater.loadState()              // also rolls back an interrupted apply if a journal exists and no live lock blocks it

await updater.run({ mode: 'check', manual: true })   // read-only version check
await updater.run({ mode: 'install', manual: true, force: false })
const rolledBack = updater.rollback()
```

`run()` without `mode` means install and is intended for the delayed automatic fallback. It respects `autoUpdate`; when auto mode is off, only an explicit manual install runs. `run({ mode: 'check' })` never downloads or writes.

### Install-owner gate

Before an install run (automatic or manual) downloads a tarball, the updater walks up from `packageDir` to the manifest that declares this package (flat `node_modules` and pnpm's nested layout) and classifies the spec:

- `pinned-source`: `git+`, `git:`, `github:`, `gitlab:`, `bitbucket:`, `file:`, `link:`, `portal:`, `workspace:`, `catalog:`, `http://`, `https://`, `npm:`.
- `pinned-version`: exact semver, including a `v` prefix, prerelease suffix or build metadata (for example `1.46.0`, `v1.46.0`, `1.46.0-rc.1`, `1.46.0+build.5`).
- `pinned-tag`: a bare dist-tag other than `latest` (for example `beta`, `next`, `canary`).
- Everything else is a range spec (`^`, `~`, `>=`, `*`, `x`, `latest`, compound ranges) and leaves self-update allowed.
- No declaring manifest (unmanaged copy), another package, or an unreadable/corrupt manifest gives `unknown` and keeps the legacy self-update behaviour.

`readDependencySpec(packageDir, packageName, maxDepth?)` returns the declaring manifest/spec or `null`; `describeInstallOwner(packageDir, packageName, { maxDepth? })` returns `{ owner, selfUpdateAllowed, reason, spec, manifest, field }`.

When the owner is the package manager, an install run returns `{ skipped: 'managed-by-package-manager', latest }`, writes an `skipped` audit-log entry, and **does not download the tarball or touch package files or backups**. Checking (`mode: 'check'`) still reports the newer version. `force` only overrides `holdVersion`; it does **not** bypass the owner gate. An explicit `installOwner` option is the escape hatch for an integrator that has already taken responsibility for the install; do not use it to force self-updates on pnpm-owned registry installs. `getState().installOwner` exposes `{ owner, reason, spec, selfUpdateAllowed }` so a settings page can explain why updates stand still.

### What the self-updater verifies before writing

- Ownership: a package-manager-owned profile spec stops an install before any tarball request or write.
- The registry response has a valid SemVer `version` and a sha512 `dist.integrity`; prereleases are skipped unless `allowPrerelease: true`.
- The tarball is fetched with a byte cap, gzip is expanded under a size cap, and tar headers, paths and entry limits are checked. Links, hardlinks and device entries are rejected.
- `package.json` inside the tarball must match the package name and target version and declare a DSH bundle when the current package does (or when `requireDshBundle: true`).
- Dependency metadata must be equivalent after key sorting. A release that changes runtime dependencies is not applied by the self-updater.
- Every path must stay inside `packageDir`; symlinked intermediate directories are rejected. Existing files are backed up before replacement, each write is temp-file + rename, and a write failure rolls the batch back.
- A cross-process `update.lock` prevents two updaters from applying to the same package at once, and the same updater deduplicates concurrent check/install calls. Crash recovery in `loadState()` now acquires the same lock: a live lock makes it skip recovery without touching package files, backups or the journal; a stale/dead lock or no lock lets it roll back.
- A journal lets the next `loadState()` roll back a process crash during apply. Completed updates are recognized by state + disk version and keep their backup.
- `saveState()` merges: it reads the on-disk state and writes only fields changed locally since the last load/save, so two instances changing `updateSource` and `autoUpdate` do not overwrite each other. This is not a cross-process write lock; simultaneous read-modify-write races can still lose one of the two changes.

## DSH official bridge (default for registry / host-managed installs)

```js
import { resolveDshUpdateRoute, listDshVersions, installDshUpdate } from './update-kit.js'

const route = await resolveDshUpdateRoute(ctx, 'my-plugin')
if (route.backend === 'host' && route.strategy === 'registry') {
  const listed = await listDshVersions(ctx, 'my-plugin')
  if (listed.status === 'listed' && listed.latest) {
    // Ask the user before installing. updateBundle may remove/reinstall the running bundle.
    const result = await installDshUpdate(ctx, 'my-plugin', listed.latest, { requestId })
    if (!result.ok) { /* show result.error or result.application; do not claim success */ }
  }
}
```

`resolveDshUpdateRoute` reads DSH's bundle listing and reports `backend: 'host'` for registry or full-commit Git installs, `'self'` when the host cannot manage the install, and `'none'` for official bundles or local links. It uses `ctx.get('pluginManager')`, so it does not trigger Cordis' undeclared-property error.

`listDshVersions` asks the host for versions newer than the installed one and filters out prereleases, deprecated releases, incompatible versions, non-bundle releases and invalid semver by default. Pass `allowPrerelease`, `allowDeprecated` or `allowIncompatible` to opt in.

`installDshUpdate` wraps `pluginManager.updateBundle(name, version, options)` and maps `application`, `restartRequired`, `restore` and errors. It does not bypass confirmation. A result is `ok` only when the host reports `applied`, `restart-required` or `overridden`; `cancelled` and `failed` are returned as `ok: false`.

### Scheduled official cycle (recommended default for automatic updates)

DSH's official page/API is triggered by a person or code; it does not poll in the background. The integrating plugin's scheduler should call this once per tick for a host-managed registry install:

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // in-memory version; skip while a new disk version awaits restart
  autoInstall: true,       // false = check only; only true after the user opted in to automatic updates
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // Host result: cycle.result.application is 'applied' or 'restart-required'; log it.
} else if (!cycle.handled) {
  // Not a host-managed registry bundle: only then consider the self-update fallback (owner gate still applies).
}
```

The helper asks the host which versions are newer and compatible, calls `updateBundle` only when `autoInstall` is not false, and returns the host result. With HMR the update may apply and reload immediately; without HMR it reports `restartRequired` and takes effect on the next restart. A Git install returns `handled: true, available: false, reason: 'git-version-listing-unsupported'` because DSH Git updates need a plugin-index-pinned commit spec; do not fall back to self-updating a `github:`/`git+` profile just because version listing is unsupported.

## State and errors

`getState()` returns `autoUpdate`, `updateSource`, `pendingVersion`, `holdVersion`, `updatedAt`, `lastError`, `lastCheckAt`, `runningVersion`, `diskVersion`, `updated`, `installOwner` (`{ owner, reason, spec, selfUpdateAllowed }`) and `lastErrorKind`. `updateSource` defaults to `'self'` for compatibility; only `setUpdateSource('official')` changes it, and the preference alone never selects an engine. `runningVersion` is the code in memory; `diskVersion` is read from `package.json` on every call. After an update they differ until restart, which is what a UI should use to show a restart prompt.

`describeUpdateError` normalizes failures to stable kinds such as `integrity-mismatch`, `download-failed`, `too-large`, `payload-mismatch`, `payload-unsafe`, `dependencies-changed`, `incompatible`, `check-failed` or `unknown`. Raw messages are written to `update-log.jsonl` in `dataDir`; `lastError` stays a short kind for translation.

`classifyRestart` returns `update`, `rollback`, `downgrade` or `null` from disk/running version and `holdVersion`. A rollback sets `holdVersion` so the automatic path does not immediately reinstall the bad version; a forced or newer install clears it.

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `packageDir`, `dataDir` | required | Package root and plugin-owned state directory |
| `packageName` | `package.json` name | Expected package identity |
| `runningVersion` | `package.json` version at creation | Version of code currently executing |
| `registry` | `https://registry.npmjs.org` | npm-compatible registry base |
| `headers` | none | Object or `(kind) => object`; never logged |
| `fetch` | global `fetch` | Injectable fetch for tests |
| `installOwner` | detected from the declaring manifest each call | Explicit `{ owner, reason, spec, selfUpdateAllowed }` override; escape hatch for an integrator that has taken ownership of the install. Do not set `selfUpdateAllowed: true` for pnpm-owned registry/Git installs. |
| `autoInstallAllowed` | always true | Checked after download and before write |
| `allowPath` | safe default policy | Custom callback; default rejects `node_modules`, VCS data, lock/rc files and dotenv secrets |
| `requireDshBundle` | `'preserve'` | `true`, `false` or preserve current manifest's bundle status |
| `compatibility` | none | `(targetManifest, context) => boolean`; run after verification |
| `allowPrerelease` | `false` | Accept prerelease versions |
| `keepBackups` | `3` | SemVer-sorted backup folders retained under `dataDir/update-backup` |
| `timeoutMs` | `60000` | Per request |
| `maxDownloadBytes` | 8 MiB | Compressed tarball limit |
| `maxUnpackedBytes` | 32 MiB | gzip/tar limit |
| `maxFileBytes` | 8 MiB | Per-file limit |
| `maxFiles` | `5000` | Payload file count |
| `lockStaleMs` | 10 min | Stale cross-process lock age |
| `lock: false` | enabled | Disable only in tests that supply their own isolation |

### Scheduling

`selfUpdateDelayMs(env, random)` returns the first delay: 30 s plus 0-5 s jitter by default. `selfUpdateIntervalMs(env, random)` returns a 6 h interval plus 0-5 min jitter; `0` disables periodic rechecks. The env names default to `DSH_PLUGIN_UPDATE_DELAY_MS` and `DSH_PLUGIN_UPDATE_INTERVAL_MS`; pass `{ envVar }` for a plugin-specific name.

The kit deliberately does not own your host timer. A long-running host should reschedule after each run and keep the timer unref'd. Recommended loop: on each tick resolve the route; for a host-managed registry install call `autoUpdateThroughDshHost`; for a host-unmanaged install (`backend: 'self'`) call `updater.run()`, which still applies the install-owner gate; retry failed checks after 15 minutes and recheck every 6 hours; stop automatic scheduling when the user selects official-only mode or opens the settings page if that is your product rule.

## Limitations

Neither path is universal:

- **Self-update cannot make a package-manager-owned install durable.** It is a fallback for host-unmanaged installs whose spec is a range or unmanaged copy. It cannot update symlinked checkouts, rewrite dependency trees, run install scripts, recover a plugin that never loads, or guarantee runtime compatibility beyond the optional callback. It replaces the plugin's files only; it does not edit the profile's `package.json` or `pnpm-lock.yaml`, and pnpm will silently restore a pinned registry/Git source on a later install (measured on a registry exact pin; treat GitHub branch specs as exposed to the same reconciliation). Use the official bridge for those installs.
- **DSH official updates** require DSH 0.2.2-rc.1 or later and an install the host actually manages. They cover registry bundles and pinned-Git updates through a plugin index; registry installs need compatible `engines.dsh` and peer dependencies. Host behavior and eligibility are controlled by DSH, not this kit.
- If a plugin has a native addon, build step, generated `node_modules`, or release channels beyond npm `latest`, use the official bridge or a full package-manager flow.

## Tests

```sh
npm test
npm run check
```

The suite uses only Node built-ins and temporary directories. It covers SemVer precedence, tar safety and limits, payload verification, dependency-change refusal, full install/rollback, interrupted-apply recovery, locks, scoped package URLs, the DSH route/version/install adapters, the optional official auto cycle, `updateSource` persistence, install-owner classification and the install gate (pinned source/exact/tag skipped without tarball or writes, range/latest unchanged, unmanaged unchanged), recovery under a live lock, and merged state writes.

## Community contributions

<!-- COMMUNITY-CREDITS:START -->

Thank you to everyone who has helped through code, reports, testing, ideas and thoughtful questions. Useful work can be recognized even when the original PR was not merged; these are not Git commit-author statistics.

No external contribution credits have been verified for this record yet. Useful issues and pull requests are welcome.

[Contribution records & evidence](CONTRIBUTORS.md) · [Contributing guide](CONTRIBUTING.md)

<!-- COMMUNITY-CREDITS:END -->

## License

MITNC-1.0 (MIT terms with a no-Claude exclusion), copied from dsh-bottom-info-bar. See [LICENSE](LICENSE). This is source-available, not OSI-approved open source.
