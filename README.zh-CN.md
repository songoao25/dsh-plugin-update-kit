# dsh-plugin-update-kit

给 DeepSeek Harness（DSH）插件用的更新套件。它提供两个引擎，以及一条推荐的选路规则：

**自动更新应由接入插件自己的调度器按安装来源选择引擎：registry 等宿主可管理的安装走 DSH 官方更新桥（`updateBundle`）；自更新引擎只作为宿主无法管理的安装的兜底（且 profile spec 必须能容忍新版）。**

1. **DSH 官方更新桥（registry / 宿主可管理安装的默认路径）**：`resolveDshUpdateRoute`、`listDshVersions`、`installDshUpdate`、`autoUpdateThroughDshHost` 调 DSH 的 `pluginManager.listVersions` / `updateBundle`。依赖安装、`engines.dsh` 校验、profile manifest/lockfile、取消与失败恢复都由 DSH 负责；这条路本套件不写包文件。
2. **自更新引擎（宿主无法管理时的兜底）**：`createSelfUpdater` 查 npm 兼容 registry、校验发布包、替换实体包目录内的文件。零运行时依赖、自带备份，但它**无法让由包管理器掌管的安装持久生效**（见下）；并且内置 install-owner 闸门，遇到被钉死的 profile spec 会拒绝写盘。

DSH 官方有原生更新引擎和插件页界面，但**不会后台轮询或自动安装**。本套件不把官方能力说成自动更新：定时器和用户授权由接入插件负责，调度器每轮按安装来源选引擎。

### 为什么不再把自更新当默认推荐（实测）

2026-12-26 的隔离实测：一个 DSH profile 从 npm 安装 `dsh-bottom-info-bar@1.46.0`，在运行 `1.47.0` 代码时，自更新把 `node_modules/dsh-bottom-info-bar` 内的文件替换成 `1.47.0`，在 `update-state.json` 写入 `pendingVersion: 1.47.0`，并在日志记下 `updated 1.47.0`。但 profile 的 `package.json` 依赖和 `pnpm-lock.yaml` 仍是 `1.46.0`。随后执行 `dsh plugin --profile web add dsh-gitgit@0.2.3` 触发 pnpm，**`dsh-bottom-info-bar` 的文件被静默还原回 `1.46.0`**，而 `update-state.json` 和 `update-log.jsonl` 仍报 `1.47.0`。

原地自更新只有在包管理器不会还原自己的解析结果时才可能持久。registry 精确版本、dist-tag、`link:`/`file:`、`github:`/`git+` 这类 spec 都由 pnpm 解析并还原；GitHub 分支安装同样会在后续 pnpm 事务里被重新解析/还原（registry 精确 pin 已实测；分支/Git 安装请先在自己的目标 profile 验证再谈开启自更新）。**registry 安装请默认走官方桥。** 下面的 install-owner 闸门也会对所有被钉死的 spec 拒绝自更新写盘。

参考接入：[dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) 把 `src/index.js` 放进源码树。它的调度器应对宿主可管理的 registry 安装走官方桥；自更新只作为宿主无法管理时的兜底。

