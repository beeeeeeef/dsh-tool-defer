/**
 * 插件配置：常驻名单与兜底策略。
 *
 * `resident` 声明成 volatile：面板改名单时**不重启插件**，执行器每一轮读最新值。
 * 非 volatile 字段改动会让 DSH 重新 `apply` 整个插件，那会连带把执行器重挂一遍。
 *
 * @module dsh-tool-defer/config
 */
import z from '@deepseek-ai/schemastery'

/**
 * 默认常驻名单。刻意保守：名单越长省下的 token 越少。
 * `ops_*` 是 dsh-ops 接管官方文件工具后的家族名，`bash`/`read` 等在启用它的
 * profile 里可能根本不存在——匹配不上只会被忽略，不影响其他机器。
 */
export const DEFAULT_RESIDENT = [
  'bash', 'pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'ops_*',
]

/** 插件配置 schema；DSH 用它校验 `cordis.patch.yml` 里的 `config`。 */
export const Config = z.object({
  resident: z.array(z.string())
    .description('Always-visible tool names; `*` matches any suffix. Deferred tools go into the prompt manifest instead.')
    .default(DEFAULT_RESIDENT)
    .volatile(),
  orphanPolicy: z.union(['strict', 'lenient'])
    .description('Compatibility field. DSH 0.4 only runs tools declared for the step, so strict is always in effect; "lenient" is treated as strict and warns once at startup.')
    .default('strict'),
  manifest: z.object({
    signatures: z.boolean()
      .description('Include the parameter signature in each deferred-tool manifest line.')
      .default(true),
    summaryChars: z.natural()
      .description('Truncate the manifest summary to this many characters (0 = no truncation).')
      .default(0),
  })
    .description('Shape of the deferred-tools manifest in the system prompt.')
    .default({ signatures: true, summaryChars: 0 }),
})
