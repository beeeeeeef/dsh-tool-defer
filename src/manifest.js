/**
 * manifest 渲染：把被折叠的工具渲染成模型可读的一份清单。
 * @module dsh-tool-defer/manifest
 */
import { matchesResident } from './resident.js'

/** 首行固定标记，掉了就知道插件没生效。 */
const MARKER = 'tool-defer v1'

/** 参数签名里最多列几个参数名，再多用 `…` 截断。 */
const MAX_SIGNATURE_PARAMS = 8

/**
 * 取 description 的第一句。
 * 按中英文句末标点和换行切分；切完 trim，空白也算没描述。
 * @param {string} description 工具描述，可能是空串。
 * @returns {string} 第一句；没有内容时返回空串。
 */
function firstSentence(description) {
  return description.split(/[。.!?\n]/)[0].trim()
}

/**
 * 参数签名：`(必填名, 可选名?)`，只列参数名，不展开类型与描述。
 * 只读 JSON Schema 顶层的 `properties` / `required`；没有参数时返回空串。
 * @param {object} [parameters] 工具定义的 parameters（JSON Schema）。
 * @returns {string} 形如 `(queries, count?)` 的签名；没有参数时为空串。
 */
export function parameterSignature(parameters) {
  const properties = parameters?.properties
  if (properties === null || typeof properties !== 'object') return ''
  const names = Object.keys(properties)
  if (names.length === 0) return ''
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
  const ordered = [
    ...names.filter(name => required.has(name)),
    ...names.filter(name => !required.has(name)),
  ]
  const shown = ordered.slice(0, MAX_SIGNATURE_PARAMS)
    .map(name => (required.has(name) ? name : `${name}?`))
  if (ordered.length > MAX_SIGNATURE_PARAMS) shown.push('…')
  return `(${shown.join(', ')})`
}

/**
 * 渲染工具清单。
 * @param {readonly {name: string, description?: string, parameters?: object}[]} tools 本轮可见工具。
 * @param {readonly string[]} patterns 常驻名单。
 * @param {object} [options] 清单格式选项（manifest.signatures / manifest.summaryChars）。
 * @param {boolean} [options.signatures] 是否在行内带参数签名，默认 true。
 * @param {number} [options.summaryChars] 描述首句截断长度（0 = 不截断），默认 0。
 * @returns {string} 清单文本；没有折叠工具时返回空字符串，让系统提示不留空壳。
 */
export function renderManifest(tools, patterns, options = {}) {
  const { signatures = true, summaryChars = 0 } = options ?? {}
  const deferred = tools
    .filter(tool => !matchesResident(tool.name, patterns))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  if (deferred.length === 0) return ''

  const residentCount = tools.length - deferred.length
  const header = `[${MARKER}] ${residentCount} resident · ${deferred.length} deferred. `
    + 'Calling a deferred tool by its own name is rejected. '
    + 'Call tool_describe(name) for parameters, then tool_call(name, args).'

  const lines = deferred.map((tool) => {
    const raw = firstSentence(tool.description ?? '')
    const summary = summaryChars > 0 && raw.length > summaryChars
      ? `${raw.slice(0, summaryChars).trimEnd()}…`
      : raw
    const signature = signatures === false ? '' : parameterSignature(tool.parameters)
    return summary === '' ? `- ${tool.name}${signature}` : `- ${tool.name}${signature} — ${summary}`
  })

  return [header, ...lines].join('\n')
}