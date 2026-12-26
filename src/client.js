/**
 * 面板的浏览器 bundle：手写 __ModuleLoader__ 格式，无构建步骤。
 *
 * 三个入口：
 *  - 左侧「全局面板」：插件级配置（全局常驻名单、折叠工具被直接调用时的策略、manifest 选项）—— main 槽 + sidebar.panellist；
 *  - 会话页签：当前会话的准入工具、常驻状态、调用次数与 manifest 预览 —— conversation.view。
 * Host 半边在 src/panel.js；typert 描述符两边各存一份（浏览器 bundle 不能 import 服务端代码），
 * 改 id / namespace / method / 参数名时两边一起改。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-defer',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    const PACKAGE = 'dsh-tool-defer'
    const NAMESPACE = 'toolDefer'
    // sidebar.panellist 的条目 id 与 main 槽的 key 共用它；sidebar 选中后 layout 按这个 key 找页面。
    const PANEL_ID = PACKAGE
    const CURRENT_SESSION_KEY = 'dsh.sessions.current'

    // ---- typert 描述符（与 src/panel.js 一致） ----

    const codec = (name, parse) => ({
      mode: 'strict',
      typeSymbol: `${PACKAGE}#${name}`,
      create: () => ({ parse }),
    })

    const parsePatterns = (value) => {
      if (!Array.isArray(value) || value.some(pattern => typeof pattern !== 'string')) {
        throw new Error('patterns must be an array of strings')
      }
      return value
    }

    const parseOrphanPolicy = (value) => {
      if (value !== 'strict' && value !== 'lenient') throw new Error('orphanPolicy must be "strict" or "lenient"')
      return value
    }

    const parseManifestOptions = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('manifest options must be an object')
      const out = {}
      if (value.signatures !== undefined) {
        if (typeof value.signatures !== 'boolean') throw new Error('manifest.signatures must be a boolean')
        out.signatures = value.signatures
      }
      if (value.summaryChars !== undefined) {
        if (!Number.isInteger(value.summaryChars) || value.summaryChars < 0) throw new Error('manifest.summaryChars must be a non-negative integer')
        out.summaryChars = value.summaryChars
      }
      return out
    }

    const snapshotResult = codec('PanelSnapshot', value => value)

    // 会话作用域的 agent lookup 参数：wire 的 agentId 就是 sessionId，
    // gateway 解析成 Agent 传给 Host 方法。typeSymbol 与 AgentRegistry 的 wireTypeSymbol 一致。
    const sessionIdCodec = {
      mode: 'strict',
      typeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      create: () => ({ parse: value => value }),
    }
    const agentParameter = {
      name: 'agent',
      wire: 'agentId',
      source: 'lookup',
      lookup: 'agent',
      codec: sessionIdCodec,
    }
    const patternsParameter = {
      name: 'patterns',
      wire: 'patterns',
      source: 'json',
      codec: codec('Patterns', parsePatterns),
    }
    const orphanPolicyParameter = {
      name: 'value',
      wire: 'value',
      source: 'json',
      codec: codec('OrphanPolicy', parseOrphanPolicy),
    }
    const manifestOptionsParameter = {
      name: 'options',
      wire: 'options',
      source: 'json',
      codec: codec('ManifestOptions', parseManifestOptions),
    }

    const method = (name, parameters) => ({
      id: `${PACKAGE}#${NAMESPACE}/${name}`,
      service: NAMESPACE,
      namespace: NAMESPACE,
      method: name,
      invocation: { kind: 'direct' },
      result: snapshotResult,
      parameters,
    })

    const REMOTE = Object.freeze({
      package: PACKAGE,
      descriptors: Object.freeze([
        method('snapshot', [agentParameter]),
        method('setResident', [agentParameter, patternsParameter]),
        method('config', []),
        method('setPatterns', [patternsParameter]),
        method('catalog', []),
        method('setOrphanPolicy', [orphanPolicyParameter]),
        method('setManifestOptions', [manifestOptionsParameter]),
      ]),
    })

    // ---- 展示辅助 ----

    const numberFormat = new Intl.NumberFormat('en-US')
    const fmt = value => numberFormat.format(value)
    // 粗估：约 4 字符 / token（与效能报告同一口径，只用于给人一个数量级）。
    const fmtTokens = (chars) => {
      const tokens = Math.round(chars / 4)
      return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
    }

    const firstSentence = description => String(description ?? '').split(/[。.!?\\n]/)[0].trim()

    const errorText = (failure) => {
      if (failure instanceof Error) return failure.message
      if (typeof failure === 'string') return failure
      return String(failure)
    }

    const messageOf = (response) => {
      const failure = response !== null && response !== undefined ? response.error : undefined
      if (failure === undefined || failure === null) return '请求失败'
      if (typeof failure === 'string') return failure
      if (typeof failure.message === 'string') return failure.message
      return String(failure)
    }

    const readCurrentSessionId = () => {
      try {
        if (typeof localStorage === 'undefined') return undefined
        const raw = localStorage.getItem(CURRENT_SESSION_KEY)
        if (raw === null) return undefined
        const parsed = JSON.parse(raw)
        const id = parsed !== null && typeof parsed === 'object' ? parsed.sessionId : undefined
        return typeof id === 'string' && id !== '' ? id : undefined
      } catch {
        return undefined
      }
    }

    // DSH 客户端的设计 token（带兜底值）
    const T = {
      text: 'var(--dsw-alias-label-primary, inherit)',
      text2: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.9))',
      text3: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.62))',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.25))',
      borderSoft: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.14))',
      bg: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.07))',
      bgSoft: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.04))',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1))',
      accent: 'var(--dsw-alias-state-business-primary, #4f8cff)',
      accentTint: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f8cff) 14%, transparent)',
      error: 'var(--dsw-alias-state-error-primary, #e5484d)',
      success: 'var(--dsw-alias-state-success-primary, #2ea043)',
      successTint: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #2ea043) 14%, transparent)',
      warn: 'var(--dsw-alias-state-warn-primary, #d29922)',
      warnTint: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d29922) 14%, transparent)',
      violet: '#a78bfa',
      violetTint: 'color-mix(in srgb, #a78bfa 14%, transparent)',
      radius: 'var(--dsw-radius-md, 10px)',
      radiusSm: 'var(--dsw-radius-sm, 6px)',
      radiusLg: 'var(--dsw-radius-lg, 14px)',
      code: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    }

    const BAR_COLORS = {
      resident: 'var(--dsw-alias-state-business-primary, #4f8cff)',
      bridge: '#a78bfa',
      manifest: 'var(--dsw-alias-state-warn-primary, #e6a23c)',
      saved: 'var(--dsw-alias-border-l3, rgba(128,128,128,0.3))',
    }

    const S = {
      root: { height: '100%', overflowY: 'auto', boxSizing: 'border-box', fontSize: '13px', lineHeight: 1.55, color: T.text },
      page: { maxWidth: '1000px', margin: '0 auto', padding: '26px 32px 56px', display: 'flex', flexDirection: 'column', gap: '16px' },
      pageNarrow: { maxWidth: '780px' },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' },
      title: { margin: 0, fontSize: '21px', fontWeight: 650, letterSpacing: '-0.01em' },
      subtitle: { margin: '6px 0 0', color: T.text2, maxWidth: '720px', fontSize: '12.5px' },
      button: { font: 'inherit', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: 'transparent', color: T.text, cursor: 'pointer', flex: 'none' },
      buttonPrimary: { font: 'inherit', padding: '6px 14px', borderRadius: T.radiusSm, border: `1px solid ${T.accent}`, background: T.accentTint, color: T.text, cursor: 'pointer', flex: 'none', fontWeight: 550 },
      smallButton: { font: 'inherit', fontSize: '11.5px', padding: '2px 8px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: 'transparent', color: T.text2, cursor: 'pointer', flex: 'none' },
      toggleOn: { font: 'inherit', padding: '6px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.accent}`, background: T.accentTint, color: T.text, cursor: 'pointer' },
      toggleOff: { font: 'inherit', padding: '6px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: 'transparent', color: T.text2, cursor: 'pointer' },
      sessionLine: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', color: T.text2, fontSize: '12px' },
      sessionTitle: { color: T.text, fontWeight: 500 },
      notice: { padding: '7px 12px', borderRadius: T.radiusSm, background: T.successTint, color: T.success, border: '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #2ea043) 35%, transparent)', fontSize: '12.5px' },
      error: { padding: '7px 12px', borderRadius: T.radiusSm, background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 10%, transparent)', color: T.error, border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 35%, transparent)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12.5px' },
      card: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px 16px', borderRadius: T.radius, background: T.bg, border: `1px solid ${T.borderSoft}` },
      cardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' },
      cardTitle: { margin: 0, fontSize: '13.5px', fontWeight: 600 },
      headerActions: { display: 'flex', alignItems: 'center', gap: '10px', flex: 'none' },
      docsLink: { font: 'inherit', fontSize: '12.5px', color: T.accent, background: 'transparent', border: 'none', padding: '4px 2px', cursor: 'pointer', flex: 'none' },
      settingRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap' },
      settingInfo: { display: 'flex', flexDirection: 'column', gap: '3px', flex: '1 1 320px', minWidth: 0 },
      settingControl: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' },
      settingHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      settingLabel: { fontSize: '13px', fontWeight: 550 },
      settingKey: { fontFamily: T.code, fontSize: '11px', color: T.text3, padding: '1px 6px', borderRadius: '999px', border: `1px solid ${T.borderSoft}`, background: T.bgSoft },
      segmented: { display: 'inline-flex', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, overflow: 'hidden' },
      segmentOn: { font: 'inherit', fontSize: '12px', padding: '5px 14px', border: 'none', background: T.accentTint, color: T.text, cursor: 'pointer', fontWeight: 550, transition: 'background 0.15s ease, color 0.15s ease' },
      segmentOff: { font: 'inherit', fontSize: '12px', padding: '5px 14px', border: 'none', background: 'transparent', color: T.text2, cursor: 'pointer', transition: 'background 0.15s ease, color 0.15s ease' },
      settingDivider: { height: '1px', background: T.borderSoft, margin: '2px 0' },
      switchTrack: { width: '38px', height: '22px', borderRadius: '999px', border: 'none', padding: '2px', display: 'inline-flex', alignItems: 'center', cursor: 'pointer', flex: 'none', transition: 'background 0.15s ease' },
      switchThumb: { width: '18px', height: '18px', borderRadius: '50%', background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,0.25)', transition: 'transform 0.15s ease' },
      buttonDisabled: { font: 'inherit', padding: '6px 14px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: 'transparent', color: T.text3, cursor: 'default', flex: 'none', opacity: 0.7 },
      numberInput: { width: '84px', font: 'inherit', fontVariantNumeric: 'tabular-nums', padding: '6px 8px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: T.bgSoft, color: T.text },
      tiles: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(96px, 1fr))', gap: '8px' },
      tile: { display: 'flex', flexDirection: 'column', gap: '1px', padding: '8px 10px', borderRadius: T.radiusSm, background: T.bgSoft, border: `1px solid ${T.borderSoft}` },
      tileNum: { fontSize: '19px', fontWeight: 650, lineHeight: 1.25, fontVariantNumeric: 'tabular-nums' },
      tileLabel: { fontSize: '11px', color: T.text3 },
      statsLine: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', alignItems: 'baseline', color: T.text2, fontSize: '12.5px' },
      statsStrong: { color: T.text, fontWeight: 550 },
      bar: { display: 'flex', height: '8px', borderRadius: '4px', overflow: 'hidden', background: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.18))' },
      legend: { display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: '11.5px', color: T.text3 },
      dot: { display: 'inline-block', width: '8px', height: '8px', borderRadius: '2px', marginRight: '5px' },
      controls: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' },
      input: { flex: '1 1 220px', minWidth: 0, font: 'inherit', padding: '6px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: T.bgSoft, color: T.text, outline: 'none' },
      select: { font: 'inherit', padding: '6px 8px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: T.bgSoft, color: T.text },
      dropdown: { position: 'relative', flex: 'none' },
      dropdownButton: { display: 'inline-flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', minWidth: '124px', maxWidth: '230px', font: 'inherit', fontSize: '12.5px', padding: '6px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: T.bgSoft, color: T.text, cursor: 'pointer' },
      dropdownValue: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      dropdownChevron: { color: T.text3, fontSize: '10px', transition: 'transform 0.15s ease', flex: 'none' },
      dropdownMenu: { position: 'absolute', top: 'calc(100% + 4px)', left: 0, minWidth: '100%', maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', padding: '4px', gap: '1px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`, background: 'var(--dsw-alias-bg-layer-3, #fff)', boxShadow: '0 8px 24px rgba(0,0,0,0.18)', zIndex: 30 },
      dropdownOption: { display: 'block', width: '100%', textAlign: 'left', font: 'inherit', fontSize: '12.5px', whiteSpace: 'nowrap', padding: '5px 8px', borderRadius: '4px', border: 'none', background: 'transparent', color: T.text, cursor: 'pointer' },
      dropdownOptionOn: { display: 'block', width: '100%', textAlign: 'left', font: 'inherit', fontSize: '12.5px', whiteSpace: 'nowrap', padding: '5px 8px', borderRadius: '4px', border: 'none', background: T.accentTint, color: T.text, cursor: 'pointer', fontWeight: 550 },
      matching: { color: T.text3, fontSize: '12px' },
      list: { display: 'flex', flexDirection: 'column', borderTop: `1px solid ${T.borderSoft}` },
      group: { display: 'flex', flexDirection: 'column', borderBottom: `1px solid ${T.borderSoft}` },
      groupHead: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', font: 'inherit', padding: '10px 4px', background: 'transparent', border: 'none', color: T.text, textAlign: 'left' },
      groupToggle: { display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 auto', minWidth: 0, font: 'inherit', padding: 0, background: 'transparent', border: 'none', color: T.text, cursor: 'pointer', textAlign: 'left' },
      caret: { width: '12px', flex: 'none', color: T.text3 },
      groupName: { fontFamily: T.code, fontSize: '12.5px', fontWeight: 600 },
      groupMeta: { color: T.text3, fontSize: '12px' },
      row: { padding: '10px 4px', borderBottom: `1px solid ${T.borderSoft}` },
      rowHead: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' },
      name: { fontFamily: T.code, fontSize: '12.5px', fontWeight: 500, wordBreak: 'break-all', flex: '1 1 auto', minWidth: 0 },
      tag: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: `1px solid ${T.border}`, color: T.text2, whiteSpace: 'nowrap' },
      tagOn: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f8cff) 50%, transparent)', background: T.accentTint, color: T.text, whiteSpace: 'nowrap' },
      tagFolded: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: `1px solid ${T.borderSoft}`, color: T.text3, whiteSpace: 'nowrap' },
      tagBridge: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: '1px solid color-mix(in srgb, #a78bfa 50%, transparent)', background: T.violetTint, color: T.text, whiteSpace: 'nowrap' },
      tagUsage: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: `1px solid ${T.border}`, color: T.text2, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      tagUsageError: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 50%, transparent)', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 10%, transparent)', color: T.error, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
      summary: { marginLeft: '22px', marginTop: '2px', color: T.text2, fontSize: '12.5px' },
      meta: { marginLeft: '22px', marginTop: '2px', color: T.text3, fontSize: '11.5px', wordBreak: 'break-word' },
      preview: { marginLeft: '22px', marginTop: '2px', fontSize: '11.5px', color: T.accent },
      muted: { color: T.text3, padding: '10px 0', fontSize: '12.5px' },
      details: { borderTop: `1px solid ${T.borderSoft}`, paddingTop: '10px' },
      detailsSummary: { cursor: 'pointer', color: T.text2, fontSize: '12.5px' },
      pre: { margin: '8px 0 0', padding: '10px', borderRadius: T.radiusSm, background: T.bgSoft, fontFamily: T.code, fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '320px', overflow: 'auto', border: `1px solid ${T.borderSoft}` },
      unavailable: { display: 'flex', flexWrap: 'wrap', gap: '4px 10px', margin: '8px 0 0', fontFamily: T.code, fontSize: '11px', color: T.text3 },
      chips: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
      chip: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '2px 4px 2px 9px', borderRadius: '999px', border: `1px solid ${T.border}`, background: T.bgSoft, fontFamily: T.code, fontSize: '12px' },
      chipRemove: { font: 'inherit', lineHeight: 1, padding: '2px 5px', borderRadius: '999px', border: 'none', background: 'transparent', color: T.text3, cursor: 'pointer' },
      addRow: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '2px' },
      hint: { margin: 0, color: T.text3, fontSize: '12px' },
      kv: { display: 'grid', gridTemplateColumns: 'minmax(120px, 160px) 1fr', gap: '6px 12px', alignItems: 'baseline', fontSize: '12.5px' },
      kvKey: { color: T.text2 },
      bullet: { margin: '0', paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '4px', color: T.text2, fontSize: '12.5px' },
    }

    // ---- 小组件 ----

    const statusChips = (tool, residentOverride) => {
      if (tool.bridge === true) return [h('span', { key: 'status', style: S.tagBridge }, '桥接')]
      const resident = residentOverride === undefined ? tool.resident === true : residentOverride
      if (resident) {
        const wildcardHit = tool.pattern !== undefined && tool.pattern !== tool.name
        return [h('span', { key: 'status', style: S.tagOn }, wildcardHit ? `常驻 · 由 ${tool.pattern} 命中` : '常驻')]
      }
      return [h('span', { key: 'status', style: S.tagFolded }, '折叠')]
    }

    const rowOf = (tool, ctx) => {
      const { saving, pending, toggle, hovered, onHover } = ctx
      const wildcardHit = tool.resident === true && tool.pattern !== undefined && tool.pattern !== tool.name
      const locked = tool.bridge === true || wildcardHit
      const shown = pending !== null && pending.name === tool.name ? pending.resident : tool.resident === true
      const reason = tool.bridge === true
        ? '桥接工具：始终可调，不参与折叠'
        : tool.resident === true
          ? (wildcardHit ? `常驻来自通配模式「${tool.pattern}」；要改它请改左侧「工具折叠」的全局常驻名单` : '精确名在常驻名单里')
          : '未命中任何常驻模式，当前被折叠'
      const summary = firstSentence(tool.description)
      const meta = [
        tool.signature === '' ? '' : tool.signature,
        `${fmt(tool.schemaChars)} 字符`,
        tool.foldSaving === undefined ? '' : `折叠可省 ${fmt(tool.foldSaving)} 字符`,
        tool.source,
      ].filter(part => part !== '').join(' · ')
      const preview = hovered === tool.name && tool.preview !== undefined ? tool.preview : null
      const delta = preview === null ? 0 : preview.deltaChars
      const deltaText = delta === 0 ? '不变' : `${delta > 0 ? '+' : '−'}${fmt(Math.abs(delta))}`
      const calls = typeof tool.calls === 'number' ? tool.calls : 0
      const errors = typeof tool.errors === 'number' ? tool.errors : 0
      return h('div', { key: tool.name, style: S.row },
        h('label', {
          style: S.rowHead,
          title: reason,
          onMouseEnter: locked ? undefined : () => onHover(tool.name),
          onMouseLeave: locked ? undefined : () => onHover(null),
        },
          h('input', {
            type: 'checkbox',
            checked: shown,
            disabled: locked || saving,
            'aria-label': `${tool.name}：常驻`,
            onChange: event => { void toggle(tool.name, event.target.checked) },
            onFocus: locked ? undefined : () => onHover(tool.name),
            onBlur: locked ? undefined : () => onHover(null),
          }),
          h('span', { style: S.name }, tool.name),
          ...statusChips(tool, pending !== null && pending.name === tool.name ? pending.resident : undefined),
          calls > 0 && h('span', { key: 'usage', style: errors > 0 ? S.tagUsageError : S.tagUsage },
            errors > 0 ? `调用 ${fmt(calls)} · 失败 ${fmt(errors)}` : `调用 ${fmt(calls)} 次`),
        ),
        summary !== '' && h('div', { style: S.summary, title: summary }, summary),
        h('div', { style: S.meta }, meta),
        preview !== null && h('div', { style: S.preview },
          `${preview.resident ? '改为常驻后' : '改为折叠后'}：清单 ${fmt(preview.manifestChars)} 字符 · 每步工具面 ${fmt(preview.currentChars)} 字符（${deltaText}）`),
      )
    }

    const charBar = (chars) => {
      if (chars.all <= 0) return null
      const parts = [
        { key: 'resident', value: chars.resident, color: BAR_COLORS.resident },
        { key: 'bridge', value: chars.bridge, color: BAR_COLORS.bridge },
        { key: 'manifest', value: chars.manifest, color: BAR_COLORS.manifest },
        { key: 'saved', value: Math.max(0, chars.saved), color: BAR_COLORS.saved },
      ].filter(part => part.value > 0)
      return h('div', { style: S.bar, role: 'img', 'aria-label': '每步工具面字符构成' },
        parts.map(part => h('div', { key: part.key, style: { width: `${part.value / chars.all * 100}%`, background: part.color } })),
      )
    }

    const charLegend = (chars) => h('div', { style: S.legend },
      [
        ['常驻 schema', chars.resident, BAR_COLORS.resident],
        ['桥接 schema', chars.bridge, BAR_COLORS.bridge],
        ['清单', chars.manifest, BAR_COLORS.manifest],
        ['折叠省掉', Math.max(0, chars.saved), BAR_COLORS.saved],
      ].map(([label, value, color]) => h('span', { key: label },
        h('span', { style: { ...S.dot, background: color } }),
        `${label} ${fmt(value)}`,
      )),
    )

    // 来源 → 通配模式：MCP server 一组一个前缀通配，dsh-ops 用 ops_*，其余（dsh 自带）没有通配。
    const sourcePattern = (source) => {
      if (source.startsWith('mcp:')) {
        const server = source.slice(4)
        return server === '' ? undefined : `mcp__${server}__*`
      }
      return source === 'dsh-ops' ? 'ops_*' : undefined
    }

    const catalogRowOf = (tool, ctx) => {
      const { saving, pending, toggle } = ctx
      const wildcardHit = tool.resident === true && tool.pattern !== undefined && tool.pattern !== tool.name
      const locked = tool.bridge === true || wildcardHit
      const shown = pending !== null && pending.name === tool.name ? pending.resident : tool.resident === true
      const reason = tool.bridge === true
        ? '桥接工具：始终可调，不参与折叠'
        : tool.resident === true
          ? (wildcardHit ? `常驻来自通配模式「${tool.pattern}」；取消整组常驻或移除该模式` : '精确名在常驻名单里')
          : '未命中任何常驻模式，当前被折叠'
      const summary = firstSentence(tool.description)
      const meta = [
        tool.signature === '' ? '' : tool.signature,
        `${fmt(tool.schemaChars)} 字符`,
        tool.source,
        tool.sessions > 0 ? `${fmt(tool.sessions)} 个会话` : '',
      ].filter(part => part !== '').join(' · ')
      return h('div', { key: tool.name, style: S.row },
        h('label', { style: S.rowHead, title: reason },
          h('input', {
            type: 'checkbox',
            checked: shown,
            disabled: locked || saving,
            'aria-label': `${tool.name}：常驻`,
            onChange: event => { void toggle(tool.name, event.target.checked) },
          }),
          h('span', { style: S.name }, tool.name),
          ...statusChips(tool, pending !== null && pending.name === tool.name ? pending.resident : undefined),
        ),
        summary !== '' && h('div', { style: S.summary, title: summary }, summary),
        h('div', { style: S.meta }, meta),
      )
    }

    // 自定义下拉：替掉原生 select（箭头、边框、深浅主题都统一到 token）。
    function Dropdown({ value, options, onChange, ariaLabel, disabled }) {
      const [open, setOpen] = useState(false)
      const ref = useRef(null)
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (ref.current !== null && !ref.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])
      const current = options.find(option => option.value === value)
      return h('div', { ref, style: S.dropdown },
        h('button', {
          type: 'button',
          style: S.dropdownButton,
          'aria-haspopup': 'listbox',
          'aria-expanded': open,
          'aria-label': ariaLabel,
          disabled,
          onClick: () => setOpen(previous => !previous),
        },
          h('span', { style: S.dropdownValue }, current === undefined ? value : current.label),
          h('span', { style: { ...S.dropdownChevron, transform: open ? 'rotate(180deg)' : 'rotate(0deg)' } }, '▾'),
        ),
        open && h('div', { style: S.dropdownMenu, role: 'listbox', 'aria-label': ariaLabel },
          options.map(option => h('button', {
            key: option.value,
            type: 'button',
            role: 'option',
            'aria-selected': option.value === value,
            style: option.value === value ? S.dropdownOptionOn : S.dropdownOption,
            onClick: () => {
              setOpen(false)
              onChange(option.value)
            },
          }, option.label)),
        ),
      )
    }

    // ---- 会话页签：本会话的准入工具、常驻状态、调用统计 ----

    function makeSessionPage(api, mountError) {
      return function ToolDeferSessionView(props) {
        const sessionId = props.sessionId ?? readCurrentSessionId()
        // conversation.view 是会话作用域的 slot：props.sessionId 由 slot 运行时注入。
        const useSessions = props !== null && props !== undefined && typeof props.useSessions === 'function'
          ? props.useSessions
          : () => undefined
        const [snapshot, setSnapshot] = useState(null)
        const [error, setError] = useState(mountError === '' ? '' : `面板远程服务挂载失败：${mountError}`)
        const [notice, setNotice] = useState('')
        const [loading, setLoading] = useState(false)
        const [saving, setSaving] = useState(false)
        const [pending, setPending] = useState(null)
        const [query, setQuery] = useState('')
        const [source, setSource] = useState('all')
        const [sort, setSort] = useState('name')
        const [grouped, setGrouped] = useState(true)
        const [calledOnly, setCalledOnly] = useState(false)
        // 来源分组默认折叠（与全局面板一致）：按来源记展开状态；筛选时强制展开。
        const [expanded, setExpanded] = useState({})
        const [hovered, setHovered] = useState(null)

        const sessionTitle = useSessions((state) => {
          if (sessionId === undefined || state === null || state === undefined) return undefined
          const summary = state.byId !== null && state.byId !== undefined ? state.byId[sessionId] : undefined
          if (summary === null || summary === undefined) return undefined
          return typeof summary.displayTitle === 'string' && summary.displayTitle !== '' ? summary.displayTitle : undefined
        })

        useEffect(() => {
          if (notice === '') return undefined
          const timer = setTimeout(() => setNotice(''), 3000)
          return () => clearTimeout(timer)
        }, [notice])

        const refresh = useCallback(async () => {
          if (sessionId === undefined) return
          setLoading(true)
          try {
            const response = await api.snapshot(sessionId)
            if (response !== null && response !== undefined && response.ok === true) {
              setSnapshot(response.value)
              setError('')
            } else {
              setError(messageOf(response))
            }
          } catch (failure) {
            setError(errorText(failure))
          } finally {
            setLoading(false)
          }
        }, [sessionId])

        useEffect(() => {
          void refresh()
        }, [refresh])

        const toggle = useCallback(async (name, nextResident) => {
          if (snapshot === null || saving || sessionId === undefined) return
          setSaving(true)
          setPending({ name, resident: nextResident })
          try {
            const patterns = nextResident
              ? [...snapshot.patterns, name]
              : snapshot.patterns.filter(pattern => pattern !== name)
            const response = await api.setResident(sessionId, patterns)
            if (response !== null && response !== undefined && response.ok === true) {
              setSnapshot(response.value)
              setError('')
              setNotice(`已保存：${name} ${nextResident ? '常驻' : '折叠'}（全局配置）· 下一个模型步骤生效`)
            } else {
              setError(messageOf(response))
            }
          } catch (failure) {
            setError(errorText(failure))
          } finally {
            setSaving(false)
            setPending(null)
          }
        }, [snapshot, saving, sessionId])

        const sources = useMemo(() => {
          if (snapshot === null) return []
          return Array.from(new Set(snapshot.tools.map(tool => tool.source))).sort()
        }, [snapshot])

        const rows = useMemo(() => {
          if (snapshot === null) return []
          const usageTools = snapshot.usage !== undefined && snapshot.usage !== null ? snapshot.usage.tools ?? {} : {}
          const needle = query.trim().toLowerCase()
          const enriched = snapshot.tools.map((tool) => {
            const usage = usageTools[tool.name]
            return { ...tool, calls: usage?.calls ?? 0, errors: usage?.errors ?? 0, lastAt: usage?.lastAt ?? 0 }
          })
          const filtered = enriched.filter(tool =>
            (source === 'all' || tool.source === source)
            && (!calledOnly || tool.calls > 0)
            && (needle === ''
              || tool.name.toLowerCase().includes(needle)
              || tool.description.toLowerCase().includes(needle)))
          return filtered.sort(sort === 'size'
            ? (a, b) => (b.foldSaving ?? b.schemaChars) - (a.foldSaving ?? a.schemaChars) || a.name.localeCompare(b.name)
            : sort === 'calls'
              ? (a, b) => b.calls - a.calls || b.schemaChars - a.schemaChars || a.name.localeCompare(b.name)
              : (a, b) => a.name.localeCompare(b.name))
        }, [snapshot, query, source, sort, calledOnly])

        const groups = useMemo(() => {
          const map = new Map()
          for (const tool of rows) {
            const group = map.get(tool.source) ?? { source: tool.source, tools: [], chars: 0, resident: 0 }
            group.tools.push(tool)
            group.chars += tool.schemaChars
            if (tool.resident === true) group.resident += 1
            map.set(tool.source, group)
          }
          return [...map.values()].sort((a, b) => (b.chars - a.chars) || a.source.localeCompare(b.source))
        }, [rows])

        const filtering = query.trim() !== '' || source !== 'all' || calledOnly
        const counts = snapshot === null ? null : snapshot.counts
        const chars = snapshot === null ? null : snapshot.chars
        const usageTotals = snapshot !== null && snapshot.usage !== undefined && snapshot.usage !== null
          ? snapshot.usage.totals
          : { calls: 0, errors: 0 }
        const unavailable = snapshot !== null && snapshot.unavailable !== undefined && snapshot.unavailable !== null
          ? snapshot.unavailable
          : []
        const needle = query.trim().toLowerCase()
        const unavailableShown = needle === ''
          ? unavailable
          : unavailable.filter(item => item.name.toLowerCase().includes(needle))
        const matchedChars = rows.reduce((sum, tool) => sum + tool.schemaChars, 0)
        const matchedResident = rows.filter(tool => tool.resident === true).length
        const rowCtx = { saving, pending, toggle, hovered, onHover: setHovered }
        const savedPct = chars === null || chars.all <= 0 ? 0 : Math.round(chars.saved / chars.all * 100)

        return h('div', { style: S.root },
          h('div', { style: S.page },
            h('div', { style: S.header },
              h('div', null,
                h('h2', { style: S.title }, '工具折叠'),
                h('p', { style: S.subtitle },
                  '本会话的准入工具、常驻状态与调用次数；常驻名单是全局配置，在左侧「工具折叠」面板里维护。改动从下一个模型步骤起生效。'),
              ),
              h('div', { style: S.headerActions },
                snapshot !== null && snapshot.docsPath !== undefined && h('button', {
                  type: 'button',
                  style: S.docsLink,
                  onClick: () => {
                    if (api.openDocs(snapshot.docsPath, sessionId) !== true) setError('无法打开文档：右侧文件查看器不可用')
                  },
                }, '文档 ↗'),
                h('button', {
                  type: 'button',
                  style: S.button,
                  disabled: loading,
                  onClick: () => { void refresh() },
                }, loading ? '读取中…' : '刷新'),
              ),
            ),
            h('div', { style: S.sessionLine },
              h('span', null, '当前会话：'),
              h('span', { style: S.sessionTitle }, sessionTitle ?? sessionId ?? '未选择会话'),
            ),
            error !== '' && h('div', { style: S.error, role: 'alert' }, error),
            notice !== '' && h('div', { style: S.notice, role: 'status' }, notice),
            counts !== null && h('div', { style: S.card },
              h('div', { style: S.tiles },
                h('div', { style: S.tile }, h('div', { style: S.tileNum }, fmt(counts.total)), h('div', { style: S.tileLabel }, '可见工具')),
                h('div', { style: S.tile }, h('div', { style: S.tileNum }, fmt(counts.resident)), h('div', { style: S.tileLabel }, '常驻')),
                h('div', { style: S.tile }, h('div', { style: S.tileNum }, fmt(counts.bridge)), h('div', { style: S.tileLabel }, '桥接')),
                h('div', { style: S.tile }, h('div', { style: S.tileNum }, fmt(counts.folded)), h('div', { style: S.tileLabel }, '折叠')),
                h('div', { style: S.tile }, h('div', { style: S.tileNum }, fmt(usageTotals.calls)), h('div', { style: S.tileLabel }, usageTotals.errors > 0 ? `调用 · 失败 ${fmt(usageTotals.errors)}` : '本会话调用')),
              ),
              h('div', { style: S.statsLine },
                h('span', null, `工具面 ${fmt(chars.current)} 字符（≈${fmtTokens(chars.current)} tok/步）`),
                h('span', null,
                  chars.saved > 0
                    ? `比全部常驻（${fmt(chars.all)} 字符）省 ${fmt(chars.saved)} 字符（${savedPct}%）`
                    : `与全部常驻（${fmt(chars.all)} 字符）持平`),
              ),
              charBar(chars),
              charLegend(chars),
            ),
            counts !== null && h('div', { style: S.controls },
              h('input', {
                type: 'search',
                style: S.input,
                placeholder: '过滤工具名或描述',
                value: query,
                onChange: event => setQuery(event.target.value),
              }),
              h(Dropdown, {
                value: source,
                onChange: setSource,
                ariaLabel: '来源',
                options: [{ value: 'all', label: '全部来源' }, ...sources.map(item => ({ value: item, label: item }))],
              }),
              h(Dropdown, {
                value: sort,
                onChange: setSort,
                ariaLabel: '排序',
                options: [
                  { value: 'name', label: '按名字' },
                  { value: 'size', label: '按折叠收益' },
                  { value: 'calls', label: '按调用次数' },
                ],
              }),
              h('button', {
                type: 'button',
                style: grouped ? S.toggleOn : S.toggleOff,
                'aria-pressed': grouped,
                onClick: () => setGrouped(value => !value),
              }, '按来源分组'),
              h('button', {
                type: 'button',
                style: calledOnly ? S.toggleOn : S.toggleOff,
                'aria-pressed': calledOnly,
                onClick: () => setCalledOnly(value => !value),
              }, '只看调用过的'),
            ),
            filtering && counts !== null && h('div', { style: S.matching },
              `匹配 ${fmt(rows.length)} 个 · 共 ${fmt(matchedChars)} 字符 · 常驻 ${fmt(matchedResident)}`),
            counts !== null && h('div', { style: S.list },
              rows.length === 0
                ? h('div', { style: S.muted }, snapshot.tools.length === 0 ? '没有可见工具' : '没有匹配的工具')
                : grouped
                  ? groups.map((group) => {
                    const isCollapsed = filtering ? false : expanded[group.source] !== true
                    return h('div', { key: group.source, style: S.group },
                      h('button', {
                        type: 'button',
                        style: S.groupHead,
                        'aria-expanded': !isCollapsed,
                        onClick: () => setExpanded(previous => ({ ...previous, [group.source]: !previous[group.source] })),
                      },
                        h('span', { style: S.caret }, isCollapsed ? '▸' : '▾'),
                        h('span', { style: S.groupName }, group.source),
                        h('span', { style: S.groupMeta },
                          `${fmt(group.tools.length)} 个 · ${fmt(group.chars)} 字符${group.resident > 0 ? ` · 常驻 ${fmt(group.resident)}` : ''}`),
                      ),
                      !isCollapsed && group.tools.map(tool => rowOf(tool, rowCtx)),
                    )
                  })
                  : rows.map(tool => rowOf(tool, rowCtx)),
            ),
            unavailable.length > 0 && h('details', { style: S.details },
              h('summary', { style: S.detailsSummary },
                `本步不可用 · ${fmt(unavailable.length)} 个（when 条件未通过，未进入工具表与清单）`),
              h('div', { style: S.unavailable },
                unavailableShown.length === 0
                  ? h('span', null, '没有匹配的名称')
                  : unavailableShown.map(item => h('span', { key: item.name, title: item.source }, item.name))),
            ),
            snapshot !== null && h('details', { style: S.details },
              h('summary', { style: S.detailsSummary }, `manifest 预览（${fmt(snapshot.manifestChars)} 字符）`),
              h('pre', { style: S.pre }, snapshot.manifest === '' ? '（空：全部工具常驻，清单段不会出现）' : snapshot.manifest),
            ),
          ),
        )
      }
    }

    // ---- 全局面板：插件级配置 ----

    function makeGlobalPage(api, mountError) {
      return function ToolDeferGlobalPage() {
        const [config, setConfig] = useState(null)
        const [catalog, setCatalog] = useState(null)
        const [error, setError] = useState(mountError === '' ? '' : `面板远程服务挂载失败：${mountError}`)
        const [notice, setNotice] = useState('')
        const [loading, setLoading] = useState(false)
        const [saving, setSaving] = useState(false)
        const [pending, setPending] = useState(null)
        const [query, setQuery] = useState('')
        const [source, setSource] = useState('all')
        const [sort, setSort] = useState('name')
        const [grouped, setGrouped] = useState(true)
        // 来源分组默认折叠：按来源记展开状态；筛选时强制展开。
        const [expanded, setExpanded] = useState({})
        const [summaryDraft, setSummaryDraft] = useState('0')
        // 乐观态：点击控件先翻转显示，服务端确认（非 volatile 字段会重载插件）后再用新配置覆盖；失败则回滚。
        const [optimistic, setOptimistic] = useState({})

        const manifestSummary = optimistic.summaryChars !== undefined
          ? optimistic.summaryChars
          : config !== null && config.manifest !== undefined && config.manifest !== null
            && typeof config.manifest.summaryChars === 'number' ? config.manifest.summaryChars : 0
        const manifestSignatures = optimistic.signatures !== undefined
          ? optimistic.signatures
          : config !== null && config.manifest !== undefined && config.manifest !== null
            ? config.manifest.signatures !== false : true
        const orphanPolicy = optimistic.orphanPolicy !== undefined
          ? optimistic.orphanPolicy
          : config !== null ? config.orphanPolicy : 'strict'

        useEffect(() => {
          setSummaryDraft(String(manifestSummary))
        }, [manifestSummary])

        useEffect(() => {
          if (notice === '') return undefined
          const timer = setTimeout(() => setNotice(''), 3000)
          return () => clearTimeout(timer)
        }, [notice])

        const refresh = useCallback(async () => {
          setLoading(true)
          try {
            const [configResponse, catalogResponse] = await Promise.all([api.config(), api.catalog()])
            let failure = ''
            if (configResponse !== null && configResponse !== undefined && configResponse.ok === true) {
              setConfig(configResponse.value)
            } else {
              failure = messageOf(configResponse)
            }
            if (catalogResponse !== null && catalogResponse !== undefined && catalogResponse.ok === true) {
              setCatalog(catalogResponse.value)
            } else if (failure === '') {
              failure = messageOf(catalogResponse)
            }
            setError(failure)
          } catch (failure) {
            setError(errorText(failure))
          } finally {
            setLoading(false)
          }
        }, [])

        useEffect(() => {
          void refresh()
        }, [refresh])

        const save = useCallback(async (next, message, pendingItem) => {
          if (saving) return false
          setSaving(true)
          if (pendingItem !== undefined) setPending(pendingItem)
          try {
            const response = await api.setPatterns(next)
            if (response !== null && response !== undefined && response.ok === true) {
              const value = response.value
              const { catalog: nextCatalog, ...nextConfig } = value
              setConfig(nextConfig)
              if (nextCatalog !== undefined) setCatalog(nextCatalog)
              setError('')
              setNotice(message)
              return true
            }
            setError(messageOf(response))
            return false
          } catch (failure) {
            setError(errorText(failure))
            return false
          } finally {
            setSaving(false)
            setPending(null)
          }
        }, [saving])

        const toggleTool = useCallback((name, nextResident) => {
          if (config === null) return
          const patterns = nextResident
            ? [...config.resident, name]
            : config.resident.filter(pattern => pattern !== name)
          void save(patterns, `已保存：${name} ${nextResident ? '常驻' : '折叠'}（全局配置）· 下一个模型步骤生效`, { name, resident: nextResident })
        }, [config, save])

        const toggleGroup = (sourceName, nextOn) => {
          if (config === null) return
          const pattern = sourcePattern(sourceName)
          if (pattern === undefined) return
          const patterns = nextOn
            ? [...config.resident, pattern]
            : config.resident.filter(item => item !== pattern)
          void save(
            patterns,
            nextOn
              ? `已整组常驻 ${sourceName}（${pattern}）· 下一个模型步骤生效`
              : `已取消 ${sourceName} 整组常驻 · 下一个模型步骤生效`,
          )
        }

        const removePattern = (pattern) => {
          if (config === null) return
          void save(config.resident.filter(item => item !== pattern), `已移除「${pattern}」，下一个模型步骤生效`)
        }

        const resetDefaults = () => {
          if (config === null) return
          void save([...config.defaultResident], '已恢复默认常驻名单，下一个模型步骤生效')
        }

        const writeSetting = useCallback(async (invoke, message, patch) => {
          if (saving) return false
          setSaving(true)
          if (patch !== undefined) setOptimistic(previous => ({ ...previous, ...patch }))
          try {
            const response = await invoke()
            if (response !== null && response !== undefined && response.ok === true) {
              setError('')
              setNotice(message)
              await refresh()
              setOptimistic({})
              return true
            }
            setOptimistic({})
            setError(messageOf(response))
            return false
          } catch (failure) {
            setOptimistic({})
            setError(errorText(failure))
            return false
          } finally {
            setSaving(false)
          }
        }, [saving, refresh])

        const changeOrphanPolicy = (value) => {
          if (config === null || orphanPolicy === value) return
          void writeSetting(
            () => api.setOrphanPolicy(value),
            `已保存 orphanPolicy = ${value} · 插件重新 apply，下一个模型步骤生效`,
            { orphanPolicy: value },
          )
        }

        const toggleSignatures = (checked) => {
          if (config === null) return
          void writeSetting(
            () => api.setManifestOptions({ signatures: checked }),
            `已保存 manifest.signatures = ${checked} · 下一个模型步骤生效`,
            { signatures: checked },
          )
        }

        const saveSummaryChars = () => {
          if (config === null) return
          const raw = String(summaryDraft).trim()
          if (!/^\d+$/.test(raw)) {
            setError('描述截断字符数必须是非负整数')
            return
          }
          const value = Number(raw)
          if (!Number.isSafeInteger(value)) {
            setError('描述截断字符数太大')
            return
          }
          if (value === manifestSummary) return
          void writeSetting(
            () => api.setManifestOptions({ summaryChars: value }),
            `已保存 manifest.summaryChars = ${value} · 下一个模型步骤生效`,
            { summaryChars: value },
          )
        }

        const rows = useMemo(() => {
          if (catalog === null) return []
          const needle = query.trim().toLowerCase()
          const filtered = catalog.tools.filter(tool =>
            (source === 'all' || tool.source === source)
            && (needle === ''
              || tool.name.toLowerCase().includes(needle)
              || tool.description.toLowerCase().includes(needle)))
          return filtered.sort(sort === 'size'
            ? (a, b) => b.schemaChars - a.schemaChars || a.name.localeCompare(b.name)
            : (a, b) => a.name.localeCompare(b.name))
        }, [catalog, query, source, sort])

        const sources = useMemo(() => {
          if (catalog === null) return []
          return Array.from(new Set(catalog.tools.map(tool => tool.source))).sort()
        }, [catalog])

        const groups = useMemo(() => {
          const map = new Map()
          for (const tool of rows) {
            const group = map.get(tool.source) ?? { source: tool.source, tools: [], chars: 0, resident: 0 }
            group.tools.push(tool)
            group.chars += tool.schemaChars
            if (tool.resident === true) group.resident += 1
            map.set(tool.source, group)
          }
          return [...map.values()].sort((a, b) => (b.chars - a.chars) || a.source.localeCompare(b.source))
        }, [rows])

        const resident = config !== null ? config.resident : []
        const summaryText = String(summaryDraft).trim()
        const summaryInvalid = summaryText === '' || !/^\d+$/.test(summaryText)
        const summaryDirty = summaryText !== String(manifestSummary)
        const counts = catalog !== null ? catalog.counts : null
        const filtering = query.trim() !== '' || source !== 'all'
        const matchedChars = rows.reduce((sum, tool) => sum + tool.schemaChars, 0)
        const matchedResident = rows.filter(tool => tool.resident === true).length
        const rowCtx = { saving, pending, toggle: toggleTool }

        return h('div', { style: S.root },
          h('div', { style: { ...S.page, ...S.pageNarrow } },
            h('div', { style: S.header },
              h('div', null,
                h('h2', { style: S.title }, '工具折叠'),
                h('p', { style: S.subtitle },
                  '全局配置：常驻名单对所有会话生效。可选项都在下面的全局工具目录里，直接勾选即可；逐会话的准入工具、常驻状态与调用统计在会话上方的「工具折叠」标签页里。'),
              ),
              h('div', { style: S.headerActions },
                config !== null && config.docsPath !== undefined && h('button', {
                  type: 'button',
                  style: S.docsLink,
                  onClick: () => {
                    if (api.openDocs(config.docsPath, readCurrentSessionId()) !== true) setError('无法打开文档：右侧文件查看器不可用')
                  },
                }, '文档 ↗'),
                h('button', {
                  type: 'button',
                  style: S.button,
                  disabled: loading,
                  onClick: () => { void refresh() },
                }, loading ? '读取中…' : '刷新'),
              ),
            ),
            error !== '' && h('div', { style: S.error, role: 'alert' }, error),
            notice !== '' && h('div', { style: S.notice, role: 'status' }, notice),
            config !== null && h('div', { style: S.card },
              h('div', { style: S.cardHead },
                h('h3', { style: S.cardTitle }, `全局常驻名单（${fmt(resident.length)} 条）`),
                h('button', {
                  type: 'button',
                  style: S.smallButton,
                  disabled: saving,
                  onClick: resetDefaults,
                }, '恢复默认'),
              ),
              h('div', { style: S.chips },
                resident.length === 0
                  ? h('span', { style: S.hint }, '（名单为空：所有工具都折叠，只剩桥接工具）')
                  : resident.map(pattern => h('span', { key: pattern, style: S.chip },
                    h('span', null, pattern),
                    h('button', {
                      type: 'button',
                      style: S.chipRemove,
                      disabled: saving,
                      title: `移除 ${pattern}`,
                      'aria-label': `移除 ${pattern}`,
                      onClick: () => removePattern(pattern),
                    }, '×'),
                  )),
              ),
              h('p', { style: S.hint },
                '带 * 的是通配模式（如 ops_*、mcp__github__*），覆盖所有名称相符的工具，并在下方分组头显示为「已整组常驻」；精确工具名则在目录里逐行勾选。改动立即写入 profile 配置，从下一个模型步骤起生效。'),
            ),
            catalog !== null && h('div', { style: S.card },
              h('div', { style: S.cardHead },
                h('h3', { style: S.cardTitle },
                  `全局工具目录（${fmt(counts.total)} 个 · ${fmt(counts.sources)} 个来源）`),
                h('span', { style: S.groupMeta },
                  `${fmt(counts.resident)} 常驻 · ${fmt(counts.bridge)} 桥接 · ${fmt(counts.folded)} 折叠`),
              ),
              h('div', { style: S.controls },
                h('input', {
                  type: 'search',
                  style: S.input,
                  placeholder: '过滤工具名或描述',
                  value: query,
                  onChange: event => setQuery(event.target.value),
                }),
                h(Dropdown, {
                  value: source,
                  onChange: setSource,
                  ariaLabel: '来源',
                  options: [{ value: 'all', label: '全部来源' }, ...sources.map(item => ({ value: item, label: item }))],
                }),
                h(Dropdown, {
                  value: sort,
                  onChange: setSort,
                  ariaLabel: '排序',
                  options: [
                    { value: 'name', label: '按名字' },
                    { value: 'size', label: '按 schema 大小' },
                  ],
                }),
                h('button', {
                  type: 'button',
                  style: grouped ? S.toggleOn : S.toggleOff,
                  'aria-pressed': grouped,
                  onClick: () => setGrouped(value => !value),
                }, '按来源分组'),
              ),
              filtering && h('div', { style: S.matching },
                `匹配 ${fmt(rows.length)} 个 · 共 ${fmt(matchedChars)} 字符 · 常驻 ${fmt(matchedResident)}`),
              h('div', { style: S.list },
                rows.length === 0
                  ? h('div', { style: S.muted }, catalog.tools.length === 0 ? '没有可用工具' : '没有匹配的工具')
                  : grouped
                    ? groups.map((group) => {
                      const isCollapsed = filtering ? false : expanded[group.source] !== true
                      const pattern = sourcePattern(group.source)
                      const groupOn = pattern !== undefined && resident.includes(pattern)
                      return h('div', { key: group.source, style: S.group },
                        h('div', { style: S.groupHead },
                          h('button', {
                            type: 'button',
                            style: S.groupToggle,
                            'aria-expanded': !isCollapsed,
                            onClick: () => setExpanded(previous => ({ ...previous, [group.source]: !previous[group.source] })),
                          },
                            h('span', { style: S.caret }, isCollapsed ? '▸' : '▾'),
                            h('span', { style: S.groupName }, group.source),
                            h('span', { style: S.groupMeta },
                              `${fmt(group.tools.length)} 个 · ${fmt(group.chars)} 字符${group.resident > 0 ? ` · 常驻 ${fmt(group.resident)}` : ''}`),
                          ),
                          pattern !== undefined && h('button', {
                            type: 'button',
                            style: groupOn ? S.toggleOn : S.toggleOff,
                            disabled: saving,
                            title: `按通配模式 ${pattern} 整组常驻`,
                            onClick: () => toggleGroup(group.source, !groupOn),
                          }, groupOn ? `已整组常驻 ${pattern}` : '整组常驻'),
                        ),
                        !isCollapsed && group.tools.map(tool => catalogRowOf(tool, rowCtx)),
                      )
                    })
                    : rows.map(tool => catalogRowOf(tool, rowCtx)),
              ),
            ),
            config !== null && h('div', { style: S.card },
              h('h3', { style: S.cardTitle }, '其他设置'),
              h('div', { style: S.settingRow },
                h('div', { style: S.settingInfo },
                  h('div', { style: S.settingHead },
                    h('span', { style: S.settingLabel }, '折叠工具被直接调用时'),
                    h('code', { style: S.settingKey }, 'orphanPolicy'),
                  ),
                  h('p', { style: S.hint },
                    orphanPolicy === 'lenient'
                      ? 'lenient：这种直接调用会放行，交给工具自己的参数校验（模型没拿到 schema，通常仍会报错）。'
                      : 'strict：模型没先 tool_describe 就直接调折叠工具 → 拦下，并在报错里指路先 tool_describe、再 tool_call。'),
                ),
                h('div', { style: S.settingControl },
                  h('div', { style: S.segmented, role: 'group', 'aria-label': 'orphanPolicy' },
                    h('button', {
                      type: 'button',
                      style: orphanPolicy === 'strict' ? S.segmentOn : S.segmentOff,
                      disabled: saving,
                      'aria-pressed': orphanPolicy === 'strict',
                      title: 'orphanPolicy = strict：拒绝并指路',
                      onClick: () => changeOrphanPolicy('strict'),
                    }, '拒绝并指路'),
                    h('button', {
                      type: 'button',
                      style: orphanPolicy === 'lenient' ? S.segmentOn : S.segmentOff,
                      disabled: saving,
                      'aria-pressed': orphanPolicy === 'lenient',
                      title: 'orphanPolicy = lenient：放行',
                      onClick: () => changeOrphanPolicy('lenient'),
                    }, '放行'),
                  ),
                ),
              ),
              h('div', { style: S.settingDivider }),
              h('div', { style: S.settingRow },
                h('div', { style: S.settingInfo },
                  h('div', { style: S.settingHead },
                    h('span', { style: S.settingLabel }, '清单行带参数签名'),
                    h('code', { style: S.settingKey }, 'manifest.signatures'),
                  ),
                  h('p', { style: S.hint }, '清单每行是否附带 (参数名, 可选?)；关闭后只留名字与用途，省字符。'),
                ),
                h('div', { style: S.settingControl },
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': manifestSignatures,
                    'aria-label': 'manifest.signatures',
                    disabled: saving,
                    title: manifestSignatures ? '点击关闭' : '点击开启',
                    style: { ...S.switchTrack, background: manifestSignatures ? T.accent : T.border },
                    onClick: () => toggleSignatures(!manifestSignatures),
                  }, h('span', { style: { ...S.switchThumb, transform: manifestSignatures ? 'translateX(16px)' : 'translateX(0)' } })),
                ),
              ),
              h('div', { style: S.settingDivider }),
              h('div', { style: S.settingRow },
                h('div', { style: S.settingInfo },
                  h('div', { style: S.settingHead },
                    h('span', { style: S.settingLabel }, '描述截断字符数'),
                    h('code', { style: S.settingKey }, 'manifest.summaryChars'),
                  ),
                  h('p', { style: S.hint }, '0 = 不截断；描述首句超过这个长度会截断并以 … 结尾。'),
                ),
                h('div', { style: S.settingControl },
                  h('input', {
                    type: 'number',
                    min: 0,
                    step: 1,
                    style: summaryInvalid ? { ...S.numberInput, borderColor: T.error } : S.numberInput,
                    value: summaryDraft,
                    disabled: saving,
                    onChange: event => setSummaryDraft(event.target.value),
                    onKeyDown: (event) => { if (event.key === 'Enter') saveSummaryChars() },
                    'aria-label': 'manifest.summaryChars',
                  }),
                  h('button', {
                    type: 'button',
                    style: saving || summaryInvalid || !summaryDirty ? S.buttonDisabled : S.buttonPrimary,
                    disabled: saving || summaryInvalid || !summaryDirty,
                    onClick: saveSummaryChars,
                  }, '保存'),
                ),
              ),
            ),
          ),
        )
      }
    }

/**
     * sidebar.panellist 条目图标：三行列表，最后一行虚线代表被折叠的工具。
     * sidebar 自己拥有按钮、标签和选中态，这里只画 glyph。
     */
    function PanelIcon(props) {
      const size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('rect', { x: 3, y: 4.5, width: 18, height: 3.2, rx: 1 }),
        h('rect', { x: 3, y: 10.4, width: 18, height: 3.2, rx: 1 }),
        h('rect', { x: 3, y: 16.3, width: 18, height: 3.2, rx: 1, strokeDasharray: '2.4 2.4' }),
      )
    }

    // ---- Cordis 插件入口 ----

    const inject = ['slots', 'remote', 'sidebarRight']

    async function apply(ctx) {
      let mountError = ''
      try {
        const remote = ctx.get('remote')
        if (remote === undefined || typeof remote.$mount !== 'function') {
          throw new Error('remote service unavailable')
        }
        await remote.$mount(REMOTE)
      } catch (failure) {
        mountError = errorText(failure)
      }

      // 命名空间服务记在 gateway 的上下文上；每次调用现查，挂载失败时调用会带上原因。
      const lookup = () => {
        try {
          return ctx.get(`remote.${NAMESPACE}`)
        } catch {
          return undefined
        }
      }
      const call = async (name, args) => {
        const api = lookup()
        if (api === undefined) {
          throw new Error(`tool-defer: 面板远程服务不可用${mountError === '' ? '' : `（${mountError}）`}`)
        }
        return api[name](...args)
      }
      const api = {
        snapshot: sessionId => call('snapshot', [sessionId]),
        setResident: (sessionId, patterns) => call('setResident', [sessionId, patterns]),
        config: () => call('config', []),
        setPatterns: patterns => call('setPatterns', [patterns]),
        catalog: () => call('catalog', []),
        setOrphanPolicy: value => call('setOrphanPolicy', [value]),
        setManifestOptions: options => call('setManifestOptions', [options]),
        openDocs: (path, sessionId) => openDocs(path, sessionId),
      }

      /** 在 DSH 右侧的文件查看器里打开本地 README（dsh-resource://file/absolute/<path>）。 */
      const openDocs = (path, sessionId) => {
        try {
          if (typeof path !== 'string' || path === '') return false
          const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '')
          const encoded = normalized.split('/').map(segment => encodeURIComponent(segment).replace(/%3A/gi, ':')).join('/')
          const address = `dsh-resource://file/absolute/${encoded}`
          const sidebarRight = typeof ctx.get === 'function' ? ctx.get('sidebarRight') : undefined
          if (sidebarRight === undefined) return false
          if (sessionId !== undefined && typeof sidebarRight.openResourceIn === 'function') {
            try {
              sidebarRight.openResourceIn(sessionId, address)
              return true
            } catch {
              // 会话标签没有 adopt 时退到当前挂载的右侧栏
            }
          }
          sidebarRight.openResource(address)
          return true
        } catch (failure) {
          return false
        }
      }

      const SessionView = makeSessionPage(api, mountError)
      const GlobalPage = makeGlobalPage(api, mountError)

      // 会话上方的标签页：对话 / 对话轨迹 / 工具折叠（conversation.view list slot）。
      ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: PANEL_ID,
        order: 20,
        label: () => '工具折叠',
      }, SessionView)), 'dsh-tool-defer: session view')

      // 左侧「全局面板」：sidebar.panellist 增加入口，main 槽按同一个 key 提供整页（全局配置）。
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 25,
        label: () => '工具折叠',
      }, PanelIcon)), 'dsh-tool-defer: sidebar entry')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, GlobalPage)), 'dsh-tool-defer: main panel')
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
