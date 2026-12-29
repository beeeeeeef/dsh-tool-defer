import { describe, it, expect, vi } from 'vitest'
import { createDescribeTool, TOOL_DESCRIBE } from '../src/bridge.js'

const definition = (name, description = '') => ({
  name,
  description,
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
})

/** 假 ctx：`get` 的行为由用例给定，模拟"当步准入集合"。 */
const fakeExecutor = lookup => ({ executor: { lookup } })

const exec = { agent: 'agent' }

describe('tool_describe', () => {
  it('名字是 tool_describe，参数只要一个 names 数组', () => {
    const tool = createDescribeTool({}, fakeExecutor(() => undefined))
    expect(tool.name).toBe(TOOL_DESCRIBE)
    expect(tool.parameters.required).toEqual(['names'])
  })

  it('按名字取定义，返回可读的 JSON（描述与参数都在）', async () => {
    const tool = createDescribeTool({}, fakeExecutor(() => definition('web_search', '搜网页')))
    const value = await tool.execute({ names: ['web_search'] }, exec)
    expect(value.missing).toEqual([])
    expect(value.text).toContain('web_search')
    expect(value.text).toContain('搜网页')
    expect(value.text).toContain('"q"')
  })

  it('查不到的名字单独报告，不拖垮整次调用', async () => {
    const tool = createDescribeTool({}, fakeExecutor(name => name === 'known' ? definition('known') : undefined))
    const value = await tool.execute({ names: ['known', 'ghost'] }, exec)
    expect(value.missing).toEqual(['ghost'])
    expect(value.text).toContain('Not available in this step: ghost')
  })

  it('只描述当前准入集合里的工具：当步不可用就当查不到', async () => {
    const tool = createDescribeTool({}, fakeExecutor(() => undefined))
    const value = await tool.execute({ names: ['exit_plan_mode'] }, exec)
    expect(value.missing).toEqual(['exit_plan_mode'])
  })

  it('名字去重，同一个名字只回一份', async () => {
    const tool = createDescribeTool({}, fakeExecutor(() => definition('dup')))
    const value = await tool.execute({ names: ['dup', 'dup'] }, exec)
    expect(value.text.split('"name": "dup"').length - 1).toBe(1)
  })

  it('超过 10 个名字直接报错，不静默截断', async () => {
    const tool = createDescribeTool({}, fakeExecutor(() => definition('x')))
    const names = Array.from({ length: 11 }, (_, index) => `t${index}`)
    await expect(tool.execute({ names }, exec)).rejects.toThrow(/at most 10/)
  })

  it('纯读，允许并行', () => {
    // defineTool 会先校验参数再问：非法参数一律回答 false，所以这里必须给合法参数。
    expect(createDescribeTool({}, fakeExecutor(() => undefined)).isConcurrencySafe({ names: ['x'] })).toBe(true)
  })
})
