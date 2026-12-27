# dsh-tool-defer 设计

> 渐进式工具披露：每轮只把常驻工具的完整参数发给模型，其余工具以一份清单出现在系统提示里，用时再取。

## 1. 意图

DeepSeek Harness（下称 DSH）每轮会把**所有可见工具的完整定义**（name + description + parameters）发给模型。接入 MCP 之后，几十上百个工具的全部 schema 会让每次请求的工具块迅速膨胀。

目标是**开局只给少量常驻工具 + 一份全部工具的清单**，完整参数用时再取：模型每一轮看到的 schema 从「一百多个」降到「十几个 + 一份目录」。

## 2. 非目标

- 不改工具注册表，不删工具，不改工具本身的行为。
- 不按来源折叠（MCP 一律折叠那种）——统一按常驻名单切。
- 不做 PTC / `run_code` 模式的改造；PTC 预设继续用它自己的执行器。
- 不依赖模型侧的增量工具更新机制（`deferLoading` 等），目标是任何模型都能用。

## 3. 用户可见行为

模型开局看到：

1. 系统提示里的一段 manifest：

```
[tool-defer v1] 12 resident · 64 deferred. Calling a deferred tool by its own name is rejected. Call tool_describe(name) for parameters, then tool_call(name, args).
- mcp__github__issue_read(owner, repo, issue_number) — 读 issue 与评论
- mcp__github__issue_write(owner, repo, title, body?) — 创建或更新 issue
- mcp__playwright__browser_click — 点击页面元素
...
```

2. 两个桥接工具：

| 工具 | 参数 | 作用 |
|---|---|---|
| `tool_describe` | `names: string[]`（1–10 个） | 返回这些工具的完整 schema（与 DSH 发给模型的格式一致） |
| `tool_call` | `name: string`, `arguments: object \| JSON string` | 真正调用该工具，走 DSH 原生工具流水线（审批、guard、执行后钩子照常命中） |

典型回合：

```
模型 → tool_describe(["mcp__github__issue_write"])
     ← 完整 schema
模型 → tool_call("mcp__github__issue_write", {owner:"x", repo:"y", ...})
     ← 该工具的真实结果
```

常驻工具照常直接调用，行为与未装插件时一致。

## 4. 架构

插件在 **tool executor 层**替代 DSH 的 native 执行器（一个作用域只能有一个执行器，PTC 也是这么做的）。选这一层是因为 `ToolExecutor.describe()` 决定「模型这一轮看到哪些 schema」，而执行侧的 `execute()` 能拿到整批调用，桥接可以复用官方 `ToolExecutionPipeline`。

三个部件：

```
DeferExecutor implements ToolExecutor
├─ describe(tools)  → { schemas: [常驻工具..., tool_describe, tool_call], knownNames: 全部可见名 }
├─ execute(input)   → executeToolBatch(input, pipeline, maxParallel)   （与 native 相同）
└─ manifest(tools)  → 系统提示里的一段 [tool-defer v1] 清单
ToolDescribe / ToolCall → 注册在 ctx.tools 里的普通工具，execute 里做嵌套 dispatch
```

### 4.1 describe

- `schemas`：**常驻工具的 schema + 两个桥接工具**。被折叠的工具只出现在 manifest 里，不出现在 schemas 里。
- `knownNames`：当前**全部**可见工具名——它们是合法能力，系统提示引用它们时不应被判未知。
- 每轮现算，不缓存：MCP 重连、`ops_*` 这类动态发布的工具会改变 `tools`。

### 4.2 execute 与拒绝策略

`execute()` 直接 `executeToolBatch(input, pipeline, maxParallel)`，与 native 执行器一致。差异集中在传给 pipeline 的 `ToolExecutionSource.reject(name, nested)`：

```js
reject(name, nested) {
  if (orphanPolicy === 'lenient') return undefined          // ① 宽松模式：整层关掉
  if (nested) return undefined                              // ② 桥接内部的转接（parent: exec.token）
  if (BRIDGES.has(name)) return undefined                   // ③ 桥接工具自己
  if (matchesResident(name, patterns)) return undefined      // ④ 常驻工具
  return new ToolNotFoundError(name, ADVICE)                // ⑤ 其余：拒绝并指路
}
```

