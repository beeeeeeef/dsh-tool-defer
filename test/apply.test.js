import { describe, it, expect, vi } from 'vitest'
import { apply, inject, name } from '../src/index.js'

/** 造一个够过滤 / 清单用的工具定义（经 include 来源进入根注册表，不走 register 校验）。 */
const tool = (name, description = '') => ({ name, description, parameters: {} })

/**
 * 假 ctx：只提供 apply 用到的东西，并按 DSH 0.4 的约定把可见注册以 {get, getAll} 源交给根注册表。
 * @param {readonly object[]} [initial] 该作用域可见的注册工具。
 */
const fakeCtx = (initial = [tool('bash', 'shell')]) => {
  const visible = [...initial]
  const register = vi.fn((registered) => { visible.push(registered); return () => {} })
  const setRoot = vi.fn((registry) => {
    registry.include({
      get: n => visible.find(item => item.name === n),
      getAll: () => visible,
    })
    return () => {}
  })
  const section = vi.fn()
  return {
    visible,
    register,
    setRoot,
    section,
    ctx: {
      systemPrompt: {
        getSectionOrder: order => order === 'TOOLS_SDK' ? 5000 : 0,
        section,
      },
      tools: { register, setRoot },
      on: vi.fn(() => () => {}),
    },
  }
}

describe('apply', () => {
  it('插件名与注入的服务', () => {
    expect(name).toBe('tool-defer')
    expect(inject).toEqual(['tools', 'systemPrompt', 'agents'])
  })

  it('注册根注册表：一个作用域只挂一个', () => {
    const { setRoot, ctx } = fakeCtx()
    apply(ctx)
    expect(setRoot).toHaveBeenCalledTimes(1)
    expect(typeof setRoot.mock.calls[0][0].getAll).toBe('function')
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
    const ctx = fakeCtx([tool('mcp__github__issue_write', '开 issue。')])
    apply(ctx.ctx)
    const { text } = ctx.section.mock.calls[0][0]
    expect(text({ scope: 'agent' })).toContain('mcp__github__issue_write')
    ctx.visible.length = 0
    expect(text({ scope: 'agent' })).toBe('')
  })

  it('注册两个桥接工具，并都不靠常驻名单也照发', () => {
    const { ctx, register, setRoot } = fakeCtx()
    apply(ctx, { resident: ['bash'] })
    expect(register).toHaveBeenCalledTimes(2)
    const registered = register.mock.calls.map(call => call[0])
    expect(registered.map(t => t.name)).toEqual(['tool_describe', 'tool_call'])
    const executor = setRoot.mock.calls[0][0]
    expect(executor.getAll().map(s => s.name)).toEqual(['bash', 'tool_call', 'tool_describe'])
  })

  it('默认常驻名单：bash 常驻；未知工具折叠（get 仍可查、但不经 getAll 声明）', () => {
    const { ctx, setRoot } = fakeCtx([tool('bash'), tool('mcp__github__issue_write')])
    apply(ctx)
    const executor = setRoot.mock.calls[0][0]
    expect(executor.get('bash')).toBeDefined()
    expect(executor.get('mcp__github__issue_write')).toBeDefined()
    expect(executor.lookup('mcp__github__issue_write')).toBeDefined()
    expect(executor.getAll().map(t => t.name)).not.toContain('mcp__github__issue_write')
    expect(executor.offered('mcp__github__issue_write')).toBe(false)
  })

  it('配置可以覆盖常驻名单', () => {
    const { ctx, setRoot } = fakeCtx([tool('bash'), tool('mcp__github__issue_write')])
    apply(ctx, { resident: ['mcp__*'] })
    const executor = setRoot.mock.calls[0][0]
    expect(executor.get('mcp__github__issue_write')).toBeDefined()
    expect(executor.getAll().map(t => t.name)).toEqual(['mcp__github__issue_write', 'tool_call', 'tool_describe'])
    expect(executor.offered('bash')).toBe(false)
  })

  it('lenient 在 DSH 0.4 不再生效：启动时警告一次，过滤仍是 strict', () => {
    const warn = vi.fn()
    const { ctx, setRoot } = fakeCtx([tool('bash'), tool('secret')])
    ctx.logger = { warn }
    apply(ctx, { resident: ['bash'], orphanPolicy: 'lenient' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/lenient/)
    expect(setRoot.mock.calls[0][0].offered('secret')).toBe(false)
    expect(setRoot.mock.calls[0][0].getAll().map(t => t.name)).not.toContain('secret')
  })
})

describe('bili 对账', () => {
  const compress = { name: 'compress', description: '折叠。', parameters: {} }

  it('compress 可见却非常驻：装配提示词时警告一次', () => {
    const { ctx, section } = fakeCtx([compress])
    const warn = vi.fn()
    ctx.logger = { warn }
    apply(ctx, { resident: ['bash'] })
    const { text } = section.mock.calls[0][0]
    text({ scope: 'agent' })
    text({ scope: 'agent' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/compress is visible but not in the resident list/)
  })

  it('compress 命中常驻模式时不警告', () => {
    const { ctx, section } = fakeCtx([compress])
    const warn = vi.fn()
    ctx.logger = { warn }
    apply(ctx, { resident: ['comp*'] })
    section.mock.calls[0][0].text({ scope: 'agent' })
    expect(warn).not.toHaveBeenCalled()
  })

  it('volatile 名单修好/改坏会重新对账', () => {
    const { ctx, section } = fakeCtx([compress])
    const warn = vi.fn()
    let patterns = ['bash']
    ctx.logger = { warn }
    apply(ctx, { resident: { get: () => patterns } })
    const { text } = section.mock.calls[0][0]
    text({ scope: 'agent' })
    patterns = ['bash', 'compress']
    text({ scope: 'agent' })
    expect(warn).toHaveBeenCalledTimes(1)
    patterns = ['bash']
    text({ scope: 'agent' })
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('启动期让路', () => {
  it('setRoot 被抢占时只警告，不抛错，也不留下桥接工具', () => {
    const register = vi.fn()
    const section = vi.fn()
    const warn = vi.fn()
    const ctx = {
      logger: { warn },
      systemPrompt: { getSectionOrder: () => 5000, section },
      tools: {
        register,
        setRoot: () => { throw new Error('Only one root tool registry may be installed in each scope') },
      },
    }
    expect(() => apply(ctx)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/another tool registry root already owns this scope/)
    expect(register).not.toHaveBeenCalled()
    expect(section).not.toHaveBeenCalled()
  })

  it('旧版没有 setRoot 时同样静默退出', () => {
    const warn = vi.fn()
    const ctx = { logger: { warn }, systemPrompt: { getSectionOrder: () => 5000 }, tools: { register: vi.fn() } }
    expect(() => apply(ctx)).not.toThrow()
    expect(warn.mock.calls[0][0]).toMatch(/no tool-registry root seam/)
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
