/**
 * 侧栏面板的 Host 半边：typert 远程服务 `toolDefer`。
 *
 * 面板在浏览器里通过 api-gateway 调 `snapshot()` 拿全量工具与常驻状态，
 * 调 `setResident(patterns)` 改配置；写配置仍走 settings.js 的 configEditor 路径。
 * 浏览器 bundle（src/client.js）里内联了一份同样的描述符，两边字段必须一致。
 *
 * @module dsh-tool-defer/panel
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { TOOL_CALL, TOOL_DESCRIBE } from './bridge.js'
import { parameterSignature, renderManifest } from './manifest.js'
import { matchesResident, residentPatternFor } from './resident.js'
import { snapshotTools } from './settings.js'

/** 插件包名，也是浏览器模块 id 与面板 tab 的 id。 */
export const PANEL_PACKAGE = 'dsh-tool-defer'

/** typert remote 的 service 与 namespace。 */
export const PANEL_SERVICE = 'toolDefer'

/** 桥接工具：始终可调，面板里不可折叠。 */
export const PANEL_BRIDGES = Object.freeze([TOOL_DESCRIBE, TOOL_CALL])

/** 插件包里的本地文档（README.md）：面板的「文档」链接在 DSH 文件查看器里打开它。 */
export const DOCS_PATH = fileURLToPath(new URL('../README.md', import.meta.url))

/** 本地文档文件存在时返回路径，否则 undefined（面板不渲染文档链接）。 */
function docsPath() {
  return existsSync(DOCS_PATH) ? DOCS_PATH : undefined
}

const codec = (name, parse = value => value) => ({
  mode: 'strict',
  typeSymbol: `${PANEL_PACKAGE}#${name}`,
  create: () => ({ parse }),
})

/**
 * setResident 的入参校验：必须是字符串数组，坏输入在写盘之前挡住。
 * @param {unknown} value 线上传回来的值。
 * @returns {readonly string[]} 原样返回。
 * @throws {Error} 不是字符串数组时抛出。
 */
export function parsePatterns(value) {
  if (!Array.isArray(value) || value.some(pattern => typeof pattern !== 'string')) {
    throw new Error('patterns must be an array of strings')
  }
  return value
}

/**
 * orphanPolicy 的入参校验：只认 strict / lenient。
 * @param {unknown} value 线上传回来的值。
 * @returns {'strict' | 'lenient'} 原样返回。
 * @throws {Error} 不是这两个值时抛出。
 */
export function parseOrphanPolicy(value) {
  if (value !== 'strict' && value !== 'lenient') throw new Error('orphanPolicy must be "strict" or "lenient"')
  return value
}

/**
 * manifest 选项的入参校验：signatures 必须布尔，summaryChars 必须非负整数；只校验传了的字段。
 * @param {unknown} value 线上传回来的对象。
 * @returns {{ signatures?: boolean, summaryChars?: number }} 校验后的部分对象。
 * @throws {Error} 字段类型不对时抛出。
 */
export function parseManifestOptions(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('manifest options must be an object')
  const out = {}
  if (value.signatures !== undefined) {
    if (typeof value.signatures !== 'boolean') throw new Error('manifest.signatures must be a boolean')
    out.signatures = value.signatures
  }
  if (value.summaryChars !== undefined) {
    if (!Number.isInteger(value.summaryChars) || value.summaryChars < 0) throw new Error('manifest.summaryChars must be a non-negative integer')
    out.summaryChars = value.summaryChars
  }
  return out
}

const snapshotResult = codec('PanelSnapshot')

/**
 * 会话作用域的 agent lookup 参数：wire 上的 agentId 就是 sessionId，
 * gateway 调 `typert.lookups.get('agent')` 解析成 Agent 传给方法。
 * typeSymbol 必须与 AgentRegistry 注册 lookup 时的 wireTypeSymbol 一致。
 */
const sessionIdCodec = {
  mode: 'strict',
  typeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
  create: () => ({ parse: value => value }),
}

const AGENT_PARAMETER = Object.freeze({
  name: 'agent',
  wire: 'agentId',
  source: 'lookup',
  lookup: 'agent',
  codec: sessionIdCodec,
})

const PATTERNS_PARAMETER = Object.freeze({
  name: 'patterns',
  wire: 'patterns',
  source: 'json',
  codec: codec('Patterns', parsePatterns),
})

const ORPHAN_POLICY_PARAMETER = Object.freeze({
  name: 'value',
  wire: 'value',
  source: 'json',
  codec: codec('OrphanPolicy', parseOrphanPolicy),
})

