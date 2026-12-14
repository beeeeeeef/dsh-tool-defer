/**
 * 开发者工具：从最近的会话日志里取出真实工具列表，渲染 manifest 预览。
 * 只读，不改任何会话或配置。
 * 用法：node tools/preview.mjs [--lines 20]
 *
 * 注意：会话日志是「多帧拼接」的 zstd 文件（每次 append 一帧），
 * Node 的 zstdDecompressSync 只解第一帧，所以这里按帧魔数切开逐段解。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { renderManifest } from '../src/manifest.js'

/** 默认常驻名单，与设计文档 §4.5 保持一致。 */
const RESIDENT = [
  'bash', 'pwsh', 'read', 'write', 'edit', 'grep', 'glob',
  'todo_write', 'ask_user_question', 'job_*', 'present', 'skill',
  'working_directory', 'ops_*',
]

/** zstd 帧魔数。 */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 递归收集所有会话日志，按修改时间从新到旧。 */
function sessionLogs() {
  const root = join(homedir(), '.dsh', 'sessions')
  const out = []
  for (const dir of readdirSync(root)) {
    let entries
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const file = join(root, dir, entry.name, 'session.v4.jsonl.zstd')
      try { out.push({ file, mtime: statSync(file).mtimeMs }) } catch { /* 该会话没有日志 */ }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).map(x => x.file)
}

/** 按帧魔数切开并逐段解压。 */
function decompressAll(file) {
  const buf = readFileSync(file)
  const starts = []
  for (let i = 0; ;) {
    const idx = buf.indexOf(MAGIC, i)
    if (idx === -1) break
    starts.push(idx)
    i = idx + MAGIC.length
  }
  let text = ''
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length
    try { text += zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8') } catch { /* 误判的魔数，跳过 */ }
  }
  return text
}

/** 从一份日志里取第一份带工具列表的 request/header。 */
function toolsOf(file) {
  for (const line of decompressAll(file).split('\n')) {
    if (line === '') continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type !== 'request/header') continue
    const tools = event.data?.header?.tools
    if (Array.isArray(tools) && tools.length > 0) {
      return tools.map(t => ({ name: t.name, description: t.description ?? '' }))
    }
  }
  return undefined
}

const limitIndex = process.argv.indexOf('--lines')
const limit = limitIndex === -1 ? 12 : Number(process.argv[limitIndex + 1])

let tools
let source
for (const file of sessionLogs()) {
  tools = toolsOf(file)
  if (tools !== undefined) { source = file; break }
}
if (tools === undefined) {
  console.error('没有找到带工具列表的会话日志')
  process.exit(1)
}

const text = renderManifest(tools, RESIDENT)
const rows = text === '' ? [] : text.split('\n')

console.log(rows.slice(0, limit).join('\n'))
console.log('...')
console.log(`来源  ${source}`)
console.log(`工具  ${tools.length} 个`)
console.log(`清单  ${rows.length} 行 / ${text.length} 字符`)
