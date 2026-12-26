import { describe, it, expect, vi } from 'vitest'
import { apply, inject, name } from '../src/index.js'

/** 假 ctx：只提供 apply 用到的东西。 */
const fakeCtx = () => {
  const register = vi.fn()
  const setExecutor = vi.fn()
  const section = vi.fn()
  return {
    register,
    setExecutor,
    section,
    ctx: {
      systemPrompt: {
        getSectionOrder: order => order === 'TOOLS_SDK' ? 5000 : 0,
        section,
      },
      tools: { register, setExecutor, get: () => undefined, definitions: () => [] },
    },
  }
}

describe('apply', () => {
  it('插件名与注入的服务', () => {
    expect(name).toBe('tool-defer')
    expect(inject).toEqual(['tools', 'systemPrompt', 'agents'])
  })

  it('注册执行器：一个作用域只挂一个', () => {
    const { ctx, setExecutor } = fakeCtx()
    apply(ctx)
    expect(setExecutor).toHaveBeenCalledTimes(1)
  })

  it('注册清单段：名字、位置紧挨 TOOLS_SDK 之前、关闭插值', () => {
    const { ctx, section } = fakeCtx()
    apply(ctx)
    expect(section).toHaveBeenCalledTimes(1)
    const registered = section.mock.calls[0][0]
    expect(registered.name).toBe('tools:deferred')
    expect(registered.order).toBe(4990)
    expect(registered.interpolate).toBe(false)
  })

  it('清单段按装配上下文现算工具，工具集变了清单跟着变', () => {
    const ctx = fakeCtx()
    let visible = [{ name: 'mcp__github__issue_write', description: '开 issue。', parameters: {} }]
    ctx.ctx.tools.definitions = () => visible
    apply(ctx.ctx)
    const { text } = ctx.section.mock.calls[0][0]
    expect(text({ scope: 'agent', toolSet: 'set' })).toContain('mcp__github__issue_write')
    visible = []
    expect(text({ scope: 'agent', toolSet: 'set' })).toBe('')
  })

  it('注册两个桥接工具，并都不靠常驻名单也照发', () => {
    const { ctx, register, setExecutor } = fakeCtx()
    apply(ctx)
    expect(register).toHaveBeenCalledTimes(2)
    const registered = register.mock.calls.map(call => call[0])
    expect(registered.map(tool => tool.name)).toEqual(['tool_describe', 'tool_call'])
    const executor = setExecutor.mock.calls[0][0]
    const { schemas } = executor.describe(registered)
    expect(schemas.map(schema => schema.name)).toEqual(['tool_call', 'tool_describe'])
  })

  it('默认常驻名单不包含桥接工具之外的花活，且 strict', () => {
    const { ctx, setExecutor } = fakeCtx()
    apply(ctx)
    const executor = setExecutor.mock.calls[0][0]
    expect(executor.reject('bash', false)).toBeUndefined()
    expect(executor.reject('mcp__github__issue_write', false)?.code).toBe('UNKNOWN_TOOL')
  })

  it('配置可以覆盖常驻名单', () => {
    const { ctx, setExecutor } = fakeCtx()
    apply(ctx, { resident: ['mcp__*'] })
    const executor = setExecutor.mock.calls[0][0]
    expect(executor.reject('mcp__github__issue_write', false)).toBeUndefined()
    expect(executor.reject('bash', false)?.code).toBe('UNKNOWN_TOOL')
  })
})

describe('bili 对账', () => {
  const compress = { name: 'compress', description: '折叠。', parameters: {} }

  it('compress 可见却非常驻：装配提示词时警告一次', () => {
    const { ctx, section } = fakeCtx()
    const warn = vi.fn()
    ctx.logger = { warn }
    ctx.tools.definitions = () => [compress]
    apply(ctx, { resident: ['bash'] })
    const { text } = section.mock.calls[0][0]
    text({ scope: 'agent', toolSet: 'set' })
    text({ scope: 'agent', toolSet: 'set' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/compress is visible but not in the resident list/)
  })

  it('compress 命中常驻模式时不警告', () => {
    const { ctx, section } = fakeCtx()
    const warn = vi.fn()
    ctx.logger = { warn }
    ctx.tools.definitions = () => [compress]
    apply(ctx, { resident: ['comp*'] })
    section.mock.calls[0][0].text({ scope: 'agent', toolSet: 'set' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('volatile 名单修好/改坏会重新对账', () => {
    const { ctx, section } = fakeCtx()
    const warn = vi.fn()
    let patterns = ['bash']
    ctx.logger = { warn }
    ctx.tools.definitions = () => [compress]
    apply(ctx, { resident: { get: () => patterns } })
    const { text } = section.mock.calls[0][0]
    text({ scope: 'agent', toolSet: 'set' })
    patterns = ['bash', 'compress']
    text({ scope: 'agent', toolSet: 'set' })
    expect(warn).toHaveBeenCalledTimes(1)
    patterns = ['bash']
    text({ scope: 'agent', toolSet: 'set' })
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('启动期让路', () => {
  it('setExecutor 被抢占时只警告，不抛错，也不留下桥接工具', () => {
    const register = vi.fn()
    const section = vi.fn()
    const warn = vi.fn()
    const ctx = {
      logger: { warn },
      systemPrompt: { getSectionOrder: () => 5000, section },
      tools: {
        register,
        get: () => undefined,
        definitions: () => [],
        setExecutor: () => { throw new Error('Only one tool executor may be registered in each scope') },
      },
    }
    expect(() => apply(ctx)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/another executor already owns this scope/)
    expect(register).not.toHaveBeenCalled()
    expect(section).not.toHaveBeenCalled()
  })

  it('没有 setExecutor 缝时同样静默退出', () => {
    const warn = vi.fn()
    const ctx = { logger: { warn }, systemPrompt: { getSectionOrder: () => 5000 }, tools: { register: vi.fn() } }
    expect(() => apply(ctx)).not.toThrow()
    expect(warn.mock.calls[0][0]).toMatch(/no tool-executor seam/)
  })
})

describe('面板 host 半边', () => {
  it('有 inject 时把 toolDefer 服务挂到 typert', () => {
    const { ctx } = fakeCtx()
    let callback
    ctx.inject = vi.fn((names, next) => { callback = next })
    apply(ctx, { resident: ['bash'] })

    expect(ctx.inject).toHaveBeenCalledWith(['typert'], expect.any(Function))
    const provide = vi.fn()
    const register = vi.fn()
    callback({ provide, typert: { register } })
    expect(provide.mock.calls[0][0]).toBe('toolDefer')
    expect(register.mock.calls[0][0].package).toBe('dsh-tool-defer')
  })
})
