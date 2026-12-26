# dsh-tool-defer 设计

日期：2026-11-07
状态：待批准

## 1. 意图

DeepSeek Harness（下称 DSH）每轮把**所有可见工具的完整定义**（name + description + parameters）发给模型。装了 MCP 之后这个账单一家人扛不住：本机当前 MCP 三家就占 76 个工具，其中 GitHub 49 个、Playwright 25 个、Context7 2 个，合计约 7.4 万字符。

目标：**开局只给少量常驻工具 + 一份全部工具的清单**，完整参数用时再取。模型每一轮看到的 schema 从"一百多个"降到"十几个 + 一份目录"。

这一版是为本机（Windows + Desktop profile）做的，同时保证在别处装不炸。

## 2. 非目标

- 不改工具注册表，不删工具，不改工具本身的行为。
- 不做"按来源折叠"（MCP 一律折叠那种）——统一按常驻名单切。
- 不做 PTC / `run_code` 模式下的改造；PTC 预设继续用它自己的执行器。
- 不追求模型无关：目标是让**任意模型**都能用，因此不依赖 `deferLoading`/`tool-addition` 这套需要模型支持增量更新的机制。

## 3. 用户可见行为

模型开局看到：

1. 系统提示里一段 manifest：

```
[tool-defer v1] 12 resident · 64 deferred. Calling a deferred tool by its own name is rejected. Call tool_describe(name) for parameters, then tool_call(name, args).
- mcp_github_issue_read(owner, repo, issue_number) — 读 issue 与评论
- mcp_github_issue_write(owner, repo, title, body?) — 创建或更新 issue
- mcp_playwright_browser_click — 点击页面元素
...
```

2. 两个桥接工具：

| 工具 | 参数 | 作用 |
|---|---|---|
| `tool_describe` | `names: string[]`（1–10 个） | 返回这些工具的完整 schema（与 DSH 发给模型的格式一致） |
| `tool_call` | `name: string`, `arguments: object \| JSON string` | 真正调用该工具，走 DSH 原生工具流水线（审批、guard、post-execute 自动命中；会话记录见 §4.6）。`arguments` 声明成作者侧 `json` 节点（不做类型校验），字符串在这里解析成对象再交给 pipeline——pipeline 的 `arguments` 只收对象，交字符串会让内层校验报 `invalid arguments`（见 §4.6.1） |

典型回合：

```
模型 → tool_describe(["mcp_github_issue_write"])
     ← 完整 schema
模型 → tool_call("mcp_github_issue_write", {owner:"x", repo:"y", ...})
     ← 该工具的真实结果
```

常驻工具（默认名单）照常直接调用，行为与今天完全一致。

## 4. 架构

插件在 **tool executor 层**替换掉 DSH 的 native 执行器（一个作用域只能有一个执行器，PTC 就是这么做的）。选这一层的原因：`ToolExecutor.describe()` 决定"模型这一轮看到哪些 schema"，这正是要控制的东西；执行侧 `execute()` 又能拿到整批调用，桥接可以复用官方 `ToolExecutionPipeline`。

三个部件：

```
DeferExecutor implements ToolExecutor
├─ describe(tools)  → { schemas: [常驻工具..., tool_describe, tool_call], knownNames: 全部可见名 }
├─ execute(input)   → executeToolBatch(input, pipeline, maxParallel)   （与 native 相同）
└─ sections         → [{ name:'tools:defer-manifest', order, text: manifest }]

ToolDefine  → 注册在 ctx.tools 里的普通工具，execute 里做 nested dispatch
ToolCall    → 同上
```

### 4.1 describe

- `schemas`：**常驻工具的 schema + 两个桥接工具**。常驻工具按 `projectToolSchema(definition, false)` 正常投影；被折叠的工具只出现在 manifest 里，不出现在 schemas 里。
- `knownNames`：当前**全部**可见工具名。它们是合法能力，系统提示引用它们时不该被判未知。
- 每轮现算，不缓存——MCP 重连、`ops_*` 动态发布都会改变 `tools`。

### 4.2 execute 与拒绝策略

`execute()` 直接 `executeToolBatch(input, pipeline, maxParallel)`，与 native 执行器完全一致。所有差异集中在传给 pipeline 的 `ToolExecutionSource`：

```ts
// packages/core/tools/src/pipeline.ts:15-24
export interface ToolExecutionSource {
  get?(name, scope?, toolSet?): ToolDefinition | undefined
  /** Reject an otherwise visible invocation before policy; omitted permits it. */
  reject?(name: string, nested: boolean): Error | undefined
}
```

**`reject` 只有两个入参：工具名、是否嵌套调用。没有 agent，也没有 toolSet。** 这个签名决定了整段设计（见 §4.2.1）。

我们的实现是一条四行的判定链：

```js
reject(name, nested) {
  if (orphanPolicy === 'lenient') return undefined          // ① 宽松模式：整层关掉
  if (nested) return undefined                              // ② 桥接内部的转接
  if (BRIDGES.has(name)) return undefined                   // ③ 桥接工具自己
  if (matchesResident(name, patterns)) return undefined      // ④ 常驻工具
  return new ToolNotFoundError(name, ADVICE)                // ⑤ 其余：拒绝
}
```

每一行挡的东西：

