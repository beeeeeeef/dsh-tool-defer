import { describe, it, expect, vi } from 'vitest'
import { createSettings, SettingsUnavailableError, snapshotTools } from '../src/settings.js'

/** 假 ctx：只提供 configEditor 与 fiber.entry。 */
const fakeCtx = ({ editor, entry } = {}) => ({
  get: name => name === 'configEditor' ? editor : undefined,
  ...entry === undefined ? {} : { fiber: { entry } },
})

const entry = { options: { id: 'tool-defer', name: 'dsh-tool-defer' } }

describe('createSettings', () => {
  it('setResident 走 configEditor.edit，并保留其它字段', async () => {
    const calls = []
    const editor = { edit: async (target, change) => { calls.push({ target, change }) } }
    const settings = createSettings(fakeCtx({ editor, entry }), { readResident: () => ['bash'] })
    await settings.setResident(['bash', 'ops_*', 'bash'])
    expect(calls[0].target).toBe(entry)
    // change 基于当前行配置派生新配置
    expect(calls[0].change({ orphanPolicy: 'lenient' })).toEqual({
      orphanPolicy: 'lenient',
      resident: ['bash', 'ops_*'],
    })
  })

  it('toggleResident 加入/移除单个名字，重复操作不发写入', async () => {
    const edit = vi.fn(async () => {})
    let current = ['bash']
    const settings = createSettings(fakeCtx({ editor: { edit }, entry }), { readResident: () => current })

    current = await settings.toggleResident('ops_grep', true)
    expect(current).toEqual(['bash', 'ops_grep'])
    expect(edit).toHaveBeenCalledTimes(1)

    // 已经在名单里，再"加入"不写盘
    current = await settings.toggleResident('ops_grep', true)
    expect(edit).toHaveBeenCalledTimes(1)

    current = await settings.toggleResident('ops_grep', false)
    expect(current).toEqual(['bash'])
    expect(edit).toHaveBeenCalledTimes(2)
  })

  it('没有 configEditor 时明确报错，不静默假装保存', async () => {
    const settings = createSettings(fakeCtx({ entry }), { readResident: () => [] })
    await expect(settings.setResident(['bash'])).rejects.toBeInstanceOf(SettingsUnavailableError)
  })

  it('没有插件行时也明确报错', async () => {
    const settings = createSettings(fakeCtx({ editor: { edit: async () => {} } }), { readResident: () => [] })
    await expect(settings.setResident(['bash'])).rejects.toBeInstanceOf(SettingsUnavailableError)
  })

  it('编辑器拒绝时把原因透传出去', async () => {
    const editor = { edit: async () => { throw new Error('a higher layer overrides this value') } }
    const settings = createSettings(fakeCtx({ editor, entry }), { readResident: () => [] })
    await expect(settings.setResident(['bash'])).rejects.toThrow(/higher layer/)
  })

  it('setOrphanPolicy / setManifestOptions 也走 configEditor.edit，保留其它字段', async () => {
    const calls = []
    const editor = { edit: async (target, change) => { calls.push({ target, change }) } }
    const settings = createSettings(fakeCtx({ editor, entry }), { readResident: () => ['bash'] })

    await settings.setOrphanPolicy('lenient')
    expect(calls[0].target).toBe(entry)
    expect(calls[0].change({ resident: ['bash'] })).toEqual({ resident: ['bash'], orphanPolicy: 'lenient' })

    await settings.setManifestOptions({ signatures: false })
    expect(calls[1].change({ manifest: { summaryChars: 20 } })).toEqual({ manifest: { summaryChars: 20, signatures: false } })
    expect(calls[1].change({})).toEqual({ manifest: { signatures: false } })
  })
})

describe('snapshotTools', () => {
  const tools = [
    { name: 'bash', description: 'shell' },
    { name: 'ops_grep', description: '搜索' },
    { name: 'mcp__github__issue_read', description: 'Read an issue' },
    { name: 'tool_call', description: 'bridge' },
  ]

  it('逐行标出是否常驻、命中了哪条模式、是不是桥接', () => {
    const snapshot = snapshotTools({ tools, patterns: ['bash', 'ops_*'], bridges: ['tool_call'], manifest: '[x]' })
    expect(snapshot.counts).toEqual({ total: 4, resident: 2, deferred: 2 })
    expect(snapshot.tools[1]).toMatchObject({ name: 'ops_grep', resident: true, pattern: 'ops_*' })
    expect(snapshot.tools[2]).toMatchObject({ name: 'mcp__github__issue_read', resident: false })
    expect(snapshot.tools[2].pattern).toBeUndefined()
    expect(snapshot.tools[3].bridge).toBe(true)
    expect(snapshot.manifest).toBe('[x]')
  })

  it('空名单时全部算折叠', () => {
    const snapshot = snapshotTools({ tools, patterns: [], bridges: [], manifest: '' })
    expect(snapshot.counts).toEqual({ total: 4, resident: 0, deferred: 4 })
  })
})
