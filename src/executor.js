/**
 * 工具执行器：决定这一轮发给模型哪些 schema，并拦下被折叠工具的直接调用。
 *
 * 与 native 执行器的差别只有两处：
 * 1. `describe()` 只发常驻工具 + 桥接工具（被折叠的只出现在 manifest 里）；
 * 2. pipeline 的 `reject` 钩子拦下"被折叠却没走桥接"的直接调用。
 * `execute()` 与 native 完全一致，仍然是 `executeToolBatch`。
 *
 * @module dsh-tool-defer/executor
 */
import { projectToolSchema, ToolNotFoundError } from '@deepseek-ai/dsh-tools'
import { executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import { parameterSignature, renderManifest } from './manifest.js'
import { matchesResident } from './resident.js'

/**
 * 拒绝时给模型的指路文案。
 * 一句话同时覆盖两种情况：没取过参数（先 describe），和取过但直接调了（直接 call）。
 * @param {string} name 被拒绝的工具名。
 * @returns {string} 模型可读的补救指引。
 */
const advice = (name, signature = '') =>
  `its parameter schema was not sent to the model.${signature === '' ? '' : ` Parameters: ${signature}.`} `
  + `Call tool_describe(["${name}"]) to read the parameters, `
  + `then tool_call("${name}", {...}); if you already have them, call tool_call directly.`

/** 名字排序：按 code unit 比较，任何机器结果一致，保证请求前缀字节稳定。 */
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** 实现 {@link ToolExecutor} 的渐进式披露执行器。 */
export class DeferExecutor {
  /** @type {readonly string[] | (() => readonly string[])} */
  #resident
  /** @type {readonly string[]} */
  #bridges
  /** @type {'strict' | 'lenient'} */
  #orphanPolicy
  /** @type {Map<string, import('@deepseek-ai/dsh-tools').ToolDefinition>} */
  #definitions = new Map()
  /** @type {import('@deepseek-ai/dsh-tools/pipeline').ToolExecutionPipeline | undefined} */
  #pipeline
  /** @type {() => number} */
  #maxParallel
  /** @type {{ signatures?: boolean, summaryChars?: number }} */
  #manifestOptions

  /**
   * @param {object} [options]
   * @param {readonly string[] | (() => readonly string[])} [options.resident]
   *   常驻名单，支持 `*` 通配。传函数则每轮现取——面板改名单后不用重启插件。
   * @param {readonly string[]} [options.bridges] 桥接工具名，始终发给模型、始终可调。
   * @param {'strict' | 'lenient'} [options.orphanPolicy] 直接调用被折叠工具时的策略。
   * @param {() => number} [options.maxParallel] 并发上限读取函数。
   * @param {{ signatures?: boolean, summaryChars?: number }} [options.manifestOptions] 清单格式选项。
   */
  constructor({
    resident = [],
    bridges = [],
    orphanPolicy = 'strict',
    maxParallel = () => 10,
    manifestOptions = {},
  } = {}) {
    this.#resident = resident
    this.#bridges = bridges
    this.#orphanPolicy = orphanPolicy
    this.#maxParallel = maxParallel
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
   * 清单正文：被折叠工具的一行式目录，交给插件入口注册成系统提示的一节。
   *
   * 桥接工具不进清单：它们始终以 schema 发给模型，不是折叠工具。
   * 用普通方法而不是预置的 section 对象，是因为 `systemPrompt.section()` 的 `text`
   * 拿到的是装配上下文（`scope`/`toolSet`），工具清单得由调用方自己算好传进来。
   * @param {readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]} tools 当步可见工具。
   * @returns {string} 清单正文；全部常驻时为空串，整段自动消失。
   */
  manifest(tools) {
    const listed = tools.filter(tool => !this.#bridges.includes(tool.name))
    return renderManifest(listed, this.patterns(), this.#manifestOptions)
  }

  /**
   * 接上执行流水线。由插件入口在构造后立即调用一次。
   * @param {import('@deepseek-ai/dsh-tools/pipeline').ToolExecutionPipeline} pipeline 共享流水线。
   * @returns {void}
   */
  attach(pipeline) {
    this.#pipeline = pipeline
  }

  /**
   * 描述模型这一轮能看到的工具。
   * @param {readonly import('@deepseek-ai/dsh-tools').ToolDefinition[]} tools 本轮准入的可见工具。
   * @returns {{ schemas: import('@deepseek-ai/dsh-tools').ToolSchema[], knownNames: string[] }}
   *   schemas 只含常驻与桥接（常驻在前、桥接在后，各自按名字排序）；
   *   knownNames 含全部可见工具名，供提示词顺序校验使用。
   */
  describe(tools) {
    this.#definitions = new Map(tools.map(tool => [tool.name, tool]))
    const patterns = this.patterns()
    const resident = []
    const bridges = []
    for (const tool of tools) {
      if (this.#bridges.includes(tool.name)) bridges.push(tool)
      else if (matchesResident(tool.name, patterns)) resident.push(tool)
    }
    return {
      schemas: [...resident.sort(byName), ...bridges.sort(byName)]
        .map(definition => projectToolSchema(definition, false)),
      knownNames: tools.map(tool => tool.name).sort(),
    }
  }

  /**
   * 执行一批调用。与 native 执行器一致，差异只在上游 `reject`。
   * @param {import('@deepseek-ai/dsh-tools').ToolBatchInput} input 原始调用批次。
   * @returns {Promise<import('@deepseek-ai/dsh-tools').ToolBatchResult>} 按模型顺序结算的结果。
   * @throws {Error} 尚未接上 pipeline 时抛出——宁可显式失败，也不静默什么都不做。
   */
  execute(input) {
    if (this.#pipeline === undefined) {
      throw new Error('DeferExecutor.execute() requires a pipeline; call attach() first')
    }
    return executeToolBatch(input, this.#pipeline, this.#maxParallel)
  }

  /**
   * pipeline 的拒绝钩子：在审批与执行之前拦下不该发生的直接调用。
   *
   * 判定顺序即优先级：宽松模式整体关闭 → 嵌套转解放行 → 桥接工具放行 →
   * 常驻工具放行 → 其余拒绝。必须是纯函数：`executionMode()` 与 `prepare()`
   * 会各调一次，任何副作用都会被放大成两次。
   * @param {string} name 工具名。调用方保证该名字在本步准入集合内。
   * @param {boolean} nested 是否来自桥接内部的嵌套转接（`parent !== undefined`）。
   * @returns {Error | undefined} 拒绝原因；放行时返回 undefined。
   */
  reject(name, nested) {
    if (this.#orphanPolicy === 'lenient') return undefined
    if (nested) return undefined
    if (this.#bridges.includes(name)) return undefined
    if (matchesResident(name, this.patterns())) return undefined
    const signature = parameterSignature(this.#definitions.get(name)?.parameters)
    // DSH 0.2 的 ToolNotFoundError 第二个参数是字符串，0.3 起是“可直接调用的工具名数组”（会 join）。
    // 传单元素数组在两边都成立：0.2 的模板字面量会把数组拼成同一段文案，0.3 的 join 也得到它。
    return new ToolNotFoundError(name, [advice(name, signature)])
  }
}