它**不是**适配所有插件布局的万能更新器。接入前先看[怎么选路径](#怎么选路径)和[限制](#限制)。

## 安装

没有运行时依赖，主体是单个 ESM 文件 `src/index.js`，install-owner 辅助函数 `readDependencySpec`、`describeInstallOwner` 也在这个文件里。

- 把仓库作为依赖并固定到包含所需加固的 tag 或 commit，或者复制 `src/index.js` 到自己的插件；要整文件一起复制，辅助函数就在同一模块里。
- 要保留自更新兜底，必须把 `src/index.js` 放进自己的包/分发内容。不要让兜底依赖一个只能由包管理器升级的独立 npm 包：兜底更新不会安装新的依赖版本。
- 目前没有发布到 npm。`v0.4.0` 的 release tarball 已包含 install-owner 闸门和「官方桥优先」的推荐口径；请固定到你审过的 tag 或 commit。

## 怎么选路径

| 安装形态 | 调度器应该调哪个引擎 | 文件/profile 归谁管 |
| --- | --- | --- |
| registry 安装，DSH 0.2.2-rc.1+ 宿主能管（标准 npm 安装） | **官方桥 + 定时**（`autoUpdateThroughDshHost` / `installDshUpdate`）——**自动更新的默认路径** | DSH/pnpm：包文件、profile `package.json`、`pnpm-lock.yaml`、兼容性校验、回滚 |
| 用户只在 DSH 原生插件页手动更新 | **官方桥手动**（`listDshVersions` + 确认后的 `installDshUpdate`），或直接用 DSH 插件页 | DSH/pnpm |
| 旧版 DSH 没有宿主更新 API，且 profile spec 是范围或 `latest`（或没有任何声明清单的副本） | 自更新兜底（`createSelfUpdater`），仍受 install-owner 闸门约束 | 只替换插件自己的文件，不改 profile/lock |
| GitHub 分支或钉死的 Git spec（`github:`、`git+`、`git:`） | 包管理器；宿主支持时走官方桥。自更新返回 `managed-by-package-manager`，不能作为默认 | pnpm 会按 profile spec 还原 |
| 精确版本或裸 dist-tag（`1.46.0`、`beta`、`next`） | 包管理器或官方桥 | pnpm 会还原钉死的版本/tag |
| `link:`、`file:`、`workspace:`、`portal:`、`catalog:`、`npm:` 别名 | 包管理器或本地检出；不自动替换 | 声明的来源；自更新跳过 |
| 当前宿主上的 `link:` / `file:` 源码目录 | 不自动替换 | 不改写工作副本 |
| 官方自带 bundle | 交给 DSH 自己升级 | DSH（路由返回 `backend: 'none'`） |
| 新版本改了 `dependencies` / `optionalDependencies` / `peerDependencies`、带安装脚本或原生/构建步骤 | 官方桥或重装 | 自更新在写盘前以 `dependencies-changed` 拒绝 |
| 新版本根本加载不了 | 在插件外重装或回滚 | 自更新的日志恢复要等下一次成功加载才运行，救不了加载不了的插件 |

## 双路径偏好与调度

`createSelfUpdater` 会把用户的更新来源偏好存进 `update-state.json`。为向后兼容，kit 默认值仍是 `'self'`；`setUpdateSource('official' | 'self')` 只持久化选择，不调用任何引擎。**不要把 `updateSource === 'self'` 理解成「registry 安装也跑自更新」**：推荐调度器每轮先解析路由，按安装归属选引擎。

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost, createSelfUpdater, resolveDshUpdateRoute } from './update-kit.js'

const route = await resolveDshUpdateRoute(ctx, PACKAGE_NAME)
if (route.backend === 'host' && route.strategy === 'registry') {
  // registry 安装的默认自动路径：profile 与 lockfile 由 DSH/pnpm 掌管。
  await autoUpdateThroughDshHost(ctx, PACKAGE_NAME, {
    runningVersion,
    autoInstall: userWantsAutomaticUpdates,
    requestId: randomUUID(),
  })
} else if (route.backend === 'self') {
  // 宿主无法管理这个安装；install-owner 闸门仍可能跳过被钉死的 spec。
  await updater.run()
}
```

如果产品保留显式的 `updateSource` 开关：`official` 应停掉本插件的自动自更新，交给 DSH 插件页（或另一条用户明确选择的官方定时路径）；切回自动时应重新调度并重新解析路由，不能假设任何安装形态都适合自更新。

## 自更新路径（宿主无法管理时的兜底）

```js
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSelfUpdater, describeInstallOwner, readDependencySpec } from './update-kit.js'

const packageDir = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const updater = createSelfUpdater({
  packageDir,                    // 实体包根目录，绝不能是软链
  dataDir,                       // 包目录之外的插件自有数据目录
  runningVersion,                // 宿主加载代码时的版本
  registry: 'https://registry.npmjs.org',
  requireDshBundle: true,        // 不是 DSH bundle 的 tarball 一律拒绝
  autoInstallAllowed: () => !settingsPageOpened,
})
updater.loadState()              // 若有 journal 且没有活锁，这里会先回滚被中断的替换

