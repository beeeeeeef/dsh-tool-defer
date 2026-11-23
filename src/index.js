/**
 * dsh-tool-defer：工具渐进式披露。
 * 当前为最小骨架：导出插件入口，不做任何行为。
 * @module dsh-tool-defer
 */

/** Cordis 插件名。 */
export const name = 'tool-defer'

/** 需要注入的服务：工具注册表。 */
export const inject = ['tools']

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文。
 */
export function apply(ctx) {
  // 后续步骤在这里注册执行器与桥接工具。
}