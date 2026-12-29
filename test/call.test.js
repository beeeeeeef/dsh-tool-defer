import { describe, it, expect, vi } from 'vitest'
import { createCallTool, TOOL_CALL } from '../src/bridge.js'

const definition = (name, description = '') => ({
  name,
  description,
  parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
})

/** 假会话：记录 append 进来的事件，够断言 PTC 轨迹用。 */
const fakeSession = (seed = []) => {
  const log = [...seed]
  return {
    log,
    get seq() { return log.length },
    append(type, data, options) {
      const seq = log.length
      log.push({ type, data, options, seq })
      return { seq }
    },
  }
}

/** 一条父调用的 tool/call 事件，用来给嵌套调用提供 turn/step。 */
const parentCall = (callId = 'call-1') => ({ type: 'tool/call', data: { turn: 3, step: 2, callId, name: 'tool_call', arguments: '{}' } })

const fakeExec = (session, extra = {}) => ({
  callId: 'call-1',
  rootCallId: 'call-1',
  token: 'tok-1',
  agent: { session },
  deferContext: vi.fn(),
  concludeTurn: vi.fn(),
  ...extra,
})

/** 成功路径上的三步管线；用例可覆盖任意一步。 */
const fakePipeline = (overrides = {}) => ({
  prepare: vi.fn(async () => ({ kind: 'dispatch', exec: { prepared: true } })),
  dispatch: vi.fn(async () => ({ kind: 'post-result', result: { content: [{ type: 'text', text: 'ok' }] } })),
  complete: vi.fn(async (_exec, outcome) => ({ ...outcome.result, isError: false })),
  ...overrides,
})

const failure = { content: [{ type: 'text', text: 'boom' }], isError: true, error: { message: 'boom', info: { name: 'Error', code: 'X' } } }

