/**
 * manifest 渲染：把被折叠的工具渲染成模型可读的一份清单。
 * @module dsh-tool-defer/manifest
 */
import { matchesResident } from './resident.js'

/** 首行固定标记，掉了就知道插件没生效。 */
const MARKER = 'tool-defer v1'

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
 * 渲染工具清单。
 * @param {readonly {name: string, description?: string}[]} tools 本轮可见工具。
 * @param {readonly string[]} patterns 常驻名单。
 * @returns {string} 清单文本；没有折叠工具时返回空字符串，让系统提示不留空壳。
 */
export function renderManifest(tools, patterns) {
  const deferred = tools
    .filter(tool => !matchesResident(tool.name, patterns))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  if (deferred.length === 0) return ''

  const residentCount = tools.length - deferred.length
  const header = `[${MARKER}] ${residentCount} resident · ${deferred.length} deferred. `
    + 'Call tool_describe(name) for parameters, then tool_call(name, args).'

  const lines = deferred.map((tool) => {
    const summary = firstSentence(tool.description ?? '')
    return summary === '' ? `- ${tool.name}` : `- ${tool.name} — ${summary}`
  })

  return [header, ...lines].join('\n')
}