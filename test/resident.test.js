import { describe, it, expect } from 'vitest'
import { matchesResident } from '../src/resident.js'

describe('matchesResident', () => {
    it('精确名命中', () => {
        expect(matchesResident('bash', ['bash'])).toBe(true)
    })

    it('不在名单里就不命中', () => {
        expect(matchesResident('mcp__github__issue_write', ['bash', 'read'])).toBe(false)
    })

    it('前缀通配命中', () => {
        // 本机 dsh-ops 把官方文件工具换成了 ops_* 实现，名单要靠通配覆盖整批
        expect(matchesResident('ops_read_files', ['ops_*'])).toBe(true)
        expect(matchesResident('ops_grep', ['ops_*'])).toBe(true)
    })

    it('通配不能跨前缀误伤', () => {
        expect(matchesResident('mcp__ops__thing', ['ops_*'])).toBe(false)
    })

    it('大小写敏感', () => {
        expect(matchesResident('Bash', ['bash'])).toBe(false)
    })

    it('空名单谁都不常驻', () => {
        expect(matchesResident('bash', [])).toBe(false)
    })

    it('多个模式里任意一个命中即可', () => {
        expect(matchesResident('job_list', ['bash', 'job_*', 'skill'])).toBe(true)
    })
})