# dsh-plugin-update-kit

Update kit for DeepSeek Harness (DSH) plugins. It offers two selectable paths, with the plugin's own **full-auto updater as the default**:

1. **Full-auto self-update (default, recommended).** `createSelfUpdater` checks an npm-compatible registry, verifies the release, and replaces only files inside a physical profile-installed package directory. It has no runtime dependencies, keeps local backups for rollback, and supports auto/manual modes.
2. **DSH official update bridge (optional).** `resolveDshUpdateRoute`, `listDshVersions`, `installDshUpdate` and `autoUpdateThroughDshHost` call DSH's `pluginManager.listVersions` / `updateBundle` when the user explicitly chooses official updates. DSH owns dependency installation, `engines.dsh` checks, cancellation and failure restoration; the kit writes no package files on this path.

Official DSH has a native update engine and plugin-page UI, but **no background polling or automatic installation on its own**. This kit does not pretend otherwise. A plugin that wants hands-free updates while keeping a custom UI should default to the self-updater; a plugin that only wants the official page can integrate the host bridge alone.

Reference integration: [dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) vendors `src/index.js`. It defaults to the plugin's own full-auto updates and, when DSH can manage the current install, exposes a setting to switch to the official update path. When official updates are selected, its own scheduler stops and local file replacement is skipped.

