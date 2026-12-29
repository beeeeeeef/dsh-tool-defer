import { describe, it, expect } from 'vitest'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DeferExecutor } from '../src/executor.js'

/** 造一个够过滤 / 清单用的工具定义（这里不走 ToolEntries.register 的校验，只经 include 进来源）。 */
const tool = (name, description = '') => ({
  name,
  description,
  parameters: { type: 'object', additionalProperties: false, properties: {} },
})

/** 把一组工具包成 `ctx.tools.setRoot` 会交进来的那种 {get, getAll} 来源。 */
const sourceFrom = tools => ({
  get: name => tools.find(item => item.name === name),
  getAll: () => tools,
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

const make = (overrides = {}, tools = TOOLS) => {
  const executor = new DeferExecutor({ resident: RESIDENT, bridges: BRIDGES, ...overrides })
  const dispose = executor.include(sourceFrom(tools))
  return Object.assign(executor, { dispose })
}

describe('DeferExecutor.get / getAll（模型声明过滤 vs 原生查表契约）', () => {
  it('getAll 只列常驻和桥接，且常驻在前、桥接在后，各自按名字排序', () => {
    expect(make().getAll().map(s => s.name)).toEqual([
      'bash', 'ops_grep', 'read',
      'tool_call', 'tool_describe',
    ])
  })

  it('被折叠的工具不出现在 getAll 里', () => {
    expect(make().getAll().map(s => s.name)).not.toContain('mcp__github__issue_write')
  })

  it('get 不按名单过滤：折叠工具也返回完整注册项（与原生根注册表同契约）', () => {
    const executor = make()
    expect(executor.get('bash').name).toBe('bash')
    expect(executor.get('ops_grep').name).toBe('ops_grep')
    expect(executor.get('tool_call').name).toBe('tool_call')
    expect(executor.get('mcp__github__issue_write')).toBe(TOOLS[1])
    expect(executor.get('mcp__github__issue_write')).toBe(executor.lookup('mcp__github__issue_write'))
    expect(executor.offered('mcp__github__issue_write')).toBe(false)
    expect(executor.offered('bash')).toBe(true)
  })

  it('getAll 不修改来源里的工具数组', () => {
    const before = TOOLS.map(t => t.name)
    make().getAll()
    expect(TOOLS.map(t => t.name)).toEqual(before)
    expect(TOOLS[0]).toBe(TOOLS[0])
  })

  it('常驻名单为空时只剩桥接工具', () => {
    expect(make({ resident: [] }).getAll().map(s => s.name)).toEqual(['tool_call', 'tool_describe'])
  })

  it('桥接工具没有注册时不会被凭空发出去', () => {
    const executor = make({}, [tool('bash', 'shell')])
    expect(executor.getAll().map(s => s.name)).toEqual(['bash'])
  })

  it('scope 原样传给来源：按作用域可见的工具集过滤', () => {
    const seen = []
    const all = [tool('bash'), tool('secret')]
    const executor = new DeferExecutor({ resident: ['bash'], bridges: [] })
    executor.include({
      get: (name, scope) => all.find(t => t.name === name && (scope === 'agent-a' || scope === undefined)),
      getAll: (scope) => { seen.push(scope); return all },
    })
    expect(executor.getAll('agent-a').map(t => t.name)).toEqual(['bash'])
    expect(seen).toContain('agent-a')
  })
})

describe('DeferExecutor.lookup / allTools（未过滤视图）', () => {
  it('lookup 能查到被折叠的工具', () => {
    expect(make().lookup('mcp__github__issue_write')?.name).toBe('mcp__github__issue_write')
  })

  it('allTools 列全部可见工具，包括折叠与桥接', () => {
    expect(make().allTools().map(t => t.name).sort()).toEqual([...TOOLS.map(t => t.name)].sort())
  })

  it('lookup 查不到不存在的名字', () => {
    expect(make().lookup('nope')).toBeUndefined()
  })
})

describe('DeferExecutor 作为 ToolRegistry 的 register / include', () => {
  it('include 是活的：来源后来新增的工具下一次查询可见，dispose 后消失', () => {
    const tools = [tool('bash')]
    const executor = new DeferExecutor({ resident: ['bash', 'later'], bridges: [] })
    const dispose = executor.include(sourceFrom(tools))
    expect(executor.getAll().map(t => t.name)).toEqual(['bash'])
    tools.push(tool('later'))
    expect(executor.getAll().map(t => t.name)).toEqual(['bash', 'later'])
    dispose()
    expect(executor.getAll()).toEqual([])
  })

  it('register 能注册工具：get 原样返回，getAll 仍按常驻名单过滤，反注册后消失', () => {
    const echo = defineTool({
      name: 'echo',
      description: 'echo',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {} },
        render: () => [],
      },
      execute: async () => ({}),
    })
    const executor = new DeferExecutor({ resident: [], bridges: [] })
    const dispose = executor.register(echo)
    expect(executor.get('echo')).toBe(echo)
    expect(executor.getAll()).toEqual([])
    expect(executor.lookup('echo')).toBe(echo)
    expect(executor.allTools().map(t => t.name)).toEqual(['echo'])
    dispose()
    expect(executor.lookup('echo')).toBeUndefined()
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
