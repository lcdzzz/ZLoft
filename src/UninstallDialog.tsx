import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  FolderCheck,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react'
import { desktop, explain } from './api'
import { Dialog } from './ui'
import {
  uninstallApi,
  type UninstallOptions,
  type UninstallPlan,
  type UninstallReport,
} from './serverApi'

export default function UninstallDialog({
  onClose,
  onToast,
}: {
  onClose: () => void
  onToast: (message: string) => void
}) {
  const [removeAiIntegrations, setRemoveAiIntegrations] = useState(true)
  const [removeAppBundle, setRemoveAppBundle] = useState(true)
  const [purgeServerHub, setPurgeServerHub] = useState(false)
  const [confirmPurgeUserData, setConfirmPurgeUserData] = useState(false)
  const [confirmUninstall, setConfirmUninstall] = useState(false)

  const [plan, setPlan] = useState<UninstallPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState<UninstallReport | null>(null)

  const options: UninstallOptions = useMemo(
    () => ({
      removeAiIntegrations,
      removeAppData: true,
      purgeServerHub,
      removeBackups: purgeServerHub,
      removeAppBundle,
    }),
    [removeAiIntegrations, purgeServerHub, removeAppBundle],
  )

  const loadPlan = useCallback(async (opts: UninstallOptions) => {
    if (!desktop) {
      setLoading(false)
      setError('请在 ZLoft 桌面应用中使用卸载向导。')
      return
    }
    setLoading(true)
    setError('')
    try {
      const data = await uninstallApi.inspect(opts)
      setPlan(data)
    } catch (err) {
      setError(explain(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPlan(options)
  }, [loadPlan, options])

  useEffect(() => {
    if (!purgeServerHub) {
      setConfirmPurgeUserData(false)
    }
  }, [purgeServerHub])

  const willRemoveItems = useMemo(
    () => plan?.items.filter(item => item.willRemove) ?? [],
    [plan],
  )
  const willPreserveItems = useMemo(
    () => plan?.items.filter(item => !item.willRemove) ?? [],
    [plan],
  )

  const isWindowsNsis = Boolean(plan?.platform === 'windows' && plan?.nsisUninstallerPath && removeAppBundle)
  const needsPurgeConfirmation = Boolean(purgeServerHub && plan?.serverHubHasUserData)
  const canExecute = Boolean(
    plan &&
      !loading &&
      !running &&
      !report &&
      confirmUninstall &&
      (!needsPurgeConfirmation || confirmPurgeUserData),
  )

  async function handleUninstall() {
    if (!canExecute) return
    setRunning(true)
    setError('')
    try {
      const res = await uninstallApi.execute(options)
      setReport(res)
      if (res.launchedExternalUninstaller) {
        onToast('已启动 Windows 系统卸载程序，ZLoft 即将退出')
      } else if (res.scheduledAppRemoval) {
        onToast('已完成清理，ZLoft 退出后将自动移入废纸篓')
      } else if (res.ok) {
        onToast('ZLoft 清理完成')
      } else {
        onToast('部分项目清理失败，请查看下方详情')
      }
    } catch (err) {
      setError(explain(err))
    } finally {
      setRunning(false)
    }
  }

  return (
    <Dialog title="干净卸载 ZLoft" onClose={onClose} error={error} wide>
      <div className="agent-setup">
        {loading && !plan ? (
          <div className="agent-setup-loading">
            <Loader2 size={20} className="sh-spin" /> 正在扫描本机 ZLoft 配置、缓存与 AI 客户端接入项…
          </div>
        ) : plan ? (
          <>
            {/* Reassurance banner: user notes are never touched */}
            <div className="uninstall-safe-banner">
              <FolderCheck size={16} />
              <div>
                <strong>你的本地笔记库与文档原件绝不会被删除</strong>
                <p>
                  卸载程序仅清理 ZLoft 自身的应用文件、缓存、AI 客户端接入配置（仅增量移除 <code>zloft-ssh</code> / <code>zloft-ssh-guard</code>，保留其他 MCP 与 Hook）以及你勾选的可选数据。
                </p>
                {plan.preservedKnowledgeBases.length > 0 && (
                  <ul className="uninstall-kb-list">
                    {plan.preservedKnowledgeBases.map(kb => (
                      <li key={kb}><code>{kb}</code></li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {!report ? (
              <>
                {/* Options */}
                <section className="agent-env-card" aria-label="卸载选项">
                  <div className="agent-env-head">
                    <div className="agent-env-title">
                      <Trash2 size={15} />
                      <strong>选择清理范围</strong>
                      <span className="agent-ver-pill">ZLoft v{plan.appVersion}</span>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      title="重新扫描"
                      aria-label="重新扫描"
                      onClick={() => void loadPlan(options)}
                    >
                      <RefreshCw size={14} className={loading ? 'sh-spin' : undefined} />
                    </button>
                  </div>

                  <div className="agent-item-list">
                    <label className="agent-item-card">
                      <input
                        type="checkbox"
                        checked={removeAiIntegrations}
                        disabled={isWindowsNsis}
                        onChange={e => setRemoveAiIntegrations(e.target.checked)}
                      />
                      <div className="agent-item-content">
                        <div className="agent-item-top">
                          <strong>清理 AI 助手接入配置（推荐必选）</strong>
                          <span className="agent-badge is-info">安全增量移除</span>
                        </div>
                        <p>
                          自动从 Codex / Antigravity / WorkBuddy 移除 <code>zloft-ssh</code> MCP、<code>zloft-ssh-guard</code> 安检 Hook、通用技能与审计日志，避免卸载后因 Hook 脚本缺失导致 Codex 工具调用受阻。
                        </p>
                      </div>
                    </label>

                    <label className="agent-item-card">
                      <input
                        type="checkbox"
                        checked={removeAppBundle}
                        onChange={e => setRemoveAppBundle(e.target.checked)}
                      />
                      <div className="agent-item-content">
                        <div className="agent-item-top">
                          <strong>
                            {plan.platform === 'windows' && plan.nsisUninstallerPath
                              ? '启动 Windows 卸载程序移除安装目录、快捷方式与注册表'
                              : plan.platform === 'macos'
                                ? '清理应用缓存并将 ZLoft.app 移入废纸篓'
                                : '清理本机应用缓存与偏好设置'}
                          </strong>
                        </div>
                        {plan.installLocation && <code className="agent-path-line">{plan.installLocation}</code>}
                        <p>
                          {plan.platform === 'windows' && plan.nsisUninstallerPath
                            ? '将打开安装包自带的 uninstall.exe 并自动退出当前窗口，由系统卸载程序完成文件与注册表清理。'
                            : '清理完成后将退出 ZLoft 并将应用包移入废纸篓。'}
                        </p>
                      </div>
                    </label>

                    <label className={`agent-item-card${purgeServerHub && plan.serverHubHasUserData ? ' is-danger-card' : ''}`}>
                      <input
                        type="checkbox"
                        checked={purgeServerHub}
                        onChange={e => setPurgeServerHub(e.target.checked)}
                      />
                      <div className="agent-item-content">
                        <div className="agent-item-top">
                          <strong>彻底删除服务器中心（~/.zloft）、密码簿、钥匙串密钥与 .bak 备份</strong>
                          <span className={`agent-badge ${plan.serverHubHasUserData ? 'is-warn' : 'is-info'}`}>
                            {plan.serverHubHasUserData
                              ? `含 ${plan.serverCount} 台服务器${plan.hasPasswordBook ? ' + 密码簿' : ''}`
                              : '无服务器数据'}
                          </span>
                        </div>
                        <code className="agent-path-line">{plan.serverHubPath}</code>
                        <p>
                          {plan.serverHubHasUserData
                            ? '默认不勾选以防误删你的服务器文档与加密凭据；勾选后会一并清空，操作不可撤销。'
                            : '当前服务器中心为空或尚未创建，即使不勾选也会在卸载时顺手删净空目录。'}
                        </p>
                      </div>
                    </label>
                  </div>
                </section>

                {/* Detected items preview */}
                <section className="agent-env-card" aria-label="本次检测到的项目">
                  <div className="agent-env-head">
                    <div className="agent-env-title">
                      <strong>将清理的项目（{willRemoveItems.length} 项）</strong>
                    </div>
                  </div>
                  {willRemoveItems.length > 0 ? (
                    <div className="uninstall-preview-list">
                      {willRemoveItems.map(item => (
                        <div key={item.id} className="uninstall-preview-row">
                          <div className="uninstall-preview-top">
                            <strong>{item.label}</strong>
                            <span className={`agent-badge ${item.containsUserData ? 'is-err' : 'is-info'}`}>
                              {item.containsUserData ? '含用户数据' : '将清理'}
                            </span>
                          </div>
                          <code className="agent-path-line">{item.path}</code>
                          <p>{item.detail}</p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="agent-manual-intro">当前选项下未检测到待清理项目。</p>
                  )}

                  {willPreserveItems.length > 0 && (
                    <div className="uninstall-preserve-block">
                      <strong>将保留的项目（{willPreserveItems.length} 项）</strong>
                      <div className="uninstall-preview-list">
                        {willPreserveItems.map(item => (
                          <div key={item.id} className="uninstall-preview-row is-preserved">
                            <div className="uninstall-preview-top">
                              <strong>{item.label}</strong>
                              <span className="agent-badge is-ok">保留</span>
                            </div>
                            <code className="agent-path-line">{item.path}</code>
                            <p>{item.detail}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </section>

                {plan.warnings.length > 0 && (
                  <div className="agent-security-notice">
                    <AlertTriangle size={15} />
                    <div>
                      <strong>扫描告警：</strong>
                      <ul>
                        {plan.warnings.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    </div>
                  </div>
                )}

                {/* Confirmations */}
                <div className="uninstall-confirm-box">
                  {needsPurgeConfirmation && (
                    <label className="uninstall-confirm-check is-danger">
                      <input
                        type="checkbox"
                        checked={confirmPurgeUserData}
                        onChange={e => setConfirmPurgeUserData(e.target.checked)}
                      />
                      <span>
                        <ShieldAlert size={14} /> 我已知晓：将永久删除 <code>{plan.serverHubPath}</code> 中的{' '}
                        {plan.serverCount} 台服务器资产{plan.hasPasswordBook ? '与加密密码簿' : ''}（不可撤销）。
                      </span>
                    </label>
                  )}
                  <label className="uninstall-confirm-check">
                    <input
                      type="checkbox"
                      checked={confirmUninstall}
                      onChange={e => setConfirmUninstall(e.target.checked)}
                    />
                    <span>我已核对上方清理清单，确认卸载 ZLoft。</span>
                  </label>
                </div>

                <div className="dialog-actions">
                  <button type="button" className="secondary" onClick={onClose} disabled={running}>取消</button>
                  <button
                    type="button"
                    className="danger"
                    disabled={!canExecute}
                    onClick={() => void handleUninstall()}
                  >
                    {running ? <Loader2 size={14} className="sh-spin" /> : <Trash2 size={14} />}
                    {running
                      ? '正在卸载…'
                      : isWindowsNsis
                        ? '启动系统卸载程序并退出'
                        : '确认卸载 ZLoft'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className={`agent-result-box ${report.ok ? 'is-ok' : 'is-err'}`}>
                  <strong>
                    {report.ok ? (
                      <><CheckCircle2 size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />卸载操作已完成</>
                    ) : (
                      <><AlertTriangle size={14} style={{ verticalAlign: '-2px', marginRight: 5 }} />卸载完成，但有部分项目需要手动检查</>
                    )}
                  </strong>
                  {report.removed.length > 0 && (
                    <ul>
                      {report.removed.map(item => (
                        <li key={item.id}>
                          <strong>{item.label}</strong>：{item.message}（<code>{item.path}</code>）
                        </li>
                      ))}
                    </ul>
                  )}
                  {report.preserved.length > 0 && (
                    <ul>
                      {report.preserved.map(item => (
                        <li key={item.id}>
                          <strong>[已保留] {item.label}</strong>：{item.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  {report.errors.length > 0 && (
                    <ul>
                      {report.errors.map(item => (
                        <li key={item.id}>
                          <strong>[失败] {item.label}</strong>：{item.message}（<code>{item.path}</code>）
                        </li>
                      ))}
                    </ul>
                  )}
                  {report.nextSteps.length > 0 && (
                    <ol className="agent-next-steps">
                      {report.nextSteps.map((step, i) => <li key={i}>{step}</li>)}
                    </ol>
                  )}
                </div>

                <div className="dialog-actions">
                  <button type="button" className="primary" onClick={onClose}>关闭</button>
                </div>
              </>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  )
}