await updater.run({ mode: 'check', manual: true })   // 只读检查
await updater.run({ mode: 'install', manual: true, force: false })
const rolledBack = updater.rollback()
```

`run()` 不带 `mode` 表示安装，只给延迟自动兜底用；它遵守 `autoUpdate`，自动方式关闭时只有明确的手动安装才执行。`run({ mode: 'check' })` 绝不下载或写文件。

### install-owner 闸门

安装类运行（自动或手动）在下载 tarball 之前，会从 `packageDir` 向上寻找声明了本包的 manifest（兼容平铺 `node_modules` 与 pnpm 嵌套布局），按 spec 分类：

- `pinned-source`：`git+`、`git:`、`github:`、`gitlab:`、`bitbucket:`、`file:`、`link:`、`portal:`、`workspace:`、`catalog:`、`http://`、`https://`、`npm:`。
- `pinned-version`：精确 semver（可带 `v` 前缀、预发布后缀、build 元数据），如 `1.46.0`、`v1.46.0`、`1.46.0-rc.1`、`1.46.0+build.5`。
- `pinned-tag`：`latest` 以外的裸 dist-tag（如 `beta`、`next`、`canary`）。
- 其余是范围 spec（`^`、`~`、`>=`、`*`、`x`、`latest`、复合范围），自更新允许。
- 没有任何声明清单（非托管副本）、只声明了别的包、或清单损坏/读不出，归 `unknown`，保持原来的自更新行为。

`readDependencySpec(packageDir, packageName, maxDepth?)` 返回声明它的 manifest/spec 或 `null`；`describeInstallOwner(packageDir, packageName, { maxDepth? })` 返回 `{ owner, selfUpdateAllowed, reason, spec, manifest, field }`。

归属是包管理器时，安装类运行返回 `{ skipped: 'managed-by-package-manager', latest }`，写一条 `skipped` 审计日志，**不下载 tarball、不碰包文件、不建备份**。检查（`mode: 'check'`）仍会报告有新版。`force` 只解除 `holdVersion` 暂缓，**不能**绕过归属闸门；显式 `installOwner` 选项是给已经接管安装责任的接入方留的逃生门，不要用它强行让 pnpm 掌管的 registry 安装走自更新。`getState().installOwner` 暴露 `{ owner, reason, spec, selfUpdateAllowed }`，设置页据此解释「为什么更新不动」。

### 自更新写入前校验什么

- 归属：profile spec 由包管理器钉死时，在任何 tarball 请求或写盘之前停下。
- registry 应答必须有合法的 SemVer `version` 和 sha512 `dist.integrity`；默认跳过预发布。
- 下载有字节上限，gzip 解压有大小上限；tar 头、路径、文件数都有检查；软链、硬链、设备文件一律拒绝。
- tarball 里的 `package.json` 必须匹配包名和目标版本；当前包声明了 `dsh.bundle`（或 `requireDshBundle: true`）时，目标也必须声明。
- 依赖元数据排序后必须完全一致；改了运行时依赖的版本不会被自更新装上。
- 每个路径都必须落在 `packageDir` 内；中间目录是软链就拒绝。替换前先完整备份，单文件写入用临时文件 + rename；批量写入失败会回滚。
- 跨进程 `update.lock` 防止两个更新器同时写同一个包；同一实例并发检查/安装也会去重。`loadState()` 的崩溃恢复现在先抢同一把锁：持有活锁时只跳过恢复，不碰包文件、备份或 journal；锁已过期/持有进程死亡/无人持锁才恢复。
- 写盘被进程崩溃打断时，下一次 `loadState()` 会按日志回滚；已经完成并记入状态的更新不会被误回滚，备份保留。
- `saveState()` 做合并：先读盘上状态，只写入上次 load/save 以来本地改动过的字段，因此两个实例分别改 `updateSource` 和 `autoUpdate` 不会互相覆盖。这不是跨进程写锁，真正同时的读改写竞态仍可能丢其中一个改动。

## DSH 官方桥接（registry / 宿主可管理安装的默认路径）

```js
import { resolveDshUpdateRoute, listDshVersions, installDshUpdate } from './update-kit.js'

const route = await resolveDshUpdateRoute(ctx, 'my-plugin')
if (route.backend === 'host' && route.strategy === 'registry') {
  const listed = await listDshVersions(ctx, 'my-plugin')
  if (listed.status === 'listed' && listed.latest) {
    // 安装前先向用户确认。updateBundle 可能卸载并重装正在运行的 bundle。
    const result = await installDshUpdate(ctx, 'my-plugin', listed.latest, { requestId })
    if (!result.ok) { /* 展示 result.error 或 result.application，不要报成功 */ }
  }
}
```

