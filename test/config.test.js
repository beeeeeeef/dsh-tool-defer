import { describe, it, expect } from 'vitest'
import { Config, DEFAULT_RESIDENT } from '../src/config.js'
import { apply } from '../src/index.js'

const fakeCtx = () => {
  const register = []
  const setExecutor = []
  const section = []
  return {
    register,
    setExecutor,
    section,
    ctx: {
      systemPrompt: { getSectionOrder: () => 5000, section: (...args) => section.push(...args) },
      tools: {
        register: tool => register.push(tool),
        setExecutor: executor => setExecutor.push(executor),
        get: () => undefined,
        definitions: () => [],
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
    const { ctx, setExecutor } = fakeCtx()
    apply(ctx, Config({ resident: ['bash'] }))
    const executor = setExecutor[0]
    expect(executor.reject('bash', false)).toBeUndefined()
    expect(executor.reject('ops_bash', false)?.code).toBe('UNKNOWN_TOOL')
  })

  it('没有 config 时退回默认名单', () => {
    const { ctx, setExecutor } = fakeCtx()
    apply(ctx)
    const executor = setExecutor[0]
    expect(executor.reject('ops_bash', false)).toBeUndefined()
    expect(executor.reject('mcp__github__issue_read', false)?.code).toBe('UNKNOWN_TOOL')
  })
})