- `reject` 只有两个入参（工具名、是否嵌套），没有 agent / toolSet；它会被调度与 prepare 各调一次，所以必须是**纯函数**。
- 拒绝发生在 `createExecution()` 开头（pipeline 的 `prepare()` 第一步）：不弹审批、不进 guard、不执行、无副作用，只回一条 `isError` 的工具结果。
- 错误类型用 `ToolNotFoundError`，文案带该工具的参数签名，并写清两条分支：先 `tool_describe(["<name>"])` 取参数再 `tool_call(...)`；已经取过就直接 `tool_call`。
- `tool_call` 内层参数校验失败时，错误原文后追加一句 `Call tool_describe(["<name>"]) for the exact parameter schema.`

### 4.2.1 不记录「describe 过哪些工具」

执行器**不保存任何跨调用的状态**：`reject` 的签名里没有 agent，硬要记录只能靠调用顺序的隐式契约；而拒绝文案本身就同时覆盖「没取过」和「取过但直接调了」两种情况。describe 过什么只存在于模型自己的对话历史里。

### 4.3 manifest

manifest 是注册到 `systemPrompt` 的一个 section（`name: 'tools:deferred'`，`order` 紧挨 `TOOLS_SDK` 之前，`interpolate: false`），`text` 拿到的是装配上下文，所以清单在这里现算——`when` 条件会让工具集在过程中变化。

渲染规则：

- 首行固定标记 `[tool-defer v1] N resident · M deferred. …`，掉了就知道插件没生效。
- 被折叠的每个工具一行：`- <name>(必填, 可选?) — <一句用途>`。签名只列顶层 `properties` 的参数名（必填在前、可选带 `?`，最多 8 个、超出补 `…`）；没有参数就不带括号。
- 用**真名**，不压缩（不把 `mcp__github__issue_write` 显示成 `github_issue_write`）；`tool_describe` 只认真名。
- 没有 description 的工具只输出 `- <name>`，不留破折号。
- 按名字的 code unit 排序，保证同样输入逐字节相同（保护缓存前缀）。
- **桥接工具不进清单**（它们始终以 schema 发给模型，不是折叠工具）。

两个可选的清单格式配置（`manifest` 字段，见 §4.5）：

| 字段 | 默认 | 作用 |
|---|---|---|
| `manifest.signatures` | `true` | 清单行是否带参数签名；关掉后只留名字与用途 |
| `manifest.summaryChars` | `0` | 描述首句的截断长度；0 = 不截断，超出以 `…` 结尾 |

### 4.4 常驻名单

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

- 匹配语义：精确名或 `*` 通配（锚定整串，大小写敏感）；未匹配到任何工具的名字只忽略，不报错（换机器/换插件时名单会有冗余项）。
- `resident` 是 `volatile` 字段：面板改名单不重启插件，执行器每一轮现读最新值。
- 其余字段（`orphanPolicy`、`manifest.*`）不是 volatile：改动让 DSH 重新 `apply` 插件，在下一个模型步骤生效。
- 默认名单在 `src/config.js` 的 `DEFAULT_RESIDENT`。

### 4.5 桥接工具的嵌套调用

桥接工具的 `execute(args, exec)` 里构造一次 `ToolExecutionInput`：

```ts
{
  callId, rootCallId: exec.rootCallId,
  name, arguments,
  agent: exec.agent,
  toolSet: exec.toolSet,
  parent: exec.token,       // 标记为 transport 子调用
  signal: exec.signal,
}
```

然后 `pipeline.prepare(input)` → `dispatch` → `complete`，把结果渲染成桥接工具自己的输出；`result.additionalContexts` 和 `concludesTurn` 通过 `exec.deferContext()` / `exec.concludeTurn()` 向上传递。

`ToolExecutionInput.arguments` 必须是**已解析的对象**（不是 JSON 文本）：pipeline 不会 parse；`defineTool` 的 `execute` 会拿这份值跑参数校验。`tool_call` 的 `arguments` 声明成作者侧 `json` 节点（不做类型校验），在桥接里归一化：

- 对象 → 原样用
- 字符串 → `JSON.parse`，空串当 `{}`
- 解析失败或结果不是对象 → 带工具名的明确错误

### 4.6 会话记录：写 PTC dispatch 事件

桥接代调时向会话追加 `tool/ptc-dispatch-start` 与 `tool/ptc-dispatch`（与 `dsh-tool-executor-ptc` 的代调路径同形）：

```js
session.append('tool/ptc-dispatch-start', { rootCallId, parentCallId, subCallId, name, arguments })
session.append('tool/ptc-dispatch',       { …同上, isError, content, error?, meta? })
```