`resolveDshUpdateRoute` 读 DSH 的 bundle 列表：registry 或固定完整 commit 的 Git 安装返回 `backend: 'host'`；宿主管不了时返回 `'self'`；官方 bundle 或本地 link 返回 `'none'`。它先读 `ctx.get('pluginManager')`，不会触发 Cordis 的未声明属性读取错误。

`listDshVersions` 向宿主查比已装版本更新的版本，默认过滤预发布、deprecated、不兼容、不声明 bundle 的版本和非法 semver；可以用 `allowPrerelease`、`allowDeprecated`、`allowIncompatible` 放开。

`installDshUpdate` 只是 `pluginManager.updateBundle(name, version, options)` 的薄封装，把 `application`、`restartRequired`、`restore`、错误映射出来。它不绕过用户确认。只有宿主报告 `applied`、`restart-required` 或 `overridden` 才返回 `ok: true`；`cancelled`、`failed` 都是 `ok: false`。

### 官方引擎的定时循环（自动更新的推荐默认）

DSH 官方页面/API 都是被用户或代码触发的，不会后台轮询。宿主能管的 registry 安装，应由接入插件的调度器每轮调用一次：

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // 当前内存里的版本；磁盘已是新版本等待重启时跳过
  autoInstall: true,       // false = 只检查；只有用户明确选了自动更新才传 true
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // 宿主结果：cycle.result.application 为 applied 或 restart-required，写入日志
} else if (!cycle.handled) {
  // 不是宿主托管的 registry 包：只有这时才考虑自更新兜底（仍受 install-owner 闸门约束）
}
```

它会向宿主询问更新且兼容的版本，只有 `autoInstall` 不为 false 时才调用 `updateBundle`，并原样返回宿主结果。宿主开启 HMR 时可能立即应用并重载插件；未开启时返回 `restartRequired`，新版本在下次重启后生效。Git 安装返回 `handled: true, available: false, reason: 'git-version-listing-unsupported'`：DSH 的 Git 更新需要插件索引固定到某个 commit 的 spec；**不要因为列不出 Git 版本，就回退到对 `github:` / `git+` profile 做自更新**。

## 状态与错误

`getState()` 返回 `autoUpdate`、`updateSource`、`pendingVersion`、`holdVersion`、`updatedAt`、`lastError`、`lastCheckAt`、`runningVersion`、`diskVersion`、`updated`、`installOwner`（`{ owner, reason, spec, selfUpdateAllowed }`）、`lastErrorKind`。`updateSource` 默认仍是 `'self'`（兼容旧接入）；只有 `setUpdateSource('official')` 会改它，且这个偏好本身不选择引擎。`runningVersion` 是内存里的代码版本，`diskVersion` 每次都从 `package.json` 读；更新后两者不同，界面据此提示重启。

`describeUpdateError` 把错误归到稳定代号：`integrity-mismatch`、`download-failed`、`too-large`、`payload-mismatch`、`payload-unsafe`、`dependencies-changed`、`incompatible`、`check-failed`、`unknown` 等。原始报错写到 `dataDir/update-log.jsonl`，`lastError` 只留短代号方便翻译。

`classifyRestart` 根据磁盘/运行版本和 `holdVersion` 返回 `update`、`rollback`、`downgrade` 或 `null`。回滚会把坏版本写进 `holdVersion`，自动流程不会立刻装回来；更高版本或 force 安装会解除。

### 选项

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `packageDir`、`dataDir` | 必填 | 包根目录与插件自己的状态目录 |
| `packageName` | 当前 `package.json` 的 name | 期望的包身份 |
| `runningVersion` | 创建时读到的版本 | 当前内存代码版本 |
| `registry` | `https://registry.npmjs.org` | npm 兼容 registry 根地址 |
| `headers` | 无 | 对象或 `(kind) => object`；不会写日志 |
| `fetch` | 全局 `fetch` | 测试注入 |
| `installOwner` | 每次按声明 manifest 探测 | 显式传入 `{ owner, reason, spec, selfUpdateAllowed }` 覆盖探测；给已接管安装责任的接入方留的逃生门，不要对 pnpm 掌管的 registry/Git 安装设 `selfUpdateAllowed: true` |
| `autoInstallAllowed` | 恒 true | 下载后、写入前再检查一次 |
| `allowPath` | 安全默认策略 | 默认拒绝 `node_modules`、VCS 数据、lock/rc 文件、dotenv 密钥文件 |
| `requireDshBundle` | `'preserve'` | `true`、`false`，或跟随当前 manifest 是否声明 bundle |
| `compatibility` | 无 | `(targetManifest, context) => boolean`，校验后调用 |
| `allowPrerelease` | `false` | 是否接受预发布 |
| `keepBackups` | `3` | `dataDir/update-backup` 下保留几份备份，按 SemVer 排序清理 |
| `timeoutMs` | `60000` | 单次请求超时 |
| `maxDownloadBytes` | 8 MiB | 压缩包上限 |
| `maxUnpackedBytes` | 32 MiB | gzip/tar 解包后上限 |
| `maxFileBytes` | 8 MiB | 单文件上限 |
| `maxFiles` | `5000` | 文件数上限 |
| `lockStaleMs` | 10 分钟 | 跨进程锁判定过期 |
| `lock: false` | 开启 | 只在自行隔离的测试里关闭 |

