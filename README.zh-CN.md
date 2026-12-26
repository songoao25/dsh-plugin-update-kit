# dsh-plugin-update-kit

给 DeepSeek Harness（DSH）插件用的更新工具包。它只做两件事：

1. 宿主有 `pluginManager`（DSH 0.2.2-rc.1 起）时，通过宿主自己的 `listVersions` / `updateBundle` 检查、安装更新。依赖安装、`engines.dsh` 兼容检查、取消和失败恢复由宿主负责。
2. 给宿主管不了的安装形态（旧 DSH、GitHub 分支安装）提供一个零依赖、先校验后替换的兜底自更新器。它只替换「某个 profile 里实体安装的一个包目录」内的文件。

它**不是**能适配所有插件布局的万能更新器。接入前先看下面的支持矩阵。如果 DSH 插件页本身已经能更新你的插件，直接用宿主能力，不需要写更新代码。

参考接入：[dsh-bottom-info-bar](https://github.com/songoao25/dsh-bottom-info-bar) 把 `src/index.js` 放进自己的源码树，在宿主接管更新时隐藏自己的兜底界面，并用定时器调用 `autoUpdateThroughDshHost`，让 registry 安装通过宿主自己的引擎自动更新。

## 安装

没有运行时依赖，主体就是单个 ESM 文件 `src/index.js`。

- **走宿主更新：** 把仓库作为依赖（可用 `github:songoao25/dsh-plugin-update-kit#v0.2.0`），或者复制 `src/index.js` 到插件里。
- **走兜底更新：** 必须把 `src/index.js` 放进自己的仓库/分发内容里。不要让兜底自更新依赖一个只能由包管理器升级的独立 npm 包：兜底更新不会安装新的依赖版本。

目前还没有发布到 npm。可以先用上面的 GitHub 依赖，或 GitHub Release 里的 tarball（`https://github.com/songoao25/dsh-plugin-update-kit/releases/download/v0.2.0/dsh-plugin-update-kit-0.2.0.tgz`）。

## 支持矩阵

| 安装形态 / 宿主情况 | 该怎么做 | 工具包的行为 |
| --- | --- | --- |
| 宿主有 `ctx.get('pluginManager')`，包是 registry 依赖或固定到完整 commit 的 Git 依赖 | 先问 `resolveDshUpdateRoute`，走宿主 | `backend: 'host'`；用 `listVersions` 列表、`updateBundle` 安装。registry 安装可由 `autoUpdateThroughDshHost` 在你自己的定时器里完成一轮检查/安装；本工具不写包文件 |
| 同一宿主，但装的是 GitHub 分支（`github:owner/repo`） | 宿主说不可更新，允许兜底 | `backend: 'self'`；如果包也发在 npm，兜底可以从 npm 更新 |
| `link:` / `file:` 本地安装 | 不要自更新 | 新宿主返回 `backend: 'none'`、`reason: 'local-install'`；旧宿主需调用方自己挡，兜底在写入时会拒绝软链包根 |
| 官方自带 bundle | 交给 DSH 自己升级 | `backend: 'none'`、`reason: 'official-bundle'` |
| 旧 DSH，没有 `pluginManager.listBundles` | 调用方确认这是 profile 里的实体安装目录 | `backend: 'self'`；只对这种目录用兜底 |
| 新版本改了 `dependencies` / `optionalDependencies` / `peerDependencies` | 走宿主更新，或让用户重装 | 兜底在写入前以 `dependencies-changed` 拒绝 |
| 新版本根本启动不了 | 走宿主更新，或在插件外重装/回退 | 兜底的日志恢复要靠插件下一次成功加载才运行，救不了加载不了的插件 |
| 私有 registry / scope 包 / 自定义请求头 | 给兜底传 `registry`、`headers`；宿主路径按宿主自己的 registry 计划 | 兜底支持；凭据不写日志 |

## 宿主更新路径（优先）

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

### 定时自动更新一轮（registry 安装）

DSH 原生更新页和 `listVersions` / `updateBundle` 都是**被用户或代码触发的**，它们不会在后台自己轮询。如果你的插件本来就有可开关的自动更新定时器，每次触发时调用 `autoUpdateThroughDshHost`，仍然由宿主检查兼容性、卸载重装和失败恢复：

```js
import { randomUUID } from 'node:crypto'
import { autoUpdateThroughDshHost } from './update-kit.js'

// 放在你自己的周期任务里；只在「自动更新」开着且本次启动后用户没进过更新页时运行
const cycle = await autoUpdateThroughDshHost(ctx, 'my-plugin', {
  runningVersion,          // 当前内存里的版本；磁盘已是新版本等待重启时跳过
  autoInstall: true,       // false = 只检查，不调用 updateBundle
  requestId: randomUUID(),
})
if (cycle.handled && cycle.installed) {
  // 宿主结果：cycle.result.application 为 applied 或 restart-required，写入日志
} else if (!cycle.handled) {
  // 不是宿主托管的 registry 包：只有符合你自己的规则时才走兜底
}
```

它会向宿主询问更新且兼容的版本，只有 `autoInstall` 不为 false 时才调用 `updateBundle`，并原样返回宿主结果。宿主开启 HMR 时可能立即应用并重载插件；未开启时返回 `restartRequired`，新版本在下次重启后生效。Git 副本返回 `handled: true, available: false, reason: 'git-version-listing-unsupported'`：DSH 的 Git 更新需要插件索引固定到某个 commit 的 spec，没法这样列版本。自动安装是产品选择：只有用户明确选择自动更新时才传 `autoInstall: true`，并保留手动入口（DSH 插件页或你自己的按钮）。

`listDshVersions` 向宿主查比已装版本更新的版本，默认过滤预发布、deprecated、不兼容、不声明 bundle 的版本和非法 semver；可以用 `allowPrerelease`、`allowDeprecated`、`allowIncompatible` 放开。

`installDshUpdate` 只是 `pluginManager.updateBundle(name, version, options)` 的薄封装，把 `application`、`restartRequired`、`restore`、错误映射出来。它不绕过用户确认。只有宿主报告 `applied`、`restart-required` 或 `overridden` 才返回 `ok: true`；`cancelled`、`failed` 都是 `ok: false`。参考接入已实测：registry 安装的一条 1.45.0 自动更新到 1.45.1，DSH 报告 `application: 'applied'`。

宿主辅助函数先读 `ctx.get('pluginManager')`，不会触发 Cordis 的未声明属性读取错误。

## 兜底路径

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

只有 `resolveDshUpdateRoute` 返回 `backend: 'self'` 时才用兜底；旧宿主则先自己做实体 profile 安装判定。`run()` 不带 mode 是安装，只给延迟自动流程用；`run({ mode: 'check' })` 绝不下载或写文件。

### 兜底写入前校验什么

- registry 应答必须有合法的 SemVer `version` 和 sha512 `dist.integrity`；默认跳过预发布。
- 下载有字节上限，gzip 解压有大小上限；tar 头、路径、文件数都有检查；软链、硬链、设备文件一律拒绝。
- tarball 里的 `package.json` 必须匹配包名和目标版本；当前包声明了 `dsh.bundle`（或 `requireDshBundle: true`）时，目标也必须声明。
- 依赖元数据排序后必须完全一致；改了运行时依赖的版本不会被兜底装上。
- 每个路径都必须落在 `packageDir` 内；中间目录是软链就拒绝。替换前先完整备份，单文件写入用临时文件 + rename；批量写入失败会回滚。
- 跨进程锁防止两个更新器同时写同一个包；同一实例并发检查/安装也会去重。
- 写盘被进程崩溃打断时，下一次 `loadState()` 会按日志回滚；已经完成并记入状态的更新不会被误回滚，备份保留。

### 状态与错误

`getState()` 返回 `autoUpdate`、`pendingVersion`、`holdVersion`、`updatedAt`、`lastError`、`lastCheckAt`、`runningVersion`、`diskVersion`、`updated`、`lastErrorKind`。`runningVersion` 是内存里的代码版本，`diskVersion` 每次都从磁盘 `package.json` 读；更新后两者不同，界面据此提示重启。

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

工具包不接管宿主定时器：长期运行需要每次检查结束后重排下一次，并给定时器 `unref()`。参考接法在检查失败后 15 分钟重试，用户打开设置页后停止自动安装；后备实现见 dsh-bottom-info-bar 的 `src/host.js`。

## 能完美适配所有插件吗？

不能。它把两条真实路径分开，不假装它们等价：

- **宿主更新**是覆盖面更广的路：registry 包和固定 commit 的 Git 包，依赖与兼容策略由 DSH 管。
- **兜底更新**故意更窄：只适合实体安装、依赖元数据不变、发布在 npm 兼容 registry 上的自包含 DSH 插件。它不能更新软链开发目录、不能改依赖树、不能跑安装脚本、不能救永远加载不了的插件，也不能在没有 `compatibility` 回调时保证运行时兼容。

如果插件有原生模块、构建步骤、自带 `node_modules`，或用了 npm `latest` 之外的发布渠道，请走宿主更新或完整的包管理器流程，不要用兜底。

## 测试

```sh
npm test
npm run check
```

测试只用 Node 内置模块和临时目录，覆盖 SemVer 优先级、tar 安全与限制、载荷校验、依赖变更拒绝、完整安装/回滚、中断恢复、文件锁、scope 包 URL、DSH 路由/版本/安装适配。

## 许可证

MITNC-1.0（MIT 条款 + 禁止 Claude 相关方使用），沿用 dsh-bottom-info-bar 的许可证。见 [LICENSE](LICENSE)。这是源码公开，不是 OSI 认可的开源许可证。
