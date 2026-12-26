import { describe, it, expect } from 'vitest'
import { renderManifest } from '../src/manifest.js'

/** 造一个只带名字和描述的工具对象，够 manifest 用。 */
const tool = (name, description) => ({ name, description })

const HEADER = (r, d) =>
  `[tool-defer v1] ${r} resident · ${d} deferred. Calling a deferred tool by its own name is rejected. Call tool_describe(name) for parameters, then tool_call(name, args).`

describe('renderManifest', () => {
  it('首行给出计数和使用指引', () => {
    const text = renderManifest(
      [tool('bash', '执行 shell 命令'), tool('mcp__github__issue_write', '创建或更新 issue')],
      ['bash'],
    )
    expect(text.split('\n')[0]).toBe(HEADER(1, 1))
  })

  it('每个折叠工具一行：真名 + 破折号 + 用途', () => {
    const text = renderManifest(
      [tool('bash', '执行 shell 命令'), tool('mcp__github__issue_write', '创建或更新 issue')],
      ['bash'],
    )
    expect(text).toContain('- mcp__github__issue_write — 创建或更新 issue')
  })

  it('全部常驻时整段消失', () => {
    expect(renderManifest([tool('bash', 'x'), tool('read', 'y')], ['bash', 'read'])).toBe('')
  })

  it('按名字排序，与输入顺序无关', () => {
    const text = renderManifest([tool('charlie', 'c'), tool('alpha', 'a'), tool('bravo', 'b')], [])
    const names = text.split('\n').slice(1).map(line => line.slice(2).split(' — ')[0])
    expect(names).toEqual(['alpha', 'bravo', 'charlie'])
  })

  it('用途只取第一句', () => {
    const text = renderManifest([tool('x', '第一句。第二句不该出现')], [])
    expect(text).toContain('- x — 第一句')
    expect(text).not.toContain('第二句')
  })

  it('首句很长也不截断、不加省略号', () => {
    const long = 'a'.repeat(40)
    const line = renderManifest([tool('y', long)], []).split('\n')[1]
    expect(line).toBe(`- y — ${long}`)
    expect(line).not.toContain('…')
  })

  it('没有描述时只列名字，不留破折号', () => {
    const text = renderManifest([tool('read', '')], [])
    expect(text).toBe(`${HEADER(0, 1)}\n- read`)
  })

  it('描述只有空白也当没有描述', () => {
    expect(renderManifest([tool('read', '   \n  ')], [])).toBe(`${HEADER(0, 1)}\n- read`)
  })

  it('同样输入连续渲染两次逐字节相同', () => {
    const tools = [tool('b', 'bb'), tool('a', 'aa')]
    expect(renderManifest(tools, [])).toBe(renderManifest(tools, []))
  })

  it('参数签名只列参数名：必填在前、可选带 ?', () => {
    const web = {
      name: 'web_search',
      description: 'Search the web.',
      parameters: { type: 'object', properties: { count: { type: 'number' }, queries: { type: 'array' } }, required: ['queries'] },
    }
    expect(renderManifest([web], []).split('\n')[1]).toBe('- web_search(queries, count?) — Search the web')
  })

  it('没有参数的工具不带括号', () => {
    const acp = { name: 'acp_status', description: '', parameters: { type: 'object', properties: {} } }
    expect(renderManifest([acp], []).split('\n')[1]).toBe('- acp_status')
  })

  it('参数超过 8 个时截断，必填仍排在最前', () => {
    const properties = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}`, { type: 'string' }]))
    const many = { name: 'many', description: 'x', parameters: { type: 'object', properties, required: ['p9'] } }
    expect(renderManifest([many], []).split('\n')[1]).toBe('- many(p9, p0?, p1?, p2?, p3?, p4?, p5?, p6?, …) — x')
  })
  it('signatures:false 去掉参数签名，保留名字与用途', () => {
    const web = { name: 'web_search', description: 'Search the web.', parameters: { type: 'object', properties: { queries: { type: 'array' } }, required: ['queries'] } }
    expect(renderManifest([web], [], { signatures: false }).split('\n')[1]).toBe('- web_search — Search the web')
  })

  it('summaryChars 截断描述首句并补省略号，0 表示不截断', () => {
    const long = tool('y', 'x'.repeat(30) + '。尾巴')
    expect(renderManifest([long], [], { summaryChars: 10 }).split('\n')[1]).toBe(`- y — ${'x'.repeat(10)}…`)
    expect(renderManifest([long], [], { summaryChars: 0 }).split('\n')[1]).toBe(`- y — ${'x'.repeat(30)}`)
    expect(renderManifest([long], [], { summaryChars: 100 }).split('\n')[1]).toBe(`- y — ${'x'.repeat(30)}`)
  })
})