This is **not** a universal updater for every plugin layout. Read [Choosing a path](#choosing-a-path) and [Limitations](#limitations) first.

## Install

The package has no runtime dependencies and is a single ESM module (`src/index.js`).

- Add this repository as a dependency pinned to `v0.3.0`, or copy `src/index.js` into your plugin.
- For a full-auto updater, vendor `src/index.js` into your own package so the fallback update still ships it. Do not make the fallback depend on a separate package that only a package manager can upgrade; a fallback update cannot install new dependency versions.
- An npm release is not published yet. Use the GitHub dependency or the release tarball (`https://github.com/songoao25/dsh-plugin-update-kit/releases/download/v0.3.0/dsh-plugin-update-kit-0.3.0.tgz`).

## Choosing a path

| Need / install situation | Path | What does the work |
| --- | --- | --- |
| Hands-free automatic updates, local rollback, auto or manual mode | **Self-update (default)** | `createSelfUpdater`: registry check, verification, backup, file replacement |
| User chooses DSH's native plugin page update UX | **Official bridge** | `resolveDshUpdateRoute` + `listDshVersions` + `installDshUpdate`; DSH handles install and recovery |
| Official engine, but the plugin wants to schedule the update itself | **Official bridge, scheduled** | `autoUpdateThroughDshHost`; caller owns the timer and user consent |
| GitHub branch or old DSH without `pluginManager` | **Self-update** | Official bridge returns `backend: 'self'`; run the self-updater |
| `link:` or `file:` source checkout | No automatic replacement | `resolveDshUpdateRoute` returns `backend: 'none'` on a current host; the self-updater also refuses a symlinked package root |
| Official DSH bundle | Let DSH update it | `backend: 'none'`, `reason: 'official-bundle'` |
| New release changes `dependencies`, `optionalDependencies`, `peerDependencies`, runs install scripts, or adds native/build steps | Official bridge or reinstall | Self-update refuses with `dependencies-changed` before writing |
| New release cannot load at all | Reinstall or roll back outside the plugin | Self-updater recovery runs on the next successful load, so it cannot rescue a plugin that never loads |

## Dual-path preference

`createSelfUpdater` stores the user's update-source preference in `update-state.json`. The default is `'self'`. `setUpdateSource('official' | 'self')` persists an explicit choice and never invokes either engine; the integrating plugin decides whether the host can actually manage the current install.

```js
import { createSelfUpdater, resolveDshUpdateRoute } from './update-kit.js'

const updater = createSelfUpdater({ packageDir, dataDir, runningVersion })
updater.loadState()
const { updateSource } = updater.getState()  // 'self' by default

if (updateSource === 'official') {
  const route = await resolveDshUpdateRoute(ctx, 'my-plugin')
  // route.backend === 'host': stop the self-update timer and let DSH own updates.
  // route.backend !== 'host': official is unavailable; fall back to self only if your UI says so.
} else {
  await updater.run()  // self full-auto cycle; respects autoUpdate and autoInstallAllowed
}

// On the user's explicit switch in your settings UI:
updater.setUpdateSource('official')  // or 'self'
```

A warning for integrating UIs: check host availability before honoring `updateSource`. If official is unavailable (GitHub branch, `link:`, old DSH), keep the self-updater working rather than leaving the plugin with no update path.

## Self-update path (default)

```js
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSelfUpdater } from './update-kit.js'

const packageDir = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const updater = createSelfUpdater({
  packageDir,                    // physical profile-installed package root, never a symlink
  dataDir,                       // plugin-owned directory outside the package
  runningVersion,                // version captured when the host loaded the code
  registry: 'https://registry.npmjs.org',
  requireDshBundle: true,        // refuse a tarball that is not a DSH bundle
  autoInstallAllowed: () => !settingsPageOpened,
})
updater.loadState()              // also rolls back an interrupted apply if a journal exists

await updater.run({ mode: 'check', manual: true })   // read-only version check
await updater.run({ mode: 'install', manual: true, force: false })
const rolledBack = updater.rollback()
```

`run()` without `mode` means install and is intended for the delayed automatic path. It respects `autoUpdate`; when auto mode is off, only an explicit manual install runs. `run({ mode: 'check' })` never downloads or writes.

### What the self-updater verifies before writing

- The registry response has a valid SemVer `version` and a sha512 `dist.integrity`; prereleases are skipped unless `allowPrerelease: true`.
- The tarball is fetched with a byte cap, gzip is expanded under a size cap, and tar headers, paths and entry limits are checked. Links, hardlinks and device entries are rejected.
- `package.json` inside the tarball must match the package name and target version and declare a DSH bundle when the current package does (or when `requireDshBundle: true`).
- Dependency metadata must be byte-for-byte equivalent after key sorting. A release that changes runtime dependencies is not applied by the self-updater.
- Every path must stay inside `packageDir`; symlinked intermediate directories are rejected. Existing files are backed up before replacement, each write is temp-file + rename, and a write failure rolls the batch back.
- A cross-process lock prevents two updaters from applying to the same package at once. The same updater also deduplicates concurrent check/install calls.
- A journal lets the next `loadState()` roll back a process crash during apply. Completed updates are recognized by state + disk version and keep their backup.

## DSH official bridge (optional)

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

### Scheduled official cycle

DSH's official page/API is triggered by a person or code; it does not poll in the background. If a plugin deliberately wants to automate the official engine, call this once per tick from its own timer:

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // in-memory version; skip while a new disk version awaits restart
  autoInstall: true,       // false = check only; true only after explicit user opt-in
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // Host result: cycle.result.application is 'applied' or 'restart-required'; log it.
} else if (!cycle.handled) {
  // Not a host-managed registry bundle: fall back only if your rules allow it.
}
```

The helper asks the host which versions are newer and compatible, calls `updateBundle` only when `autoInstall` is not false, and returns the host result. With HMR the update may apply and reload immediately; without HMR it reports `restartRequired` and takes effect on the next restart. A Git copy returns `handled: true, available: false, reason: 'git-version-listing-unsupported'` because DSH Git updates need a plugin-index-pinned commit spec. Automatic installation is a product decision: only set `autoInstall: true` when the user opted in to the official path, and keep a manual path available.

## State and errors

`getState()` returns `autoUpdate`, `updateSource`, `pendingVersion`, `holdVersion`, `updatedAt`, `lastError`, `lastCheckAt`, `runningVersion`, `diskVersion`, `updated` and `lastErrorKind`. `updateSource` is `'self'` by default; only `setUpdateSource('official')` changes it. `runningVersion` is the code in memory; `diskVersion` is read from `package.json` on every call. After an update they differ until restart, which is what a UI should use to show a restart prompt.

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

The kit deliberately does not own your host timer. A long-running host should reschedule after each run and keep the timer unref'd. The reference integration stops the self-update timer while official mode is selected, retries a failed self check after 15 minutes, and skips automatic installation for the rest of that run once the user opens the settings page.

## Limitations

Neither path is universal:

- **Self-update** is for self-contained DSH packages installed as a physical directory, where a new version keeps dependency metadata and is published to an npm-compatible registry. It cannot update symlinked checkouts, rewrite dependency trees, run install scripts, recover a plugin that never loads, or guarantee runtime compatibility beyond the optional callback. It replaces the plugin's files only; it does not edit the profile's `package.json` or `pnpm-lock.yaml`.
- **DSH official updates** require DSH 0.2.2-rc.1 or later and an install the host actually manages. They cover registry bundles and pinned-Git updates through a plugin index; registry installs need compatible `engines.dsh` and peer dependencies. Host behavior and eligibility are controlled by DSH, not this kit.
- If a plugin has a native addon, build step, generated `node_modules`, or release channels beyond npm `latest`, use the official bridge or a full package-manager flow.

## Tests

```sh
npm test
npm run check
```

The suite uses only Node built-ins and temporary directories. It covers SemVer precedence, tar safety and limits, payload verification, dependency-change refusal, full install/rollback, interrupted-apply recovery, locks, scoped package URLs, the DSH route/version/install adapters, the optional official auto cycle, and `updateSource` preference persistence.

## License

MITNC-1.0 (MIT terms with a no-Claude exclusion), copied from dsh-bottom-info-bar. See [LICENSE](LICENSE). This is source-available, not OSI-approved open source.
