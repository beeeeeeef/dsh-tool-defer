/**
 * 活体自检：从最近的会话日志核对插件是否真的在工作。
 * 只读会话日志，不改任何东西。
 * 用法：node tools/check-live.mjs [--session <日志路径>]
 *
 * 读的是 `~/.dsh/sessions/*\/<session>/session.v4.jsonl.zstd`；它是多帧拼接的 zstd
 * （每次 append 一帧），Node 的 zstdDecompressSync 只解第一帧，所以按帧魔数切开逐段解。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const WANTED = ['tool/ptc-dispatch-start', 'tool/ptc-dispatch']

/** 解压一份多帧 zstd 会话日志。 */
function decompressAll(file) {
  const buf = readFileSync(file)
  const starts = []
  let index = 0
  while (true) {
    const at = buf.indexOf(MAGIC, index)
    if (at === -1) break
    starts.push(at)
    index = at + MAGIC.length
  }
  let text = ''
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      text += zstdDecompressSync(buf.subarray(starts[i], end)).toString('utf8')
    } catch { /* 误判的魔数，跳过 */ }
  }
  return text
}

/** 找最近写过的会话日志。 */
function latestLog() {
  const root = join(homedir(), '.dsh', 'sessions')
  let best
  for (const dir of readdirSync(root)) {
    let entries
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const file = join(root, dir, entry.name, 'session.v4.jsonl.zstd')
      try {
        const mtime = statSync(file).mtimeMs
        if (best === undefined || mtime > best.mtime) best = { file, mtime }
      } catch { /* 没有日志的会话目录 */ }
    }
  }
  return best?.file
}

const overrideIndex = process.argv.indexOf('--session')
const file = overrideIndex === -1 ? latestLog() : process.argv[overrideIndex + 1]
if (file === undefined) {
  console.error('没有找到会话日志')
  process.exit(1)
}

const events = []
for (const line of decompressAll(file).split('\n')) {
  if (line === '') continue
  try { events.push(JSON.parse(line)) } catch { /* 截断的尾行 */ }
}

const headers = events.filter(event => event.type === 'request/header')
const tools = headers.at(-1)?.data?.header?.tools ?? []
const ptc = events.filter(event => WANTED.includes(event.type))
const fabricated = events.filter(event => event.type === 'tool/call' && String(event.data?.callId).includes(':defer:'))
const pluginRows = events.filter(event => String(event.type).startsWith('plugin:'))

console.log(`日志      ${file}`)
console.log(`事件      ${events.length} 条，请求 ${headers.length} 次`)
console.log(`工具      ${tools.length} 个：${tools.map(tool => tool.name).join(' ')}`)
console.log(`体积      ${JSON.stringify(tools).length} 字符`)
console.log(`PTC 事件  ${ptc.length} 条（代调 ${ptc.filter(event => event.type === 'tool/ptc-dispatch-start').length} 次）`)
console.log(`伪造记录  ${fabricated.length} 条（应为 0）`)
console.log(`插件记录  ${pluginRows.length} 条（历史修复留下的 shadow-call）`)

if (tools.length === 0) console.log('⚠ 这个会话还没有发过请求，换一个日志再看')
