# dsh-tool-defer

**渐进式工具披露（Progressive tool disclosure）for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**

DSH 每轮都会把所有可见工具的完整 schema 发给模型。接入 MCP、安装更多插件以后，这份工具清单很容易膨胀到十几万字符。dsh-tool-defer 只把**常驻工具**的完整 schema 发给模型，其余工具折叠成系统提示里的一行式清单；需要时由模型先 `tool_describe` 取参数、再 `tool_call` 调用。

> DSH sends every visible tool schema on every request. This plugin keeps only the resident tools in the
> tool list and turns the rest into a one-line-per-tool manifest, so a deferred tool costs a name until
> you actually need it.

- **常驻名单**：按工具名或 `*` 通配决定哪些工具直接可用；`resident` 是 volatile 字段，改完下一轮就生效（不用重启）。
- **桥接调用**：`tool_call` 走完整的 `ToolExecutionPipeline`——审批、guard、`tools/post-execute`、会话日志都不会绕过。
- **两个面板**：左侧「工具折叠」全局面板（配置与全局目录）+ 会话上方的「工具折叠」页签（本会话工具状态与调用统计）。
- **清单可调**：参数签名开关、描述截断长度。

设计与实现细节见 [docs/design.md](docs/design.md)。

## 效果（实测）

| | 装之前 | 装之后 |
|---|---|---|
| 每轮发给模型的工具定义 | 163 个 / 147,884 字符 | **14 个 / 16,507 字符** |
| 系统提示里的清单 | — | 145 行、约 12,000 字符 |
| 工具定义体积 | 100% | **11.2%** |

数字来自会话日志的 `request/header.tools`，可用 `tools/preview.mjs` 复算。“装之后”是 2026-12-23 在 desktop profile 上实测（12 个常驻工具，其中 ACP 只留 `compress`，另加 2 个桥接工具）；实际数量取决于你的工具集。

## 工作原理

三件事，都在 `ToolExecutor` 这一层：

1. **`describe()`**：只发常驻工具的 schema，加上两个桥接工具。被折叠的工具只出现在清单里；清单行在名字后附**参数签名**（必填在前、可选带 `?`，最多列 8 个，如 `- web_search(queries, count?) — …`），模型不取 schema 也能拼出参数名正确的 `tool_call`。
2. **`reject()`**：模型直接调用被折叠的工具时拦下（在审批与执行之前），错误里指路“先 `tool_describe`”，并带上该工具的参数签名。
3. **桥接**：`tool_describe(names)` 取参数，`tool_call(name, arguments)` 代调。代调走完整的
   `ToolExecutionPipeline`，审批、guard、`tools/post-execute`、日志全部照常命中；嵌套调用写成
   `tool/ptc-dispatch-start` / `tool/ptc-dispatch`，聊天界面会把它渲染成子行。

模型每轮看到的东西：

```
[tool-defer v1] 11 resident · 145 deferred. Calling a deferred tool by its own name is rejected. Call tool_describe(name) for parameters, then tool_call(name, args).
- create_goal — Create a persisted goal that keeps this session working across automatic continuation rounds
- mcp__github__issue_read(owner, repo, issue_number) — Get information about a specific issue in a GitHub repository.
...
```

## 安装

要求：DSH `>=0.2.2-rc.1 <0.3.0`（见 `peerDependencies`）。插件是一个 npm 包，同时也是 DSH 的 bundle：包里的 `cordis.patch.yml` 会**禁用原生执行器**并**插入自己**（一个作用域只能有一个执行器，所以必须成对）。

```bash
dsh plugin --profile <profile> add dsh-tool-defer
```

DSH 启动时 `dsh-plugin-manager` 的 `reconcile()` 会读这个包的 `dsh.bundle.patch`，自动把 `dsh-tool-defer` 追加到 profile 的 `dsh.profile.bundles`。

### 本地开发 / 手动安装

profile 的 `package.json` 要两处记账，代码放进去，然后**完整退出进程**重开：

```jsonc
{
  "dependencies": { "dsh-tool-defer": "file:/path/to/dsh-tool-defer" },
  "dsh": { "profile": { "bundles": [ /* …, */ "dsh-tool-defer" ] } }
}
```

```bash
cp -r src package.json cordis.patch.yml ~/.dsh/profiles/<profile>/node_modules/dsh-tool-defer/
```

改完代码只需同步并重启：

```bash
cp -r src/. ~/.dsh/profiles/<profile>/node_modules/dsh-tool-defer/src/
```

> DSH 插件是**服务端模块**，进程内 `import` 一次就进缓存。刷新页面、重开窗口都不会加载新代码，
> 必须结束进程（`taskkill /IM "DeepSeek Harness.exe" /F`）再启动。
> 升级/更新包之后同理：装完要完整重启一次。

## 安装后请先检查常驻名单（重要）

装好后的**下一个模型步骤**起，所有**没有被 `resident` 命中的工具都会被折叠**。默认名单（`DEFAULT_RESIDENT`）只覆盖 DSH 的基础工具和 `ops_*`：

```yaml
[bash, pwsh, read, write, edit, glob, grep, 'ops_*']
```

也就是说：

- **你自己安装的插件带来的工具**（自定义前缀的工具名）默认不在常驻名单里，会被立刻折叠；
- MCP 工具（`mcp__<server>__*`）同理，默认折叠；
- 被折叠的工具仍然注册着、仍然有权限，模型可以通过 `tool_describe` → `tool_call` 使用；但如果你希望模型直接看到完整 schema、直接调用，需要把它们加入常驻名单。