| 行 | 挡什么 | 去掉会怎样 |
|---|---|---|
| ① | 配置为宽松时不做任何拦截 | 配置项失效 |
| ② | `tool_call` 转接时的 `parent: exec.token` | 桥接完全不能用（连它自己都被拒） |
| ③ | `tool_describe` / `tool_call` 自身 | **第一个被拒的是桥接工具自己**，插件直接失效 |
| ④ | 常驻名单命中的工具 | 正常直接调用被拦 |
| ⑤ | 被折叠工具的直接调用 | 折叠只剩提示词层，模型猜参数也能跑 |

③ 是实测发现的坑：桥接工具名不在常驻名单里，不显式放行就会被自己的策略拒掉。测试必须覆盖。

**错误类型用 `ToolNotFoundError`**（`contracts.ts:291`），它的第二个参数就是为这个场景准备的：

```ts
/** @param reachableFrom - how the model reaches this tool instead, when the
 *  name IS visible and only the presentation denies calling it directly. */
constructor(toolName: string, reachableFrom?: string)
// message: `unknown tool "${toolName}": ${reachableFrom}`，code 'UNKNOWN_TOOL'
```

模型看到的最终文本（`toolErrorResult` 会加 `Error: ` 前缀）：

```
Error: unknown tool "mcp__github__issue_write": 它的参数定义没有发给模型。先调
tool_describe(["mcp__github__issue_write"]) 取参数，再用 tool_call("mcp__github__issue_write", {...})
调用；已经取过就直接 tool_call。
```

**拒绝发生的位置**（`pipeline.ts:124-127`，`createExecution()` 开头，即 `prepare()` 的第一步）：

```
createExecution        ← reject 在这里；命中即返回 final-result
   ↓
tools/pre-execute      ← 审批门、guard
   ↓
tool body              ← 真正执行
```

所以拒绝是**免费**的：不弹审批、不进 guard、不执行、无副作用，只回一条 `isError` 的工具结果（`toolErrorResult(rejection)`，`pipeline.ts:170-175`）。

两个实现约束：

1. **`reject` 会被调用不止一次**。`executionMode()`（调度分类）和 `prepare()` 各调一次，所以它必须是**纯函数**——不能有副作用、不能依赖调用次数。
2. **未注册的名字永远不会进来**。`createExecution` 先算 `visible = get(...)`，只有 `visible !== undefined` 才调 `reject`；名字不存在时 DSH 自己在 dispatch 阶段报 `ToolNotFoundError`。

拒绝文案现在还会附上该工具的参数签名（从最近一次 `describe(tools)` 记下的当步定义里取，纯展示用途）；`tool_call` 内层参数校验失败时，错误原文后追加一句 `Call tool_describe(["<name>"]) for the exact parameter schema.`。

### 4.2.1 为什么不需要"记录 describe 过哪些工具"

早期设计想在执行器里维护 `WeakMap<Agent, Set<string>>`，据此把错误文案分成"先 describe"和"参数填错"两种。这个状态后来删掉了，原因有两个：

1. **`reject` 拿不到 agent**。签名是 `(name, nested)`，没有 agent，也没有 toolSet。要拿到它只能在 `get()`（有 scope 参数）里记下"上一次是谁"，再指望 `reject()` 紧跟其后读取——两处同步相邻调用确实成立，但这是靠调用顺序维持的隐式契约，任何人以后在中间插一行就会坏。
2. **文案自己就能覆盖两种情况**。最后一句"已经取过就直接 `tool_call`"同时适用于"没取过"和"取过但直接调了"，多花半句话，换掉一个全局状态。

于是：**执行器不保存任何跨调用的会话状态**。describe 过什么，只存在于模型自己的对话历史里。

### 4.3 桥接工具的嵌套调用

照抄 PTC 的写法（`packages/core/tool-executor-ptc/src/ptc.ts`）：桥接工具的 `execute(args, exec)` 里构造一次 `ToolExecutionInput`——

```ts
{
  callId: newCallId(),
  rootCallId: exec.rootCallId,
  name, arguments,
  agent: exec.agent,
  toolSet: exec.toolSet,
  parent: exec.token,       // 标记为 transport 子调用
  signal: exec.signal,
}
```

然后 `pipeline.prepare(input)` → `dispatch` → `complete`，把结果渲染成桥接工具自己的输出；`result.additionalContexts` 和 `concludesTurn` 通过 `exec.deferContext()` / `exec.concludeTurn()` 向上传递。

### 4.4 manifest

走 `ToolExecutor.sections`（官方入口，PTC 用它写 SDK 清单），不注入 `agent/pre-step`：

```ts
sections = [{
  name: 'tools:defer-manifest',
  order: ctx.systemPrompt.getSectionOrder(...),
  interpolate: false,
  text: tools => renderManifest(tools, resident),
}]
```

`setExecutor` 已经保证该 section 只在"选中我们的执行器"的 agent 上渲染，无需自己判断。

manifest 渲染规则：

