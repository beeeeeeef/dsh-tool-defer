import { describe, it, expect, vi } from 'vitest'
import {
  TOOL_DEFER_DESCRIPTORS,
  TOOL_DEFER_REMOTE,
  ToolDeferPanel,
  collectCatalog,
  collectSnapshot,
  parseManifestOptions,
  parseOrphanPolicy,
  registerPanel,
  resolveAgentTools,
  sourceOf,
  tallyToolUsage,
} from '../src/panel.js'
import { renderManifest } from '../src/manifest.js'

/** projectToolSchema(def, true) 的投影：name / description / parameters 三个字段。 */
const charOf = tool => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length

describe('sourceOf', () => {
  it('按名字前缀推出来源', () => {
    expect(sourceOf('mcp__github__issue_read')).toBe('mcp:github')
    expect(sourceOf('mcp__my_server__do')).toBe('mcp:my_server')
    expect(sourceOf('ops_grep')).toBe('dsh-ops')
    expect(sourceOf('bash')).toBe('dsh')
  })
})

describe('描述符', () => {
  it('七个 direct 方法：会话/全局方法带参数校验描述符', () => {
    expect(TOOL_DEFER_REMOTE.package).toBe('dsh-tool-defer')
    expect(TOOL_DEFER_DESCRIPTORS.map(item => item.method)).toEqual([
      'snapshot', 'setResident', 'config', 'setPatterns', 'catalog', 'setOrphanPolicy', 'setManifestOptions',
    ])

    const [snapshot, setResident, config, setPatterns, catalog, setOrphanPolicy, setManifestOptions] = TOOL_DEFER_DESCRIPTORS
    expect(snapshot.service).toBe('toolDefer')
    expect(snapshot.namespace).toBe('toolDefer')
    expect(snapshot.parameters[0]).toMatchObject({
      name: 'agent',
      wire: 'agentId',
      source: 'lookup',
      lookup: 'agent',
      codec: { mode: 'strict', typeSymbol: '@deepseek-ai/dsh-session/types#SessionId' },
    })
    expect(setResident.id).toBe('dsh-tool-defer#toolDefer/setResident')
    expect(setResident.invocation).toEqual({ kind: 'direct' })
    expect(setResident.parameters[0]).toBe(snapshot.parameters[0])
    expect(setResident.parameters[1]).toMatchObject({ name: 'patterns', wire: 'patterns', source: 'json' })
    expect(setResident.parameters[1].codec.mode).toBe('strict')

    expect(config.id).toBe('dsh-tool-defer#toolDefer/config')
    expect(config.parameters).toEqual([])
    expect(setPatterns.id).toBe('dsh-tool-defer#toolDefer/setPatterns')
    expect(setPatterns.parameters).toEqual([setResident.parameters[1]])
    expect(catalog.id).toBe('dsh-tool-defer#toolDefer/catalog')
    expect(catalog.parameters).toEqual([])
    expect(setOrphanPolicy.id).toBe('dsh-tool-defer#toolDefer/setOrphanPolicy')
    expect(setOrphanPolicy.parameters[0]).toMatchObject({ name: 'value', wire: 'value', source: 'json' })
    expect(setManifestOptions.id).toBe('dsh-tool-defer#toolDefer/setManifestOptions')
    expect(setManifestOptions.parameters[0]).toMatchObject({ name: 'options', wire: 'options', source: 'json' })

    const { parse } = setResident.parameters[1].codec.create()
    expect(parse(['bash', 'ops_*'])).toEqual(['bash', 'ops_*'])
    expect(() => parse('bash')).toThrow(/array of strings/)
    expect(() => parse([1])).toThrow(/array of strings/)

    const { parse: parsePolicy } = setOrphanPolicy.parameters[0].codec.create()
    expect(parsePolicy('strict')).toBe('strict')
    expect(() => parsePolicy('relaxed')).toThrow(/strict/)

    const { parse: parseManifest } = setManifestOptions.parameters[0].codec.create()
    expect(parseManifest({ signatures: false, summaryChars: 40 })).toEqual({ signatures: false, summaryChars: 40 })
    expect(() => parseManifest('x')).toThrow(/object/)
    expect(() => parseManifest({ summaryChars: -1 })).toThrow(/non-negative/)
  })
})

