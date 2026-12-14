/**
 * 常驻名单匹配：精确名或 `*` 通配。
 * @module dsh-tool-defer/resident
 */

/**
 * 把名单里的单个模式编译成正则。
 * `*` 表示任意长度字符，其余字符一律按字面量处理。
 * @param {string} pattern 名单条目，例如 `ops_*`。
 * @returns {RegExp} 锚定整串匹配的正则。
 */
function compile(pattern) {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

/**
 * 找出命中这个工具名的第一条模式。
 * 面板要回答"它为什么是常驻"，所以这里返回命中的那条，而不只是 true/false。
 * @param {string} name 工具名。
 * @param {readonly string[]} patterns 名单条目，支持 `*` 通配。
 * @returns {string | undefined} 命中的模式；未命中为 undefined。
 */
export function residentPatternFor(name, patterns) {
  return patterns.find(pattern => compile(pattern).test(name))
}

/**
 * 工具名是否命中常驻名单。
 * @param {string} name 工具名。
 * @param {readonly string[]} patterns 名单条目，支持 `*` 通配。
 * @returns {boolean} 命中为 true；空名单恒为 false。
 */
export function matchesResident(name, patterns) {
  return residentPatternFor(name, patterns) !== undefined
}