- 首行固定标记 `[tool-defer v1] N resident · M deferred`——掉了模型自己会发现说不出来，方便排查。
- 被折叠的每个工具一行：`- <name>(必填, 可选?) — <一句用途>`。参数签名只列顶层 `properties` 的参数名（必填在前、可选带 `?`，最多 8 个、超出补 `…`）；没有参数就不带括号。首行同时写明“直接调被折叠工具会被拒”。
- 一句用途取工具 description 的第一句（按 `。 . ! ? \n` 切分后取第一段并 trim），**不截断**。实测代价：124 个折叠工具共 11,190 字符（原 schema 128,356，占 8.7%）；最长一行 245 字符（`subagent`）。
- **用真名，不压缩**（不把 `mcp__github__issue_write` 显示成 `github_issue_write`）。理由：省不到 25% 的字符，却要多一张「显示名 → 真名」映射表并处理撞名；`tool_describe` 因此只需认真名。
- 没有 description 的工具只输出 `- <name>`（有参数时带签名），不留破折号。
- section 的 `order` 取自系统提示的闭集序号表，没有专用槽位，固定用一个值，放在工具类引导之后、PTC SDK 段之前；不新增序号。

### 4.5 常驻名单

配置：

```yaml
- id: tool-defer
  name: dsh-tool-defer
  config:
    resident:
      - bash
      - pwsh
      - read
      - write
      - edit
      - grep
      - glob
      - todo_write
      - ask_user_question
      - job_*
      - present
      - skill
      - working_directory
      - ops_*            # 本机 dsh-ops 把官方 fs 工具换成了 ops_* 实现
```

- 匹配语义：精确名或 `*` 通配，大小写敏感；未匹配到任何工具的名字只警告一次，不报错（换机器/换插件时名单会有冗余项）。
- 名单是安装侧的，不在代码里写死；插件自带一个默认名单（上表），profile 可覆盖。

### 4.6 嵌套调用的记录与外观（已定：写 PTC dispatch 事件）

**为什么不能自己写原生 `tool/call` / `tool/result`**：恢复校验器要求每条 `tool/call` 的 callId 必须**先被同一 step 的 `assistant/message` advertise 过**（`dsh-session-format-v3-to-v4` 的 `tools.get(id) === undefined → throw`：`pending === void 0 ~> "tool/call <id> has no advertised tool lifecycle"`；对应源码 `packages/session/format-v3-to-v4/src/relationships.ts:168` 附近）。桥接拼出来的 `${父callId}:defer:1` 从来不是模型发出来的，也就永远不会被 advertise。v1 第一版正是这么写的，代价在实测里兑现了：整份日志在恢复时判 corrupt，会话打不开（4 组 8 条事件，`seq 3243/3244、3419/3420、3426/3427、3538/3539`）。

**现在写的是 PTC 事件**，与 `dsh-tool-executor-ptc` 的代调路径逐字段一致（`packages/tool-executor-ptc/src/index.ts` 里 `session.append('tool/ptc-dispatch-start', …)` 与 `'tool/ptc-dispatch', …` 两处）：

```js
session.append('tool/ptc-dispatch-start', { rootCallId, parentCallId, subCallId, name, arguments })
session.append('tool/ptc-dispatch',       { …同上, isError, content, error?, meta? })
```

校验器对这两类事件的要求（`dsh-session-format-v3-to-v4` 的 `dispatch()`）：

- 只要求处于开启的 turn（`requireTurn`），**不需要** `turn`/`step` 字段——这也是当初写 `findStep` 回扫的唯一理由，现已连同 3 条用例一起删除
- `subCallId` / `rootCallId` / `parentCallId` 必须是字符串；同一 `subCallId` 不能重复 start
- `parentCallId !== rootCallId` 时，parent 自己必须是一条已知 dispatch 且 root 相同（PTC 里从 `run_code` 里调进来时成立）
- `tool/ptc-dispatch` 的 `rootCallId`/`parentCallId`/`name`/`arguments` 必须与 start 完全相等（所以收尾事件直接展开 start 的载荷再加结果字段）

效果：聊天界面把代调渲染成**嵌套子行**（`subCalls` 只认这两类事件，`packages/client/ui-chat/src/client/conversation-nodes/tool.ts:200,308,367`），轨迹里不再出现"真工具凭空多出一次平级调用"的假象。

代价：借用了 PTC 的词汇，语义上是"一次程序化派发"；DSH 若改这两个事件的字段，我们跟着改。

### 4.6.1 内层参数：往 pipeline 里必须交对象（实测）

装进 desktop profile 之后第一次真跑就撞上了：模型发出 `tool_call`，工具拿到手时参数校验直接拒掉整次调用：

```
invalid arguments: "arguments" must be an object
```

第一版把这个错误归给"schema 声明写成 `object`"，于是改成作者侧的 `json` 节点（编译成 `{}`，不做类型校验）。**这个归因是错的**：`json` 节点确实不校验，改完错误照旧。真正的来源在桥接交出去的东西——

`ToolExecutionInput.arguments` 是**已解析的 JSON 值**，不是文本。`pipeline.createExecution` 只对它做 `snapshotJsonValue` + `deepFreeze`（`packages/tool/src/pipeline.ts:154` 附近），不会 parse；`defineTool` 包装的 `execute` 再拿这份值跑 `validateArgs`（`packages/tool/src/schema.ts:592` 附近）。第一版把 `JSON.stringify(...)` 的**字符串**塞进 `arguments`，于是顶层 schema（永远是 `{type:'object'}`）收到一个字符串，`required: ["name","arguments"]` 逐项判失败，报的就是 `"arguments" must be an object`。`tool_describe` / `tool_call` 这类桥接调用因此**必然**失败，只有全可选参数的工具能蒙混过去。

现在：`arguments: parsed`（对象）交给 pipeline，序列化后的 JSON 文本只用于轨迹事件（PTC 的 `arguments` 字段本身就是 normalized 后的 JSON 文本）。`parseArguments` 的归一化仍在，覆盖上游模型把内层参数写成字符串的情况：

