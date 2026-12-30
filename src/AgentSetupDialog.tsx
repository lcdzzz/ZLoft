import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { api, desktop, explain } from './api'
import { Dialog } from './ui'
import {
  agentSetupApi,
  type AgentClient,
  type AgentSetupInspection,
  type ApplyAgentSetupResult,
  type ClientSetupStatus,
  type McpProbeResult,
  type WorkbuddyTarget,
} from './serverApi'

type SetupTab = AgentClient | 'manual'

const VERIFY_PROMPT = '请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情'

function stateBadge(state: string): { label: string; tone: 'ok' | 'info' | 'warn' | 'err' } {
  switch (state) {
    case 'configured_match':
      return { label: '已配置且一致', tone: 'ok' }
    case 'installed_match':
      return { label: '已安装同版', tone: 'ok' }
    case 'reused_shared':
      return { label: '已复用共享技能', tone: 'ok' }
    case 'missing':
      return { label: '待接入', tone: 'info' }
    case 'manual_import':
      return { label: '需在客户端导入', tone: 'info' }
    case 'unsupported':
      return { label: '客户端暂不支持', tone: 'info' }
    case 'configured_conflict':
      return { label: '已有冲突配置', tone: 'warn' }
    case 'conflict_custom':
      return { label: '已有自定义技能', tone: 'warn' }
    case 'invalid_file':
      return { label: '文件格式异常', tone: 'err' }
    case 'blocked':
      return { label: '已阻止自动写入', tone: 'warn' }
    default:
      return { label: state, tone: 'info' }
  }
}

