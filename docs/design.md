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

插件在 **根工具注册表层**（`ToolRegistry`）替代 DSH 的 native 根注册表（`tool-registry-native`）。DSH 0.4 起 `ctx.tools.setRoot(registry)` 把每个作用域可见的注册项交给选中的根注册表，根注册表决定「模型这一轮看到哪些 schema」；所有模型直调批次由 `ctx.tools.execute()` 运行，工具身份与执行上下文改由 `ToolStep` 与 `ToolExecution.definition` 承载。

三个部件：

```
DeferExecutor implements ToolRegistry（内部用 ToolEntries 存注册项）
├─ register / include → 照单全收（ctx.tools.setRoot 会把 registrations 以 {get,getAll} 源 include 进来）
├─ getAll(scope) → 只返回常驻 + 桥接（模型声明面）
├─ get(name, scope) / lookup(name, scope) → 不过滤，返回作用域内完整注册项（原生契约）
├─ allTools(scope) → 未过滤视图（清单 / describe / tool_call / 面板）
└─ manifest(tools) → 系统提示里的一段 [tool-defer v1] 清单
ToolDescribe / ToolCall → 注册在 ctx.tools 里的普通工具；tool_call 自带一条 ToolExecutionPipeline 做嵌套 dispatch
```

### 4.1 过滤（原 describe）

- `getAll(scope)`：**常驻工具的 schema + 两个桥接工具**，常驻在前、桥接在后，各自按名字排序。被折叠的工具只出现在 manifest 里。`ToolsService` 自己的 systemPrompt tools provider 用它，`ToolStep.capture(ctx.tools, agent)` 也用它，所以模型声明与调用准入天然一致。
- `get(name, scope)`：**不按常驻名单过滤**，与 DSH 原生根注册表同契约，返回作用域内解析到的完整注册项（同一个定义对象）；`lookup()` 只是它的语义别名。其它插件用 `ctx.tools.get(name)` 检查自己注册的工具是否到位或比较定义身份——`billion-context` 的 `toolsAreReady()` 要求它注册的每个工具 `get()` 非 `undefined`，`dsh-mcp-connector` smart-mode / `dsh-agent-plugins-market` 的子代理目录要求 `get(name) === 原定义`。过滤会让这些插件误判「注册失败」并降级（bili 会停发会话身份头、退回匿名会话，上下文压缩失效）；测试用 `test/integration.test.js` 的「依赖 ctx.tools.get 检查自身注册的插件」一条守住。
- `ctx.tools.getAll()` 是模型声明面（常驻 + 桥接），这是折叠的必然代价：运行期用 `getAll()` 枚举全部注册工具的插件看到的是声明面，必要时把工具加入常驻名单。
- 每步现算，不缓存：MCP 重连、`ops_*` 这类动态发布的工具会改变注册源。`resident` 仍是 volatile，改名单后下一个 ToolStep 生效。
- `ToolsService` 的 `knownNames` 由它自己把声明名与全部注册名合并，插件不再返回。

### 4.2 拒绝策略（`tools/pre-execute` 最前层）

DSH 0.4 的 `ToolStep` 只声明并准入根注册表 `getAll` 给出的条目：模型调用一个没被声明的折叠工具时，`ctx.tools.execute()` 的 `source.get` 因 `toolStep.declares(entry)` 为假返回 undefined，但根注册表的 `get()` 按原生契约仍能查到该工具——所以框架内建的 `reject(exec)` 不再触发（它只在 `root.get(name)` 为 undefined 时给出 `ToolNotFoundError`）。插件在入口用 `ctx.on('tools/pre-execute', handler, { prepend: true })` 抢在其它策略之前接住：`exec.parent === undefined && exec.definition === undefined && !executor.offered(exec.name) && executor.lookup(exec.name, exec.agent) !== undefined` 时返回 `{ kind: 'deny', info: { code: 'UNKNOWN_TOOL' }, reason: 'unknown tool "<name>": it is folded by tool-defer and not declared for this step. Call tool_describe(["<name>"]) for its schema, then tool_call("<name>", {...}).' }`；只回一条 isError 结果，不进其它 policy / 审批 / guard。

- `tool_call` 的嵌套调用带 `parent` 且 `definition` 已解析，不经过这条拒绝，照常走完整 pipeline 与其它策略（集成测试断言其它策略只看到 `tool_call` 与内层工具名）。
- `orphanPolicy: lenient` 的“放行直调”在 0.4 做不到（未声明 = `ToolStep.declares` 不通过）：字段保留兼容，按 strict 处理并在启动时警告一次。
- `tool_call` 内层参数校验失败时，错误原文后仍追加一句 `Call tool_describe(["<name>"]) for the exact parameter schema.`

### 4.2.1 不记录「describe 过哪些工具」

注册表**不保存任何跨调用的状态**；拒绝由 `ToolStep` 的声明判定（`getAll` + `toolStep.declares`），`get()` 只负责按原生契约查注册项。describe 过什么只存在于模型自己的对话历史里。

### 4.3 manifest