- 对象 → 原样用
- 字符串 → `JSON.parse`，空串当 `{}`
- 解析失败或结果不是对象 → 抛带工具名的明确错误（`tool_call("x"): arguments is not valid JSON: ...` / `... must be an object, got array`）

判据一句话：**字符串是模型的输入格式，对象是 pipeline 的入参格式，别把两者混在一层**。

### 4.7 面板（左侧全局面板 + 会话页签）

浏览器端 `src/client.js`（手写 `__ModuleLoader__` bundle，随包 `exports["./client"]` 发布）注册三个入口：

- **左侧「全局面板」**（插件级配置）：`sidebar.panellist` 条目 + `main` 槽同 key 整页（id/key 都是 `dsh-tool-defer`，order 25），与插件市场同一套接入方式；点击后主栏打开「工具折叠」全局配置页。
- **会话上方的标签页**（逐会话详情）：`conversation.view` list slot 注册 id=`dsh-tool-defer`、order 20、label「工具折叠」的视图，排在「对话 / 对话轨迹」之后；slot 是 session 作用域，props 自带 `sessionId`。这是对话视图的页签，不是右栏 tab。

Host 半边是 typert 远程服务 `toolDefer`：`snapshot(agentId)` / `setResident(agentId, patterns)` 走 gateway 的 agent lookup（agentId = sessionId）；`config()` / `setPatterns(patterns)` / `catalog()` 是全局的、不依赖会话（`catalog()` 合并全局视角与各活跃会话的准入工具，供左侧目录勾选）。写配置都经 settings.js 的 configEditor 路径。

历史：v1 先做成右侧栏 tab（`sidebarRightTabs` + `sidebar.right.pane.tab`），那个 slot 自带 sessionId 但入口挂在右栏；后来改为左侧 `main` 页并从 `localStorage["dsh.sessions.current"]` 读当前会话。传不进 sessionId 时 gateway 的 agent lookup 拿到 undefined，快照退回全局视角（不含预设注册的 `ops_*` 等）——v1 面板看不到 `ops_*` 就是这个原因。现在左侧页不依赖会话；会话页签由 slot 注入 sessionId，不再读 localStorage。

**（1）左侧全局配置页**

- 全局常驻名单（chips）：每条模式可单独移除；「恢复默认」写回 `DEFAULT_RESIDENT`。**可选项直接列在页面上**，不靠输入框让用户自己记名字来搜。
- **全局工具目录**（直接可勾选）：host 的 `catalog()` 把全局视角（`definitions()`）与每个活跃 Agent 的准入工具（`ctx.agents.list()` → `resolveAgentTools`）并集、同名合并为一份目录，标常驻/桥接/折叠、来源、schema 字符数、在几个会话可见；每行 checkbox 直接增/删精确工具名。目录保持展开（标题、筛选、来源分组可见），**按来源的分组默认折叠**（只显示组头与「整组常驻」），展开某组才渲染行；筛选时强制展开所有分组。这样下面的「其他设置」不用翻过 200+ 行就能看到。
- 按来源分组，组头带「整组常驻」开关：`mcp:<server>` → `mcp__<server>__*`，`dsh-ops` → `ops_*`；开了以后覆盖该来源全部工具，行内变为「由通配模式命中」不可单点。支持搜索/来源筛选/按名字或 schema 大小排序。
- `resident` 仍走 `setPatterns`（volatile，写后返回 config + catalog）；写入经 configEditor 校验落盘，下一个模型步骤生效。
- **其他设置**（可操作）：
  - `orphanPolicy` 分段开关 strict / lenient（`setOrphanPolicy`）；
  - `manifest.signatures` checkbox（`setManifestOptions`）：清单行是否带参数签名；
  - `manifest.summaryChars` 数字输入 + 保存（`setManifestOptions`）：描述首句截断长度，0 = 不截断。
  - 这三项都是非 volatile 配置：写入走 `configEditor.edit`（`settings.setOrphanPolicy` / `setManifestOptions`），Loader 重新 apply 插件行；前端写成功后重新拉 `config`+`catalog`（旧实例的读回值可能是旧的）。
  - 卡片是横向行布局：左侧标题 + 键名 pill + 说明，右侧控件（分段按钮 / role=switch 开关 / 数字输入 + 保存）；保存按钮在未改动或输入非法时禁用并置灰，Enter 触发保存（非法时显错）。
  - 乐观更新：点击分段按钮 / 开关 / 保存后 UI 立即切换（CSS transition 0.15s），不等 `configEditor.edit` + Loader 重载；写成功后重拉 config + catalog 再清乐观态，失败回滚并显示错误。会话/目录里的常驻 checkbox 也用 pending 态先翻状态 chip。
  - 界面措辞：不再叫「孤儿策略」，改为「折叠工具被直接调用时」（键名 `orphanPolicy` 保留），选项显示为「拒绝并指路 / 放行」，旁边一句随当前值解释含义。
- 页面不再有「怎么用」卡片；顶部放一个「文档 ↗」链接（`docsPath` 由 host 按 `../README.md` 解析，存在才渲染），在 DSH 右侧文件查看器里用 `dsh-resource://file/absolute/<path>` 打开本地 README；打开失败时页面显示错误。

**（2）会话页签：数据面（现况条 + 字符账）**