describe('collectSnapshot', () => {
  it('在 snapshotTools 上补签名、schema 大小、来源、汇总账和切换预览', () => {
    const tools = [
      {
        name: 'bash',
        description: 'shell。more',
        parameters: {
          type: 'object',
          properties: { command: { type: 'string' }, timeout: { type: 'number' } },
          required: ['command'],
        },
      },
      { name: 'ops_grep', description: '搜索', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
      { name: 'mcp__github__issue_read', description: 'Read an issue', parameters: {} },
      { name: 'tool_describe', description: '取参数', parameters: {} },
    ]
    const bridges = ['tool_describe']
    const listed = tools.filter(tool => !bridges.includes(tool.name))
    const manifest = renderManifest(listed, ['bash'])
    const snap = collectSnapshot({ tools, patterns: ['bash'], bridges, manifest, unavailable: ['ghost'] })
    const allChars = tools.reduce((sum, tool) => sum + charOf(tool), 0)
    const currentChars = charOf(tools[0]) + charOf(tools[3]) + manifest.length

    expect(snap.counts).toEqual({ total: 4, resident: 1, bridge: 1, folded: 2 })
    expect(snap.patterns).toEqual(['bash'])
    expect(snap.bridges).toEqual(bridges)
    expect(snap.manifestChars).toBe(manifest.length)
    expect(snap.chars).toEqual({
      all: allChars,
      resident: charOf(tools[0]),
      bridge: charOf(tools[3]),
      manifest: manifest.length,
      current: currentChars,
      saved: allChars - currentChars,
    })
    expect(snap.unavailable).toEqual([{ name: 'ghost', source: 'dsh' }])

    const [bash, grep, issue, describe] = snap.tools
    expect(bash).toMatchObject({
      name: 'bash',
      resident: true,
      pattern: 'bash',
      signature: '(command, timeout?)',
      source: 'dsh',
      description: 'shell。more',
    })
    expect(bash.schemaChars).toBe(charOf(tools[0]))
    expect(grep).toMatchObject({ name: 'ops_grep', resident: false, signature: '(pattern?)', source: 'dsh-ops' })
    expect(issue.source).toBe('mcp:github')

    // 可切换的行带预览：bash 常驻→折叠；grep 折叠→常驻；桥接行不给预览
    expect(bash.preview.resident).toBe(false)
    expect(bash.preview.manifestChars).toBe(renderManifest(listed, []).length)
    expect(bash.foldSaving).toBeGreaterThan(0)
    expect(grep.preview.resident).toBe(true)
    expect(grep.foldSaving).toBeGreaterThan(0)
    expect(describe.preview).toBeUndefined()
    expect(describe.foldSaving).toBeUndefined()
  })

  it('通配符命中的行锁定，不给预览', () => {
    const tools = [{ name: 'ops_grep', description: 'g', parameters: {} }]
    const snap = collectSnapshot({ tools, patterns: ['ops_*'], bridges: [], manifest: '' })
    expect(snap.tools[0]).toMatchObject({ resident: true, pattern: 'ops_*' })
    expect(snap.tools[0].preview).toBeUndefined()
    expect(snap.tools[0].foldSaving).toBeUndefined()
    expect(snap.counts).toEqual({ total: 1, resident: 1, bridge: 0, folded: 0 })
  })
})

describe('resolveAgentTools', () => {
  it('现做一次 resolve，带 modelSelection，取准入工具并释放；差集列入 unavailable', async () => {
    const agent = { model: { current: () => ({ provider: 'p', model: 'm' }) } }
    const bash = { name: 'bash', description: 's', parameters: {} }
    const ops = { name: 'ops_bash', description: 'o', parameters: {} }
    const ghost = { name: 'ghost', description: 'g', parameters: {} }
    const toolSet = {
      view: vi.fn((scope) => scope === agent ? new Map([['bash', bash], ['ops_bash', ops]]) : new Map()),
      dispose: vi.fn(),
    }
    const resolve = vi.fn(async () => toolSet)
    const definitions = vi.fn(() => [bash, ops, ghost])
    const signal = new AbortController().signal

    const view = await resolveAgentTools({ resolve, definitions }, agent, signal)

    expect(resolve).toHaveBeenCalledWith({ agent, modelSelection: { provider: 'p', model: 'm' }, signal })
    expect(toolSet.view).toHaveBeenCalledWith(agent)
    expect(toolSet.dispose).toHaveBeenCalledTimes(1)
    expect(view.tools).toEqual([bash, ops])
    expect(view.unavailable).toEqual(['ghost'])
  })

  it('没有 definitions 时 unavailable 为空', async () => {
    const agent = {}
    const toolSet = { view: vi.fn(() => new Map([['x', { name: 'x' }]])), dispose: vi.fn() }
    const view = await resolveAgentTools({ resolve: async () => toolSet }, agent)
    expect(view.tools.map(tool => tool.name)).toEqual(['x'])
    expect(view.unavailable).toEqual([])
  })

  it('取工具抛错时同样释放 toolSet', async () => {
    const agent = {}
    const toolSet = {
      view: vi.fn(() => { throw new Error('view failed') }),
      dispose: vi.fn(),
    }
    await expect(resolveAgentTools({ resolve: async () => toolSet }, agent)).rejects.toThrow('view failed')
    expect(toolSet.dispose).toHaveBeenCalledTimes(1)
  })
})

describe('tallyToolUsage', () => {
  it('按工具名统计直呼、桥接代调与失败次数，并记录最近时间', () => {
    const events = [
      { type: 'tool/call', time: 10, data: { callId: 'c1', name: 'bash' } },
      { type: 'tool/result', time: 11, data: { message: { toolCallId: 'c1', isError: true } } },
      { type: 'tool/call', time: 12, data: { callId: 'c2', name: 'tool_call' } },
      { type: 'tool/ptc-dispatch', time: 13, data: { name: 'ops_grep', isError: false } },
      { type: 'tool/ptc-dispatch', time: 14, data: { name: 'ops_grep', isError: true } },
      { type: 'assistant/message', time: 15, data: {} },
    ]
    const usage = tallyToolUsage(events)
    expect(usage.tools.bash).toEqual({ calls: 1, errors: 1, lastAt: 10 })
    expect(usage.tools.tool_call).toEqual({ calls: 1, errors: 0, lastAt: 12 })
    expect(usage.tools.ops_grep).toEqual({ calls: 2, errors: 1, lastAt: 14 })
    expect(usage.totals).toEqual({ calls: 4, errors: 2 })
  })
})

describe('collectCatalog', () => {
  it('合并同名工具、累计会话数，并按名单标常驻/桥接/折叠', () => {
    const bash = { name: 'bash', description: 'shell', parameters: {} }
    const ops = { name: 'ops_grep', description: 'grep', parameters: {} }
    const call = { name: 'tool_call', description: 'call', parameters: {} }
    const catalog = collectCatalog({
      globalTools: [bash, call],
      sessions: [{ tools: [bash, ops] }, { tools: [ops] }],
      patterns: ['ops_*', 'bash'],
      bridges: ['tool_call'],
    })

    expect(catalog.counts).toEqual({ total: 3, resident: 2, bridge: 1, folded: 0, sources: 2 })
    const byName = Object.fromEntries(catalog.tools.map(tool => [tool.name, tool]))
    expect(byName.bash).toMatchObject({ resident: true, pattern: 'bash', bridge: false, sessions: 1, source: 'dsh' })
    expect(byName.ops_grep).toMatchObject({ resident: true, pattern: 'ops_*', sessions: 2, source: 'dsh-ops' })
    expect(byName.tool_call).toMatchObject({ bridge: true, sessions: 0 })
    expect(byName.bash.schemaChars).toBeGreaterThan(0)
    expect(byName.bash.signature).toBe('')
  })
})

describe('parseOrphanPolicy / parseManifestOptions', () => {
  it('只接受 strict/lenient 与合法字段', () => {
    expect(parseOrphanPolicy('lenient')).toBe('lenient')
    expect(() => parseOrphanPolicy('other')).toThrow(/orphanPolicy/)
    expect(parseManifestOptions({ signatures: true })).toEqual({ signatures: true })
    expect(parseManifestOptions({ summaryChars: 0 })).toEqual({ summaryChars: 0 })
    expect(parseManifestOptions({})).toEqual({})
    expect(() => parseManifestOptions(null)).toThrow(/object/)
    expect(() => parseManifestOptions({ signatures: 1 })).toThrow(/boolean/)
    expect(() => parseManifestOptions({ summaryChars: 1.5 })).toThrow(/non-negative integer/)
  })
})

describe('ToolDeferPanel', () => {
  it('快照按会话 agent 作用域读工具，setResident 写后返回新快照', async () => {
    let patterns = ['bash']
    const tools = [
      { name: 'bash', description: 'shell', parameters: {} },
      { name: 'read', description: 'read', parameters: {} },
    ]
    const agent = {
      name: 'agent-1',
      session: { snapshotEvents: () => [{ type: 'tool/call', time: 5, data: { callId: 'c1', name: 'bash' } }] },
    }
    const executor = { patterns: () => patterns, manifest: () => '[x]' }
    const settings = { setResident: vi.fn(async (next) => { patterns = [...next] }) }
    const readTools = vi.fn(async () => ({ tools, unavailable: ['ghost'] }))
    const panel = new ToolDeferPanel({ readTools, executor, settings })

    expect(panel.typertRemote).toEqual({ service: panel, serviceKey: 'toolDefer', namespace: 'toolDefer' })
    const first = await panel.snapshot(agent)
    expect(first.counts).toEqual({ total: 2, resident: 1, bridge: 0, folded: 1 })
    expect(first.unavailable).toEqual([{ name: 'ghost', source: 'dsh' }])
    expect(first.usage.tools.bash).toEqual({ calls: 1, errors: 0, lastAt: 5 })
    expect(first.usage.totals).toEqual({ calls: 1, errors: 0 })
    expect(readTools).toHaveBeenLastCalledWith(agent)

    const after = await panel.setResident(agent, ['bash', 'read'])
    expect(settings.setResident).toHaveBeenCalledWith(['bash', 'read'])
    expect(readTools).toHaveBeenLastCalledWith(agent)
    expect(after.counts).toEqual({ total: 2, resident: 2, bridge: 0, folded: 0 })
  })

  it('坏入参在写盘前挡住', async () => {
    const settings = { setResident: vi.fn(async () => {}) }
    const panel = new ToolDeferPanel({
      readTools: () => [],
      executor: { patterns: () => [], manifest: () => '' },
      settings,
    })
    await expect(panel.setResident(undefined, 'bash')).rejects.toThrow(/array of strings/)
    expect(settings.setResident).not.toHaveBeenCalled()
  })

  it('config 读全局配置，setPatterns 校验并写后返回新配置', async () => {
    let patterns = ['bash']
    const executor = { patterns: () => patterns, manifest: () => '' }
    const settings = { setResident: vi.fn(async (next) => { patterns = [...next] }) }
    const readConfig = () => ({ resident: patterns, orphanPolicy: 'strict', defaultResident: ['bash'] })
    const panel = new ToolDeferPanel({ readTools: () => [], executor, settings, readConfig })

    expect(panel.config()).toMatchObject({ resident: ['bash'], orphanPolicy: 'strict', defaultResident: ['bash'] })
    expect(typeof panel.config().docsPath).toBe('string')
    await expect(panel.setPatterns(['ops_*', 1])).rejects.toThrow(/array of strings/)
    expect(settings.setResident).not.toHaveBeenCalled()
    const after = await panel.setPatterns(['bash', 'ops_*'])
    expect(settings.setResident).toHaveBeenCalledWith(['bash', 'ops_*'])
    expect(after.resident).toEqual(['bash', 'ops_*'])
    expect(after.catalog).toEqual({ counts: { total: 0, resident: 0, bridge: 0, folded: 0, sources: 0 }, tools: [] })
  })

  it('setOrphanPolicy / setManifestOptions 校验后写 configEditor，并读回配置', async () => {
    let orphanPolicy = 'strict'
    let manifest = { signatures: true, summaryChars: 0 }
    const executor = { patterns: () => ['bash'], manifest: () => '' }
    const settings = {
      setResident: vi.fn(async () => {}),
      setOrphanPolicy: vi.fn(async (value) => { orphanPolicy = value }),
      setManifestOptions: vi.fn(async (value) => { manifest = { ...manifest, ...value } }),
    }
    const readConfig = () => ({ resident: ['bash'], orphanPolicy, defaultResident: ['bash'], manifest })
    const panel = new ToolDeferPanel({ readTools: () => [], executor, settings, readConfig })

    await expect(panel.setOrphanPolicy('nope')).rejects.toThrow(/orphanPolicy/)
    expect(settings.setOrphanPolicy).not.toHaveBeenCalled()
    await expect(panel.setManifestOptions({ summaryChars: -5 })).rejects.toThrow(/non-negative/)
    expect(settings.setManifestOptions).not.toHaveBeenCalled()

    const afterPolicy = await panel.setOrphanPolicy('lenient')
    expect(settings.setOrphanPolicy).toHaveBeenCalledWith('lenient')
    expect(afterPolicy.orphanPolicy).toBe('lenient')

    const afterManifest = await panel.setManifestOptions({ signatures: false, summaryChars: 80 })
    expect(settings.setManifestOptions).toHaveBeenCalledWith({ signatures: false, summaryChars: 80 })
    expect(afterManifest.manifest).toEqual({ signatures: false, summaryChars: 80 })
  })

  it('catalog 合并全局视角与各会话准入工具，按当前名单标状态', async () => {
    const tools = {
      bash: { name: 'bash', description: 'shell', parameters: {} },
      ops_grep: { name: 'ops_grep', description: 'grep', parameters: {} },
      tool_call: { name: 'tool_call', description: 'call', parameters: {} },
    }
    const agentA = { id: 'a' }
    const agentB = { id: 'b' }
    const readTools = vi.fn(async (agent) => {
      if (agent === undefined) return { tools: [tools.bash, tools.tool_call], unavailable: [] }
      if (agent === agentA) return { tools: [tools.bash, tools.ops_grep], unavailable: [] }
      return { tools: [tools.ops_grep], unavailable: [] }
    })
    const executor = { patterns: () => ['ops_*'], manifest: () => '' }
    const panel = new ToolDeferPanel({
      readTools,
      executor,
      settings: {},
      listAgents: () => [agentA, agentB],
    })

    const catalog = await panel.catalog()
    expect(catalog.counts).toEqual({ total: 3, resident: 1, bridge: 1, folded: 1, sources: 2 })
    const byName = Object.fromEntries(catalog.tools.map(tool => [tool.name, tool]))
    expect(byName.bash).toMatchObject({ resident: false, bridge: false, sessions: 1 })
    expect(byName.ops_grep).toMatchObject({ resident: true, pattern: 'ops_*', sessions: 2 })
    expect(byName.tool_call).toMatchObject({ bridge: true, sessions: 0 })
  })
})

describe('registerPanel', () => {
  it('有 typert 时提供 toolDefer 服务并注册 host 描述符', () => {
    const provide = vi.fn()
    const register = vi.fn()
    let callback
    const ctx = {
      inject: vi.fn((names, next) => {
        expect(names).toEqual(['typert'])
        callback = next
      }),
    }
    registerPanel(ctx, { readTools: () => [], executor: {}, settings: {} })
    callback({ provide, typert: { register } })

    expect(provide).toHaveBeenCalledTimes(1)
    expect(provide.mock.calls[0][0]).toBe('toolDefer')
    expect(provide.mock.calls[0][1]).toBeInstanceOf(ToolDeferPanel)
    expect(register).toHaveBeenCalledWith({
      package: 'dsh-tool-defer',
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: TOOL_DEFER_DESCRIPTORS,
    })
  })

  it('没有 inject 的 ctx 直接跳过', () => {
    expect(() => registerPanel({}, {})).not.toThrow()
  })
})