manifest 是注册到 `systemPrompt` 的一个 section（`name: 'tools:deferred'`，`order` 紧挨 `TOOLS_SDK` 之前，`interpolate: false`），`text` 拿到的是装配上下文（`{ scope }`），清单用 `executor.allTools(scope)` 现算——不同会话/预设可见的工具集不同。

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
- 其余字段（`orphanPolicy`、`manifest.*`）不是 volatile：改动让 DSH 重新 `apply` 插件，在下一个模型步骤生效；其中 `orphanPolicy` 在 0.4 只是兼容字段（固定 strict）。
- 默认名单在 `src/config.js` 的 `DEFAULT_RESIDENT`。

### 4.5 桥接工具的嵌套调用

桥接工具的 `execute(args, exec)` 里构造一次 `ToolExecutionInput`：

```ts
{
  callId, rootCallId: exec.rootCallId,
  name, arguments,
  schema,                    // projectToolSchema(definition, false)
  agent: exec.agent,
  toolStep: exec.toolStep,   // 0.4：模型步上下文（取代旧 toolSet）
  parent: { token: exec.token, host: exec.host }, // 挂在父执行下
  signal: exec.signal,
}
```

这条 `ToolExecutionPipeline` 由 `createCallTool` 自建，source 是 `get: (name, scope) => executor.lookup(name, scope)`（未过滤注册集合，所以折叠工具能被执行；与 PTC 绑定调用同构）。然后 `pipeline.prepare(input)` → `dispatch` → `complete`，把结果渲染成桥接工具自己的输出；`result.additionalContexts` 和 `concludesTurn` 通过 `exec.deferContext()` / `exec.concludeTurn()` 向上传递。

`ToolExecutionInput.arguments` 必须是**已解析的对象**（不是 JSON 文本）：pipeline 不会 parse；`defineTool` 的 `execute` 会拿这份值跑参数校验。`tool_call` 的 `arguments` 声明成作者侧 `json` 节点（不做类型校验），在桥接里归一化：

- 对象 → 原样用
- 字符串 → `JSON.parse`，空串当 `{}`
- 解析失败或结果不是对象 → 带工具名的明确错误

### 4.6 会话记录：写 PTC dispatch 事件

桥接代调时向会话追加 `tool/ptc-dispatch-start` 与 `tool/ptc-dispatch`（与 0.4 `dsh-tool-registry-ptc` 的代调路径同形）：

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
- 全局工具目录（直接可勾选）：`catalog()` 把全局视角（`executor.allTools()`）与每个活跃 Agent 的可见工具（`ctx.agents.list()` → `executor.allTools(agent)`）并集、同名合并；标常驻/桥接/折叠、来源、schema 字符数、在几个会话可见；每行 checkbox 直接增/删精确工具名。按来源分组，**分组默认折叠**；组头带「整组常驻」开关：`mcp:<server>` → `mcp__<server>__*`，`dsh-ops` → `ops_*`。筛选时强制展开。
- 其他设置：`orphanPolicy` 只显示固定说明「始终拒绝」（0.4 不再提供放行开关）、`manifest.signatures` 开关、`manifest.summaryChars` 数字输入 + 保存。后两项是非 volatile 配置，改动后 Loader 重新 apply 插件行；前端先乐观更新（CSS 过渡），写成功后重拉 `config` + `catalog`，失败回滚并显示错误。
- 顶部有「文档 ↗」链接，用 `dsh-resource://file/absolute/…` 在右侧文件查看器里打开包内的 README。

**会话页签**

- 顶部 tiles：可见 / 常驻 / 桥接 / 折叠 / 本会话调用（含失败数）；字符账：工具面 = 常驻 schema + 桥接 schema + 清单，与「全部常驻」基线比较，带堆叠条与图例（约 4 字符/token 粗估）。
- 每行：工具名 + 状态（常驻 / 常驻·由 `ops_*` 命中 / 桥接 / 折叠）+ 调用次数（来自会话事件：`tool/call` + `tool/result` 的 `isError` 计直呼，`tool/ptc-dispatch` 计桥接代调）、用途、签名、schema 字符数、折叠可省字符数、来源。
- 支持搜索、来源筛选、按折叠收益/调用次数排序、按来源分组（**默认折叠**，筛选时强制展开）、只看调用过的；来源/排序用自建 `Dropdown` 组件。
- 工具集按会话作用域从根注册表取：`executor.allTools(agent)`（经 `ToolEntries.resolveAll(agent)` → `ctx.tools` 的 registrations 源按 scope 解析，含 per-agent 注册的工具）；0.4 已没有 `resolve()` / `when` 条件求值，也没有「本步不可用」差集。
- 切换预览：悬停/聚焦时用候选名单重算 manifest 与工具面字符数；manifest 实时预览。

### 4.8 关于「已 describe 过」与是否转常驻

- `tool_describe` 只把 schema 交给模型这一次，工具列表整场不变——请求前缀稳定。
- 面板不提供「describe 后自动常驻」：它会让工具列表在会话中途变化，破坏缓存前缀。
- 「已 describe 过」不构成任何状态。

## 5. 安装与回滚

插件包自带 `cordis.patch.yml`：