- 顶部 tiles：`N 可见 · R 常驻 · B 桥接 · F 折叠 · 本会话调用（失败 E）`——桥接单列，不再混进“折叠”。
- 字符账：工具面 = 常驻 schema + 桥接 schema + 清单（每步发给模型的工具相关字符）；全常驻基线 = Σ 全部准入工具 schema；省掉 = 基线 − 工具面。显示 `工具面 X 字符（≈Y tok/步）· 比全部常驻省 Z 字符（P%）`，附堆叠条（常驻 / 桥接 / 清单 / 折叠省掉）+ 图例。约 4 字符/token（与效能报告同口径）。
- 每行：工具名 + 状态 chip（`常驻` / `常驻 · 由 ops_* 命中` / `桥接` / `折叠`）+ 调用次数 chip（`调用 N 次` / `调用 N · 失败 M`）、一句用途、签名、schema 字符数、`折叠可省 N 字符`（折叠该工具相对常驻的净省，含清单行与表头变化）、来源（`mcp:<server>` / `dsh-ops` / `dsh`）。
- 支持搜索、按来源筛选、按折叠收益/调用次数排序、按来源分组（组头 `N 个 · X 字符 · 常驻 R`，**分组默认折叠**；筛选或只看调用过的时强制展开）、只看调用过的（开关按钮）；筛选时显示 `匹配 N 个 · 共 X 字符 · 常驻 R`。来源/排序的下拉框用自建 `Dropdown`（trigger + 悬浮 listbox，Esc/点外关闭，chevron 旋转过渡），替掉原生 `select` 在深浅主题下的不统一观感。
- 工具集按会话的 **step 准入**计算：`ctx.tools.resolve({agent, modelSelection, signal})` 求值 `when` 条件后用 `toolSet.view(agent)` 取定义，用完 `dispose()`；`definitions(agent)`（含未过 `when` 的注册）与准入集的差集作为“本步不可用”，页底部折叠区列出。
- 调用统计 `usage`：host 读 `agent.session.snapshotEvents()`；`tool/call`（+ `tool/result` 的 `message.isError`）计直呼，`tool/ptc-dispatch` 计经桥接代调的折叠工具（带 `isError`），按工具名汇总 `{calls, errors, lastAt}` 与 `totals`。

**（3）会话页签：常驻开关（写全局配置）**

- 每行一个开关，切换后写进 profile 的全局 `resident`（所有会话生效）；桥接工具与通配符命中的行不可点。写入经 configEditor 校验落盘、volatile 立即生效；面板读回最新值，失败时回滚显示并提示。改动在**下一个模型步骤**生效。

**（4）调试可视化**

- 每行悬停说明状态原因；勾选前悬停/聚焦看切换预览：`改为常驻/折叠后：清单 X 字符 · 每步工具面 Y 字符（±Z）`（host 用候选名单重算）；写入成功显示“已保存：… · 下一个模型步骤生效”。
- manifest 实时预览；**桥接工具不进清单**（`DeferExecutor.manifest` 先滤掉 bridges；此前 tool_call / tool_describe 被算成 deferred，计数偏大 2）。
- 样式用 DSH 设计 token（`--dsw-alias-*` / `--dsw-radius-*` / `--ds-font-family-code`，带兜底），与插件市场等内置页一致。

不需要的：会话级临时开关、describe 后转常驻、解锁式，全部不在 v1。

### 4.8 关于"已 describe 过"与 describe 后是否转常驻

- **不转常驻**（默认 A）：`tool_describe` 只把 schema 交给模型这一次，工具列表整场不变。这样请求前缀稳定（见 §11.3 的缓存判据）。
- 面板里**不提供**"describe 后自动常驻"的选项——它会让工具列表在中途变化，破坏缓存前缀，收益也有限（模型本来就能从对话历史里复用 schema）。
- "已 describe 过"不构成任何状态：既不进执行器，也不改工具列表（§4.2.1）。

## 5. 安装与回滚

### 5.1 插件包自带的 patch

包里的 `cordis.patch.yml` 做两件事，顺序不能反：

```yaml
- id: tool-executor-native
  disabled: true          # 让出唯一执行器位置
- insert:
    - id: tool-defer
      name: 'dsh-tool-defer'
```

理由：patch 不能改已有行的 `name`（`vendor/include/src/patch.ts` 对 name 不一致直接跳过），所以"替换执行器"只能是"禁用 native + 插入自己"。base bundle 里 native 是 `disabled: false`、ptc 是 `disabled: true`，我们只动 native。profile 的用户层和 home 层都**没有**动过 `tool-executor-native`，所以 bundle 层这行不会被外层覆盖（外层优先级更高，这点核对过）。

### 5.2 三条安装路径（实测）

| 路径 | 做法 | 现状 |
|---|---|---|
| registry | `dsh plugin --profile desktop add dsh-tool-defer` | 未发布；发布后 `reconcile()` 会自动补 `dsh.profile.bundles` |
| 本地 `file:` | profile 的 `package.json` 写 `"dsh-tool-defer": "file:E:/workspace/dsh-tool-defer"` + `bundles` 追加 | 本机 pnpm 装不动（见下），实际落地为拷贝 |
| 手工拷贝 | 把 `src/`、`package.json`、`cordis.patch.yml` 放进 `<profile>/node_modules/dsh-tool-defer/`，再手写上面两处记账 | **当前使用的就是这条** |

为什么本机 pnpm 装不动（两条独立的坎）：