### 调度

`selfUpdateDelayMs(env, random)` 默认返回 30 秒 + 0-5 秒抖动；`selfUpdateIntervalMs(env, random)` 默认返回 6 小时 + 0-5 分钟抖动，设为 `0` 关闭周期复查。环境变量名默认 `DSH_PLUGIN_UPDATE_DELAY_MS`、`DSH_PLUGIN_UPDATE_INTERVAL_MS`，可以用 `{ envVar }` 换成本插件自己的名字。

工具包不接管宿主定时器：长期运行需要每次检查结束后重排下一次，并给定时器 `unref()`。推荐循环：每轮先解析路由；宿主可管理的 registry 安装调 `autoUpdateThroughDshHost`；宿主无法管理的安装（`backend: 'self'`）调 `updater.run()`，仍受 install-owner 闸门约束；检查失败 15 分钟重试，每 6 小时复查；用户选择仅官方模式或打开设置页时是否停自动，由产品规则决定。

## 限制

两条路都不是万能的：

- **自更新无法让由包管理器掌管的安装持久生效。** 它只是宿主无法管理、且 spec 为范围或没有声明清单的安装的兜底。它不能更新软链开发目录、不能改依赖树、不能跑安装脚本、不能救永远加载不了的插件，也不能在没有 `compatibility` 回调时保证运行时兼容。它只替换插件自己的文件，不动 profile 的 `package.json` 或 `pnpm-lock.yaml`；pnpm 在后续安装时会静默还原钉死的 registry/Git 来源（registry 精确 pin 已实测；GitHub 分支 spec 同样受这类重算影响）。这类安装请走官方桥。
- **DSH 官方更新**要求 DSH 0.2.2-rc.1 或更高版本，并且是宿主真正管理的安装；registry 包和通过插件索引固定 commit 的 Git 包可走，registry 还要满足 `engines.dsh` 和 peer 依赖。是否可更新、怎么做由 DSH 决定，不是本套件决定。
- 如果插件有原生模块、构建步骤、自带 `node_modules`，或用了 npm `latest` 之外的发布渠道，请走官方桥接或完整的包管理器流程。

## 测试

```sh
npm test
npm run check
```

测试只用 Node 内置模块和临时目录，覆盖 SemVer 优先级、tar 安全与限制、载荷校验、依赖变更拒绝、完整安装/回滚、中断恢复、文件锁、scope 包 URL、DSH 路由/版本/安装适配、可选官方定时循环、`updateSource` 偏好持久化、install-owner 分类与安装闸门（钉死的 source/exact/tag 不下载 tarball 不写盘、range/latest 与 unmanaged 不受影响）、活锁下的恢复跳过，以及状态合并写入。

## 社区贡献与致谢

<!-- COMMUNITY-CREDITS:START -->

感谢每一位通过代码、报告、测试、建议和有价值的问题帮助项目的人。未直接合并的 PR 也可以获得如实致谢；这不是 Git 提交作者统计。

目前尚无核实的外部贡献记录。欢迎通过 Issue 或 PR 分享你的发现。

[贡献依据与记录](CONTRIBUTORS.md) · [贡献指南](CONTRIBUTING.md)

<!-- COMMUNITY-CREDITS:END -->

## 许可证

MITNC-1.0（MIT 条款 + 禁止 Claude 相关方使用），沿用 dsh-bottom-info-bar 的许可证。见 [LICENSE](LICENSE)。这是源码公开，不是 OSI 认可的开源许可证。