const MANIFEST_OPTIONS_PARAMETER = Object.freeze({
  name: 'options',
  wire: 'options',
  source: 'json',
  codec: codec('ManifestOptions', parseManifestOptions),
})

/**
 * 一个远程方法（typert direct invocation）的描述符。
 * @param {string} name 方法名。
 * @param {readonly object[]} parameters 按位置顺序的参数描述符。
 * @returns {object} 描述符。
 */
function method(name, parameters) {
  return {
    id: `${PANEL_PACKAGE}#${PANEL_SERVICE}/${name}`,
    service: PANEL_SERVICE,
    namespace: PANEL_SERVICE,
    method: name,
    invocation: { kind: 'direct' },
    result: snapshotResult,
    parameters,
  }
}

/** Host 注册给 typert 的描述符清单。 */
export const TOOL_DEFER_DESCRIPTORS = Object.freeze([
  method('snapshot', [AGENT_PARAMETER]),
  method('setResident', [AGENT_PARAMETER, PATTERNS_PARAMETER]),
  method('config', []),
  method('setPatterns', [PATTERNS_PARAMETER]),
  method('catalog', []),
  method('setOrphanPolicy', [ORPHAN_POLICY_PARAMETER]),
  method('setManifestOptions', [MANIFEST_OPTIONS_PARAMETER]),
])

/** 客户端 `$mount` 用的贡献（src/client.js 里内联了同一形状）。 */
export const TOOL_DEFER_REMOTE = Object.freeze({ package: PANEL_PACKAGE, descriptors: TOOL_DEFER_DESCRIPTORS })

/**
 * 按名字推工具来源：MCP server 前缀 / dsh-ops 的 `ops_` 前缀 / 其余算 DSH 自带。
 * 注册表没有 origin 字段，面板只用名字提示。
 * @param {string} name 工具名。
 * @returns {string} 来源标签。
 */
export function sourceOf(name) {
  if (name.startsWith('mcp__')) {
    const server = name.slice(5).split('__')[0]
    return server === '' ? 'mcp' : `mcp:${server}`
  }
  return name.startsWith('ops_') ? 'dsh-ops' : 'dsh'
}

/**
 * 取一个 agent 当前步骤准入的工具定义，以及本步没拿到准入的工具名。
 * `view(agent).visible` 是全部注册（含 `when` 条件未求值的）；`resolve` 对条件求值后
 * 的 toolSet 才是本步会交给执行器的集合，用完即释放。两者差集就是“本步不可用”。
 * @param {{ resolve: (context: object) => Promise<{ view: (scope: object) => Map<string, object>, dispose: () => void }>, definitions?: (scope: object) => readonly object[] }} tools 工具注册表。
 * @param {object} agent 会话对应的 Agent。
 * @param {AbortSignal} [signal] 取消信号；默认 10 秒超时。
 * @returns {Promise<{ tools: readonly object[], unavailable: readonly string[] }>} 准入工具定义与不可用工具名。
 */
export async function resolveAgentTools(tools, agent, signal = AbortSignal.timeout(10_000)) {
  const toolSet = await tools.resolve({ agent, modelSelection: agent?.model?.current?.(), signal })
  let admitted
  try {
    admitted = [...toolSet.view(agent).values()]
  } finally {
    toolSet.dispose()
  }
  const known = new Set(admitted.map(tool => tool.name))
  const unavailable = typeof tools.definitions === 'function'
    ? tools.definitions(agent).filter(tool => !known.has(tool.name)).map(tool => tool.name)
    : []
  return { tools: admitted, unavailable }
}

/**
 * 汇总一个工具集在模型每步里的字符账：工具面 = 常驻 schema + 桥接 schema + 清单。
 * “全常驻”基线是全部工具的 schema；“省掉”是二者之差（折叠工具的 schema 减去清单里它的行）。
 * @param {readonly object[]} rows collectSnapshot 的行（含 schemaChars / resident / bridge）。
 * @param {number} manifestChars 清单字符数。
 * @returns {{ counts: { total: number, resident: number, bridge: number, folded: number }, chars: { all: number, resident: number, bridge: number, manifest: number, current: number, saved: number } }} 计数与字符汇总。
 */