1. `--offline` 不可用：pnpm 11 的元数据缓存 `E:/cache/pnpm/v11/metadata` 几乎是空的，而离线模式必须靠它解析；网络本身是通的（registry 200，临时目录 `pnpm add` 2.1s 成功）。
2. profile 的锁文件与 manifest 现在**不一致**：16:37 往 `package.json` 加了依赖，但 `pnpm add` 先失败，锁没更新。`pnpm install --frozen-lockfile` 会直接报
   `ERR_PNPM_OUTDATED_LOCKFILE … 1 dependencies were added: dsh-tool-defer@file:…`。

   注意这不是供应链策略问题——同一份锁文件跑策略检查是通过的（`✓ Lockfile passes supply-chain policies (261 entries)`）。
   要恢复，把锁文件补两处即可（形状来自 pnpm 自己生成的 `file:` 条目）：
   `importers..dependencies` 加 `dsh-tool-defer: {specifier: file:…, version: file:…}`，
   `packages:` 加 `dsh-tool-defer@file:…: {resolution: {directory: …, type: directory}}`。

另外有一条与本插件无关、但影响任何离线重建的坑：profile 里 `dsh-purge-community` 是 GitHub release 的 tarball 依赖，pnpm 每次解析都要 HEAD 它，离线时 `ETIMEDOUT → fetch failed`。**这个 profile 本质上不可离线安装。**

### 5.3 生效与重启

改完代码同步一次：

```bash
cp -r /e/workspace/dsh-tool-defer/src/. ~/.dsh/profiles/desktop/node_modules/dsh-tool-defer/src/
```

然后**必须结束进程再启动**：

```bash
taskkill /IM "DeepSeek Harness.exe" /F
```

刷新页面、重开窗口都无效——DSH 插件是服务端 ESM 模块，进程内 `import` 一次就进缓存；`cordis.patch.yml` 那类**配置**会热重载，**代码**不会。这一点在实测里踩过：改了 `bridge.js` 后 F5 仍报旧错误，最终确认进程启动时间早于文件修改时间。

### 5.4 第一次改名单会写用户的 patch

面板（或任何调用 `settings.toggleResident` 的代码）第一次写入时，`configEditor.edit` 会在
`~/.dsh/profiles/<profile>/cordis.patch.yml` 里新增一行：

```yaml
- id: tool-defer
  name: dsh-tool-defer
  config:
    resident: [...]
```

这是用户层覆盖，优先级高于 bundle 层，插件升级不会冲掉。改回与默认值完全一致时该行会被自动删除。
`resident` 声明为 `volatile`，所以这类改动**不会重挂插件**，下一轮请求就生效。

### 5.5 启动期防御（已实现）

`apply()` 按顺序做：

1. **没有执行器缝**（`typeof ctx.tools.setExecutor !== 'function'`）→ 打 warning，静默退出。
2. **被抢占**（`setExecutor` 抛 "Only one tool executor…"，例如 native 没被禁用或 PTC 行抢先）→ 打 warning，静默退出，**绝不抛错**；DSH 启动是全有或全无，一个插件抛错会拖垮整个应用。
3. 上述任一情况都**不注册桥接工具、不注册清单段**，避免留下"有工具没清单"的半成品。

版本门禁靠 `peerDependencies`（`>=0.2.2-rc.1 <0.3.0`）。注意它是**启动期**门禁：不满足时 DSH 跳过该 bundle 而不是安装报错，所以装完要先确认 manifest 首行在不在。

### 5.6 回滚

从 profile `bundles` 里移除 `dsh-tool-defer`（并删掉 `node_modules/dsh-tool-defer`）→ native 行恢复 `disabled: false` → 结束进程重启。插件没有自己的持久化状态；用户 patch 里若已有 `tool-defer` 行，一并删掉即可。

## 6. 兼容性与风险

| 风险 | 处理 |
|---|---|
| dsh-ops 有自己的按需加载（`ops_*` 动态发布、PTC `ops_load_sdk`） | 统一处理：它的工具对我们来说就是普通工具，进名单就常驻、不进就折叠。它动态发布的工具会出现在下一轮 manifest 里。以常驻名单为唯一权威 |
| dsh-ops 把官方 fs 工具藏了，换成 `ops_*` | 默认名单里带 `ops_*`；名单支持通配正是为这个 |
| PTC 预设（自带执行器） | 执行器不冲突（作用域不同）。但 `tool_describe`/`tool_call` 是全局注册，PTC 的 SDK 段会把它们也当程序绑定暴露出来，程序里可以再套一层。v1 视为已知限制，加一条验收：PTC 预设会话仍能正常跑 `run_code` |
| 子代理 | 继承 root 执行器，因此子代理也走折叠。manifest 会按子代理自己的可见工具重算，行为正确但多一层；v1 接受 |
| MCP 工具名带 `mcp__server__` 前缀，长度大 | manifest 用真名不压缩（见 §4.4）；`tool_describe` 只认真名 |
| 模型不读 manifest，直接猜参数调 `tool_call` | 参数校验失败时错误里回带该工具 schema 的必填项摘要，引导重试 |
| 桥接调用把审批"绕过去" | 不绕：nested dispatch 走同一条 `ToolExecutionPipeline`，`tools/pre-execute` 审批门、guard、post-execute 全部命中（会话记录另见 §4.6）。这一点要用测试钉住 |
| 面板改名单后没生效 | 改动只影响下一个模型步骤；当前请求已发出 | 面板顶部提示"下一步生效"，不要误判为失败 |
| 轨迹面板（`ui-trajectory`） | 不需要代码适配：真工具的 `tool/call`/`tool/result` 由桥接自己写（§4.6），所以会多出一行真工具调用，参数、结果、卡片都正常；唯一少的是聊天界面的"子行"缩进（那要求 PTC 事件词汇） |
| 上下文插件（`dsh-context`） | 不需要适配：它读会话投影与用量统计，不依赖工具定义；折叠后它的上下文组成数字变小，这正是目的 |

