# dsh-plugin-update-kit

给 DeepSeek Harness（DSH）插件用的更新套件。它提供两条可选路径，**默认走插件自己的全自动更新**：

1. **全自动自更新（默认，推荐）**：`createSelfUpdater` 查 npm 兼容 registry，校验发布包，然后只替换 profile 里实体安装包目录内的文件。零运行时依赖，自带备份与回滚，支持自动/手动两种方式。
2. **DSH 官方更新桥接（可选）**：用户明确选择官方更新时，用 `resolveDshUpdateRoute`、`listDshVersions`、`installDshUpdate`、`autoUpdateThroughDshHost` 调 DSH 的 `pluginManager.listVersions` / `updateBundle`。依赖安装、`engines.dsh` 检查、取消和失败恢复都由 DSH 负责；这条路本套件不写包文件。

DSH 官方有原生更新引擎和插件页界面，但**没有后台定时轮询或自动安装**。本套件不把官方能力说成自动更新：想要免点击体验、同时保留自己的设置页和回滚，就以自更新为默认；只想要官方页面体验的插件，可以只接入官方桥接。

参考接入：[dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) 把 `src/index.js` 放进源码树。它默认使用本插件的全自动更新；当 DSH 能管理当前安装时，设置页提供「更新来源」切换，可选 DSH 官方更新。切到官方后本插件的定时器停手，不再替换自己的文件。