function summarize(rows, manifestChars) {
  let resident = 0
  let bridge = 0
  let folded = 0
  let all = 0
  let residentChars = 0
  let bridgeChars = 0
  for (const row of rows) {
    all += row.schemaChars
    if (row.bridge === true) {
      bridge += 1
      bridgeChars += row.schemaChars
    } else if (row.resident === true) {
      resident += 1
      residentChars += row.schemaChars
    } else {
      folded += 1
    }
  }
  const current = residentChars + bridgeChars + manifestChars
  return {
    counts: { total: rows.length, resident, bridge, folded },
    chars: { all, resident: residentChars, bridge: bridgeChars, manifest: manifestChars, current, saved: all - current },
  }
}

/**
 * 面板快照：在 snapshotTools 的逐行结果上补签名、schema 字符数、来源、汇总账与每行的切换预览。
 * 桥接工具与通配符命中的行不可从面板改，不给预览。
 * @param {object} deps 与 snapshotTools 相同：tools / patterns / bridges / manifest；另有 unavailable 与 manifestOptions。
 * @param {readonly (string | object)[]} [deps.unavailable] 本步不可用的工具名（或 {name}）。
 * @param {{ signatures?: boolean, summaryChars?: number }} [deps.manifestOptions] 清单格式选项（预览重算用）。
 * @returns {object} 面板可直接渲染的快照。
 */
export function collectSnapshot({ tools, patterns, bridges, manifest, unavailable = [], manifestOptions = {} }) {
  const base = snapshotTools({ tools, patterns, bridges, manifest })
  const definitions = new Map(tools.map(tool => [tool.name, tool]))
  const rows = base.tools.map((row) => {
    const definition = definitions.get(row.name)
    return {
      ...row,
      signature: parameterSignature(definition?.parameters),
      schemaChars: definition === undefined ? 0 : JSON.stringify(projectToolSchema(definition, true)).length,
      source: sourceOf(row.name),
    }
  })
  const totals = summarize(rows, manifest.length)
  const bridgeSet = new Set(bridges)
  const listed = tools.filter(tool => !bridgeSet.has(tool.name))

  for (const row of rows) {
    if (row.bridge === true) continue
    if (row.resident === true && row.pattern !== row.name) continue
    const nextPatterns = row.resident === true
      ? patterns.filter(pattern => pattern !== row.name)
      : [...patterns, row.name]
    const nextResident = matchesResident(row.name, nextPatterns)
    const nextRows = rows.map(item => item.name === row.name
      ? { ...item, resident: nextResident, ...(nextResident ? { pattern: residentPatternFor(row.name, nextPatterns) } : { pattern: undefined }) }
      : item)
    const nextManifest = renderManifest(listed, nextPatterns, manifestOptions)
    const next = summarize(nextRows, nextManifest.length)
    row.foldSaving = row.resident === true
      ? totals.chars.current - next.chars.current
      : next.chars.current - totals.chars.current
    row.preview = {
      resident: nextResident,
      manifestChars: nextManifest.length,
      currentChars: next.chars.current,
      deltaChars: next.chars.current - totals.chars.current,
    }
  }

  return {
    ...base,
    counts: totals.counts,
    chars: totals.chars,
    patterns: [...patterns],
    bridges: [...bridges],
    manifestChars: manifest.length,
    manifestOptions: { ...manifestOptions },
    tools: rows,
    unavailable: unavailable.map(item => typeof item === 'string' ? { name: item, source: sourceOf(item) } : item),
  }
}

/**
 * 从会话事件日志里统计每个工具的调用情况。
 * 直呼走 `tool/call` + `tool/result`（isError 在 message 上），
 * 经桥接代调的折叠工具走 `tool/ptc-dispatch`（isError 在同一条数据里）。
 * @param {readonly object[]} events 会话事件（session.snapshotEvents() 的返回值）。
 * @returns {{ tools: Record<string, { calls: number, errors: number, lastAt: number }>, totals: { calls: number, errors: number } }} 按工具名的调用统计与合计。
 */