## 7. 测试

单测（Jest/vitest 按仓库既有风格，用 `packages/test-support/agent-loop-testkit`）：

1. `describe`：吐出常驻工具的 schema + 两个桥接工具，被折叠工具不出现；`knownNames` 含全部可见工具。
2. manifest：折叠列表正确、排序稳定、首行计数正确、取首句、无描述只列名、不截断。
3. **manifest 字节稳定性**：可见工具集不变时，连续多轮渲染结果逐字节相同（保护缓存前缀）；工具集变化时只有变化的行变动。
4. 常驻匹配：精确名、`*` 通配、未命中只警告一次。
5. 根调用被折叠的工具 → 拒绝且文案含 `tool_describe`。
5b. 拒绝文案：含工具名、"先 tool_describe"、"已取过就直接 tool_call" 两条分支指引。
5b2. **桥接工具白名单**：`tool_describe` / `tool_call` 的根调用不被拒绝（§4.2 表格第 ③ 行的坑）。
5c. 宽松模式（`orphanPolicy: lenient`）下根调用放行，由工具自身校验兜底。
6. `tool_describe`：返回 schema；未知名字 → 明确错误；超过 10 个 → 明确错误。
7. `tool_call` → 嵌套执行成功；**审批先于执行**（断言 `tools/pre-execute` 被调用）；结果内容与直接调用一致。
8. `tool_call` 失败：目标工具抛错时，错误信息透传且不吞掉 `info.code`。
9. `concludesTurn` / `additionalContexts` 从嵌套结果传到 batch。
10. 启动防御：没有 `setExecutor` 时装死不抛错；已被占用时装死不抛错。

手工验收（desktop profile）：

1. 装插件重启，新会话里工具列表只剩常驻 + 2 个桥接工具。
2. 让模型做一次 GitHub 操作，观察 `tool_describe` → `tool_call` 两步；同时确认常驻工具（bash/fs）仍能直接调用。
3. 打开轨迹面板：`tool_call` 那行的参数里能看到真工具名与完整参数，结果内容正确；确认没有多出来的子行、也没有报错。
4. 打开上下文面板：上下文组成数字随折叠变小，面板本身无报错。
5. 断掉一个 MCP server，确认 manifest 下一轮自动少掉那些行。
6. 移除插件重启，确认一切回到今天的行为。
7. **A/B 实测**：按 §11.4 的同一批任务跑基线与实验两组，记录完成率、首步正确率、无效调用率、步数、缓存命中率。
8. **面板**：打开侧栏 tab，清单数量与现况条一致；切换一个常驻开关后配置文件出现对应条目，且下一个模型步骤的 manifest 相应变化。
9. **面板调试信息**：悬停提示能解释每个工具的状态；manifest 预览与真实渲染逐字节一致。

## 8. 失败模式

| 现象 | 原因 | 处置 |
|---|---|---|
| 启动报 "Only one tool executor" 但不崩 | native 行没被禁用 | 检查 bundle 是否真的加入了 profile |
| 模型一直用 `tool_describe` 却从不 `tool_call` | manifest 文案不清楚 | 改 manifest 首行指引；它是最常调的地方 |
| 某些工具"忽然消失" | 它们在常驻名单里但本轮不可见（条件注册/MCP 断开） | 这是真实状态，manifest 也跟着消失，属正确行为 |
| 审批被跳过 | 桥接实现走了 `tools.execute()` 而不是 pipeline | 测试 6 会抓住 |

## 9. 我的决定（供你核对）

1. **两个工具而不是三个**：清单列全，`tool_search` 没有存在意义。
2. **manifest 放系统提示 section，不放工具描述**：section 每轮重算，且不占 schema 预算。
3. **根调用对折叠工具直接拒绝**：与其让模型瞎猜参数，不如明确提示"先 describe"。
4. **默认常驻名单含 `ops_*`**：这台机器的文件工具实际是 dsh-ops 提供的。
5. **不做按来源折叠**（你已定：按常驻名单）。
6. **包名 `dsh-tool-defer`，工具名 `tool_describe` / `tool_call`**；注册时若名字已被占用则加 `defer_` 前缀并记录。
7. **不改动调用链、不做 schema 瘦身**：工具对模型真隐藏，桥接照旧；轨迹面板的呈现按 §4.6 的 A 处理。
8. **工具列表整场恒定**（常驻 + 2 个桥接），不做解锁式，目的见 §11.3：保护缓存前缀。
9. **严格模式为默认**（`orphanPolicy: strict`）；执行器不保存"describe 过什么"，文案自带两条分支（§4.2.1）。
10. **侧栏面板 v1 只做清单 + 常驻开关 + 调试可视化**，开关写全局配置；会话级开关、describe 后转常驻均不做（§4.7、§4.8）。

## 10. 规模

