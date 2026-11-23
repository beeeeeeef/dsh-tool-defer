import { describe, it, expect } from 'vitest'
import { name, inject, apply } from '../src/index.js'

describe('插件入口契约', () => {
    it('导出 Cordis 约定的三个名字：name / inject / apply', () => {
        expect(name).toBe('tool-defer')
        expect(inject).toEqual(['tools'])
        expect(typeof apply).toBe('function')
    })

    it('apply 能被调用且不抛错', () => {
        // 骨架阶段什么都不做，这里只保证入口签名可用。
        expect(() => apply({})).not.toThrow()
    })
})