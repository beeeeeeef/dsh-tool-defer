/**
 * 真实 DSH 0.4 运行面：Cordis Context + @deepseek-ai/dsh-tools 的 ToolsService（不是假 ctx）。
 *
 * 这里验证的是上一轮 0.4 兼容性测试漏掉的东西：
 * 根注册表真的被 ToolsService 采用、ToolStep 真的只声明常驻 + 桥接、
 * 被折叠工具经 tool_call 真的能穿过完整 pipeline 执行、审批/守卫照常生效。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService, defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { apply } from '../src/index.js'

const echo = name => defineTool({
  name,
  description: `${name} tool`,
  parameters: { text: { type: 'string', required: true } },
  output: {
    schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
  execute: async args => ({ text: `${name}:${args.text}` }),
})

const harnesses = []

async function makeHarness({ tools = [echo('bash'), echo('secret'), echo('other')], config = { resident: ['bash'] } } = {}) {
  const ctx = new Context()
  let toolsProvider
  const sections = new Map()
  ctx.provide('systemPrompt', {
    tools(provider) { toolsProvider = provider },
    section(definition) { sections.set(definition.name, definition); return () => {} },
    getSectionOrder() { return 5000 },
  })
  await ctx.plugin(ToolsService)
  for (const tool of tools) ctx.tools.register(tool)
  apply(ctx, config)
  harnesses.push(ctx)
  return { ctx, toolsProvider, sections, tools }
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const ctx = harnesses.pop()
    await ctx.dispose?.()
  }
})

const call = (name, args = {}, id = 'c1') => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const run = (ctx, blocks, toolStep) => ctx.tools.execute({
  calls: blocks,
  signal: new AbortController().signal,
  ...toolStep === undefined ? {} : { toolStep },
})

describe('DSH 0.4 真实 ToolsService 集成', () => {
  it('ToolsService 采纳根注册表：工具面只声明常驻 + 桥接，折叠工具只出现在清单里', async () => {
    const { ctx, toolsProvider, sections } = await makeHarness()
    const provided = toolsProvider({ scope: undefined })
    expect(provided.schemas.map(schema => schema.name)).toEqual(['bash', 'tool_call', 'tool_describe'])
    expect(provided.knownNames).toEqual(expect.arrayContaining(['bash', 'secret', 'other', 'tool_call', 'tool_describe']))
    const manifest = sections.get('tools:deferred').text({ scope: undefined })
    expect(manifest).toContain('secret')
    expect(manifest).toContain('other')
    expect(manifest).not.toContain('- bash')
    ctx.tools.getAll()
  })

  it('依赖 ctx.tools.get 检查自身注册的插件仍能看到折叠工具：get 返回完整注册项（身份不变），getAll 只列声明', async () => {
    const tools = [echo('bash'), echo('secret'), echo('other')]
    const { ctx } = await makeHarness({ tools })
    // billion-context 的 toolsAreReady()：对每个自注册定义都要求 ctx.tools.get(name) !== undefined
    // dsh-mcp-connector smart-mode：要求 ctx.tools.get(name) === 原定义对象
    for (const tool of tools) {
      expect(ctx.tools.get(tool.name)).toBe(tool)
    }
    expect(tools.every(tool => ctx.tools.get(tool.name) !== undefined)).toBe(true)
    // 但模型这一步的声明集合与 getAll 仍然只有常驻 + 桥接
    expect(ctx.tools.getAll().map(t => t.name)).toEqual(['bash', 'tool_call', 'tool_describe'])
    expect(ToolStep.capture(ctx.tools, undefined).declarations.map(d => d.name)).toEqual(['bash', 'tool_call', 'tool_describe'])
  })

  it('运行期动态注册的工具（bili / MCP 重连模式）：ctx.tools.get 立即返回原定义，桥接调用同步可达', async () => {
    const { ctx, sections } = await makeHarness()
    const late = echo('late')
    ctx.tools.register(late)
    expect(ctx.tools.get('late')).toBe(late)
    expect(ctx.tools.getAll().map(t => t.name)).not.toContain('late')
    expect(sections.get('tools:deferred').text({ scope: undefined })).toContain('late')
    const step = ToolStep.capture(ctx.tools, undefined)
    const viaBridge = await run(ctx, [call('tool_call', { name: 'late', arguments: { text: 'z' } })], step)
    expect(viaBridge.results[0].result.isError).toBe(false)
    expect(viaBridge.results[0].result.content).toEqual([{ type: 'text', text: 'late:z' }])
  })

  it('ToolStep.capture 只抓住协议声明的条目；未声明直调折叠工具被拒，常驻直调照常执行', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)
    expect(step.declarations.map(d => d.name)).toEqual(['bash', 'tool_call', 'tool_describe'])

    const ok = await run(ctx, [call('bash', { text: 'hi' })], step)
    expect(ok.results[0].result.isError).toBe(false)
    expect(ok.results[0].result.content).toEqual([{ type: 'text', text: 'bash:hi' }])

    const denied = await run(ctx, [call('secret', { text: 'x' })], step)
    expect(denied.results[0].result.isError).toBe(true)
    expect(denied.results[0].result.error.info?.code).toBe('UNKNOWN_TOOL')
    expect(denied.results[0].result.error.message).toContain('secret')
    expect(denied.results[0].result.error.message).toContain('tool_call')
    expect(denied.results[0].result.error.message).toContain('Call tool_describe(["secret"])')
  })

  it('未声明的直调在其它 pre-execute 策略之前被拦下；tool_call 的嵌套调用照常经过策略', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)
    const seen = []
    ctx.on('tools/pre-execute', async (exec, next) => { seen.push(exec.name); return next() })
    const direct = await run(ctx, [call('secret', { text: 'x' })], step)
    expect(direct.results[0].result.isError).toBe(true)
    expect(seen).toEqual([])
    const bridged = await run(ctx, [call('tool_call', { name: 'secret', arguments: { text: 'x' } })], step)
    expect(bridged.results[0].result.isError).toBe(false)
    expect(seen).toEqual(['tool_call', 'secret'])
  })

  it('tool_describe 能描述折叠工具；tool_call 能穿过完整 pipeline 真执行折叠工具', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)

    const described = await run(ctx, [call('tool_describe', { names: ['secret'] })], step)
    expect(described.results[0].result.isError).toBe(false)
    const text = described.results[0].result.content.map(b => b.text).join('\n')
    expect(text).toContain('"name": "secret"')
    expect(text).toContain('"text"')

    const viaBridge = await run(ctx, [call('tool_call', { name: 'secret', arguments: { text: 'x' } })], step)
    expect(viaBridge.results[0].result.isError).toBe(false)
    expect(viaBridge.results[0].result.content).toEqual([{ type: 'text', text: 'secret:x' }])
  })

  it('tool_call 让嵌套调用照常经过审批策略：tools/pre-execute 拒绝折叠工具时拿不到结果', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'secret') return { kind: 'deny', reason: 'policy says no' }
      return next()
    })
    const viaBridge = await run(ctx, [call('tool_call', { name: 'secret', arguments: { text: 'x' } })], step)
    expect(viaBridge.results[0].result.isError).toBe(true)
    expect(viaBridge.results[0].result.content.map(b => b.text).join('\n')).toContain('policy says no')
  })

  it('内层入参校验失败时 tool_call 失败并带 tool_describe 指路', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)
    const bad = await run(ctx, [call('tool_call', { name: 'secret', arguments: {} })], step)
    expect(bad.results[0].result.isError).toBe(true)
    expect(bad.results[0].result.error.message).toMatch(/invalid arguments/)
    expect(bad.results[0].result.error.message).toContain('Call tool_describe(["secret"])')
  })

  it('tool_call 的 arguments 支持 JSON 字符串（模型常把内层参数序列化）', async () => {
    const { ctx } = await makeHarness()
    const step = ToolStep.capture(ctx.tools, undefined)
    const viaBridge = await run(ctx, [call('tool_call', { name: 'secret', arguments: '{"text":"str"}' })], step)
    expect(viaBridge.results[0].result.isError).toBe(false)
    expect(viaBridge.results[0].result.content).toEqual([{ type: 'text', text: 'secret:str' }])
  })

  it('常驻名单是活的：改名单后下一个 ToolStep 才看到变化', async () => {
    let patterns = ['bash']
    const { ctx } = await makeHarness({ config: { resident: { get: () => patterns } } })
    const before = ToolStep.capture(ctx.tools, undefined)
    expect(before.declarations.map(d => d.name)).toEqual(['bash', 'tool_call', 'tool_describe'])
    patterns = ['other']
    const after = ToolStep.capture(ctx.tools, undefined)
    expect(after.declarations.map(d => d.name)).toEqual(['other', 'tool_call', 'tool_describe'])
  })

  it('没有根注册表接缝（旧 API）时插件静默让路，不注册桥接', async () => {
    const warn = vi.fn()
    const ctx = { logger: { warn }, systemPrompt: { getSectionOrder: () => 5000, section: vi.fn() }, tools: { register: vi.fn() } }
    apply(ctx)
    expect(warn.mock.calls[0][0]).toMatch(/no tool-registry root seam/)
    expect(ctx.tools.register).not.toHaveBeenCalled()
  })
})
