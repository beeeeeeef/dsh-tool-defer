/**
 * dsh-tool-defer：工具渐进式披露。
 *
 * 装好之后，模型每轮只看到常驻工具和两个桥接工具，其余工具以一份清单的形式
 * 出现在系统提示里；要用清单里的工具，先 `tool_describe` 取参数，再 `tool_call`。
 *
 * @module dsh-tool-defer
 */
import { TOOL_CALL, TOOL_DESCRIBE, createCallTool, createDescribeTool } from './bridge.js'
import { Config, DEFAULT_RESIDENT } from './config.js'
import { DeferExecutor } from './executor.js'
import { registerPanel } from './panel.js'
import { matchesResident } from './resident.js'
import { createSettings } from './settings.js'

export { Config }

/**
 * 打一条不致命的警告：DSH 的插件加载是全有或全无，启动期抛错会拖垮整个应用。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {string} message 警告正文。
 */
function warn(ctx, message) {
  const logger = ctx.logger
  if (typeof logger?.warn === 'function') logger.warn(`tool-defer: ${message}`)
}

/** Cordis 插件名。 */
export const name = 'tool-defer'

/** 注入的服务：工具注册表、系统提示（取清单段的位置）与活跃会话表（全局面板目录用）。 */
export const inject = ['tools', 'systemPrompt', 'agents']

/**
 * 插件入口：把根注册表挂到当前作用域，再注册两个桥接工具。
 *
 * 顺序：先 `setRoot`（被别的根注册表占了就让路），成功后再注册桥接工具。
 * 根注册表的过滤规则只看工具名（桥接名是静态名单），所以不依赖桥接是否已注册。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {object} [config] 由 {@link Config} 校验过的配置。
 * @param {readonly string[] | { get(): readonly string[] }} [config.resident]
 *   volatile 字段，读值是 `resident.get()`；传函数给根注册表让每步现取。
 * @param {'strict' | 'lenient'} [config.orphanPolicy] 兼容保留：DSH 0.4 只允许调用已声明的工具，
 *   lenient 不再生效（strict 语义）。
 */
export function apply(ctx, config = {}) {
  // volatile 字段是 ref：面板改名单后不用重启，根注册表每步读到新值。
  const resident = config.resident?.get === undefined
    ? config.resident ?? DEFAULT_RESIDENT
    : () => config.resident.get()
  const orphanPolicy = config.orphanPolicy ?? 'strict'
  if (orphanPolicy === 'lenient') {
    warn(ctx, 'orphanPolicy "lenient" is not supported on DSH 0.4 (only declared tools can run); using strict')
  }
  const manifestOptions = {
    signatures: config.manifest?.signatures ?? true,
    summaryChars: config.manifest?.summaryChars ?? 0,
  }
  const executor = new DeferExecutor({
    resident,
    bridges: [TOOL_DESCRIBE, TOOL_CALL],
    manifestOptions,
  })
  if (typeof ctx.tools.setRoot !== 'function') {
    warn(ctx, 'this Harness has no tool-registry root seam (needs DSH 0.4+); staying inactive')
    return
  }
  try {
    ctx.tools.setRoot(executor)
  } catch (error) {
    // 另一个根注册表已经占住这个作用域（native/ptc 抢先、或旧实例没卸载）。DSH 启动是全有或全无，
    // 这里绝不抛错，只留一条警告让用户去查 patch。
    warn(ctx, `another tool registry root already owns this scope (${error instanceof Error ? error.message : String(error)}); staying inactive`)
    return
  }
  ctx.tools.register(createDescribeTool(ctx, { executor }))
  ctx.tools.register(createCallTool(ctx, { executor }))
  // 折叠工具被模型直接点名时（没走 tool_describe / tool_call）：ToolStep 没声明它，但
  // get() 对其它插件按原生契约返回完整注册项，所以 ctx.tools.execute() 不会提前给出
  // 带指路的 UNKNOWN_TOOL。这里抢在其它策略之前拦下，并写明正确走法。
  // 嵌套调用（tool_call 触发的内层执行）带 parent 且拿得到 definition，不经过这里。
  ctx.on('tools/pre-execute', function deferDirectCall(exec, next) {
    if (exec.parent === undefined && exec.definition === undefined
      && !executor.offered(exec.name) && executor.lookup(exec.name, exec.agent) !== undefined) {
      return {
        kind: 'deny',
        reason: `unknown tool "${exec.name}": it is folded by tool-defer and not declared for this step. Call tool_describe(${JSON.stringify([exec.name])}) for its schema, then tool_call(${JSON.stringify(exec.name)}, {...}).`,
        info: { code: 'UNKNOWN_TOOL', tool: exec.name },
      }
    }
    return next()
  }, { prepend: true })
  // 对账：billion-context 的 surface 探测只认顶层工具名里的 `compress`；它一旦被折叠，
  // bili 既不报错也不会再注入压缩 nudge，上下文只进不出。每轮装配提示词时顺手看一眼，
  // 名单改坏的那一刻就警告，而不是一周后才从数据里发现。
  let surfaceWarned = false
  const checkSurface = (tools) => {
    const hidden = tools.some(tool => tool.name === 'compress') && !matchesResident('compress', executor.patterns())
    if (!hidden) {
      surfaceWarned = false
      return
    }
    if (surfaceWarned) return
    surfaceWarned = true
    warn(ctx, 'compress is visible but not in the resident list: billion-context only checks top-level tools, so its compression nudges are off. Add "compress" to the resident list.')
  }
  // 清单段紧挨在 TOOLS_SDK 之前：落在全部单工具说明之后，SDK 说明之前。
  // `text` 拿到的是装配上下文，所以清单在这里现算——工具集在会话/预设之间不同。
  ctx.systemPrompt.section({
    name: 'tools:deferred',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') - 10,
    // 工具描述里可能出现 `{{...}}`，交给插值器会被当成未定义变量直接抛错。
    interpolate: false,
    text: ({ scope }) => {
      const tools = executor.allTools(scope)
      checkSurface(tools)
      return executor.manifest(tools)
    },
  })
  // 面板的 host 半边（typert 远程服务）：CLI 与单测的 ctx 没有 inject/fiber，registerPanel 会跳过。
  const settings = createSettings(ctx, { readResident: () => executor.patterns() })
  registerPanel(ctx, {
    // 面板按会话的 agent 作用域取全部工具（含被折叠的）：注册表按作用域解析后就是该会话能用的集合。
    readTools: agent => executor.allTools(agent),
    executor,
    settings,
    // 全局面板的配置：常驻名单（volatile，现读）、孤儿策略（兼容字段）、清单选项 / 默认名单。
    readConfig: () => ({
      resident: [...executor.patterns()],
      orphanPolicy,
      defaultResident: [...DEFAULT_RESIDENT],
      manifest: { ...manifestOptions },
    }),
    listAgents: () => typeof ctx.agents?.list === 'function' ? ctx.agents.list() : [],
  })
}