检查和开启的办法：

1. 打开左侧「**工具折叠**」全局面板 →「**全局工具目录**」→ 按来源分组展开，看哪些工具处于「折叠」；
2. 逐个勾选要常驻的工具（按精确名），或对某个来源点「**整组常驻**」（`mcp:<server>` → `mcp__<server>__*`，`dsh-ops` → `ops_*`）；
3. 会话上方的「**工具折叠**」页签可以看**某个会话**当前准入的工具、常驻/折叠状态与调用次数；
4. 改动在**下一个模型步骤**生效，当前已发出的请求不受影响。

如果要更细的通配（例如 `myplugin_*`），可以直接在 profile 的 `cordis.patch.yml` 的 `config.resident` 里写模式（见下文「配置」）。

> 折叠只省 token，不改变权限：被折叠的工具仍注册在工具表里，审批、sandbox、guard 照常生效。`orphanPolicy: strict` 只拦截“没走桥接就直接调折叠工具”的调用，并指路先 `tool_describe`。

## 配置

```yaml
- id: tool-defer
  name: dsh-tool-defer
  config:
    resident: [bash, pwsh, read, write, edit, glob, grep, 'ops_*']
    orphanPolicy: strict
    manifest:
      signatures: true
      summaryChars: 0
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `resident` | 见上 | 常驻工具名，支持 `*` 通配（`*` 匹配任意长度字符，其余按字面量；大小写敏感）。`volatile`：改完不重启插件，下一轮生效 |
| `orphanPolicy` | `strict` | `strict`：直接调被折叠工具 → 拒绝并指路 `tool_describe`；`lenient`：放行，交给工具自己校验 |
| `manifest.signatures` | `true` | 清单行是否带 `(参数名, 可选?)` 签名；关掉每行只留名字与用途 |
| `manifest.summaryChars` | `0` | 清单里描述首句的截断长度；0 = 不截断，超出以 `…` 结尾 |

后三项不是 volatile：在面板里改完会经 `configEditor` 写盘并让插件行重新 `apply`（下一轮生效）。

匹配不上的名字只是不生效，不报错——换一台机器、换一套插件时名单里有冗余项是正常的。

**通过面板改常驻名单后**，你的 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里会多出一段用户层覆盖（优先级高于 bundle 层，插件升级不会冲掉它）。改回与默认值完全一致时，`configEditor` 会把这一行删掉。

## 面板

- **左侧「工具折叠」（全局面板）**
  - 全局常驻名单（chips，可单条移除 / 恢复默认）；
  - 全局工具目录：合并全局视角与当前活跃会话可见的工具，标常驻/桥接/折叠、来源、schema 字符数、在几个会话可见；按来源分组（默认折叠），支持逐行勾选、整组常驻、搜索与筛选；
  - 其他设置：`orphanPolicy`（界面显示为「折叠工具被直接调用时」：拒绝并指路 / 放行）、`manifest.signatures` 开关、`manifest.summaryChars` 输入；
  - 「文档 ↗」：在 DSH 右侧文件查看器里打开包内 README。
- **会话上方的「工具折叠」页签**
  - 顶部 tiles：可见 / 常驻 / 桥接 / 折叠 / 本会话调用；字符账（工具面字符、全常驻基线、省下比例）与堆叠条；
  - 逐行：状态 chip、调用次数与失败数（来自会话事件 `tool/call` + `tool/result` 与 `tool/ptc-dispatch`）、schema 字符数、折叠可省字符；
  - 搜索 / 来源筛选 / 按折叠收益或调用次数排序 / 按来源分组（默认折叠）/ 只看调用过的；悬停可预览切换后的清单与工具面变化；
  - 底部：「本步不可用」工具列表（`when` 条件未通过）与 manifest 预览。

## 已知限制

- **轨迹面板**：桥接代调在聊天里显示为嵌套子行（写 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`）；真工具不单独产生 `tool/call` / `tool/result` 事件。
- **PTC 预设**：`run_code` 预设自带执行器，本插件不接管；`tool_describe` / `tool_call` 是全局工具，会作为程序绑定出现在它的 SDK 里。
- **缓存**：工具列表在会话内恒定（常驻 + 2 个桥接），只有清单文本随工具集变化。
- **验证环境**：目前只在 Windows + desktop profile、DSH 0.2.2-rc.x 上实测。
- **全局工具目录**：来自其他会话的部分取自已加载的活跃会话（`ctx.agents.list()`）；没有活跃会话时目录只包含全局视角，预设作用域的工具（如 `ops_*`）会暂时不出现。

## 未完成 / 路线图

- **面板里的实测账本**：把会话日志里的 token 节省、缓存命中率与能力代理指标做进面板（目前只有工具面字符的即时估算）。
- **「本步不可用」的原因**：DSH 的 `when` 激活条件只返回布尔值，暂不能展示拒绝原因。
- **在线文档**：当前「文档 ↗」指向包内 README；独立文档站待补。
- **i18n**：面板目前只有中文文案。
- **跨平台实测**：Windows / desktop profile 之外的环境还没验证。

## 开发

```bash
npm test                 # 108 条单测
node tools/preview.mjs   # 用真实会话日志渲染清单，看体积
```

`tools/preview.mjs` 会解压最近的会话日志（多帧 zstd，需要按帧魔数切开）取真实工具列表。

## 许可

MIT