- 不能自己写原生 `tool/call` / `tool/result`：恢复校验器要求这类事件的 callId 必须被同一 step 的 assistant 消息 advertise 过，桥接拼出来的 `${父callId}:defer:1` 不满足，整份日志会在恢复时被判损坏。
- `tool/ptc-dispatch` 的 `rootCallId`/`parentCallId`/`name`/`arguments` 必须与 start 完全相等，所以收尾事件直接展开 start 的载荷再加结果字段。
- 聊天界面会把代调渲染成嵌套子行，轨迹里不会出现「真工具凭空多出一次平级调用」的假象。

### 4.7 面板（左侧全局面板 + 会话页签）

浏览器端是 `src/client.js`（手写 `__ModuleLoader__` bundle，随包 `exports["./client"]` 发布），Host 端是 `src/panel.js` 的 typert 远程服务 `toolDefer`。

**注册的入口**

- 左侧「全局面板」：`sidebar.panellist` 条目 + `main` 槽同 key 整页（id/key 都是 `dsh-tool-defer`），打开「工具折叠」全局配置页。
- 会话上方的标签页：`conversation.view` list slot，id=`dsh-tool-defer`、order 20、label「工具折叠」，slot 是 session 作用域，props 自带 `sessionId`。

**远程方法**（typert，direct invocation）：`snapshot(agentId)` / `setResident(agentId, patterns)` 需要会话（agentId = sessionId，经 gateway 的 agent lookup 解析成 Agent）；`config()` / `setPatterns(patterns)` / `catalog()` / `setOrphanPolicy(value)` / `setManifestOptions(options)` 是全局的、不依赖会话。写配置都走 `configEditor.edit`。

**左侧全局配置页**

- 全局常驻名单（chips）：每条模式可单独移除；「恢复默认」写回 `DEFAULT_RESIDENT`。
- 全局工具目录（直接可勾选）：`catalog()` 把全局视角（`definitions()`）与每个活跃 Agent 的准入工具（`ctx.agents.list()` → resolve）并集、同名合并；标常驻/桥接/折叠、来源、schema 字符数、在几个会话可见；每行 checkbox 直接增/删精确工具名。按来源分组，**分组默认折叠**；组头带「整组常驻」开关：`mcp:<server>` → `mcp__<server>__*`，`dsh-ops` → `ops_*`。筛选时强制展开。
- 其他设置：`orphanPolicy` 分段开关（拒绝并指路 / 放行）、`manifest.signatures` 开关、`manifest.summaryChars` 数字输入 + 保存。三项都是非 volatile 配置，改动后 Loader 重新 apply 插件行；前端先乐观更新（CSS 过渡），写成功后重拉 `config` + `catalog`，失败回滚并显示错误。
- 顶部有「文档 ↗」链接，用 `dsh-resource://file/absolute/…` 在右侧文件查看器里打开包内的 README。

**会话页签**

- 顶部 tiles：可见 / 常驻 / 桥接 / 折叠 / 本会话调用（含失败数）；字符账：工具面 = 常驻 schema + 桥接 schema + 清单，与「全部常驻」基线比较，带堆叠条与图例（约 4 字符/token 粗估）。
- 每行：工具名 + 状态（常驻 / 常驻·由 `ops_*` 命中 / 桥接 / 折叠）+ 调用次数（来自会话事件：`tool/call` + `tool/result` 的 `isError` 计直呼，`tool/ptc-dispatch` 计桥接代调）、用途、签名、schema 字符数、折叠可省字符数、来源。
- 支持搜索、来源筛选、按折叠收益/调用次数排序、按来源分组（**默认折叠**，筛选时强制展开）、只看调用过的；来源/排序用自建 `Dropdown` 组件。
- 工具集按会话的 **step 准入**计算：`ctx.tools.resolve({ agent, modelSelection, signal })` 求值 `when` 条件后取 `toolSet.view(agent)`，用完 `dispose()`；`definitions(agent)` 与准入集的差集列为「本步不可用」。
- 切换预览：悬停/聚焦时用候选名单重算 manifest 与工具面字符数；manifest 实时预览；底部列出本步不可用的工具。

### 4.8 关于「已 describe 过」与是否转常驻

- `tool_describe` 只把 schema 交给模型这一次，工具列表整场不变——请求前缀稳定。
- 面板不提供「describe 后自动常驻」：它会让工具列表在会话中途变化，破坏缓存前缀。
- 「已 describe 过」不构成任何状态。