export function tallyToolUsage(events) {
  const rows = new Map()
  const namesByCall = new Map()
  const row = (name) => {
    let entry = rows.get(name)
    if (entry === undefined) {
      entry = { calls: 0, errors: 0, lastAt: 0 }
      rows.set(name, entry)
    }
    return entry
  }
  const add = (name, time, isError) => {
    const entry = row(name)
    entry.calls += 1
    if (isError === true) entry.errors += 1
    if (typeof time === 'number' && time > entry.lastAt) entry.lastAt = time
  }
  for (const event of events) {
    if (event?.type === 'tool/call') {
      const name = event.data?.name
      if (typeof name !== 'string') continue
      add(name, event.time, false)
      if (typeof event.data?.callId === 'string') namesByCall.set(event.data.callId, name)
    } else if (event?.type === 'tool/result') {
      const message = event.data?.message
      const name = namesByCall.get(message?.toolCallId)
      if (name !== undefined && message?.isError === true) row(name).errors += 1
    } else if (event?.type === 'tool/ptc-dispatch') {
      const name = event.data?.name
      if (typeof name === 'string') add(name, event.time, event.data?.isError === true)
    }
  }
  let calls = 0
  let errors = 0
  for (const entry of rows.values()) {
    calls += entry.calls
    errors += entry.errors
  }
  return { tools: Object.fromEntries(rows), totals: { calls, errors } }
}

/**
 * 把全局视角与各活跃会话的准入工具合成一份全局工具目录（同名合并），按当前常驻名单标状态。
 * 目录用于左侧「全局面板」：可选项直接显示在页面上，不用用户自己记名字来搜。
 * @param {object} deps
 * @param {readonly object[]} deps.globalTools 全局视角的工具定义。
 * @param {readonly { tools: readonly object[] }[]} [deps.sessions] 每个活跃会话的准入工具。
 * @param {readonly string[]} deps.patterns 当前常驻名单。
 * @param {readonly string[]} deps.bridges 桥接工具名。
 * @returns {{ counts: { total: number, resident: number, bridge: number, folded: number, sources: number }, tools: object[] }} 目录与汇总。
 */
export function collectCatalog({ globalTools, sessions = [], patterns, bridges }) {
  const byName = new Map()
  const add = (tool) => {
    let entry = byName.get(tool.name)
    if (entry !== undefined) return entry
    const pattern = residentPatternFor(tool.name, patterns)
    entry = {
      name: tool.name,
      description: tool.description ?? '',
      signature: parameterSignature(tool.parameters),
      schemaChars: JSON.stringify(projectToolSchema(tool, true)).length,
      source: sourceOf(tool.name),
      resident: pattern !== undefined,
      ...(pattern === undefined ? {} : { pattern }),
      bridge: bridges.includes(tool.name),
      sessions: 0,
    }
    byName.set(tool.name, entry)
    return entry
  }
  for (const tool of globalTools) add(tool)
  for (const session of sessions) {
    for (const tool of session.tools ?? []) add(tool).sessions += 1
  }
  const tools = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  let resident = 0
  let bridge = 0
  for (const tool of tools) {
    if (tool.bridge === true) bridge += 1
    else if (tool.resident === true) resident += 1
  }
  const sources = new Set(tools.map(tool => tool.source))
  return {
    counts: { total: tools.length, resident, bridge, folded: tools.length - resident - bridge, sources: sources.size },
    tools,
  }
}

/**
 * typert 服务：读快照、写常驻名单、读写全局配置。gateway 调方法前会核对 typertRemote 上记的 service / serviceKey / namespace。
 */
export class ToolDeferPanel {
  typertRemote = Object.freeze({ service: this, serviceKey: PANEL_SERVICE, namespace: PANEL_SERVICE })

  #readTools
  #executor
  #settings
  #readConfig
  #listAgents

  /**
   * @param {object} deps
   * @param {(agent: object | undefined) => (readonly object[] | { tools: readonly object[], unavailable?: readonly string[] }) | Promise<readonly object[] | { tools: readonly object[], unavailable?: readonly string[] }>} deps.readTools 按 agent 作用域读本步准入的工具定义与本步不可用的工具名。
   * @param {import('./executor.js').DeferExecutor} deps.executor 执行器（常驻名单与 manifest）。
   * @param {{ setResident: (patterns: readonly string[]) => Promise<unknown> }} deps.settings 设置门面。
   * @param {() => { resident: readonly string[], orphanPolicy: string, defaultResident: readonly string[] }} [deps.readConfig] 读插件全局配置。
   * @param {() => readonly object[]} [deps.listAgents] 列出活跃会话的 Agent（目录用）。
   */
  constructor({ readTools, executor, settings, readConfig, listAgents }) {
    this.#readTools = readTools
    this.#executor = executor
    this.#settings = settings
    this.#readConfig = readConfig ?? (() => ({ resident: executor.patterns?.() ?? [], orphanPolicy: 'strict', defaultResident: [] }))
    this.#listAgents = listAgents ?? (() => [])
  }

