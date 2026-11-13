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
[tool-defer v1] 12 resident · 64 deferred. Call tool_describe(name) for parameters, then tool_call(name, args).
- mcp_github_issue_read — 读 issue 与评论
- mcp_github_issue_write — 创建或更新 issue
- mcp_playwright_browser_click — 点击页面元素
...
```

2. 两个桥接工具：

| 工具 | 参数 | 作用 |
|---|---|---|
| `tool_describe` | `names: string[]`（1–10 个） | 返回这些工具的完整 schema（与 DSH 发给模型的格式一致） |
| `tool_call` | `name: string`, `arguments: object` | 真正调用该工具，走 DSH 原生工具流水线（审批、guard、post-execute 自动命中；会话记录见 §4.6） |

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

### 4.2 execute

直接 `executeToolBatch(input, pipeline, maxParallel)`，与 native 执行器完全一致。差别只在 pipeline 的 `reject` 策略：

- **根调用**（无 `parent`）命中非常驻工具名 → **拒绝**（默认严格模式），错误文案给出工具名并提示先 `tool_describe`。拒绝发生在预执行之前，不产生副作用。
- **嵌套调用**（有 `parent`）→ 放行任何已注册工具。
- 常驻工具的根调用 → 放行。

严格模式的理由：模型手里没有该工具的 schema，放行只会让它猜参数、吃一次工具自身的校验错误，再补一轮；直接拦下并指路，一轮就够。

放行式的宽松模式保留为配置项（`orphanPolicy: strict | lenient`），默认 `strict`。

### 4.2.1 错误文案分级（"有没有 describe 过"的唯一用途）

执行器按 agent 维护一个内存集合：本会话里 `tool_describe` 成功返回过的工具名。它**只影响错误文案**，不参与任何放行/拒绝判断（放行与否只由 §4.2 的 `orphanPolicy` 决定）。

| 情况 | 模型看到的错误 |
|---|---|
| 没见过该工具的 schema | 拒绝：`mcp__github__issue_write` 的参数定义还没取过；先调 `tool_describe(["mcp__github__issue_write"])`，参数为 owner、repo、title、body |
| 已 describe 过，但参数填错 | 原样透传工具的校验细节（`invalid arguments: …`），**不再提示 describe**，避免模型白白多跑一轮 |

集合的生命周期：会话重开即清空。不做持久化——模型自己能从对话历史里看到 schema，我们不需要记住它。

集合实现要点：`tool_describe` 工具在成功返回后写入；键为 `agent` + 工具名；用 `WeakMap<Agent, Set<string>>`，agent 销毁自动回收。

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
- 被折叠的每个工具一行：`- <name> — <一句用途>`。
- 一句用途取工具 description 的第一句，截断到 12–20 个显示宽度；MCP 前缀（`mcp__github__`）在显示名里压缩成 `github_`。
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

### 4.6 嵌套调用的记录与外观（已定：A）

桥接内部的嵌套执行**不会自动写会话**：`tool/call` 与 `tool/result` 只由 `executeToolBatch` 为批内的根调用写入（`BatchSettlement`，`packages/core/tools/src/batch.ts:243-266`）。我们批内的根调用只有 `tool_call` 自己。

具体后果（已核对 DSH 源码，非推测）：

- 持久化里只有 `tool_call` 的 call/result。
- 轨迹面板的工具行来自 `tool/call`，**展示的是原始参数文本**（`packages/client/ui-trajectory/src/client/TrajectoryTable.tsx:1110,1138-1140`）。所以那一行里能看到 `{name, arguments}`——**真工具名和完整参数都在**，结果内容也在桥接的结果里。
- 丢的是**归属**：真工具没有自己的行、自己的结果卡片、自己的 `presentResult` 渲染；检查器绑定的 schema 是桥接工具的 schema（`trajectory-snapshot-builder.ts:85-92` 按调用名取 schema）。
- 子行只有一种来路：聊天界面组装 `subCalls` 只认 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`（`packages/client/ui-chat/src/client/conversation-nodes/tool.ts:200,308,367`）。不发这两类事件就没有子行。

