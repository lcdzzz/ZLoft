import { isMac, isWindows } from './platform'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  FileText,
  Fingerprint,
  KeyRound,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Server,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { explain } from './api'
import { Dialog, NO_AUTOCORRECT } from './ui'
import { useDelayedFlag, useSlidingIndicator, useTransientTrigger } from './motion'
import PasswordBookView from './PasswordBookView'
import ServerEditDialog from './ServerEditDialog'
import {
  envTone,
  formatEnvLabel,
  serverApi,
  type ConnectionTestResult,
  type GitIgnoreStatus,
  type PasswordEntry,
  type ServerManifestIssue,
  type ServerSummary,
} from './serverApi'

const MAX_VISIBLE_SERVICES = 3

export type ServerHubTab = 'servers' | 'passwords'

interface Props {
  initialTab?: ServerHubTab
  initialAction?: { type: 'new' } | { type: 'edit'; serverId: string } | null
  canClose?: boolean
  onTabChange?: (tab: ServerHubTab) => void
  onSelectLibrary?: () => void
  onActionHandled?: () => void
  onClose: () => void
  onOpenManifest: (manifestPath: string) => void
  onOpenAgentSetup?: () => void
  onLibraryMutated: () => Promise<void>
  onToast: (message: string) => void
}

export default function ServerHubPanel({
  initialTab = 'servers',
  initialAction = null,
  canClose = true,
  onTabChange,
  onSelectLibrary,
  onActionHandled,
  onClose,
  onOpenManifest,
  onOpenAgentSetup,
  onLibraryMutated,
  onToast,
}: Props) {
  const [tab, setTab] = useState<ServerHubTab>(initialTab)
  const [servers, setServers] = useState<ServerSummary[]>([])
  const [issues, setIssues] = useState<ServerManifestIssue[]>([])
  const [envs, setEnvs] = useState<string[]>(['生产', '预发', '测试', '开发'])
  const [credentials, setCredentials] = useState<PasswordEntry[]>([])
  const [gitignoreStatus, setGitignoreStatus] = useState<GitIgnoreStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [envFilter, setEnvFilter] = useState<string>('all')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<ServerSummary | 'new' | null>(null)
  const [deleting, setDeleting] = useState<ServerSummary | null>(null)
  const [addingEnv, setAddingEnv] = useState(false)
  const [newEnvName, setNewEnvName] = useState('')
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [expandedServices, setExpandedServices] = useState<Record<string, boolean>>({})
  const [refreshSpin, triggerRefreshSpin] = useTransientTrigger(460)
  const showLoading = useDelayedFlag(loading, 150)
  const tabsRef = useRef<HTMLDivElement>(null)
  useSlidingIndicator(tabsRef, `${tab}:${servers.length}:${credentials.length}`)

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const changeTab = useCallback((next: ServerHubTab) => {
    setTab(next)
    onTabChange?.(next)
  }, [onTabChange])

  const loadAll = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [report, credList, gi, envList] = await Promise.all([
        serverApi.listServersReport(),
        serverApi.listPasswordBook(),
        serverApi.checkGitignoreStatus(),
        serverApi.listServerEnvs(),
      ])
      setServers(report.servers)
      setIssues(report.issues)
      setCredentials(credList)
      setGitignoreStatus(gi)
      setEnvs(envList)
    } catch (err) {
      setCredentials([])
      setGitignoreStatus(null)
      setError(explain(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    if (!initialAction || loading) return
    if (initialAction.type === 'new') {
      changeTab('servers')
      setEditing('new')
      onActionHandled?.()
    } else if (initialAction.type === 'edit') {
      const target = servers.find(s => s.id === initialAction.serverId)
      changeTab('servers')
      if (target) setEditing(target)
      onActionHandled?.()
    }
  }, [initialAction, loading, servers, onActionHandled, changeTab])

  const filterEnvs = useMemo(() => {
    const set = new Set<string>(envs)
    for (const s of servers) {
      if (s.env) set.add(s.env)
    }
    return [...set]
  }, [envs, servers])

  const filteredServers = useMemo(() => {
    const q = query.trim().toLowerCase()
    return servers.filter(item => {
      if (envFilter !== 'all' && item.env !== envFilter) return false
      if (!q) return true
      const haystack = [
        item.id,
        item.name,
        item.env,
        item.host,
        item.username,
        ...item.servicesSummary,
      ].join(' ').toLowerCase()
      return haystack.includes(q)
    })
  }, [servers, envFilter, query])

  async function handleTest(server: ServerSummary) {
    setTestingId(server.id)
    try {
      const res = await serverApi.testConnection(server.id)
      setTestResults(prev => ({ ...prev, [server.id]: res }))
      if (res.ok) {
        onToast(`${server.name} 连接成功 (${res.latencyMs}ms)`)
      } else {
        onToast(`${server.name} 连接失败`)
      }
    } catch (err) {
      const message = explain(err)
      setTestResults(prev => ({ ...prev, [server.id]: { ok: false, latencyMs: 0, error: message } }))
      onToast(message)
    } finally {
      setTestingId(null)
    }
  }

  async function handleDeleteServer() {
    if (!deleting) return
    try {
      await serverApi.deleteServer(deleting.id)
      const removedName = deleting.name
      setDeleting(null)
      await Promise.all([loadAll(), onLibraryMutated()])
      onToast(`已将 ${removedName} 清单移入回收站`)
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function handleServerSaved(saved: ServerSummary) {
    setEditing(null)
    await Promise.all([loadAll(), onLibraryMutated()])
    onToast(`已保存服务器 ${saved.name}`)
  }

  async function handleRemoveEnv(key: string) {
    try {
      const next = await serverApi.removeServerEnv(key)
      setEnvs(next)
      if (envFilter === key) setEnvFilter('all')
      onToast(`已删除环境「${key}」`)
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function handleAddEnv() {
    const trimmed = newEnvName.trim()
    if (!trimmed) return
    try {
      const next = await serverApi.addServerEnv(trimmed)
      setEnvs(next)
      setNewEnvName('')
      setAddingEnv(false)
      onToast(`已添加自定义环境「${trimmed}」`)
    } catch (err) {
      onToast(explain(err))
    }
  }

  async function copyServerId(id: string) {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
      onToast(`已复制服务器 ID：${id}`)
      window.setTimeout(() => setCopiedId(cur => (cur === id ? null : cur)), 1600)
    } catch {
      onToast('复制失败，请手动选中复制')
    }
  }

  async function handleClearKnownHost(server: ServerSummary) {
    try {
      const removed = await serverApi.clearKnownHost(server.id)
      if (removed > 0) {
        onToast(`已清除 ${server.name} 的 ${removed} 条主机指纹记录，下次连接将重新校验`)
      } else {
        onToast(`${server.name} 在 known_hosts 中暂无已记录指纹`)
      }
    } catch (err) {
      onToast(explain(err))
    }
  }

  return (
    <section className="sh-panel motion-view-enter" aria-label="服务器工作台">
      <header className="sh-header">
        <div className="sh-header-title">
          <div className="sh-header-icon"><Server size={18} /></div>
          <div>
            <h1>服务器工作台</h1>
            <p>
              独立于所有知识库 · 清单存入{' '}
              <code>{isWindows ? '%USERPROFILE%\\.zloft\\servers\\*.md' : '~/.zloft/servers/*.md'}</code>
              ，凭据经 AES-256-GCM 加密存入本机{' '}
              <code>{isWindows ? '%USERPROFILE%\\.zloft\\password-book.local.json' : '~/.zloft/password-book.local.json'}</code>
            </p>
          </div>
        </div>
        <div className="sh-header-right">
          {onOpenAgentSetup && (
            <button
              type="button"
              className="secondary sh-btn-sm"
              title="一键配置 Codex / Antigravity / WorkBuddy 桌面端 SSH MCP 与通用技能"
              onClick={onOpenAgentSetup}
            >
              <Bot size={14} /> 接入 AI 助手
            </button>
          )}
          <div className="sh-tabs has-sliding-pill" ref={tabsRef} role="tablist">
            <span className="sliding-pill" aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'servers'}
              className={tab === 'servers' ? 'is-active' : ''}
              onClick={() => changeTab('servers')}
            >
              <Server size={14} /> 服务器配置 <span className="sh-count">{servers.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'passwords'}
              className={tab === 'passwords' ? 'is-active' : ''}
              onClick={() => changeTab('passwords')}
            >
              <KeyRound size={14} /> 密码簿 <span className="sh-count">{credentials.length}</span>
            </button>
          </div>
          <button
            type="button"
            className="icon-button"
            title="刷新"
            aria-label="刷新服务器与密码簿"
            onClick={() => { triggerRefreshSpin(); void loadAll() }}
          >
            <RefreshCw size={15} className={refreshSpin ? 'motion-spin-once' : undefined} />
          </button>
          {canClose && (
            <button
              type="button"
              className="icon-button"
              title="返回笔记"
              aria-label="关闭服务器工作台"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="sh-error-banner" role="alert">
          <AlertTriangle size={15} /> {error}
        </div>
      )}

      <div className="sh-body">
        {loading ? (
          showLoading ? <div className="sh-empty motion-view-enter"><Loader2 size={22} className="sh-spin" /> 正在加载服务器与密码簿…</div> : null
        ) : tab === 'passwords' ? (
          <PasswordBookView
            entries={credentials}
            servers={servers}
            gitignoreStatus={gitignoreStatus}
            onChanged={async () => { await Promise.all([loadAll(), onLibraryMutated()]) }}
            onOpenServerManifest={path => onOpenManifest(path)}
            onToast={onToast}
          />
        ) : (
          <div className="sh-servers">
            <div className="sh-toolbar">
              <div className="sh-search">
                <Search size={14} />
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="搜索服务器名称、ID、环境、IP 或部署的服务…"
                />
              </div>
              <div className="sh-env-filters">
                <button
                  type="button"
                  className={envFilter === 'all' ? 'is-active' : ''}
                  onClick={() => setEnvFilter('all')}
                >
                  全部
                </button>
                {filterEnvs.map(key => (
                  <span key={key} className="sh-env-chip-wrap">
                    <button
                      type="button"
                      className={(envFilter === key ? 'is-active ' : '') + `is-${envTone(key)}`}
                      onClick={() => setEnvFilter(key)}
                    >
                      {formatEnvLabel(key)}
                    </button>
                    {!['生产', '预发', '测试', '开发'].includes(key) && (
                      <span
                        role="button"
                        className="sh-env-chip-del"
                        title="删除该环境（仅限未被服务器使用）"
                        onClick={() => void handleRemoveEnv(key)}
                      >
                        ×
                      </span>
                    )}
                  </span>
                ))}
                <button
                  type="button"
                  className="sh-env-add-btn"
                  title="添加自定义环境"
                  onClick={() => setAddingEnv(v => !v)}
                >
                  <Plus size={12} /> 环境
                </button>
              </div>
              <button type="button" className="primary" onClick={() => setEditing('new')}>
                <Plus size={15} /> 新增服务器
              </button>
            </div>

            {addingEnv && (
              <div className="sh-inline-add sh-inline-add-bar">
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={newEnvName}
                  onChange={e => setNewEnvName(e.target.value)}
                  placeholder="输入自定义环境名（如：客户A线上 / 灰度 / 阿里云上海）"
                  onKeyDown={e => { if (e.key === 'Enter') void handleAddEnv() }}
                />
                <button type="button" className="primary sh-btn-sm" onClick={() => void handleAddEnv()}>保存环境</button>
                <button type="button" className="secondary sh-btn-sm" onClick={() => setAddingEnv(false)}>取消</button>
              </div>
            )}

            {issues.length > 0 && (
              <div className="sh-issues-banner" role="alert">
                <div className="sh-issues-head">
                  <AlertTriangle size={15} />
                  <strong>发现 {issues.length} 个服务器清单格式异常（已暂停加载，请检查修复）</strong>
                </div>
                <ul className="sh-issues-list">
                  {issues.map(issue => (
                    <li key={issue.manifestPath}>
                      <div className="sh-issue-info">
                        <code>{issue.fileName}</code>
                        <span>{issue.reason}</span>
                      </div>
                      <button
                        type="button"
                        className="secondary sh-btn-sm"
                        onClick={() => onOpenManifest(issue.manifestPath)}
                      >
                        <FileText size={13} /> 打开排查
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {filteredServers.length === 0 ? (
              <div className="sh-empty">
                <Server size={28} strokeWidth={1.6} />
                <h3>
                  {servers.length === 0
                    ? (issues.length > 0 ? '现有服务器清单存在格式异常' : '还没有配置服务器')
                    : '没有符合条件的服务器'}
                </h3>
                <p>
                  {servers.length === 0
                    ? (issues.length > 0
                      ? '请先点击上方告警中的「打开排查」修复 YAML 头部或通过历史版本恢复，修复后服务器会自动重新出现。'
                      : '新增后会自动在 servers/ 目录生成一机一档清单笔记，支持一键接入 Codex、Antigravity 与 WorkBuddy 桌面端。')
                    : '调整环境筛选或搜索词试试。'}
                </p>
                {servers.length === 0 && issues.length === 0 && (
                  <div className="sh-empty-actions">
                    <button type="button" className="primary" onClick={() => setEditing('new')}>
                      <Plus size={15} /> 新增第一台服务器
                    </button>
                    {onOpenAgentSetup && (
                      <button type="button" className="secondary" onClick={onOpenAgentSetup}>
                        <Bot size={15} /> 先接入 AI 助手
                      </button>
                    )}
                    {onSelectLibrary && (
                      <button type="button" className="secondary" onClick={onSelectLibrary}>
                        选择笔记库文件夹
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="sh-card-grid">
                {filteredServers.map(server => {
                  const testRes = testResults[server.id]
                  const isTesting = testingId === server.id
                  const tone = envTone(server.env)
                  return (
                    <article key={server.id} className="sh-card">
                      <header className="sh-card-head">
                        <div className="sh-card-title">
                          <span className={`sh-env-badge is-${tone}`}>{formatEnvLabel(server.env)}</span>
                          <div className="sh-card-title-text">
                            <strong>{server.name}</strong>
                            <button
                              type="button"
                              className={`sh-id-copy${copiedId === server.id ? ' is-copied-ok' : ''}`}
                              title="点击复制服务器 ID（给 Agent 使用）"
                              onClick={() => void copyServerId(server.id)}
                            >
                              <span>ID: {server.id}</span>
                              {copiedId === server.id ? <span className="motion-pop"><Check size={11} /></span> : <Copy size={11} />}
                            </button>
                          </div>
                        </div>
                        <div className="sh-card-actions">
                          <button
                            type="button"
                            className="icon-button"
                            title="重置主机指纹（服务器重装后清除 known_hosts 记录）"
                            onClick={() => void handleClearKnownHost(server)}
                          >
                            <Fingerprint size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-button"
                            title="编辑连接配置"
                            onClick={() => setEditing(server)}
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-button is-danger-hover"
                            title="删除（移入回收站）"
                            onClick={() => setDeleting(server)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </header>

                      <div className="sh-card-meta">
                        <div>
                          <span>地址</span>
                          <code>
                            {server.username}@{server.host}:{server.port}
                            {server.jumpHost ? `  via ${server.jumpHost}` : ''}
                          </code>
                        </div>
                        {server.defaultDir && <div><span>目录</span><code>{server.defaultDir}</code></div>}
                        <div>
                          <span>认证</span>
                          {server.authType === 'agent' ? (
                            <span className="sh-cred-ok"><CheckCircle2 size={13} /> SSH Agent</span>
                          ) : server.authType === 'key' ? (
                            server.hasCredential ? (
                              <span className="sh-cred-ok">
                                <CheckCircle2 size={13} /> 私钥 ({server.privateKeyPath}){server.credentialId ? ' + 口令' : ''}
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="sh-cred-missing"
                                onClick={() => setEditing(server)}
                              >
                                <AlertTriangle size={13} /> 私钥文件不存在：{server.privateKeyPath || '未填写'}
                              </button>
                            )
                          ) : server.hasCredential ? (
                            <span className="sh-cred-ok"><CheckCircle2 size={13} /> 密码 ({server.credentialId})</span>
                          ) : (
                            <button
                              type="button"
                              className="sh-cred-missing"
                              onClick={() => setEditing(server)}
                            >
                              <AlertTriangle size={13} /> 本机未配置密码，点击补录
                            </button>
                          )}
                        </div>
                      </div>

                      {server.tags.length > 0 && (
                        <div className="sh-tags">
                          {server.tags.map((tag, idx) => (
                            <span key={idx} className="sh-tag">#{tag}</span>
                          ))}
                        </div>
                      )}

                      {server.servicesSummary.length > 0 && (() => {
                        const isExpanded = Boolean(expandedServices[server.id])
                        const total = server.servicesSummary.length
                        const visible = isExpanded ? server.servicesSummary : server.servicesSummary.slice(0, MAX_VISIBLE_SERVICES)
                        const hiddenCount = total - visible.length
                        return (
                          <div className="sh-services">
                            {visible.map((svc, idx) => (
                              <span key={idx} className="sh-svc-chip" title={svc}>{svc}</span>
                            ))}
                            {total > MAX_VISIBLE_SERVICES && (
                              <button
                                type="button"
                                className="sh-svc-toggle"
                                onClick={() => setExpandedServices(prev => ({ ...prev, [server.id]: !isExpanded }))}
                              >
                                {isExpanded ? '收起' : `+${hiddenCount} 项`}
                              </button>
                            )}
                          </div>
                        )
                      })()}

                      {testRes && (
                        <div className={`sh-test-result ${testRes.ok ? 'is-ok' : 'is-fail'}`}>
                          {testRes.ok ? (
                            <>
                              <CheckCircle2 size={13} />
                              <span>
                                连接正常 · {testRes.latencyMs}ms
                                {testRes.viaJump ? ` · 跳板 ${testRes.viaJump}` : ''}
                                {testRes.osInfo ? ` · ${testRes.osInfo}` : ''}
                                {testRes.hostKeyStatus === 'tofu_added' ? ' · 已锁定首次指纹' : ''}
                              </span>
                            </>
                          ) : (
                            <>
                              <AlertTriangle size={13} />
                              <span>{testRes.error || '连接失败'}</span>
                            </>
                          )}
                        </div>
                      )}

                      <footer className="sh-card-foot">
                        {(isWindows || isMac) && (
                          <button
                            type="button"
                            className="secondary sh-btn-sm"
                            title={
                              isMac
                                ? '使用系统 OpenSSH 打开终端（优先 iTerm2，未安装时回退 Terminal.app；通过一次性内存通道自动填充密码簿凭据）'
                                : '使用系统 OpenSSH 打开终端（OpenSSH 8.4+ 自动通过一次性内存通道填充密码簿凭据）'
                            }
                            onClick={() => void serverApi.openTerminal(server.id).catch(err => setError(explain(err)))}
                          >
                            <Terminal size={13} /> 终端
                          </button>
                        )}
                        <button
                          type="button"
                          className="secondary sh-btn-sm"
                          onClick={() => onOpenManifest(server.manifestPath)}
                        >
                          <FileText size={13} /> 清单笔记
                        </button>
                        <button
                          type="button"
                          className="secondary sh-btn-sm"
                          disabled={isTesting || !server.hasCredential}
                          title={!server.hasCredential ? '请先在编辑中补齐密码或私钥路径' : '测试 SSH 连通性与主机指纹'}
                          onClick={() => void handleTest(server)}
                        >
                          {isTesting ? <Loader2 size={13} className="sh-spin" /> : <PlugZap size={13} />}
                          {isTesting ? '测试中…' : '测试连接'}
                        </button>
                      </footer>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {editing && (
        <ServerEditDialog
          initial={editing === 'new' ? null : editing}
          servers={servers}
          credentials={credentials}
          availableEnvs={filterEnvs}
          onEnvsChanged={next => setEnvs(next)}
          onClose={() => setEditing(null)}
          onSaved={handleServerSaved}
        />
      )}

      {deleting && (
        <Dialog title="移到回收站" onClose={() => setDeleting(null)}>
          <div className="sh-confirm">
            <p>
              确定将服务器 <strong>{deleting.name}</strong> 的清单文件 <code>{deleting.manifestPath}</code> 移到回收站吗？
            </p>
            <p className="sh-muted">本地密码簿中对应的密码条目会保留，以防被其他服务器复用。</p>
            <div className="dialog-actions">
              <button type="button" className="secondary" onClick={() => setDeleting(null)}>取消</button>
              <button type="button" className="danger" onClick={() => void handleDeleteServer()}>移到回收站</button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  )
}
