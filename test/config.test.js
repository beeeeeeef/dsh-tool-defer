import { describe, it, expect } from 'vitest'
import { Config, DEFAULT_RESIDENT } from '../src/config.js'
import { apply } from '../src/index.js'

const tool = (name, description = '') => ({ name, description, parameters: {} })

const fakeCtx = (visible = []) => {
  const register = []
  const setRoot = []
  const section = []
  return {
    register,
    setRoot,
    section,
    ctx: {
      on: () => () => {},
      systemPrompt: { getSectionOrder: () => 5000, section: (...args) => section.push(...args) },
      tools: {
        register: tool => register.push(tool),
        setRoot: registry => {
          setRoot.push(registry)
          registry.include({
            get: n => visible.find(item => item.name === n),
            getAll: () => visible,
          })
          return () => {}
        },
      },
    },
  }
}

describe('Config', () => {
  it('空配置时给出保守的默认常驻名单与 strict', () => {
    const value = Config({})
    expect(value.resident.get()).toEqual(DEFAULT_RESIDENT)
    expect(value.orphanPolicy).toBe('strict')
  })

  it('resident 是 volatile ref：只有一个 get()，读的是校验后的配置值', () => {
    const value = Config({ resident: ['ops_*'] })
    expect(typeof value.resident.get).toBe('function')
    expect(Object.keys(value.resident)).toEqual(['get'])
    expect(value.resident.get()).toEqual(['ops_*'])
  })

  it('orphanPolicy 只接受两个值', () => {
    expect(() => Config({ orphanPolicy: 'loose' })).toThrow()
    expect(Config({ orphanPolicy: 'lenient' }).orphanPolicy).toBe('lenient')
  })

  it('manifest 默认开启签名、不截断，并可部分配置', () => {
    expect(Config({}).manifest).toEqual({ signatures: true, summaryChars: 0 })
    expect(Config({ manifest: { signatures: false } }).manifest).toEqual({ signatures: false, summaryChars: 0 })
    expect(Config({ manifest: { summaryChars: 40 } }).manifest).toEqual({ signatures: true, summaryChars: 40 })
    expect(() => Config({ manifest: { summaryChars: -1 } })).toThrow()
    expect(() => Config({ manifest: { signatures: 'yes' } })).toThrow()
  })
})

describe('apply 与配置', () => {
  it('volatile resident 被当成取值函数：名单改了立刻生效', () => {
    let patterns = ['bash']
    const { ctx, setRoot } = fakeCtx([tool('bash'), tool('ops_bash')])
    apply(ctx, { resident: { get: () => patterns } })
    const executor = setRoot[0]
    expect(executor.offered('bash')).toBe(true)
    expect(executor.offered('ops_bash')).toBe(false)
    expect(executor.get('ops_bash')).toBeDefined()
    patterns = ['ops_bash']
    expect(executor.offered('ops_bash')).toBe(true)
    expect(executor.offered('bash')).toBe(false)
    expect(executor.getAll().map(t => t.name)).toEqual(['ops_bash'])
  })

  it('没有 config 时退回默认名单', () => {
    const { ctx, setRoot } = fakeCtx([tool('ops_bash'), tool('mcp__github__issue_read')])
    apply(ctx)
    const executor = setRoot[0]
    expect(executor.offered('ops_bash')).toBe(true)
    expect(executor.offered('mcp__github__issue_read')).toBe(false)
    expect(executor.getAll().map(t => t.name)).not.toContain('mcp__github__issue_read')
  })
})