## 5. 安装与回滚

插件包自带 `cordis.patch.yml`：

```yaml
- id: tool-executor-native
  disabled: true          # 让出唯一执行器位置
- insert:
    - id: tool-defer
      name: 'dsh-tool-defer'
```

（patch 不能改已有行的 `name`，所以替换执行器只能「禁用 native + 插入自己」。）

安装：把 `dsh-tool-defer` 加入 profile 的依赖与 `dsh.profile.bundles`（发布到 registry 后可用 `dsh plugin --profile <name> add dsh-tool-defer`；本地开发可以直接把包放进 `<profile>/node_modules/dsh-tool-defer/` 并记好两处账），重启 DSH。

- **代码变更必须重启进程**：DSH 插件是服务端 ESM 模块，`import` 一次就进缓存；刷新页面/重开窗口不会加载新代码。配置（`cordis.patch.yml` 的 `resident` 等 volatile 字段）可以热生效。
- 启动期防御：`apply()` 在没有执行器缝或执行器被抢占时只打 warning 并静默退出（DSH 启动全有或全无，抛错会拖垮应用）；这两种情况都不会注册半成品。
- 版本门禁靠 `peerDependencies`（0.2.2-rc.x / 0.3.0-rc.x，见 package.json）；不满足时 DSH 会跳过该 bundle，装完先确认系统提示里有没有 `[tool-defer v1]`。

回滚：从 profile 的 `bundles` 移除 `dsh-tool-defer`（并删掉 `node_modules/dsh-tool-defer`），native 行恢复 `disabled: false`，结束进程重启。插件没有自己的持久化状态；用户 patch 里若有 `tool-defer` 行一并删掉即可。

## 6. 兼容性与限制

| 风险 / 场景 | 处理 |
|---|---|
| dsh-ops 的动态发布 | 它的工具对我们就是普通工具：进名单就常驻、不进就折叠；动态发布的工具会出现在下一轮 manifest 里 |
| dsh-ops 把官方 fs 工具换成 `ops_*` | 默认名单里带 `ops_*`，名单支持通配 |
| PTC 预设（自带执行器） | 执行器作用域不同不冲突；但 `tool_describe` / `tool_call` 是全局工具，PTC 的 SDK 段会把它们当程序绑定暴露 |
| 子代理 | 继承 root 执行器，同样走折叠；manifest 按子代理自己的可见工具重算 |
| MCP 工具名很长 | manifest 用真名不压缩；`tool_describe` 只认真名 |
| 模型不读 manifest，猜参数直接调 `tool_call` | 内层参数校验失败时错误里追加 `tool_describe` 指路 |
| 桥接是否绕过审批 | 不绕：嵌套 dispatch 走同一条 `ToolExecutionPipeline`，审批门、guard、executor 后钩子全部命中 |
| 改名单后没生效 | 改动只影响下一个模型步骤；当前已发出的请求不受影响 |
| 轨迹面板 | 代调显示成嵌套子行（PTC 事件）；真工具没有独立的 `tool/call` / `tool/result` 事件 |

## 7. 测试

`npm test`（vitest，108 条）覆盖：

1. `describe`：只发常驻 + 两个桥接工具；`knownNames` 含全部可见工具。
2. manifest：折叠列表、排序稳定、首行计数、取首句、无描述只列名、参数签名、`manifest.signatures` / `manifest.summaryChars` 选项。
3. 常驻匹配：精确名、`*` 通配、命中模式。
4. 拒绝：被折叠的根调用 → 拒绝且文案含 `tool_describe`；`lenient` 放行；桥接工具自身不被拒绝。
5. `tool_describe`：返回 schema、未知名字与超过 10 个的报错。
6. `tool_call`：嵌套执行成功、审批先于执行、错误透传、`concludesTurn` / `additionalContexts` 传递、`arguments` 字符串/对象容错；代调写 PTC dispatch 事件。
7. 启动防御：没有 `setExecutor` 或已被占用时静默退出。
8. 配置与设置：schema 默认值、`configEditor.edit` 写入、失败透传。
9. 面板 host 服务：描述符、`collectSnapshot` / `collectCatalog` / `tallyToolUsage`、`resolveAgentTools`、`config` / `setPatterns` / `setOrphanPolicy` / `setManifestOptions`。
10. 客户端 bundle 冒烟（不在 vitest 里）：注册入口与渲染路径。
