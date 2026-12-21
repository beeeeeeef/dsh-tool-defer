/**
 * 会话账本：把 ~/.dsh/sessions 下的会话日志汇总成可比的数字。
 * 只读，不改任何东西。用法：node tools/ledger.mjs [--json out.json]
 *
 * 关键指标：
 *   tools      每次请求头部带的工具数 / 字符数（折叠插件该它变小）
 *   in/out     累计输入、输出 token
 *   cacheHit   缓存命中占输入的比例（cacheReadTokens / (inputTokens + cacheReadTokens)）
 *   calls      tool/call 次数，以及其中走桥接（tool_call/tool_describe）的比例
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 解压多帧 zstd（日志每 append 一帧）。 */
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
    try {
      text += zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8')
    } catch { /* 误判的魔数 */ }
  }
  return text
}

/** 单份会话日志 → 一行指标。 */
function measure(file) {
  const events = []
  for (const line of decompressAll(file).split('\n')) {
    if (line === '') continue
    try { events.push(JSON.parse(line)) } catch { /* 截断的尾行 */ }
  }
  const headers = events.filter(event => event.type === 'request/header')
  const sizes = headers.map(event => {
    const tools = event.data?.header?.tools ?? []
    return { count: tools.length, chars: JSON.stringify(tools).length }
  })
  const usages = events.filter(event => event.data?.usage).map(event => event.data.usage)
  const sum = key => usages.reduce((total, usage) => total + (usage[key] ?? 0), 0)
  const calls = events.filter(event => event.type === 'tool/call')
  const byName = {}
  for (const event of calls) {
    const name = event.data?.name ?? '?'
    byName[name] = (byName[name] ?? 0) + 1
  }
  const times = events.map(event => event.time).filter(time => typeof time === 'number')
  return {
    session: file.split(/[\\/]/).at(-2),
    project: file.split(/[\\/]/).at(-3),
    first: times.length > 0 ? new Date(Math.min(...times)).toISOString() : null,
    last: times.length > 0 ? new Date(Math.max(...times)).toISOString() : null,
    events: events.length,
    requests: headers.length,
    toolCountFirst: sizes[0]?.count ?? 0,
    toolCountLast: sizes.at(-1)?.count ?? 0,
    toolCharsFirst: sizes[0]?.chars ?? 0,
    toolCharsLast: sizes.at(-1)?.chars ?? 0,
    input: sum('inputTokens'),
    cacheRead: sum('cacheReadTokens'),
    cacheWrite: sum('cacheWriteTokens'),
    output: sum('outputTokens'),
    calls: calls.length,
    bridge: (byName.tool_call ?? 0) + (byName.tool_describe ?? 0),
    ptc: events.filter(event => String(event.type).startsWith('tool/ptc')).length,
    turns: events.filter(event => event.type === 'turn/start').length,
    top: Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 5)
  }
}

const root = join(homedir(), '.dsh', 'sessions')
const rows = []
for (const project of readdirSync(root)) {
  const projectDir = join(root, project)
  let entries
  try { entries = readdirSync(projectDir, { withFileTypes: true }) } catch { continue }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(projectDir, entry.name, 'session.v4.jsonl.zstd')
    try { if (statSync(file).size < 64) continue } catch { continue }
    try { rows.push(measure(file)) } catch (error) { console.error('skip', file, error.message) }
  }
}

rows.sort((a, b) => String(a.first).localeCompare(String(b.first)))
const jsonIndex = process.argv.indexOf('--json')
if (jsonIndex !== -1) writeFileSync(process.argv[jsonIndex + 1], JSON.stringify(rows, null, 2))

const pct = (a, b) => (b === 0 ? '—' : `${((a / b) * 100).toFixed(1)}%`)
console.log('会话数', rows.length, '\n')
for (const row of rows) {
  const hit = row.cacheRead + row.input === 0 ? 0 : row.cacheRead / (row.cacheRead + row.input)
  console.log(
    `${(row.first ?? '').slice(0, 16).replace('T', ' ')}  ${String(row.project).replace(/^--|--$/g, '').slice(0, 34).padEnd(34)}`,
    `req ${String(row.requests).padStart(3)}`,
    `tools ${String(row.toolCountFirst).padStart(3)}→${String(row.toolCountLast).padStart(3)}`,
    `chars ${String(row.toolCharsFirst).padStart(6)}→${String(row.toolCharsLast).padStart(6)}`,
    `in ${String(row.input).padStart(8)}`,
    `hit ${pct(row.cacheRead, row.cacheRead + row.input).padStart(6)}`,
    `out ${String(row.output).padStart(7)}`,
    `calls ${String(row.calls).padStart(4)}`,
    `bridge ${String(row.bridge).padStart(3)}`,
    `ptc ${String(row.ptc).padStart(3)}`
  )
}