describe('tool_call', () => {
  it('名字是 tool_call，需要 name 与 arguments 两个参数', () => {
    const tool = createCallTool({}, { executor: { lookup: () => undefined }, pipeline: fakePipeline() })
    expect(tool.name).toBe(TOOL_CALL)
    expect(tool.parameters.required).toEqual(['name', 'arguments'])
  })

  it('把名字与参数交给完整管线：嵌套 callId、父 token、根调用都照传', async () => {
    const pipeline = fakePipeline()
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search', '搜网页') }, pipeline })
    const agent = { session: fakeSession([parentCall()]) }
    await tool.execute({ name: 'web_search', arguments: { q: 'x' } }, fakeExec(agent.session, { agent }))

    const input = pipeline.prepare.mock.calls[0][0]
    expect(input.callId).toBe('call-1:defer:1')
    expect(input.rootCallId).toBe('call-1')
    expect(input.name).toBe('web_search')
    expect(input.parent).toMatchObject({ token: 'tok-1' })
    // 管线拿到的是解析好的对象：传字符串会让内层参数校验判成非对象。
    expect(input.arguments).toEqual({ q: 'x' })
    expect(input.schema.name).toBe('web_search')
    expect(pipeline.dispatch).toHaveBeenCalledTimes(1)
    expect(pipeline.complete).toHaveBeenCalledTimes(1)
  })

  it('arguments 是 JSON 字符串时先解析再转交（上游模型常这么给）', async () => {
    const pipeline = fakePipeline()
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    const agent = { session: fakeSession([parentCall()]) }
    await tool.execute({ name: 'web_search', arguments: '{"q":"x"}' }, fakeExec(agent.session, { agent }))
    expect(pipeline.prepare.mock.calls[0][0].arguments).toEqual({ q: 'x' })
  })

  it('arguments 是空串就当空对象，不当错误', async () => {
    const pipeline = fakePipeline()
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    const agent = { session: fakeSession([parentCall()]) }
    await tool.execute({ name: 'web_search', arguments: '  ' }, fakeExec(agent.session, { agent }))
    expect(pipeline.prepare.mock.calls[0][0].arguments).toEqual({})
  })

  it('arguments 不是对象时明确报错，而不是把坏参数甩给真工具', async () => {
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline() })
    const agent = { session: fakeSession([parentCall()]) }
    await expect(tool.execute({ name: 'web_search', arguments: '[1,2]' }, fakeExec(agent.session, { agent })))
      .rejects.toThrow(/arguments must be an object, got array/)
    await expect(tool.execute({ name: 'web_search', arguments: 'not json' }, fakeExec(agent.session, { agent })))
      .rejects.toThrow(/not valid JSON/)
  })

  it('成功时把嵌套结果的内容原样交回模型', async () => {
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline() })
    const agent = { session: fakeSession([parentCall()]) }
    const value = await tool.execute({ name: 'web_search', arguments: {} }, fakeExec(agent.session, { agent }))
    expect(value.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  it('在轨迹里留 PTC 记录：start 与 settle 成对，带根调用与父调用 id', async () => {
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline() })
    const agent = { session: fakeSession() }
    await tool.execute({ name: 'web_search', arguments: { q: 'x' } }, fakeExec(agent.session, { agent }))

    const start = agent.session.log[0]
    expect(start.type).toBe('tool/ptc-dispatch-start')
    expect(start.data).toEqual({
      rootCallId: 'call-1',
      parentCallId: 'call-1',
      subCallId: 'call-1:defer:1',
      name: 'web_search',
      arguments: '{"q":"x"}',
    })

    const settled = agent.session.log[1]
    expect(settled.type).toBe('tool/ptc-dispatch')
    expect(settled.data).toMatchObject({
      subCallId: 'call-1:defer:1',
      name: 'web_search',
      arguments: '{"q":"x"}',
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    })
  })

  it('没有会话就只代调用，不写任何事件', async () => {
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline() })
    const agent = { session: fakeSession() }
    await tool.execute({ name: 'web_search', arguments: {} }, fakeExec(undefined, { agent: undefined }))
    expect(agent.session.log).toHaveLength(0)
  })

  it('没有 agent 就只代调用，不碰会话', async () => {
    const pipeline = fakePipeline()
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    const value = await tool.execute({ name: 'web_search', arguments: {} }, fakeExec(undefined, { agent: undefined }))
    expect(value.content).toEqual([{ type: 'text', text: 'ok' }])
  })

  it('嵌套失败时抛错（外层记成真失败），PTC settle 记录里保留失败身份', async () => {
    const pipeline = fakePipeline({ complete: vi.fn(async () => failure) })
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    const agent = { session: fakeSession() }
    await expect(tool.execute({ name: 'web_search', arguments: {} }, fakeExec(agent.session, { agent })))
      .rejects.toThrow(/boom/)
    const settled = agent.session.log[1]
    expect(settled.type).toBe('tool/ptc-dispatch')
    expect(settled.data.isError).toBe(true)
    expect(settled.data.error).toEqual({ name: 'Error', code: 'X' })
  })

  it('内层入参校验失败时追加 tool_describe 提示，其他失败不加', async () => {
    const invalid = {
      content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "q"' }],
      isError: true,
      error: { message: 'invalid arguments: missing required property "q"', info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
    }
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline({ complete: vi.fn(async () => invalid) }) })
    await expect(tool.execute({ name: 'web_search', arguments: {} }, fakeExec(undefined, { agent: undefined })))
      .rejects.toThrow('invalid arguments: missing required property "q" Call tool_describe(["web_search"]) for the exact parameter schema.')

    const other = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline: fakePipeline({ complete: vi.fn(async () => failure) }) })
    await expect(other.execute({ name: 'web_search', arguments: {} }, fakeExec(undefined, { agent: undefined })))
      .rejects.toThrow(/^boom$/)
  })

  it('转交嵌套的附加上下文与收尾标记', async () => {
    const context = { role: 'user', content: [{ type: 'text', text: 'note' }] }
    const pipeline = fakePipeline({
      complete: vi.fn(async () => ({
        content: [{ type: 'text', text: 'ok' }], isError: false, additionalContexts: [context], concludesTurn: true,
      })),
    })
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    const exec = fakeExec(undefined, { agent: undefined })
    await tool.execute({ name: 'web_search', arguments: {} }, exec)
    expect(exec.deferContext).toHaveBeenCalledWith(context)
    expect(exec.concludeTurn).toHaveBeenCalledTimes(1)
  })

  it('prepare 阶段就被拦下时不再 dispatch，但仍走 complete 收尾', async () => {
    const pipeline = fakePipeline({
      prepare: vi.fn(async () => ({ kind: 'post-result', exec: { prepared: true }, result: failure })),
      complete: vi.fn(async (_exec, outcome) => outcome.result),
    })
    const tool = createCallTool({}, { executor: { lookup: () => definition('web_search') }, pipeline })
    await expect(tool.execute({ name: 'web_search', arguments: {} }, fakeExec(undefined, { agent: undefined })))
      .rejects.toThrow(/boom/)
    expect(pipeline.dispatch).not.toHaveBeenCalled()
    expect(pipeline.complete).toHaveBeenCalledTimes(1)
  })

  it('代调用会让全局状态变化，不声明可并行（不声明即独占）', () => {
    const tool = createCallTool({}, { executor: { lookup: () => undefined }, pipeline: fakePipeline() })
    expect(tool.isConcurrencySafe).toBeUndefined()
  })
})