```yaml
- id: tool-registry-native
  disabled: true          # 让出唯一根注册表位置
- insert:
    - id: tool-defer
      name: 'dsh-tool-defer'
```

（patch 不能改已有行的 `name`，所以替换根注册表只能「禁用 native + 插入自己」。）

安装：把 `dsh-tool-defer` 加入 profile 的依赖与 `dsh.profile.bundles`（发布到 registry 后可用 `dsh plugin --profile <name> add dsh-tool-defer`；本地开发可以直接把包放进 `<profile>/node_modules/dsh-tool-defer/` 并记好两处账），重启 DSH。

- **代码变更必须重启进程**：DSH 插件是服务端 ESM 模块，`import` 一次就进缓存；刷新页面/重开窗口不会加载新代码。配置（`cordis.patch.yml` 的 `resident` 等 volatile 字段）可以热生效。
- 启动期防御：`apply()` 在没有 `setRoot` 接缝或被别的根注册表抢占时只打 warning 并静默退出（DSH 启动全有或全无，抛错会拖垮应用）；这两种情况都不会注册半成品。
- 版本门禁靠 `peerDependencies`（0.4.0-rc.x，见 package.json；0.1.0 才是旧的 0.2.2-rc.x 线）；不满足时 DSH 会跳过该 bundle，装完先确认系统提示里有没有 `[tool-defer v1]`。

回滚：从 profile 的 `bundles` 移除 `dsh-tool-defer`（并删掉 `node_modules/dsh-tool-defer`），native 行恢复 `disabled: false`，结束进程重启。插件没有自己的持久化状态；用户 patch 里若有 `tool-defer` 行一并删掉即可。

## 6. 兼容性与限制

| 风险 / 场景 | 处理 |
|---|---|
| dsh-ops 的动态发布 | 它的工具对我们就是普通工具：进名单就常驻、不进就折叠；动态发布的工具会出现在下一轮 manifest 里 |
| dsh-ops 把官方 fs 工具换成 `ops_*` | 默认名单里带 `ops_*`，名单支持通配 |
| PTC 预设（自带 PTC 根注册表） | 根注册表按作用域就近选择，PTC 作用域走 PTC 根、不折叠；`tool_describe` / `tool_call` 经 `ctx.tools.register` 全局注册，会作为程序绑定出现在它的 SDK 里 |
| 子代理 | 继承最近的根注册表，同样走折叠；manifest 按子代理自己的作用域重算 |
| MCP 工具名很长 | manifest 用真名不压缩；`tool_describe` 只认真名 |
| 模型不读 manifest，猜参数直接调 `tool_call` | 内层参数校验失败时错误里追加 `tool_describe` 指路 |
| 桥接是否绕过审批 | 不绕：嵌套 dispatch 走同一条 `ToolExecutionPipeline`，审批门、guard、executor 后钩子全部命中 |
| 改名单后没生效 | 改动只影响下一个模型步骤；当前已发出的请求不受影响 |
| 轨迹面板 | 代调显示成嵌套子行（PTC 事件）；真工具没有独立的 `tool/call` / `tool/result` 事件 |

## 7. 测试

`npm test`（vitest，113 条）覆盖：

1. 根注册表（executor.test）：`getAll` 只列常驻 + 桥接并排序；`get`/`lookup`/`allTools` 不过滤、返回原定义对象；`offered()`；`register`/`include` 与 disposer。
2. manifest：折叠列表、排序稳定、首行计数、取首句、无描述只列名、参数签名、`manifest.signatures` / `manifest.summaryChars` 选项。
3. 常驻匹配：精确名、`*` 通配、命中模式。
4. 真实 ToolsService 集成（integration.test，11 条）：Cordis Context + `@deepseek-ai/dsh-tools@0.4.0-rc.1` 的 `ToolsService`——根注册表被采纳、`ToolStep.capture` 只声明常驻 + 桥接、`ctx.tools.get()` 对折叠工具及运行期动态注册的工具仍返回原定义且身份不变（billion-context `toolsAreReady()` / mcp-connector 模式）、未声明直调被拒（`UNKNOWN_TOOL` 且先于其它 `tools/pre-execute` 策略，嵌套调用不受影响）、`tool_call` 穿过完整 pipeline 真执行折叠工具、`tools/pre-execute` 策略生效、内层参数校验提示、volatile 名单下一步生效。
5. `tool_describe`（bridge.test）：返回 schema、未知名字与超过 10 个的报错。
6. `tool_call`（call.test，注入假 pipeline）：嵌套执行成功、错误透传、`concludesTurn` / `additionalContexts` 传递、`arguments` 字符串/对象容错；代调写 PTC dispatch 事件。
7. 启动防御：没有 `setRoot` 或被占用时静默退出；`lenient` 警告一次。
8. 配置与设置：schema 默认值、`configEditor.edit` 写入、失败透传。
9. 面板 host 服务：描述符、`collectSnapshot` / `collectCatalog` / `tallyToolUsage`、`config` / `setPatterns` / `setOrphanPolicy` / `setManifestOptions`。
10. 客户端 bundle 冒烟（不在 vitest 里）：注册入口与渲染路径。