它**不是**适配所有插件布局的万能更新器。接入前先看[怎么选路径](#怎么选路径)和[限制](#限制)。

## 安装

没有运行时依赖，主体是单个 ESM 文件 `src/index.js`。

- 把仓库作为依赖并固定到 `v0.3.0`，或者复制 `src/index.js` 到自己的插件。
- 要保留全自动自更新，必须把 `src/index.js` 放进自己的包/分发内容。不要让自更新依赖一个只能由包管理器升级的独立 npm 包：自更新不会安装新的依赖版本。
- 目前没有发布到 npm。可以用 GitHub 依赖，或 GitHub Release 里的 tarball（`https://github.com/songoao25/dsh-plugin-update-kit/releases/download/v0.3.0/dsh-plugin-update-kit-0.3.0.tgz`）。

## 怎么选路径

| 需求 / 安装形态 | 选哪条 | 谁干活 |
| --- | --- | --- |
| 免点击全自动更新、本地回滚、自动/手动方式 | **自更新（默认）** | `createSelfUpdater`：查 registry、校验、备份、替换文件 |
| 用户选择 DSH 原生插件页更新体验 | **官方桥接** | `resolveDshUpdateRoute` + `listDshVersions` + `installDshUpdate`；安装和恢复由 DSH 做 |
| 想用官方引擎，但插件自己定时触发 | **官方桥接 + 定时** | `autoUpdateThroughDshHost`；定时器和用户授权由调用方负责 |
| GitHub 分支安装或旧版 DSH，没有 `pluginManager` | **自更新** | 官方桥接返回 `backend: 'self'`，改跑自更新 |
| `link:` / `file:` 源码目录 | 不自动替换 | 新宿主上路由返回 `backend: 'none'`；自更新也拒绝软链包根 |
| 官方自带 bundle | 交给 DSH 自己升级 | `backend: 'none'`、`reason: 'official-bundle'` |
| 新版本改了 `dependencies` / `optionalDependencies` / `peerDependencies`、带安装脚本或原生/构建步骤 | 官方桥接或让用户重装 | 自更新在写入前以 `dependencies-changed` 拒绝 |
| 新版本根本加载不了 | 在插件外重装或回滚 | 自更新的日志恢复要等下一次成功加载才运行，救不了加载不了的插件 |

## 双路径偏好

`createSelfUpdater` 会把用户选的更新来源存进 `update-state.json`。默认是 `'self'`；`setUpdateSource('official' | 'self')` 只持久化选择，不调用任何更新引擎。是否真正交给官方，要由接入方先确认宿主能不能管理当前安装。

```js
import { createSelfUpdater, resolveDshUpdateRoute } from './update-kit.js'

const updater = createSelfUpdater({ packageDir, dataDir, runningVersion })
updater.loadState()
const { updateSource } = updater.getState()  // 默认 'self'

if (updateSource === 'official') {
  const route = await resolveDshUpdateRoute(ctx, 'my-plugin')
  // route.backend === 'host'：停掉自更新定时器，改由 DSH 负责。
  // route.backend !== 'host'：官方不可用；只在界面明确说明后回退自更新。
} else {
  await updater.run()  // 自更新一轮；遵守 autoUpdate 和 autoInstallAllowed
}

// 用户在设置页明确切换时：
updater.setUpdateSource('official')  // 或 'self'
```

给接入界面的提醒：先查宿主可用性，再决定是否服从 `updateSource`。官方不可用时（GitHub 分支、`link:`、旧版 DSH）应继续保留自更新，不能让插件变成没人管的状态。

## 自更新路径（默认）

```js
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSelfUpdater } from './update-kit.js'

const packageDir = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const updater = createSelfUpdater({
  packageDir,                    // profile 里的实体包目录，绝不能是软链
  dataDir,                       // 插件自己的数据目录，放在包目录之外
  runningVersion,                // 宿主加载代码时的版本
  registry: 'https://registry.npmjs.org',
  requireDshBundle: true,        // 不是 DSH bundle 的 tarball 一律拒绝
  autoInstallAllowed: () => !settingsPageOpened,
})
updater.loadState()              // 若上次写盘中断，这里会先回滚

await updater.run({ mode: 'check', manual: true })   // 只读检查
await updater.run({ mode: 'install', manual: true, force: false })
const rolledBack = updater.rollback()
```

`run()` 不带 `mode` 表示安装，只给延迟自动流程用；它遵守 `autoUpdate`，自动更新关闭时只能由明确的手动安装触发。`run({ mode: 'check' })` 绝不下载或写文件。

### 自更新写入前校验什么

- registry 应答必须有合法的 SemVer `version` 和 sha512 `dist.integrity`；默认跳过预发布。
- 下载有字节上限，gzip 解压有大小上限；tar 头、路径、文件数都有检查；软链、硬链、设备文件一律拒绝。
- tarball 里的 `package.json` 必须匹配包名和目标版本；当前包声明了 `dsh.bundle`（或 `requireDshBundle: true`）时，目标也必须声明。
- 依赖元数据排序后必须完全一致；改了运行时依赖的版本不会被自更新装上。
- 每个路径都必须落在 `packageDir` 内；中间目录是软链就拒绝。替换前先完整备份，单文件写入用临时文件 + rename；批量写入失败会回滚。
- 跨进程锁防止两个更新器同时写同一个包；同一实例并发检查/安装也会去重。
- 写盘被进程崩溃打断时，下一次 `loadState()` 会按日志回滚；已经完成并记入状态的更新不会被误回滚，备份保留。

## DSH 官方桥接（可选）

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

### 官方引擎的定时循环（可选）

DSH 官方页面/API 都是被用户或代码触发的，不会后台轮询。如果某个插件明确选择用官方引擎做自动更新，就在自己的定时器每轮调用一次：

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // 当前内存里的版本；磁盘已是新版本等待重启时跳过
  autoInstall: true,       // false = 只检查；只有用户明确选了官方自动才传 true
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // 宿主结果：cycle.result.application 为 applied 或 restart-required，写入日志
} else if (!cycle.handled) {
  // 不是宿主托管的 registry 包：只有符合你自己的规则时才走兜底
}
```

它会向宿主询问更新且兼容的版本，只有 `autoInstall` 不为 false 时才调用 `updateBundle`，并原样返回宿主结果。宿主开启 HMR 时可能立即应用并重载插件；未开启时返回 `restartRequired`，新版本在下次重启后生效。Git 副本返回 `handled: true, available: false, reason: 'git-version-listing-unsupported'`：DSH 的 Git 更新需要插件索引固定到某个 commit 的 spec，没法这样列版本。自动安装是产品选择：只有用户明确选择了官方自动更新时才传 `autoInstall: true`，并保留手动入口。

## 状态与错误

`getState()` 返回 `autoUpdate`、`updateSource`、`pendingVersion`、`holdVersion`、`updatedAt`、`lastError`、`lastCheckAt`、`runningVersion`、`diskVersion`、`updated`、`lastErrorKind`。`updateSource` 默认是 `'self'`，只有 `setUpdateSource('official')` 会改它。`runningVersion` 是内存里的代码版本，`diskVersion` 每次都从 `package.json` 读；更新后两者不同，界面据此提示重启。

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

工具包不接管宿主定时器：长期运行需要每次检查结束后重排下一次，并给定时器 `unref()`。参考接法在官方模式下停掉自更新定时器，检查失败后 15 分钟重试，用户打开设置页后本轮不再自动安装。

## 限制

两条路都不是万能的：

- **自更新**只适合实体安装、依赖元数据不变、发布在 npm 兼容 registry 上的自包含 DSH 插件。它不能更新软链开发目录、不能改依赖树、不能跑安装脚本、不能救永远加载不了的插件，也不能在没有 `compatibility` 回调时保证运行时兼容。它只替换插件自己的文件，不动 profile 的 `package.json` 或 `pnpm-lock.yaml`。
- **DSH 官方更新**要求 DSH 0.2.2-rc.1 或更高版本，并且是宿主真正管理的安装；registry 包和通过插件索引固定 commit 的 Git 包可走，registry 还要满足 `engines.dsh` 和 peer 依赖。是否可更新、怎么做由 DSH 决定，不是本套件决定。
- 如果插件有原生模块、构建步骤、自带 `node_modules`，或用了 npm `latest` 之外的发布渠道，请走官方桥接或完整的包管理器流程。

## 测试

```sh
npm test
npm run check
```

测试只用 Node 内置模块和临时目录，覆盖 SemVer 优先级、tar 安全与限制、载荷校验、依赖变更拒绝、完整安装/回滚、中断恢复、文件锁、scope 包 URL、DSH 路由/版本/安装适配、可选官方定时循环，以及 `updateSource` 偏好的持久化。

## 许可证

MITNC-1.0（MIT 条款 + 禁止 Claude 相关方使用），沿用 dsh-bottom-info-bar 的许可证。见 [LICENSE](LICENSE)。这是源码公开，不是 OSI 认可的开源许可证。