中等项目：实现约 500–700 行（执行器 ~150、桥接 ~150、manifest/匹配 ~100、防御/配置 ~100），测试同等量级。安装动作是一条 bundle 添加 + 重启。

## 11. 量化方案（对外验证用）

推广时要回答两个问题，**只认实测数字**：① 省了多少 token；② 省下这些的同时，缓存和模型能力有没有被拖坏。

所有数据都从 **DSH 自己的会话日志**取，任何人用同一套日志能复核，不需要相信插件的自述。

### 11.1 数据在哪

| 数据 | 位置 | 说明 |
|---|---|---|
| 每次请求的工具定义 | `~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd` 里 `request/header` 事件的 `data.header.tools` | 就是发给供应商的那份 schema 列表 |
| 每次请求的 token 用量 | `assistant/message` 事件的 `data.usage` | 字段：`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens` |
| 步数与工具调用 | `step/start`、`step/end`、`tool/call`、`tool/result` 事件计数 | 用于算步数与调用分布 |

日志是 zstd 压缩的 JSONL，解压后按行解析即可。**注意 `inputTokens` 是「未命中缓存」的那部分，缓存命中单列在 `cacheReadTokens`**，两者不相交，求和才是全部输入。

### 11.2 指标一：工具定义的体积（主指标）

对**同一次会话配置**统计：

- `tools_bytes` = `JSON.stringify(request.header.tools).length`（字符数）；
- `tools_tokens` ≈ `tools_bytes / 3.5`（中文/英文混合的粗略换算，报告里要写明这是估算，并同时给出原始字符数）；
- `tools_count` = 工具个数。

三个衍生数字：

1. **单请求工具定义 token**：`tools_tokens`。
2. **工具定义占上下文窗口比例**：`tools_tokens / contextWindow`。
3. **单会话累计**：`Σ(每步 tools_tokens)`——把「每步都要付」放大成会话总账。

### 11.3 指标二：缓存表现（你的重点之一）

折叠会改变请求前缀（工具列表变了），所以**必须实测缓存有没有变差**。

- 每次请求的**缓存命中率** = `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`；
- 汇总成**会话级命中率**：把整个会话的四个字段分别求和后再算，避免被小请求拉偏。

关于前置假设，本机实测样本是：

> 一个 1044 次请求的会话，`inputTokens` 26,875,677、`cacheReadTokens` 333,931,845、`cacheWriteTokens` 0，**命中率 92.55%**。

所以基线命中率**本来就很高**。这意味着两件事：

- 折叠带来的「前缀变短」不太可能让命中率大幅提升——**别指望靠缓存省 token**；
- 真正要盯的是**命中率不能被拖低**。风险点只有一个：**如果在会话中途改变工具列表**（比如解锁式方案），前缀会失效一次。我们的方案里工具列表**整场恒定**（常驻 + 2 个桥接），只有 manifest 文本随工具增减变化，风险小但要验证。

结论式判据：**装插件前后命中率差 < 2 个百分点**视为无回归；超过则要查是不是 manifest 每步都在变。

### 11.4 指标三：模型能力有没有变差（你的重点之二）

折叠让模型「少知道一些工具」，必须证明它没有因此变笨。用**同一批任务跑 A/B**：不装插件跑一遍（基线），装插件跑一遍（实验），任务清单固定、提示词固定、模型温度等参数固定。

| 能力指标 | 怎么量 | 达标线 |
|---|---|---|
| **任务完成率** | 每个任务判「是否达成预期结果」 | 实验组 ≥ 基线组 |
| **首步工具正确率** | 第一个工具调用是否指向达成任务所需的工具 | 不低于基线；这是折叠最可能拖累的地方 |
| **无效调用率** | 被工具自身参数校验打回的 `tool_call` 次数 / 总调用次数 | 不高于基线的 1.5 倍 |
| **步数开销** | 完成任务所用步数 | 实验组 ≤ 基线 + 2 步（describe→call 的固有开销） |
| **describe 使用率** | `tool_describe` 调用次数 / 折叠工具调用次数 | 只观察，用于判断 manifest 文案是否讲清楚 |

补充一个**质量型观察**（不量化但要写进报告）：模型是否会「绕过 describe，直接猜参数调 `tool_call`」。如果频繁出现，说明 manifest 首行指引或错误文案需要改。

### 11.5 报告怎么写

对外只讲**可复核的条件句**，不讲笼统百分比：

> 在本机配置下（138 个工具，含 GitHub/Playwright/Context7 三个 MCP server），单次请求的工具定义是 **128,356 字符**；启用 tool-defer 后为 **N 字符**（常驻 12 个 + 2 个桥接 + manifest）。同一会话的缓存命中率为 **92.55%**，启用后为 **M%**；A/B 任务完成率为 **X/Y**。

数字全部来自 `session.v4.jsonl.zstd`，附上取数脚本，任何人可复算。

### 11.6 已知的测量边界

- token 换算是估算（字节/3.5），除非用供应商返回的 usage 反推；报告里两者都要给。
- 「省下的 token」不等于「省下的钱」——命中缓存的部分单价不同，报价时要说清楚按未命中价还是按混合价。
- A/B 的任务样本量小，个体差异会被误读成效果差异；至少 10 个任务、同一模型、同一提示词。
- 本机基线数据是 **0.2.2-rc.1 + 138 工具**时的快照，换版本/换插件集要重测。
