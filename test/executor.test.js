import { describe, it, expect } from 'vitest'
import { DeferExecutor } from '../src/executor.js'

/** 造一个够 describe / projectToolSchema 用的工具定义。 */
const tool = (name, description = '') => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
})

const RESIDENT = ['bash', 'read', 'ops_*']
const BRIDGES = ['tool_describe', 'tool_call']

/** 六个工具：2 个精确常驻、1 个通配常驻、1 个折叠、2 个桥接。 */
const TOOLS = [
  tool('bash', 'shell'),
  tool('mcp__github__issue_write', '写 issue'),
  tool('read', '读文件'),
  tool('ops_grep', '搜内容'),
  tool('tool_describe', '取参数'),
  tool('tool_call', '代调用'),
]

const make = (overrides = {}) => new DeferExecutor({ resident: RESIDENT, bridges: BRIDGES, ...overrides })

describe('DeferExecutor.describe', () => {
  it('只发常驻和桥接，且常驻在前、桥接在后，各自按名字排序', () => {
    const { schemas } = make().describe(TOOLS)
    expect(schemas.map(s => s.name)).toEqual([
      'bash', 'ops_grep', 'read',
      'tool_call', 'tool_describe',
    ])
  })

  it('被折叠的工具不出现在 schemas 里', () => {
    const { schemas } = make().describe(TOOLS)
    expect(schemas.map(s => s.name)).not.toContain('mcp__github__issue_write')
  })

  it('knownNames 含全部工具名，包括被折叠的，且已排序', () => {
    const { knownNames } = make().describe(TOOLS)
    expect(knownNames).toEqual([
      'bash', 'mcp__github__issue_write', 'ops_grep', 'read', 'tool_call', 'tool_describe',
    ])
  })

  it('schema 只保留模型该看的三个字段，不带 execute / output 等回调', () => {
    const withCallbacks = { ...tool('bash', 'shell'), execute: async () => ({}), output: { schema: {} } }
    const { schemas } = make().describe([withCallbacks])
    expect(Object.keys(schemas[0]).sort()).toEqual(['description', 'name', 'parameters'])
  })

  it('不修改传进来的工具数组', () => {
    const before = TOOLS.map(t => t.name)
    make().describe(TOOLS)
    expect(TOOLS.map(t => t.name)).toEqual(before)
  })

  it('常驻名单为空时只剩桥接工具', () => {
    const { schemas } = make({ resident: [] }).describe(TOOLS)
    expect(schemas.map(s => s.name)).toEqual(['tool_call', 'tool_describe'])
  })

  it('桥接工具没有注册时不会被凭空发出去', () => {
    const { schemas, knownNames } = make().describe([tool('bash', 'shell')])
    expect(schemas.map(s => s.name)).toEqual(['bash'])
    expect(knownNames).toEqual(['bash'])
  })
})

describe('DeferExecutor.reject', () => {
  it('嵌套调用（parent 存在）一律放行', () => {
    expect(make().reject('mcp__github__issue_write', true)).toBeUndefined()
  })

  it('桥接工具自己不被拒绝', () => {
    expect(make().reject('tool_describe', false)).toBeUndefined()
    expect(make().reject('tool_call', false)).toBeUndefined()
  })

  it('常驻工具的直接调用放行', () => {
    expect(make().reject('bash', false)).toBeUndefined()
    expect(make().reject('ops_grep', false)).toBeUndefined()
  })

  it('被折叠工具的直接调用被拒绝，错误码是 UNKNOWN_TOOL', () => {
    const error = make().reject('mcp__github__issue_write', false)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('UNKNOWN_TOOL')
  })

  it('错误文案同时给出两条路：先 describe，或已经取过就直接 call', () => {
    const error = make().reject('mcp__github__issue_write', false)
    expect(error.message).toContain('mcp__github__issue_write')
    expect(error.message).toContain('tool_describe')
    expect(error.message).toContain('tool_call')
  })

  it('describe 过的工具，拒绝文案带上参数签名（必填在前、可选带 ?）', () => {
    const executor = make()
    executor.describe([{
      name: 'web_search',
      description: '查网页',
      parameters: {
        type: 'object',
        properties: { queries: { type: 'array' }, limit: { type: 'number' } },
        required: ['queries'],
      },
    }])
    expect(executor.reject('web_search', false).message).toContain('Parameters: (queries, limit?)')
  })

  it('宽松模式下一律放行', () => {
    const executor = make({ orphanPolicy: 'lenient' })
    expect(executor.reject('mcp__github__issue_write', false)).toBeUndefined()
  })

  it('是纯函数：连续调用结果一致，不因调用次数而变', () => {
    const executor = make()
    const first = executor.reject('mcp__github__issue_write', false)
    const second = executor.reject('mcp__github__issue_write', false)
    expect(first?.message).toBe(second?.message)
    expect(executor.reject('bash', false)).toBeUndefined()
  })
})

describe('DeferExecutor.execute', () => {
  it('没有接上 pipeline 时给出明确错误，而不是静默什么都不做', () => {
    expect(() => make().execute({ calls: [] })).toThrow(/pipeline/i)
  })
})

describe('DeferExecutor.manifest', () => {
  it('按当步工具现算清单，工具集变了清单跟着变', () => {
    const rendered = make().manifest(TOOLS)
    expect(rendered).toContain('mcp__github__issue_write')
    expect(rendered).not.toContain('- bash')
    expect(make().manifest([...TOOLS, tool('extra_tool', '新工具')])).toContain('extra_tool')
  })

  it('桥接工具不进清单，也不计入 deferred', () => {
    const rendered = make().manifest(TOOLS)
    expect(rendered).not.toContain('- tool_call')
    expect(rendered).not.toContain('- tool_describe')
    expect(rendered.split('\n')[0]).toContain('3 resident · 1 deferred')
  })

  it('全部常驻时返回空串，整段自动消失', () => {
    expect(make({ resident: ['*'] }).manifest(TOOLS)).toBe('')
  })

  it('manifestOptions 传给 renderManifest：可关闭签名、截断摘要', () => {
    const web = {
      name: 'web_search',
      description: 'Search the web.',
      parameters: { type: 'object', properties: { queries: { type: 'array' } }, required: ['queries'] },
    }
    expect(new DeferExecutor({ resident: [], bridges: [], manifestOptions: { signatures: false } }).manifest([web]).split('\n')[1])
      .toBe('- web_search — Search the web')
    expect(new DeferExecutor({ resident: [], bridges: [], manifestOptions: { summaryChars: 10 } }).manifest([web]).split('\n')[1])
      .toBe('- web_search(queries) — Search the…')
  })
})
