# dsh-plugin-update-kit

Update helpers for DeepSeek Harness (DSH) plugins. It does two things:

1. Reads and installs newer versions through DSH's own `pluginManager` when the host exposes it (DSH 0.2.2-rc.1 and later). The host owns dependency installation, `engines.dsh` checks, cancellation and failure restoration.
2. Provides a small, zero-dependency fallback self-updater for installs the host cannot manage, mainly DSH versions without the update API and GitHub branch installs. The fallback verifies a tarball before replacing only files inside one profile-installed package directory.

This is **not** a universal updater for every plugin layout. Read [Support matrix](#support-matrix) before integrating it. When DSH's own plugin page can already update your plugin, prefer that path and write no update code.

Reference integration: [dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) vendors `src/index.js`, hides its own update UI when the host manages updates, and schedules `autoUpdateThroughDshHost` so registry installs update automatically through the host's own engine.

## Install

The package has no runtime dependencies and is a single ESM module (`src/index.js`).

- **Host-native path:** add this repository as a dependency (for example `github:songoao25/dsh-plugin-update-kit#v0.2.0`), or copy `src/index.js` into your plugin as an external module.
- **Fallback path:** vendor `src/index.js` into your plugin so your own self-update still ships it and you keep zero runtime dependencies. Do not make the fallback depend on a separate package that only a package manager can upgrade; a fallback update cannot install new dependency versions.

An npm release is not published yet. Use the GitHub dependency above or the release tarball (`https://github.com/songoao25/dsh-plugin-update-kit/releases/download/v0.2.0/dsh-plugin-update-kit-0.2.0.tgz`).

## Support matrix

| Install / host situation | What to do | What this kit does |
| --- | --- | --- |
| DSH has `ctx.get('pluginManager')`; bundle is a registry dependency or a Git spec pinned to a full commit | Ask `resolveDshUpdateRoute`; use the host | `backend: 'host'`; list versions through `listVersions`, install through `updateBundle`. For registry installs, `autoUpdateThroughDshHost` runs one check/install cycle when your timer calls it. No files are written by this kit. |
| Same host, bundle installed from a GitHub branch (`github:owner/repo`) | Host reports `update` absent; fallback allowed | `backend: 'self'`; fallback can update from the npm registry if the package is published there. |
| Install is `link:` or `file:` (local checkout / workspace) | Do not self-update | `backend: 'none'`, `reason: 'local-install'` on a current host. On old hosts, gate it yourself; the fallback rejects a symlinked package root during apply. |
| Official DSH bundle | Let DSH update itself | `backend: 'none'`, `reason: 'official-bundle'` |
| Old DSH without `pluginManager.listBundles` | Caller must check the package is a physical profile install | `backend: 'self'`; use the fallback only for non-symlink profile packages. |
| New version changes `dependencies`, `optionalDependencies` or `peerDependencies` | Use the host updater or ask the user to reinstall | Fallback refuses with `dependencies-changed` before writing. |
| New version cannot boot at all | Use the host updater or reinstall/rollback outside the plugin | The fallback's journal recovery runs in the plugin's next successful load, so it cannot rescue a plugin that never loads. |
| Private registry / scoped package / custom headers | Pass `registry` and `headers` to the fallback; host path uses the host's registry plan | Supported by the fallback. Credentials are not logged. |

## Host-native path (preferred)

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

### Scheduled automatic cycle (registry installs)

DSH's native update page and its `listVersions` / `updateBundle` API are **triggered by a person or code**; they do not poll in the background. If your plugin already has an opt-in automatic update timer, call `autoUpdateThroughDshHost` on each tick instead of replacing package files yourself:

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

// On your own interval, and only while your automatic-update setting is on /
// the user has not opened the update page during this run:
const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // in-memory version; skip while a new disk version awaits restart
  autoInstall: true,       // false = check only (do not call updateBundle)
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // Host result: cycle.result.application is 'applied' or 'restart-required'; log it.
} else if (!cycle.handled) {
  // Not a host-managed registry bundle: fall back only if your rules allow it.
}
```

The helper asks the host which versions are newer and compatible, calls `updateBundle` only when `autoInstall` is not false, and returns the host result. With HMR the update may apply and reload immediately; without HMR it reports `restartRequired` and the new version takes effect on the next restart. A Git copy returns `handled: true, available: false, reason: 'git-version-listing-unsupported'` because DSH Git updates need a plugin-index-pinned commit spec and cannot be listed this way. Automatic installation is a product decision: only set `autoInstall: true` when the user opted in, and keep a manual path (the DSH plugin page or your own button) available.

`listDshVersions` asks the host for versions newer than the installed one and filters out prereleases, deprecated releases, incompatible versions, non-bundle releases and invalid semver by default. Pass `allowPrerelease`, `allowDeprecated` or `allowIncompatible` to opt in.

`installDshUpdate` wraps `pluginManager.updateBundle(name, version, options)` and maps `application`, `restartRequired`, `restore` and errors. It does not bypass confirmation. A result is `ok` only when the host reports `applied`, `restart-required` or `overridden`; `cancelled` and `failed` are returned as `ok: false`. The reference integration tests this live: a registry-installed bundle updated automatically from 1.45.0 to 1.45.1 and DSH reported `application: 'applied'`.

The host helper assumes the host has the `ctx.get('pluginManager')` service. `resolveDshUpdateRoute` uses `ctx.get` first, so it does not trigger Cordis' undeclared-property error.

## Fallback path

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

Only call the fallback when `resolveDshUpdateRoute` returned `backend: 'self'` (or on an old host, after your own physical-profile-install check). `run()` without `mode` means install and is intended for the delayed automatic path; `run({ mode: 'check' })` never downloads or writes.

### What the fallback verifies before writing

- The registry response has a valid SemVer `version` and a sha512 `dist.integrity`; prereleases are skipped unless `allowPrerelease: true`.
- The tarball is fetched with a byte cap, gzip is expanded under a size cap, and tar headers, paths and entry limits are checked. Links, hardlinks and device entries are rejected.
- `package.json` inside the tarball must match the package name and target version and declare a DSH bundle when the current package does (or when `requireDshBundle: true`).
- Dependency metadata must be byte-for-byte equivalent after key sorting. A release that changes runtime dependencies is not applied by the fallback.
- Every path must stay inside `packageDir`; symlinked intermediate directories are rejected. Existing files are backed up before replacement, each write is temp-file + rename, and a write failure rolls the batch back.
- A cross-process lock prevents two updaters from applying to the same package at once. The same updater also deduplicates concurrent check/install calls.
- A journal lets the next `loadState()` roll back a process crash during apply. Completed updates are recognized by state + disk version and keep their backup.

### State and errors

`getState()` returns `autoUpdate`, `pendingVersion`, `holdVersion`, `updatedAt`, `lastError`, `lastCheckAt`, `runningVersion`, `diskVersion`, `updated`, `lastErrorKind`. `runningVersion` is the code in memory; `diskVersion` is read from `package.json` on every call. After an update they differ until restart, which is what a UI should use to show a restart prompt.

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

The kit deliberately does not own your host timer. A long-running host should reschedule after each run and keep the timer unref'd; the reference integration uses a 15-minute retry after a failed check and stops after the user opens the settings page.

## Is it perfect for every plugin?

No. It covers two real update paths without pretending they are equivalent:

- **Host-native updates** are the broad path. They cover registry and pinned-Git bundles and let DSH handle dependency and compatibility policy.
- **Fallback updates** are intentionally narrower. They are suitable for self-contained DSH packages installed as a physical directory, where a new version keeps dependency metadata and is published to an npm-compatible registry. They cannot update symlinked checkouts, rewrite dependency trees, run install scripts, recover a plugin that never loads, or guarantee compatibility beyond the optional callback.

If your plugin has a native addon, build step, generated `node_modules`, or release channels beyond npm `latest`, use the host updater or a full package-manager flow instead of the fallback.

## Tests

```sh
npm test
npm run check
```

The suite uses only Node built-ins and temporary directories. It covers SemVer precedence, tar safety and limits, payload verification, dependency-change refusal, full install/rollback, interrupted-apply recovery, locks, scoped package URLs and the DSH route/version/install adapters.

## License

MITNC-1.0 (MIT terms with a no-Claude exclusion), copied from dsh-bottom-info-bar. See [LICENSE](LICENSE). This is source-available, not OSI-approved open source.
