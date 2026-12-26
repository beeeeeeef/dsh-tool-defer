/**
 * 面板背后的两个 Host 操作：看状态、改常驻名单。
 *
 * 改配置只有一条合法路径：`configEditor.edit(entry, change)`。它保留文件里其他行、
 * 校验候选值、和别的 profile 写入串行，并负责把新配置送回 Loader。插件代码不许
 * 自己去读写 `cordis.patch.yml`——那是用户的账本，里面还有别人的 insert 行和 `!!js`。
 *
 * @module dsh-tool-defer/settings
 */
import { residentPatternFor } from './resident.js'

/** 保存失败时抛出，消息直接给用户看。 */
export class SettingsUnavailableError extends Error {
  constructor(reason) {
    super(`tool-defer: ${reason}`)
    this.name = 'SettingsUnavailableError'
  }
}

/**
 * 造面板用的设置门面。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文；需要能取到 `configEditor`。
 * @param {object} deps
 * @param {() => readonly string[]} deps.readResident 读当前生效的常驻名单。
 * @returns {object} 门面：readResident / setResident / toggleResident。
 */
export function createSettings(ctx, { readResident }) {
  /** 取配置编辑器；缺失通常意味着这个 profile 不支持保存配置。 */
  const editorOf = () => {
    const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
    if (editor === undefined || typeof editor.edit !== 'function') {
      throw new SettingsUnavailableError('configuration cannot be saved in this profile')
    }
    return editor
  }

  /** 取本插件在 Loader 里的那一行；它带着 id、name 和当前 config。 */
  const entryOf = () => {
    const entry = ctx.fiber?.entry
    if (entry === undefined) throw new SettingsUnavailableError('the plugin row is not available')
    return entry
  }

  /**
   * 用新的名单替换整份配置，其余字段原样保留。
   * 写入失败时把编辑器的错误原样抛出——调用方负责显示，不要假装保存成功。
   * @param {readonly string[]} patterns 新的常驻名单。
   * @returns {Promise<readonly string[]>} 写入后应生效的名单（已去重）。
   */
  async function setResident(patterns) {
    const editor = editorOf()
    const entry = entryOf()
    const next = [...new Set(patterns)]
    await editor.edit(entry, current => ({ ...current, resident: next }))
    return next
  }

  /**
   * 写非 volatile 的配置字段（orphanPolicy / manifest）。其余字段原样保留，
   * 写入后由 Loader 按普通生命周期重新 apply 插件（与 volatile 的 resident 不同）。
   * @param {(current: object) => object} change 基于当前原始配置算出下一份配置。
   * @returns {Promise<void>}
   */
  async function update(change) {
    const editor = editorOf()
    const entry = entryOf()
    await editor.edit(entry, change)
  }

  /**
   * @param {'strict' | 'lenient'} value 新的兜底策略。
   * @returns {Promise<void>}
   */
  async function setOrphanPolicy(value) {
    await update(current => ({ ...current, orphanPolicy: value }))
  }

  /**
   * 合并写 manifest 格式选项（signatures / summaryChars）。
   * @param {{ signatures?: boolean, summaryChars?: number }} options 要改的字段。
   * @returns {Promise<void>}
   */
  async function setManifestOptions(options) {
    await update(current => ({ ...current, manifest: { ...(current.manifest ?? {}), ...options } }))
  }

  return {
    readResident,
    setResident,
    setOrphanPolicy,
    setManifestOptions,
    /**
     * 把单个工具加入或移出常驻名单。
     * @param {string} name 工具名（精确名，不是模式）。
     * @param {boolean} resident true 表示常驻，false 表示折叠。
     * @returns {Promise<readonly string[]>} 写入后的名单。
     */
    async toggleResident(name, resident) {
      const current = [...readResident()]
      const present = current.includes(name)
      if (resident === present) return current
      return setResident(resident ? [...current, name] : current.filter(pattern => pattern !== name))
    },
  }
}

/**
 * 给面板用的工具快照：这一轮有哪些工具、谁常驻、常驻是因为命中了哪条模式。
 * @param {object} deps
 * @param {readonly object[]} deps.tools 当步可见工具（至少含 name/description）。
 * @param {readonly string[]} deps.patterns 当前常驻名单。
 * @param {readonly string[]} deps.bridges 桥接工具名。
 * @param {string} deps.manifest 当前渲染出来的清单正文。
 * @returns {object} 快照：counts / manifest / tools。
 */
export function snapshotTools({ tools, patterns, bridges, manifest }) {
  const rows = tools.map((tool) => {
    const pattern = residentPatternFor(tool.name, patterns)
    return {
      name: tool.name,
      description: tool.description ?? '',
      resident: pattern !== undefined,
      ...pattern === undefined ? {} : { pattern },
      bridge: bridges.includes(tool.name),
    }
  })
  const resident = rows.filter(row => row.resident).length
  return {
    counts: { total: rows.length, resident, deferred: rows.length - resident },
    manifest,
    tools: rows,
  }
}