决定：**v1 用 A，不补事件**。参数与结果不丢，只少一个"真工具卡片"。

后续若要更好的呈现（B），做法是桥接时补发那两类嵌套事件——客户端已有渲染路径，属于纯增量，不改数据模型；代价是借用 PTC 的事件词汇（约 150–250 行），且非 PTC 插件写这类事件的长期兼容性要自己盯。

### 4.7 侧栏面板（客户端包，v1 范围）

一个独立的客户端包（`dsh-tool-defer/client`），在右侧栏注册一个 tab：工具折叠面板。客户端包通过 `ctx.sidebarRightTabs.register({ id, kind, ... })` + `ctx.slots.register({ name: 'sidebar.right.pane.tab', key })` 接入（dsh-context 用的是同一套）。

第一版只做两件事，加调试可视化：

**（1）工具清单展示**

- 顶部现况条：`可见 138 · 常驻 12 · 折叠 126`，以及当前 manifest 的字符数估算。
- 每行：工具名、一句用途、来源（MCP server / 插件名）、schema 字符数、当前状态（常驻/折叠）。
- 支持搜索、按来源筛选、按 schema 大小排序。

**（2）常驻开关（写全局配置）**

- 每行一个开关，切换后**写进 profile 的配置**（持久、可解释），不是只改当前会话。
- 写入只改本插件的配置字段（`resident` / `pinned`），走设置通道由 Host 校验落盘；面板读回最新值，失败时回滚显示并提示。
- 改动在**下一个模型步骤**生效；当前已发出的请求不受影响。

**（3）给作者/调试用的可视化（同一面板内，不另做命令）**

- 每行悬停说明"为什么是这个状态"：命中了哪条常驻模式，或未命中任何模式。
- manifest 实时预览：改名单后立刻看到新的清单文本与体积，不用开会话。
- 折叠掉但本轮不可见的工具（`when` 条件未通过）单独标注为"本步不可用"，避免误以为是插件 bug。

不需要的：会话级临时开关、describe 后转常驻、解锁式，全部不在 v1。

### 4.8 关于"已 describe 过"与 describe 后是否转常驻

- **不转常驻**（默认 A）：`tool_describe` 只把 schema 交给模型这一次，工具列表整场不变。这样请求前缀稳定（见 §11.3 的缓存判据）。
- 面板里**不提供**"describe 后自动常驻"的选项——它会让工具列表在中途变化，破坏缓存前缀，收益也有限（模型本来就能从对话历史里复用 schema）。
- "已 describe 过"的记录只服务错误文案（§4.2.1），不改变状态、不影响工具列表。

## 5. 安装与回滚

### 5.1 安装

插件包自带 `cordis.patch.yml`，作为 bundle 被加入 profile 时自动生效：

```yaml
- id: tool-executor-native
  disabled: true          # 让出唯一执行器位置
- insert:
    - id: tool-defer
      name: dsh-tool-defer
```

理由：patch 不能改已有行的 `name`（`vendor/include/src/patch.ts` 对 name 不一致直接跳过），所以"替换执行器"只能是"禁用 native + 插入自己"。base bundle 里 native 是 `disabled: false`、ptc 是 `disabled: true`，我们只动 native。

用户侧动作只有一条：把 `dsh-tool-defer` 加进 profile 的 bundles（`dsh plugin add` 或手改 `package.json`），重启。

### 5.2 启动期防御

按顺序：

