import { describe, it, expect, vi } from 'vitest'
import { apply, inject, name } from '../src/index.js'

describe('插件入口契约', () => {
    it('导出 Cordis 约定的三个名字：name / inject / apply', () => {
        expect(name).toBe('tool-defer')
        expect(inject).toEqual(['tools', 'systemPrompt', 'agents'])
        expect(typeof apply).toBe('function')
    })

    it('apply 能被调用且不抛错', () => {
        const ctx = {
            systemPrompt: { getSectionOrder: () => 0, section: vi.fn() },
            tools: { register: vi.fn(), setExecutor: vi.fn(), get: () => undefined, definitions: () => [] },
        }
        expect(() => apply(ctx)).not.toThrow()
    })
})