export default function AgentSetupDialog({
  onClose,
  onToast,
  onOpenUninstall,
}: {
  onClose: () => void
  onToast: (message: string) => void
  onOpenUninstall?: () => void
}) {
  const [tab, setTab] = useState<SetupTab>('codex')
  const [workbuddyTarget, setWorkbuddyTarget] = useState<WorkbuddyTarget | null>(null)
  const [inspection, setInspection] = useState<AgentSetupInspection | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<McpProbeResult | null>(null)

  const [installMcp, setInstallMcp] = useState(true)
  const [installSkill, setInstallSkill] = useState(true)
  const [installHook, setInstallHook] = useState(true)
  const [showHookPreview, setShowHookPreview] = useState(false)
  const [applying, setApplying] = useState(false)
  const [applyResult, setApplyResult] = useState<ApplyAgentSetupResult | null>(null)

  const [showRawFields, setShowRawFields] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const loadInspection = useCallback(async (wbTarget: WorkbuddyTarget | null) => {
    if (!desktop) {
      setLoading(false)
      setError('请在 ZLoft 桌面应用中使用 AI 助手接入功能。')
      return
    }
    setLoading(true)
    setError('')
    try {
      const data = await agentSetupApi.inspect(wbTarget)
      setInspection(data)
    } catch (err) {
      setError(explain(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadInspection(workbuddyTarget)
  }, [loadInspection, workbuddyTarget])

  const activeClient: ClientSetupStatus | null = useMemo(() => {
    if (!inspection || tab === 'manual') return null
    return inspection.clients.find(c => c.client === tab) ?? null
  }, [inspection, tab])

  useEffect(() => {
    setApplyResult(null)
    if (!activeClient) return
    setInstallMcp(activeClient.canAutoWriteMcp)
    setInstallSkill(activeClient.canAutoWriteSkill && activeClient.skillState !== 'reused_shared')
    setInstallHook(activeClient.canAutoWriteHook)
    setShowHookPreview(activeClient.hookState === 'configured_conflict' || activeClient.hookState === 'invalid_file')
    setShowRawFields(activeClient.mcpState === 'configured_conflict' || activeClient.mcpState === 'invalid_file')
  }, [
    activeClient?.client,
    activeClient?.snapshotFingerprint,
    activeClient?.hookState,
    activeClient?.canAutoWriteHook,
  ])

  async function copyText(key: string, text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      onToast(`已复制${label}`)
      window.setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1600)
    } catch {
      onToast('复制失败，请手动选中复制')
    }
  }

  async function handleProbe() {
    setProbing(true)
    setProbeResult(null)
    try {
      const res = await agentSetupApi.probeMcp()
      setProbeResult(res)
      if (res.ok) {
        onToast(`MCP 握手通过：${res.serverName} ${res.serverVersion}（${res.tools.length} 个工具）`)
      } else {
        onToast(res.error || 'MCP 握手失败')
      }
    } catch (err) {
      const msg = explain(err)
      setProbeResult({ ok: false, tools: [], latencyMs: 0, error: msg })
      onToast(msg)
    } finally {
      setProbing(false)
    }
  }

  async function handlePickNode() {
    try {
      const picked = await agentSetupApi.pickNodeBinary()
      if (picked) {
        onToast(`已选择 Node.js：${picked}`)
        setProbeResult(null)
        await loadInspection(workbuddyTarget)
      }
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function handleApply() {
    if (!activeClient) return
    setApplying(true)
    setError('')
    try {
      const res = await agentSetupApi.apply({
        client: activeClient.client,
        installMcp,
        installSkill,
        installHook,
        workbuddyTarget: activeClient.client === 'workbuddy' ? workbuddyTarget : null,
        expectedFingerprint: activeClient.snapshotFingerprint,
      })
      setApplyResult(res)
      await loadInspection(workbuddyTarget)
      if (res.ok) {
        onToast(`${activeClient.displayName} 接入文件已更新，请重启客户端后验证`)
      } else {
        onToast('部分步骤未完成，请查看下方详情')
      }
    } catch (err) {
      setError(explain(err))
    } finally {
      setApplying(false)
    }
  }

  async function handleOpenHub() {
    try {
      await agentSetupApi.openServerHubDir()
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function handleRevealZip() {
    try {
      await agentSetupApi.revealBundledSkillZip()
      onToast('已在文件管理器中定位 zloft-ssh.zip')
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function handleSaveZip() {
    try {
      const saved = await agentSetupApi.saveBundledSkillZip()
      if (saved) onToast(`技能包已保存到：${saved}`)
    } catch (err) {
      onToast(explain(err))
    }
  }

  const genericClient = inspection?.clients.find(c => c.client === 'antigravity') ?? inspection?.clients[0] ?? null
  const canSubmitApply = Boolean(
    activeClient &&
      !applying &&
      ((installMcp && activeClient.canAutoWriteMcp) ||
        (installSkill && activeClient.canAutoWriteSkill) ||
        (installHook && activeClient.canAutoWriteHook)),
  )

  return (
    <Dialog title="接入 AI 助手（Codex / Antigravity / WorkBuddy）" onClose={onClose} error={error} wide>
      <div className="agent-setup">
        {loading && !inspection ? (
          <div className="agent-setup-loading">
            <Loader2 size={20} className="sh-spin" /> 正在检测本机运行环境与客户端配置…
          </div>
        ) : inspection ? (
          <>
            {/* Top Environment Check Strip */}
            <section className="agent-env-card" aria-label="环境自检">
              <div className="agent-env-head">
                <div className="agent-env-title">
                  <Bot size={16} />
                  <strong>本机运行环境自检</strong>
                  <span className="agent-ver-pill">ZLoft v{inspection.appVersion}</span>
                </div>
                <div className="agent-env-actions">
                  <button
                    type="button"
                    className="secondary sh-btn-sm"
                    disabled={probing || !inspection.node.meetsBaseline || inspection.mcpEntry.blocked}
                    onClick={() => void handleProbe()}
                  >
                    {probing ? <Loader2 size={13} className="sh-spin" /> : <PlugZap size={13} />}
                    {probing ? '握手中…' : '测试 MCP 握手'}
                  </button>
                  <button
                    type="button"
                    className="secondary sh-btn-sm"
                    onClick={() => void handleOpenHub()}
                  >
                    <FolderOpen size={13} /> 打开数据目录
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title="刷新环境检测"
                    aria-label="刷新环境检测"
                    onClick={() => void loadInspection(workbuddyTarget)}
                  >
                    <RefreshCw size={14} className={loading ? 'sh-spin' : undefined} />
                  </button>
                </div>
              </div>

              <div className="agent-env-grid">
                <div className={`agent-check-row ${inspection.node.meetsBaseline ? 'is-ok' : 'is-warn'}`}>
                  {inspection.node.meetsBaseline ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <div className="agent-check-body">
                    <div>
                      <strong>Node.js 运行时</strong>
                      <span>{inspection.node.message}</span>
                    </div>
                    {inspection.node.path && <code>{inspection.node.path}</code>}
                  </div>
                  <div className="agent-check-ops">
                    <button type="button" className="secondary sh-btn-sm" onClick={() => void handlePickNode()}>
                      定位 node
                    </button>
                    {!inspection.node.meetsBaseline && (
                      <button
                        type="button"
                        className="secondary sh-btn-sm"
                        onClick={() => void api.openExternal('https://nodejs.org/en/download').catch(() => {})}
                      >
                        <ExternalLink size={12} /> 下载 Node 22 LTS
                      </button>
                    )}
                  </div>
                </div>

                <div className={`agent-check-row ${inspection.mcpEntry.found && !inspection.mcpEntry.blocked ? 'is-ok' : 'is-warn'}`}>
                  {inspection.mcpEntry.found && !inspection.mcpEntry.blocked ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <div className="agent-check-body">
                    <div>
                      <strong>随包 SSH MCP 组件</strong>
                      <span>
                        {inspection.mcpEntry.found
                          ? (inspection.mcpEntry.source === 'bundled' ? '已就绪（直接引用安装包内置纯 JS 依赖）' : '本地开发模式入口')
                          : '未找到内置 MCP 组件'}
                      </span>
                    </div>
                    {inspection.mcpEntry.path && <code>{inspection.mcpEntry.path}</code>}
                    {inspection.mcpEntry.warning && <p className="agent-inline-warn">{inspection.mcpEntry.warning}</p>}
                  </div>
                </div>

                <div className={`agent-check-row ${inspection.serverHub.writable ? 'is-ok' : 'is-warn'}`}>
                  {inspection.serverHub.writable ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <div className="agent-check-body">
                    <div>
                      <strong>服务器数据中心</strong>
                      <span>
                        {inspection.serverHub.writable
                          ? `已就绪 · 当前 ${inspection.serverHub.serverCount} 台服务器（零台也可先完成接入）`
                          : (inspection.serverHub.blockedReason || '目录不可写')}
                      </span>
                    </div>
                    <code>{inspection.serverHub.path}</code>
                  </div>
                </div>
              </div>

              {probeResult && (
                <div className={`agent-probe-banner ${probeResult.ok ? 'is-ok' : 'is-err'}`}>
                  {probeResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <span>
                    {probeResult.ok
                      ? `MCP 握手通过（${probeResult.latencyMs}ms）· ${probeResult.serverName} v${probeResult.serverVersion} · ${probeResult.tools.length} 个工具就绪：${probeResult.tools.join(', ')}`
                      : `MCP 握手未通过：${probeResult.error}`}
                  </span>
                </div>
              )}
            </section>

            {/* Security Notice */}
            <div className="agent-security-notice">
              <ShieldAlert size={15} />
              <span>
                <strong>安全提示（强烈建议启用强安检 Hook）：</strong>
                SSH MCP 含命令执行与文件传输能力，仅靠技能提示词（<code>SKILL.md</code>）属于软约束，不能替代机械拦截。建议同时勾选下方 <strong>强安检 Hook（<code>zloft-ssh-guard</code>）</strong>，实现只读排查自动放行、写/删/上传/重启强制本机人工确认并保护密码簿与安全配置。改动任何已有配置前都会先生成唯一 <code>.bak</code> 备份。
              </span>
            </div>

            {/* Client Tabs */}
            <div className="agent-tabs" role="tablist" aria-label="选择 AI 桌面客户端">
              {inspection.clients.map(c => (
                <button
                  key={c.client}
                  type="button"
                  role="tab"
                  aria-selected={tab === c.client}
                  className={`agent-tab${tab === c.client ? ' is-active' : ''}`}
                  onClick={() => setTab(c.client)}
                >
                  <span>{c.displayName}</span>
                  {c.mcpState === 'configured_match' && <span className="agent-dot is-ok" title="MCP 已配置" />}
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'manual'}
                className={`agent-tab${tab === 'manual' ? ' is-active' : ''}`}
                onClick={() => setTab('manual')}
              >
                其他客户端 / 手动
              </button>
            </div>

            {activeClient ? (
              <div className="agent-client-pane">
                {/* WorkBuddy candidate path disambiguation */}
                {activeClient.configCandidates.length > 0 && (
                  <div className="agent-candidate-box">
                    <span className="agent-candidate-label">
                      WorkBuddy MCP 配置路径（若不确定，请先在 WorkBuddy「插件 → MCP 服务器 → 配置 MCP」中核实）：
                    </span>
                    <div className="agent-candidate-options">
                      {activeClient.configCandidates.map(cand => (
                        <button
                          key={cand.id}
                          type="button"
                          className={`secondary sh-btn-sm${activeClient.selectedCandidate === cand.id ? ' is-selected' : ''}`}
                          onClick={() => setWorkbuddyTarget(cand.id as WorkbuddyTarget)}
                        >
                          {cand.label}{cand.exists ? ' · 已检测到' : ''}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Two independent items: MCP + Skill */}
                <div className="agent-item-list">
                  <label className={`agent-item-card${activeClient.canAutoWriteMcp ? '' : ' is-readonly'}`}>
                    <input
                      type="checkbox"
                      checked={installMcp}
                      disabled={!activeClient.canAutoWriteMcp}
                      onChange={e => setInstallMcp(e.target.checked)}
                    />
                    <div className="agent-item-content">
                      <div className="agent-item-top">
                        <strong>配置 SSH MCP（{activeClient.configFormat.toUpperCase()}）</strong>
                        <span className={`agent-badge is-${stateBadge(activeClient.mcpState).tone}`}>
                          {stateBadge(activeClient.mcpState).label}
                        </span>
                      </div>
                      <code className="agent-path-line">{activeClient.configPath}</code>
                      <p>{activeClient.mcpStateDetail}</p>
                    </div>
                  </label>

                  <div className={`agent-item-card${activeClient.canAutoWriteSkill ? '' : ' is-readonly'}`}>
                    {activeClient.skillManualZip ? (
                      <Sparkles size={15} className="agent-item-icon" />
                    ) : (
                      <input
                        type="checkbox"
                        checked={installSkill}
                        disabled={!activeClient.canAutoWriteSkill}
                        onChange={e => setInstallSkill(e.target.checked)}
                      />
                    )}
                    <div className="agent-item-content">
                      <div className="agent-item-top">
                        <strong>安装通用工作流技能（zloft-ssh）</strong>
                        <span className={`agent-badge is-${stateBadge(activeClient.skillState).tone}`}>
                          {stateBadge(activeClient.skillState).label}
                        </span>
                      </div>
                      {!activeClient.skillManualZip && (
                        <code className="agent-path-line">{activeClient.skillTargetPath}</code>
                      )}
                      <p>{activeClient.skillStateDetail}</p>
                      {activeClient.skillManualZip && (
                        <div className="agent-inline-ops">
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void handleRevealZip()}>
                            <FolderOpen size={13} /> 定位 zloft-ssh.zip
                          </button>
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void handleSaveZip()}>
                            <Download size={13} /> 另存技能包…
                          </button>
                          {inspection.skillAsset.content && (
                            <button
                              type="button"
                              className="secondary sh-btn-sm"
                              onClick={() => void copyText('wb-skill', inspection.skillAsset.content!, '通用 Skill 正文')}
                            >
                              {copiedKey === 'wb-skill' ? <Check size={13} /> : <Copy size={13} />} 复制 Skill 正文
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Item 3: PreToolUse Security Hook */}
                  <div className={`agent-item-card${activeClient.canAutoWriteHook ? '' : ' is-readonly'}`}>
                    {activeClient.hookSupported ? (
                      <input
                        id="agent-install-hook"
                        type="checkbox"
                        checked={installHook}
                        disabled={!activeClient.canAutoWriteHook}
                        onChange={e => setInstallHook(e.target.checked)}
                      />
                    ) : (
                      <ShieldCheck size={15} className="agent-item-icon" />
                    )}
                    <div className="agent-item-content">
                      <div className="agent-item-top">
                        <label htmlFor="agent-install-hook">
                          <strong>安装强安检 Hook（zloft-ssh-guard，推荐）</strong>
                        </label>
                        <span className={`agent-badge is-${stateBadge(activeClient.hookState).tone}`}>
                          {activeClient.hookState === 'missing' ? '待安装（推荐）' : stateBadge(activeClient.hookState).label}
                        </span>
                      </div>
                      {activeClient.hookTargetPath && (
                        <code className="agent-path-line">{activeClient.hookTargetPath}</code>
                      )}
                      <p>{activeClient.hookStateDetail}</p>
                      {activeClient.hookPreview && (
                        <div className="agent-inline-ops">
                          <button
                            type="button"
                            className="secondary sh-btn-sm"
                            onClick={() => setShowHookPreview(v => !v)}
                          >
                            {showHookPreview ? '收起 Hook 预览' : '查看 Hook 配置预览'}
                          </button>
                          <button
                            type="button"
                            className="secondary sh-btn-sm"
                            onClick={() => void copyText('hook-preview', activeClient.hookPreview, 'Hook 配置 JSON')}
                          >
                            {copiedKey === 'hook-preview' ? <Check size={12} /> : <Copy size={12} />} 复制 Hook JSON
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {showHookPreview && activeClient.hookPreview && (
                  <div className="agent-preview-box">
                    <div className="agent-preview-head">
                      <strong>将写入的强安检 Hook 配置预览（保留原 hooks.json 其他项）</strong>
                    </div>
                    <pre className="agent-code-block"><code>{activeClient.hookPreview}</code></pre>
                  </div>
                )}

                {/* Config Preview & Copy Fallbacks */}
                {activeClient.configPreview && (
                  <div className="agent-preview-box">
                    <div className="agent-preview-head">
                      <strong>将新增的配置预览（仅新增项，不会覆盖原文件其他配置）</strong>
                      <div className="agent-preview-ops">
                        <button
                          type="button"
                          className="secondary sh-btn-sm"
                          onClick={() => void copyText('snippet', activeClient.configPreview, '配置片段')}
                        >
                          {copiedKey === 'snippet' ? <Check size={12} /> : <Copy size={12} />} 复制片段
                        </button>
                        {activeClient.configFormat === 'json' && (
                          <button
                            type="button"
                            className="secondary sh-btn-sm"
                            onClick={() => void copyText('full', activeClient.fullNewFilePreview, '完整新文件样例')}
                          >
                            {copiedKey === 'full' ? <Check size={12} /> : <Copy size={12} />} 复制新文件样例
                          </button>
                        )}
                        <button
                          type="button"
                          className="secondary sh-btn-sm"
                          onClick={() => setShowRawFields(v => !v)}
                        >
                          {showRawFields ? '收起逐字段' : '逐字段复制'}
                        </button>
                      </div>
                    </div>
                    <pre className="agent-code-block"><code>{activeClient.configPreview}</code></pre>

                    {showRawFields && activeClient.rawFields && (
                      <div className="agent-raw-fields">
                        <div className="agent-raw-row">
                          <span>服务名</span>
                          <code>{activeClient.rawFields.serverName}</code>
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void copyText('f-name', activeClient.rawFields!.serverName, '服务名')}>复制</button>
                        </div>
                        <div className="agent-raw-row">
                          <span>command</span>
                          <code>{activeClient.rawFields.command}</code>
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void copyText('f-cmd', activeClient.rawFields!.command, 'command')}>复制</button>
                        </div>
                        <div className="agent-raw-row">
                          <span>args[0]</span>
                          <code>{activeClient.rawFields.args[0]}</code>
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void copyText('f-arg', activeClient.rawFields!.args[0], 'args')}>复制</button>
                        </div>
                        {activeClient.rawFields.env.map(item => (
                          <div key={item.key} className="agent-raw-row">
                            <span>env.{item.key}</span>
                            <code>{item.value}</code>
                            <button type="button" className="secondary sh-btn-sm" onClick={() => void copyText(`f-env-${item.key}`, item.value, item.key)}>复制</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Apply Result & Next Steps */}
                {applyResult && (
                  <div className={`agent-result-box ${applyResult.ok ? 'is-ok' : 'is-err'}`}>
                    <strong>{applyResult.ok ? '写入已完成，请按以下步骤完成客户端验证：' : '执行结果（请检查失败项）：'}</strong>
                    <ul>
                      <li>
                        技能：{applyResult.skill.message}
                        {applyResult.skill.backupPath && <>（原备份：<code>{applyResult.skill.backupPath}</code>）</>}
                      </li>
                      <li>
                        MCP：{applyResult.mcp.message}
                        {applyResult.mcp.backupPath && <>（原备份：<code>{applyResult.mcp.backupPath}</code>）</>}
                      </li>
                      <li>
                        强安检 Hook：{applyResult.hook.message}
                        {applyResult.hook.backupPath && <>（原备份：<code>{applyResult.hook.backupPath}</code>）</>}
                      </li>
                    </ul>
                    <ol className="agent-next-steps">
                      {applyResult.nextSteps.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ol>
                  </div>
                )}

                {/* Verification Prompt */}
                <div className="agent-verify-box">
                  <div>
                    <strong>重启客户端后的安全验收提问（只查清单，不连主机）：</strong>
                    <code>{VERIFY_PROMPT}</code>
                  </div>
                  <button
                    type="button"
                    className="secondary sh-btn-sm"
                    onClick={() => void copyText('verify-prompt', VERIFY_PROMPT, '验收提问')}
                  >
                    {copiedKey === 'verify-prompt' ? <Check size={12} /> : <Copy size={12} />} 复制提问
                  </button>
                </div>

                <div className="dialog-actions">
                  {onOpenUninstall && (
                    <button
                      type="button"
                      className="secondary sh-btn-sm"
                      style={{ marginRight: 'auto' }}
                      onClick={() => {
                        onClose()
                        onOpenUninstall()
                      }}
                    >
                      卸载 ZLoft…
                    </button>
                  )}
                  <button type="button" className="secondary" onClick={onClose}>关闭</button>
                  <button
                    type="button"
                    className="primary"
                    disabled={!canSubmitApply}
                    onClick={() => void handleApply()}
                  >
                    {applying ? <Loader2 size={14} className="sh-spin" /> : <CheckCircle2 size={14} />}
                    {applying ? '写入中…' : '确认写入所选项'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="agent-client-pane">
                <p className="agent-manual-intro">
                  适用于 Cursor、Claude Desktop、Claude Code 或手工配置场景。请优先通过客户端的 MCP 设置界面添加，不要覆盖已有配置文件中的其他服务。
                </p>
                {genericClient?.fullNewFilePreview ? (
                  <div className="agent-preview-box">
                    <div className="agent-preview-head">
                      <strong>标准 MCP JSON（stdio）</strong>
                      <button
                        type="button"
                        className="secondary sh-btn-sm"
                        onClick={() => void copyText('manual-json', genericClient.fullNewFilePreview, '标准 MCP JSON')}
                      >
                        {copiedKey === 'manual-json' ? <Check size={12} /> : <Copy size={12} />} 复制 JSON
                      </button>
                    </div>
                    <pre className="agent-code-block"><code>{genericClient.fullNewFilePreview}</code></pre>
                  </div>
                ) : (
                  <p className="agent-inline-warn">当前环境未满足自动生成条件，请先解决上方环境自检提示。</p>
                )}

                {inspection.skillAsset.content && (
                  <div className="agent-preview-box">
                    <div className="agent-preview-head">
                      <strong>通用技能原文（SKILL.md）</strong>
                      <div className="agent-preview-ops">
                        <button
                          type="button"
                          className="secondary sh-btn-sm"
                          onClick={() => void copyText('manual-skill', inspection.skillAsset.content!, 'Skill 原文')}
                        >
                          {copiedKey === 'manual-skill' ? <Check size={12} /> : <Copy size={12} />} 复制正文
                        </button>
                        {inspection.skillAsset.zipPath && (
                          <button type="button" className="secondary sh-btn-sm" onClick={() => void handleSaveZip()}>
                            <Download size={12} /> 另存 ZIP
                          </button>
                        )}
                      </div>
                    </div>
                    <pre className="agent-code-block agent-code-skill"><code>{inspection.skillAsset.content}</code></pre>
                  </div>
                )}

                <div className="dialog-actions">
                  <button type="button" className="secondary" onClick={onClose}>关闭</button>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  )
}
