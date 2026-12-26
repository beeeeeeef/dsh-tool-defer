# dsh-tool-defer

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）用的**工具渐进式披露**插件：
每轮只把**常驻工具**的完整参数发给模型，其余工具以一份清单的形式出现在系统提示里，用时再取。

> DSH sends every visible tool schema on every request. This plugin keeps only the resident tools in the
> tool list and turns the rest into a one-line-per-tool manifest, so a deferred tool costs a name until
> you actually need it.

## 效果（本机实测）

| | 装之前 | 装之后 |
|---|---|---|
| 每轮发给模型的工具定义 | 163 个 / 147,884 字符 | **14 个 / 16,507 字符** |
| 系统提示里的清单 | — | 145 行、约 12,000 字符 |
| 工具定义体积 | 100% | **11.2%** |

数字来自会话日志的 `request/header.tools`，可用 `tools/preview.mjs` 复算。“装之后”是 2026-12-23 本机实测（12 个常驻工具，其中 ACP 只留 `compress`，另加 2 个桥接工具）；默认常驻名单见下文，具体数量取决于你的工具集。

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

插件是一个普通的 npm 包，同时也是 DSH 的 bundle：包里的 `cordis.patch.yml` 会
**禁用原生执行器**并**插入自己**（一个作用域只能有一个执行器，所以必须成对）。

### 从 registry（发布后）

```bash
dsh plugin --profile desktop add dsh-tool-defer
```

DSH 启动时 `dsh-plugin-manager` 的 `reconcile()` 会读这个包的 `dsh.bundle.patch`，
自动把 `dsh-tool-defer` 追加到 profile 的 `dsh.profile.bundles`。

### 本地开发（未发布时）

profile 的 `package.json` 要两处记账，代码放进去，然后**完整退出进程**重开：

```jsonc
{
  "dependencies": { "dsh-tool-defer": "file:E:/workspace/dsh-tool-defer" },
  "dsh": { "profile": { "bundles": [ /* …, */ "dsh-tool-defer" ] } }
}
```

```bash
cp -r src package.json cordis.patch.yml ~/.dsh/profiles/desktop/node_modules/dsh-tool-defer/
```

改完代码只需同步并重启：

```bash
cp -r /e/workspace/dsh-tool-defer/src/. ~/.dsh/profiles/desktop/node_modules/dsh-tool-defer/src/
```

> DSH 插件是**服务端模块**，进程内 `import` 一次就进缓存。刷新页面、重开窗口都不会加载新代码，
> 必须结束进程（`taskkill /IM "DeepSeek Harness.exe" /F`）再启动。

## 装好之后会发生什么

1. 工具列表从上百个降到“常驻 + 2 个桥接”，系统提示里多出一段 `[tool-defer v1] …` 清单。
2. 被折叠的工具**仍然注册着、仍然有权限**——折叠只省 token，不改变权限。真正的边界是审批、sandbox
   和工具自身的校验。
3. **通过面板改常驻名单后**（左侧「工具折叠」是全局面板：全局常驻名单、全局工具目录、折叠工具被直接调用时的策略与 manifest 选项；会话上方的「工具折叠」页签：本会话准入工具、常驻/折叠状态、调用次数与 manifest 预览，见 `docs/design/2026-11-07-tool-defer-design.md` §4.7），你的 `~/.dsh/profiles/<profile>/cordis.patch.yml` 会多出一行：

   ```yaml
   - id: tool-defer
     name: dsh-tool-defer
     config:
       resident: [...]
   ```

   这是用户层覆盖（优先级高于 bundle 层），插件升级不会冲掉它。改回与默认值完全一致时，
   `configEditor` 会把这一行删掉。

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
| `resident` | 见上 | 常驻工具名，支持 `*` 后缀通配。`volatile`：改完不重启插件，下一轮生效 |
| `orphanPolicy` | `strict` | `strict`：直接调被折叠工具 → 拒绝并指路 `tool_describe`；`lenient`：放行，交给工具自己校验 |
| `manifest.signatures` | `true` | 清单行是否带 `(参数名, 可选?)` 签名；关掉每行只留名字与用途 |
| `manifest.summaryChars` | `0` | 清单里描述首句的截断长度；0 = 不截断，超出以 `…` 结尾 |

后三项不是 volatile：在面板里改完会经 `configEditor` 写盘并让插件行重新 `apply`（下一轮生效）。

匹配不上的名字只是不生效，不报错——换一台机器、换一套插件时名单里有冗余项是正常的。

## 已知限制

- **轨迹面板**：代调会显示成嵌套子行，但真工具没有独立的 `tool/call`/`tool/result` 事件（那会被恢复校验器
  判为“没有 advertise 过的生命周期”，整份日志打不开）。
- **PTC 预设**：`run_code` 预设自带执行器，本插件不接管；桥接工具会作为程序绑定出现在它的 SDK 里。
- **缓存**：工具列表整场恒定（常驻 + 2 个桥接），只有清单文本随工具集变化。装插件前后会话缓存命中率差
  < 2 个百分点视为无回归。
- **打包**：仓库尚无 `repository` / `author` 字段，发布前补齐。

## 开发

```bash
npm test                 # 108 条单测
node tools/preview.mjs   # 用真实会话日志渲染清单，看体积
```

`tools/preview.mjs` 会解压最近的会话日志（多帧 zstd，需要按帧魔数切开）取真实工具列表。

## 许可

MIT