1. **能力探测**：`typeof ctx.tools.setExecutor !== 'function'` 或 `projectToolSchema` 不存在 → 打 warning，**不抛错**，静默不生效（DSH 启动是全有或全无，一个插件抛错会拖垮整个应用）。
2. **被抢占**：`setExecutor` 抛 "Only one tool executor..." → 视为别人已接管（例如 native 没被禁用、或 dsh-ops 的 PTC 行抢先），打 warning 后退出，不做任何补救。
3. **PTC 让路**：当前作用域已有执行器时一律不动手（同 2）。
4. **版本**：`peerDependencies` 锁 `@deepseek-ai/dsh` 的窄范围（本机 `0.2.2-rc.1`）。注意这是**启动期**门禁——不满足时 DSH 会跳过该 bundle 而不是安装报错，所以装完要先确认它真挂上了（看 manifest 首行在不在）。

### 5.3 回滚

从 profile bundles 里移除包（或禁用 `tool-defer` 行）→ native 行恢复 `disabled: false` → 重启。插件自身没有持久化状态，不需要清理。

## 6. 兼容性与风险

| 风险 | 处理 |
|---|---|
| dsh-ops 有自己的按需加载（`ops_*` 动态发布、PTC `ops_load_sdk`） | 统一处理：它的工具对我们来说就是普通工具，进名单就常驻、不进就折叠。它动态发布的工具会出现在下一轮 manifest 里。以常驻名单为唯一权威 |
| dsh-ops 把官方 fs 工具藏了，换成 `ops_*` | 默认名单里带 `ops_*`；名单支持通配正是为这个 |
| PTC 预设（自带执行器） | 执行器不冲突（作用域不同）。但 `tool_describe`/`tool_call` 是全局注册，PTC 的 SDK 段会把它们也当程序绑定暴露出来，程序里可以再套一层。v1 视为已知限制，加一条验收：PTC 预设会话仍能正常跑 `run_code` |
| 子代理 | 继承 root 执行器，因此子代理也走折叠。manifest 会按子代理自己的可见工具重算，行为正确但多一层；v1 接受 |
| MCP 工具名带 `mcp__server__` 前缀，长度大 | manifest 里压缩显示名；`tool_describe` 接受真实名或显示名，内部映射回真实名 |
| 模型不读 manifest，直接猜参数调 `tool_call` | 参数校验失败时错误里回带该工具 schema 的必填项摘要，引导重试 |
| 桥接调用把审批"绕过去" | 不绕：nested dispatch 走同一条 `ToolExecutionPipeline`，`tools/pre-execute` 审批门、guard、post-execute 全部命中（会话记录另见 §4.6）。这一点要用测试钉住 |
| 面板改名单后没生效 | 改动只影响下一个模型步骤；当前请求已发出 | 面板顶部提示"下一步生效"，不要误判为失败 |
| 轨迹面板（`ui-trajectory`） | 不需要代码适配：它按 `tool/call` 显示调用与原始参数，桥接后那行是 `tool_call`，真工具名与参数在 JSON 里可见；丢的是真工具独立的行/卡片/schema 绑定（§4.6）。要补齐走 B，属后续增量 |
| 上下文插件（`dsh-context`） | 不需要适配：它读会话投影与用量统计，不依赖工具定义；折叠后它的上下文组成数字变小，这正是目的 |

## 7. 测试

单测（Jest/vitest 按仓库既有风格，用 `packages/test-support/agent-loop-testkit`）：

1. `describe`：吐出常驻工具的 schema + 两个桥接工具，被折叠工具不出现；`knownNames` 含全部可见工具。
2. manifest：折叠列表正确、排序稳定、首行计数正确、显示名压缩正确、截断不越界。
3. **manifest 字节稳定性**：可见工具集不变时，连续多轮渲染结果逐字节相同（保护缓存前缀）；工具集变化时只有变化的行变动。
4. 常驻匹配：精确名、`*` 通配、未命中只警告一次。
5. 根调用被折叠的工具 → 拒绝且文案含 `tool_describe`。
5b. 错误文案分级：未 describe 过 → 文案含"先 tool_describe"与该工具参数名；已 describe 过 → 透传校验细节且**不含** describe 提示。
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
9. **严格模式为默认**（`orphanPolicy: strict`），"是否 describe 过"只用于改善错误文案，不作放行判断（§4.2.1）。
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
