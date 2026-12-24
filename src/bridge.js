/**
 * 桥接工具：模型与"被折叠的工具"之间唯一的两条通道。
 *
 * - `tool_describe`：按名字取完整定义（描述 + 参数 schema）。
 * - `tool_call`：按名字代调，参数原样转给真工具。
 *
 * 两个工具都必须在每一轮发给模型，因此它们在 `DeferExecutor.describe` 里
 * 被强制保留，且 `reject` 对它们永远放行。
 *
 * @module dsh-tool-defer/bridge
 */
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'

/** 取参数的工具名。 */
export const TOOL_DESCRIBE = 'tool_describe'

/** 代调用的工具名。 */
export const TOOL_CALL = 'tool_call'

/** 单次 describe 的名字上限，超出直接报错而不是静默截断。 */
const MAX_DESCRIBE_NAMES = 10

/**
 * 造 `tool_describe` 的定义。
 *
 * 只读取当步准入集合里的工具（`exec.toolSet`），所以不会描述一个"这步根本调不动"的工具；
 * 不认识的名字单独收集起来回给模型，而不是让整次调用失败。
 * @param {import('@deepseek-ai/cordis').Context} ctx 提供 `tools` 注册表的上下文。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} 注册用的工具定义。
 */
export function createDescribeTool(ctx) {
  return defineTool({
    name: TOOL_DESCRIBE,
    description: 'Read the description and full parameter schema of tools whose schemas were not sent to you. '
      + 'Call this before tool_call when you are about to use a tool you have not described yet.',
    parameters: {
      names: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: `Tool names to describe, 1–${MAX_DESCRIBE_NAMES} per call.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          missing: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // 纯读操作，可以和同批调用并行。
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.names.length > MAX_DESCRIBE_NAMES) {
        throw new Error(`tool_describe accepts at most ${MAX_DESCRIBE_NAMES} names per call`)
      }
      const found = []
      const missing = []
      for (const name of new Set(args.names)) {
        const definition = ctx.tools.get(name, exec.agent, exec.toolSet)
        if (definition === undefined) missing.push(name)
        else found.push(projectToolSchema(definition, false))
      }
      const blocks = found.map(schema => JSON.stringify(schema, undefined, 2))
      if (missing.length > 0) {
        blocks.push(`Not available in this step: ${missing.join(', ')}. `
          + 'Check the tool list; a tool may also be unavailable when its condition is not met.')
      }
      return { text: blocks.join('\n\n'), missing }
    },
  })
}

/**
 * 归一化 `tool_call` 的内层参数：对象放行、字符串按 JSON 解析、空串当空对象。
 * 上游模型常把内层参数序列化成字符串（`"{\"a\":1}"`），这里统一收口。
 * @param {unknown} value 模型给的内层参数。
 * @param {string} name 目标工具名，只用于报错文案。
 * @returns {Record<string, unknown>} 交给真工具的参数对象。
 */
function parseArguments(value, name) {
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return {}
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`tool_call("${name}"): arguments is not valid JSON: ${text.slice(0, 200)}`)
    }
    return asArgumentsObject(parsed, name)
  }
  return asArgumentsObject(value ?? {}, name)
}

/**
 * 断言内层参数是一个普通对象。
 * @param {unknown} value 候选参数。
 * @param {string} name 目标工具名，只用于报错文案。
 * @returns {Record<string, unknown>} 同一个对象。
 */
function asArgumentsObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`tool_call("${name}"): arguments must be an object, got `
      + `${Array.isArray(value) ? 'array' : typeof value}`)
  }
  return value
}

/**
 * 目标工具的入参校验失败时，补一句去哪拿准确 schema。
 * 只认 DSH 的 ToolArgsError（code INVALID_ARGS）；其他失败原样透传。
 * @param {{ message?: string, info?: { code?: string } } | undefined} error pipeline 的错误对象。
 * @param {string} name 目标工具名。
 * @returns {string} 需要追加的提示；不是入参校验错误时返回空串。
 */
function argumentErrorHint(error, name) {
  const message = error?.message ?? ''
  if (error?.info?.code !== 'INVALID_ARGS' && !message.startsWith('invalid arguments: ')) return ''
  return ` Call tool_describe([${JSON.stringify(name)}]) for the exact parameter schema.`
}

/**
 * 造 `tool_call` 的定义。
 *
 * 代调用走完整的 pipeline（prepare → dispatch → complete），所以嵌套调用和模型直调
 * 一样经过 `tools/pre-execute` 审批、守卫与 `tools/execute` 包装，不会成为后门；
 * 差别只在于外层已经通过一次闸门，调用链里会被当作 nested 放行。
 * @param {import('@deepseek-ai/cordis').Context} ctx 提供 `tools` 注册表的上下文。
 * @param {{ pipeline: { prepare: Function, dispatch: Function, complete: Function } }} options 当前作用域的执行管线。
 * @returns {import('@deepseek-ai/dsh-tools').ToolDefinition} 注册用的工具定义。
 */
export function createCallTool(ctx, { pipeline }) {
  return defineTool({
    name: TOOL_CALL,
    description: 'Call a tool whose schema was not sent to you. Pass the tool name and its arguments object; '
      + 'use tool_describe first if you are not sure about the arguments. ',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Tool name, as listed in the tool list.',
      },
      arguments: {
        // 不约束成 object：上游模型经常把内层参数序列化成字符串再塞进来，
        // 声明成 object 会让整次调用在参数校验阶段就失败。
        type: 'json',
        required: true,
        description: 'Arguments object for that tool, exactly as its schema describes.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          content: { type: 'array', required: true, items: { type: 'json' } },
        },
      },
      render: (_args, value) => value.content,
    },
    async execute(args, exec) {
      const callId = `${exec.callId}:defer:1`
      // pipeline 收到的是已解析的参数对象；再序列化一次只为给轨迹记一份与原生
      // PTC 一致的 JSON 文本。传字符串下去会让内层 defineTool 的参数校验把
      // `arguments` 判成非对象（ToolArgsError），桥接调用就永远失败。
      const parsed = parseArguments(args.arguments, args.name)
      const raw = JSON.stringify(parsed)
      const definition = ctx.tools.get(args.name, exec.agent, exec.toolSet)
      const session = exec.agent?.session
      // 轨迹记录只认原生的 PTC 事件（`tool/ptc-dispatch-start` + `tool/ptc-dispatch`）。
      // 不能写成 `tool/call` / `tool/result`：那两类事件必须与同一 step 的
      // assistant/message 里 advertise 过的 callId 一一对应，凭空出现的
      // `<父id>:defer:1` 会让整份日志在下次恢复时被判为损坏。
      const dispatch = session === undefined
        ? undefined
        : {
          rootCallId: exec.rootCallId,
          parentCallId: exec.callId,
          subCallId: callId,
          name: args.name,
          arguments: raw,
        }
      if (dispatch !== undefined) session.append('tool/ptc-dispatch-start', dispatch)
      const input = {
        callId,
        rootCallId: exec.rootCallId,
        name: args.name,
        ...definition === undefined ? {} : { schema: projectToolSchema(definition, false) },
        arguments: parsed,
        ...exec.agent === undefined ? {} : { agent: exec.agent },
        ...exec.toolSet === undefined ? {} : { toolSet: exec.toolSet },
        parent: exec.token,
        signal: exec.signal,
      }
      const prepared = await pipeline.prepare(input)
      const dispatched = prepared.kind === 'dispatch'
        ? await pipeline.dispatch(prepared.exec)
        : prepared
      const result = await pipeline.complete(prepared.exec, dispatched)
      if (dispatch !== undefined) {
        session.append('tool/ptc-dispatch', {
          ...dispatch,
          isError: result.isError,
          content: result.content,
          ...result.error?.info === undefined ? {} : { error: result.error.info },
          ...result.meta === undefined ? {} : { meta: result.meta },
        })
      }
      if (result.isError) {
        const text = result.content
          .flatMap(block => block.type === 'text' ? [block.text] : [])
          .join('\n')
        const message = result.error?.message ?? (text === '' ? 'tool call failed' : text)
        throw new Error(`${message}${argumentErrorHint(result.error, args.name)}`)
      }
      for (const context of result.additionalContexts ?? []) exec.deferContext(context)
      if (result.concludesTurn) exec.concludeTurn()
      return { content: result.content }
    },
  })
}
