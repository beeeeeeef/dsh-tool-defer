/**
 * dsh-tool-defer：工具渐进式披露。
 *
 * 装好之后，模型每轮只看到常驻工具和两个桥接工具，其余工具以一份清单的形式
 * 出现在系统提示里；要用清单里的工具，先 `tool_describe` 取参数，再 `tool_call`。
 *
 * @module dsh-tool-defer
 */
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { TOOL_CALL, TOOL_DESCRIBE, createCallTool, createDescribeTool } from './bridge.js'
import { Config, DEFAULT_RESIDENT } from './config.js'
import { DeferExecutor } from './executor.js'
import { registerPanel, resolveAgentTools } from './panel.js'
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
 * 插件入口：注册桥接工具，并把本地执行器挂到当前作用域。
 *
 * 顺序有讲究：先有执行器（`reject` 由它提供），才能造 pipeline；pipeline 造好再
 * `attach` 回去，打断"执行器要 pipeline、pipeline 要 reject"的循环。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {object} [config] 由 {@link Config} 校验过的配置。
 * @param {readonly string[] | { get(): readonly string[] }} [config.resident]
 *   volatile 字段，读值是 `resident.get()`；传函数给执行器让每轮现取。
 * @param {'strict' | 'lenient'} [config.orphanPolicy]
 */
export function apply(ctx, config = {}) {
  // volatile 字段是 ref：面板改名单后不用重启，执行器每轮读到新值。
  const resident = config.resident?.get === undefined
    ? config.resident ?? DEFAULT_RESIDENT
    : () => config.resident.get()
  const orphanPolicy = config.orphanPolicy ?? 'strict'
  const manifestOptions = {
    signatures: config.manifest?.signatures ?? true,
    summaryChars: config.manifest?.summaryChars ?? 0,
  }
  const executor = new DeferExecutor({
    resident,
    bridges: [TOOL_DESCRIBE, TOOL_CALL],
    orphanPolicy,
    manifestOptions,
  })
  const pipeline = new ToolExecutionPipeline(ctx, {
    reject: (toolName, nested) => executor.reject(toolName, nested),
  })
  executor.attach(pipeline)
  // 接管执行器要排在注册桥接工具之前：抢不到就整插件让路，不能留下两个没人用的空工具。
  if (typeof ctx.tools.setExecutor !== 'function') {
    warn(ctx, 'this Harness has no tool-executor seam; staying inactive')
    return
  }
  try {
    ctx.tools.setExecutor(executor)
  } catch (error) {
    // 另一个执行器已经占住这个作用域（Native 没被禁用、或 PTC 行抢先）。DSH 启动是全有或全无，
    // 这里绝不抛错，只留一条警告让用户去查 patch。
    warn(ctx, `another executor already owns this scope (${error instanceof Error ? error.message : String(error)}); staying inactive`)
    return
  }
  ctx.tools.register(createDescribeTool(ctx))
  ctx.tools.register(createCallTool(ctx, { pipeline }))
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
  // `text` 拿到的是装配上下文，所以清单在这里现算——`when` 条件会让工具集中途变化。
  ctx.systemPrompt.section({
    name: 'tools:deferred',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') - 10,
    // 工具描述里可能出现 `{{...}}`，交给插值器会被当成未定义变量直接抛错。
    interpolate: false,
    text: ({ scope, toolSet }) => {
      const tools = ctx.tools.definitions(scope, toolSet)
      checkSurface(tools)
      return executor.manifest(tools)
    },
  })
  // 面板的 host 半边（typert 远程服务）：CLI 与单测的 ctx 没有 inject/fiber，registerPanel 会跳过。
  const settings = createSettings(ctx, { readResident: () => executor.patterns() })
  registerPanel(ctx, {
    // 面板按会话的 agent 作用域取工具：预设注册的 bash/read/ops_* 不在全局视角里；
    // 带 when 条件的工具还得走一次 resolve 才能看到，未准入的列入 unavailable。
    readTools: agent => agent === undefined
      ? { tools: ctx.tools.definitions(), unavailable: [] }
      : resolveAgentTools(ctx.tools, agent),
    executor,
    settings,
    // 全局面板的配置：常驻名单（volatile，现读）、孤儿策略、清单选项 / 默认名单。
    readConfig: () => ({
      resident: [...executor.patterns()],
      orphanPolicy,
      defaultResident: [...DEFAULT_RESIDENT],
      manifest: { ...manifestOptions },
    }),
    listAgents: () => typeof ctx.agents?.list === 'function' ? ctx.agents.list() : [],
  })
}