  /**
   * 当前会话作用域的快照。`agent` 由 gateway 的 agent lookup 从 agentId 解析而来。
   * @param {object | undefined} agent 会话对应的 Agent；undefined 时退回全局视角（单测/无会话）。
   * @returns {Promise<object>} collectSnapshot 的结果。
   */
  async snapshot(agent) {
    const view = await this.#readTools(agent)
    const tools = Array.isArray(view) ? view : view.tools
    const unavailable = Array.isArray(view) ? [] : view.unavailable ?? []
    const patterns = this.#executor.patterns()
    const manifestOptions = this.#readConfig().manifest ?? {}
    const snapshot = collectSnapshot({ tools, unavailable, patterns, bridges: PANEL_BRIDGES, manifest: this.#executor.manifest(tools), manifestOptions })
    const events = typeof agent?.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
    return { ...snapshot, usage: tallyToolUsage(events), docsPath: docsPath() }
  }

  /**
   * 插件全局配置（左侧全局面板用，不依赖会话）。
   * @returns {{ resident: readonly string[], orphanPolicy: string, defaultResident: readonly string[], manifest?: object, docsPath?: string }} 当前配置。
   */
  config() {
    return { ...this.#readConfig(), docsPath: docsPath() }
  }

  /**
   * 写 orphanPolicy（strict / lenient）并返回读回的配置。
   * 非 volatile 字段：DSH 会重新 apply 这个插件，旧实例读到的可能是旧值；前端写完后重新拉 config/catalog。
   * @param {'strict' | 'lenient'} value 新的策略。
   * @returns {Promise<object>} 配置。
   */
  async setOrphanPolicy(value) {
    parseOrphanPolicy(value)
    await this.#settings.setOrphanPolicy(value)
    return this.config()
  }

  /**
   * 写 manifest 格式选项（signatures / summaryChars）并返回配置。
   * @param {{ signatures?: boolean, summaryChars?: number }} options 要改的字段。
   * @returns {Promise<object>} 配置。
   */
  async setManifestOptions(options) {
    const parsed = parseManifestOptions(options)
    await this.#settings.setManifestOptions(parsed)
    return this.config()
  }

  /**
   * 写新的常驻名单（按模式，可含通配），并返回写后的全局配置。
   * @param {readonly string[]} patterns 新的名单。
   * @returns {Promise<object>} 写后的全局配置。
   */
  async setPatterns(patterns) {
    parsePatterns(patterns)
    await this.#settings.setResident(patterns)
    return { ...this.config(), catalog: await this.catalog() }
  }

  /**
   * 全局工具目录：全局视角 + 所有活跃会话的准入工具的并集（同名合并），按当前常驻名单标状态。
   * @returns {Promise<{ counts: object, tools: object[] }>} 目录与汇总。
   */
  async catalog() {
    const patterns = this.#executor.patterns()
    const globalView = await this.#readTools(undefined)
    const globalTools = Array.isArray(globalView) ? globalView : globalView.tools
    const sessions = []
    for (const agent of this.#listAgents()) {
      try {
        const view = await this.#readTools(agent)
        sessions.push({ tools: Array.isArray(view) ? view : view.tools })
      } catch {
        // 单个会话的 resolve 失败不能让整个目录变空。
      }
    }
    return collectCatalog({ globalTools, sessions, patterns, bridges: PANEL_BRIDGES })
  }

  /**
   * 写新的常驻名单，并返回写后的快照。
   * @param {object | undefined} agent 会话对应的 Agent。
   * @param {readonly string[]} patterns 新的名单。
   * @returns {Promise<object>} 写后的快照。
   */
  async setResident(agent, patterns) {
    parsePatterns(patterns)
    await this.#settings.setResident(patterns)
    return this.snapshot(agent)
  }
}

/**
 * 把面板服务挂到 typert 上。没有 typert 的运行时（CLI、单测的假 ctx）安静跳过。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 * @param {{ readTools: (agent: object | undefined) => (readonly object[] | { tools: readonly object[], unavailable?: readonly string[] }) | Promise<readonly object[] | { tools: readonly object[], unavailable?: readonly string[] }>), executor: import('./executor.js').DeferExecutor, settings: object, readConfig?: () => { resident: readonly string[], orphanPolicy: string, defaultResident: readonly string[] }, listAgents?: () => readonly object[] }} deps 服务依赖。
 */
export function registerPanel(ctx, deps) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['typert'], (inner) => {
    inner.provide(PANEL_SERVICE, new ToolDeferPanel(deps))
    inner.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: TOOL_DEFER_DESCRIPTORS,
    })
  })
}
