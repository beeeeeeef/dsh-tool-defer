/**
 * 工具根注册表：决定这一轮把哪些工具声明给模型。
 *
 * DSH 0.4 起模型直调的工具由「选中的根注册表」提供，`ctx.tools.setRoot(root)` 会把每个
 * 作用域可见的注册项交给它。DeferExecutor 就是一个根注册表：`register()` / `include()`
 * 照单全收，`getAll()` 只返回常驻工具与桥接工具——被折叠的工具因此不会出现在
 * 模型这一步的声明里，只能经由 `tool_describe` + `tool_call` 触达。
 *
 * 不变量：
 * 1. `getAll(scope)` 只列常驻 + 桥接（常驻在前、桥接在后，各自按名字排序，保证前缀字节稳定）；
 * 2. `get(name, scope)` 与 DSH 原生根注册表同契约：返回作用域内解析到的完整注册项，不过滤。
 *    其它插件用 `ctx.tools.get(name)` 检查自己注册的工具是否到位（billion-context 的
 *    `toolsAreReady()`、mcp-connector 的 smart-mode 身份比较），过滤会让它们误判为
 *    「注册失败」而进入降级模式；模型能不能直接调它由 `getAll()` 的声明集合决定。
 * 3. `lookup(name, scope)` 与 `get` 等价（保留给桥接与面板的语义名）；`allTools(scope)`
 *    不加过滤：清单、`tool_describe`、`tool_call` 和面板读的是完整注册集合。
 *
 * @module dsh-tool-defer/executor
 */
import { ToolEntries } from '@deepseek-ai/dsh-tools/pipeline'
import { renderManifest } from './manifest.js'
import { matchesResident } from './resident.js'

/** 名字排序：按 code unit 比较，任何机器结果一致，保证请求前缀字节稳定。 */
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** 实现 {@link ToolRegistry} 的渐进式披露根注册表。 */
export class DeferExecutor {
  /** @type {readonly string[] | (() => readonly string[])} */
  #resident
  /** @type {readonly string[]} */
  #bridges
  /** @type {ToolEntries} */
  #entries = new ToolEntries('defer tool registry')
  /** @type {{ signatures?: boolean, summaryChars?: number }} */
  #manifestOptions

  /**
   * @param {object} [options]
   * @param {readonly string[] | (() => readonly string[])} [options.resident]
   *   常驻名单，支持 `*` 通配。传函数则每步现取——面板改名单后不用重启插件。
   * @param {readonly string[]} [options.bridges] 桥接工具名，始终发给模型、始终可调。
   * @param {{ signatures?: boolean, summaryChars?: number }} [options.manifestOptions] 清单格式选项。
   */
  constructor({
    resident = [],
    bridges = [],
    manifestOptions = {},
  } = {}) {
    this.#resident = resident
    this.#bridges = bridges
    this.#manifestOptions = manifestOptions
  }

  /**
   * 读当前常驻名单。名单可以是静态数组，也可以是取值函数。
   * @returns {readonly string[]} 本次判定使用的名单。
   */
  patterns() {
    const source = this.#resident
    return typeof source === 'function' ? source() ?? [] : source
  }

  /**
   * 一个工具这一轮是否直接声明给模型。
   * @param {string} name 工具名。
   * @returns {boolean} 桥接或命中常驻名单时为真。
   */
  offered(name) {
    return this.#bridges.includes(name) || matchesResident(name, this.patterns())
  }

  /**
   * 注册一个工具（ToolRegistry 接口）。根注册表自己的注册项和 `ctx.tools` 的注册一样会
   * 进入补集，再经 `#offered` 过滤后才声明给模型。
   * @param {import('@deepseek-ai/dsh-tools').ToolDefinition} tool 工具定义。
   * @returns {() => void} 反注册器。
   */
  register(tool) {
    return this.#entries.register(tool)
  }

  /**
   * 纳入另一个注册表（ToolRegistry 接口）。`ctx.tools.setRoot()` 会把本作用域可见的
   * 注册项以 `{get, getAll}` 源的形式交进来；源是活的，之后新增/移除的工具下一次查询可见。
   * @param {{ get: Function, getAll: Function }} registry 条目来源。
   * @returns {() => void} 移除这次纳入的清理器。
   */
  include(registry) {
    return this.#entries.include(registry)
  }

  /**
   * 查一个已注册工具（ToolRegistry 接口）。
   *
   * 不过滤：与原生根注册表一致，解析到的就是作用域内完整的注册项。模型可见性不靠这里
   * 决定——`getAll()` 加上 ToolStep 的声明快照才决定模型能直接调谁；对折叠工具的直调
   * 由入口处注册的 tools/pre-execute 策略拦下并给出 tool_describe / tool_call 指路。
   * @param {string} name 工具名。
   * @param {object} [scope] 查看作用域（Agent）；省略即全局视角。
   * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition | undefined} 定义或 undefined。
   */
  get(name, scope) {
    return this.#entries.get(name, scope)
  }

  /**
   * 模型这一轮声明给模型的工具列表：只列常驻 + 桥接。
   * @param {object} [scope] 查看作用域（Agent）；省略即全局视角。
   * @returns {readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]} 过滤并按协议排好序的定义。
   */
  getAll(scope) {
    const resident = []
    const bridges = []
    for (const definition of this.#entries.resolveAll(scope)) {
      if (this.#bridges.includes(definition.name)) bridges.push(definition)
      else if (matchesResident(definition.name, this.patterns())) resident.push(definition)
    }
    return [...resident.sort(byName), ...bridges.sort(byName)]
  }

  /**
   * 不加过滤地查一个注册工具。给桥接工具、`tool_call` 的内层调度和面板用——
   * `ctx.tools.get()` 只看得到根注册表声明给模型的条目，看不到被折叠的工具。
   * @param {string} name 工具名。
   * @param {object} [scope] 查看作用域（Agent）；省略即全局视角。
   * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition | undefined} 定义或 undefined。
   */
  lookup(name, scope) {
    return this.get(name, scope)
  }

  /**
   * 不加过滤的全部可见工具（一个名字一条）。清单、面板的计数与目录用。
   * @param {object} [scope] 查看作用域（Agent）；省略即全局视角。
   * @returns {readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]} 定义列表。
   */
  allTools(scope) {
    return this.#entries.resolveAll(scope)
  }

  /**
   * 清单正文：被折叠工具的一行式目录，交给插件入口注册成系统提示的一节。
   *
   * 桥接工具不进清单：它们始终以 schema 发给模型，不是折叠工具。
   * 用普通方法而不是预置的 section 对象，是因为 `systemPrompt.section()` 的 `text`
   * 拿到的是装配上下文（`scope`），工具清单得由调用方自己算好传进来。
   * @param {readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]} tools 全部可见工具（未过滤）。
   * @returns {string} 清单正文；全部常驻时为空串，整段自动消失。
   */
  manifest(tools) {
    const listed = tools.filter(tool => !this.#bridges.includes(tool.name))
    return renderManifest(listed, this.patterns(), this.#manifestOptions)
  }
}
