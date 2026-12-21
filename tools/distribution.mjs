/**
 * 二次分析：从会话日志里取每次请求的输入 token，做分布与分期对比。
 * 只读。用法：node tools/distribution.mjs
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const CUTOVER = Date.parse('2026-12-13T00:00:00Z')

function decompressAll(file) {
  const buf = readFileSync(file)
  const starts = []
  let cursor = 0
  while (true) {
    const at = buf.indexOf(MAGIC, cursor)
    if (at === -1) break
    starts.push(at)
    cursor = at + MAGIC.length
  }
  let text = ''
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    try { text += zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8') } catch { /* skip */ }
  }
  return text
}

const root = join(homedir(), '.dsh', 'sessions')
const sample = { before: [], after: [] }
const toolChars = { before: [], after: [] }
for (const project of readdirSync(root)) {
  let entries
  try { entries = readdirSync(join(root, project), { withFileTypes: true }) } catch { continue }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(root, project, entry.name, 'session.v4.jsonl.zstd')
    try { if (statSync(file).size < 64) continue } catch { continue }
    let events
    try {
      events = decompressAll(file).split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
    } catch { continue }
    const firstTime = events.find(event => typeof event.time === 'number')?.time ?? 0
    const bucket = firstTime < CUTOVER ? 'before' : 'after'
    for (const event of events) {
      if (event.type === 'request/header') {
        toolChars[bucket].push(JSON.stringify(event.data?.header?.tools ?? []).length)
      }
      if (event.data?.usage?.inputTokens) sample[bucket].push(event.data.usage.inputTokens)
    }
  }
}

const quantile = (list, q) => {
  if (list.length === 0) return 0
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
}

for (const bucket of ['before', 'after']) {
  const values = sample[bucket]
  const chars = toolChars[bucket]
  const over = threshold => values.filter(value => value > threshold).length
  console.log(`\n== ${bucket} tool-defer（请求 ${values.length} 次）`)
  console.log(`工具块字符    中位 ${quantile(chars, 0.5)}  最小 ${Math.min(...chars)}  最大 ${Math.max(...chars)}`)
  console.log(`单请求输入    中位 ${quantile(values, 0.5)}  p90 ${quantile(values, 0.9)}  p99 ${quantile(values, 0.99)}  最大 ${Math.max(...values)}`)
  console.log(`超过 100k     ${over(100_000)} 次 (${((over(100_000) / values.length) * 100).toFixed(1)}%)`)
  console.log(`超过 300k     ${over(300_000)} 次 (${((over(300_000) / values.length) * 100).toFixed(1)}%)`)
  console.log(`超过 600k     ${over(600_000)} 次 (${((over(600_000) / values.length) * 100).toFixed(1)}%)`)
  console.log(`输入合计      ${values.reduce((a, b) => a + b, 0).toLocaleString()}`)
}
