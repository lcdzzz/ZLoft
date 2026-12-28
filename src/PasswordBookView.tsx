import { isWindows } from './platform'
import { type FormEvent, useMemo, useState } from 'react'
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { explain } from './api'
import { Dialog, NO_AUTOCORRECT } from './ui'
import {
  envTone,
  formatEpochSeconds,
  serverApi,
  type GitIgnoreStatus,
  type PasswordEntry,
  type ServerSummary,
} from './serverApi'

interface Props {
  entries: PasswordEntry[]
  servers: ServerSummary[]
  gitignoreStatus: GitIgnoreStatus | null
  onChanged: () => Promise<void>
  onOpenServerManifest: (manifestPath: string) => void
  onToast: (message: string) => void
}

export default function PasswordBookView({
  entries,
  servers,
  gitignoreStatus,
  onChanged,
  onOpenServerManifest,
  onToast,
}: Props) {
  const [query, setQuery] = useState('')
  const [revealed, setRevealed] = useState<Set<string>>(() => new Set())
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [editing, setEditing] = useState<PasswordEntry | 'new' | null>(null)
  const [deleting, setDeleting] = useState<PasswordEntry | null>(null)

  const [formTitle, setFormTitle] = useState('')
  const [formId, setFormId] = useState('')
  const [formUsername, setFormUsername] = useState('')
  const [formPassword, setFormPassword] = useState('')
  const [formHostHint, setFormHostHint] = useState('')
  const [formNote, setFormNote] = useState('')
  const [formShowPwd, setFormShowPwd] = useState(false)
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [migrating, setMigrating] = useState(false)

  async function handleMigrateVault() {
    setMigrating(true)
    try {
      await serverApi.migratePasswordBook()
      await onChanged()
      onToast('已升级为 AES-256-GCM 加密存储')
    } catch (err) {
      onToast(explain(err))
    } finally {
      setMigrating(false)
    }
  }

  const refsByCred = useMemo(() => {
    const map = new Map<string, ServerSummary[]>()
    for (const s of servers) {
      if (!s.credentialId) continue
      const list = map.get(s.credentialId) ?? []
      list.push(s)
      map.set(s.credentialId, list)
    }
    return map
  }, [servers])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(item => {
      const refs = refsByCred.get(item.id)?.map(s => `${s.name} ${s.id} ${s.host}`).join(' ') ?? ''
      const haystack = [item.title, item.id, item.username, item.hostHint ?? '', item.note ?? '', refs]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [entries, query, refsByCred])

  function openNewDialog() {
    setFormTitle('')
    setFormId('')
    setFormUsername('root')
    setFormPassword('')
    setFormHostHint('')
    setFormNote('')
    setFormShowPwd(false)
    setFormError('')
    setEditing('new')
  }

  function openEditDialog(entry: PasswordEntry) {
    setFormTitle(entry.title)
    setFormId(entry.id)
    setFormUsername(entry.username)
    setFormPassword(entry.password)
    setFormHostHint(entry.hostHint ?? '')
    setFormNote(entry.note ?? '')
    setFormShowPwd(false)
    setFormError('')
    setEditing(entry)
  }

  function toggleReveal(id: string) {
    setRevealed(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function copyText(key: string, value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      onToast(`已复制${label}`)
      window.setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1600)
    } catch {
      onToast('复制失败，请手动选中复制')
    }
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    setFormError('')
    setBusy(true)
    try {
      await serverApi.savePasswordEntry({
        id: editing === 'new' ? (formId.trim() || null) : editing?.id ?? null,
        title: formTitle.trim(),
        username: formUsername.trim(),
        password: formPassword,
        hostHint: formHostHint.trim() || null,
        note: formNote.trim() || null,
      })
      setEditing(null)
      await onChanged()
      onToast(editing === 'new' ? '已新增密码簿条目' : '密码簿条目已更新')
    } catch (err) {
      setFormError(explain(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete() {
    if (!deleting) return
    setBusy(true)
    try {
      await serverApi.deletePasswordEntry(deleting.id)
      setDeleting(null)
      await onChanged()
      onToast('已删除密码簿条目')
    } catch (err) {
      onToast(explain(err))
    } finally {
      setBusy(false)
    }
  }

  if (!gitignoreStatus || gitignoreStatus.vaultKeyStorage === 'error') {
    return <div role="alert" className="sh-error-banner">密码簿读取或校验失败，已阻止保存和升级。请检查主密钥与文件权限。</div>
  }
  const vaultEncrypted = gitignoreStatus?.vaultEncrypted ?? false
  const vaultStorageLabel =
    gitignoreStatus.vaultKeyStorage === 'empty' ? '尚未创建密码簿' : gitignoreStatus.vaultKeyStorage === 'macos-keychain'
      ? '主密钥托管于 macOS 钥匙串'
      : gitignoreStatus?.vaultKeyStorage === 'env'
        ? '主密钥来自环境变量'
        : isWindows ? '主密钥存本机 .vault.key（Windows 文件权限）' : '主密钥存本机 .vault.key (0600)'

  return (
    <div className="sh-pwbook">
      <div className={`sh-guard-banner ${gitignoreStatus?.protected && vaultEncrypted ? 'is-safe' : 'is-warn'}`}>
        {gitignoreStatus?.protected && vaultEncrypted ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}
        <span style={{ flex: 1 }}>
          <strong>
            {vaultEncrypted
              ? `AES-256-GCM 加密存储 · ${vaultStorageLabel}`
              : '当前为旧版 v1 明文存储 · 建议立即升级加密'}
          </strong>
          <small>
            保存位置：<code>{gitignoreStatus?.passwordBookRel ?? (isWindows ? '%USERPROFILE%\\.zloft\\password-book.local.json' : '~/.zloft/password-book.local.json')}</code>
            {gitignoreStatus?.hasGitRepo
              ? (gitignoreStatus.protected
                ? `（已写入 .gitignore 自动忽略，${isWindows ? 'Windows 专属权限' : '文件权限 0600'}，绝不输出给 AI 模型）`
                : '（检测到 Git 仓库，保存时将自动写入 .gitignore 保护规则）')
              : `（独立于知识库目录，${isWindows ? 'Windows 专属权限' : '文件权限 0600'}，绝不输出给 AI 模型）`}
          </small>
        </span>
        {!vaultEncrypted && (
          <button
            type="button"
            className="primary sh-btn-sm sh-guard-action"
            disabled={migrating}
            onClick={() => void handleMigrateVault()}
          >
            {migrating ? '加密中…' : '立即加密升级'}
          </button>
        )}
      </div>

      <div className="sh-toolbar">
        <div className="sh-search">
          <Search size={14} />
          <input
            {...NO_AUTOCORRECT}
            autoComplete="off"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索密码簿标题、用户名、IP 或关联服务器…"
          />
        </div>
        <button type="button" className="primary" onClick={openNewDialog}>
          <Plus size={15} /> 新增密码条目
        </button>
      </div>

      {filtered.length === 0 ? (
        <div className="sh-empty">
          <KeyRound size={26} strokeWidth={1.6} />
          <h3>{entries.length === 0 ? '密码簿还是空的' : '没有匹配的密码条目'}</h3>
          <p>
            {entries.length === 0
              ? '在这里统一维护服务器账号密码，支持多台服务器复用同一条目；新增服务器时也可以直接内联录入。'
              : '换个关键词试试。'}
          </p>
          {entries.length === 0 && (
            <button type="button" className="primary" onClick={openNewDialog}>
              <Plus size={15} /> 添加第一条账号密码
            </button>
          )}
        </div>
      ) : (
        <div className="sh-pw-grid">
          {filtered.map(entry => {
            const isShown = revealed.has(entry.id)
            const refs = refsByCred.get(entry.id) ?? []
            return (
              <article key={entry.id} className="sh-pw-card">
                <header className="sh-pw-card-head">
                  <div className="sh-pw-title">
                    <KeyRound size={15} />
                    <div>
                      <strong>{entry.title}</strong>
                      <span className="sh-mono">{entry.id}{entry.hostHint ? ` · ${entry.hostHint}` : ''}</span>
                    </div>
                  </div>
                  <div className="sh-card-actions">
                    <button
                      type="button"
                      className="icon-button"
                      title="编辑"
                      aria-label={`编辑 ${entry.title}`}
                      onClick={() => openEditDialog(entry)}
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button is-danger-hover"
                      title="删除"
                      aria-label={`删除 ${entry.title}`}
                      onClick={() => setDeleting(entry)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </header>

                <div className="sh-pw-fields">
                  <div className="sh-pw-row">
                    <span className="sh-pw-label">账号</span>
                    <code className="sh-pw-value">{entry.username}</code>
                    <button
                      type="button"
                      className={`icon-button${copiedKey === `${entry.id}-user` ? ' is-copied-ok' : ''}`}
                      title="复制账号"
                      onClick={() => void copyText(`${entry.id}-user`, entry.username, '账号')}
                    >
                      {copiedKey === `${entry.id}-user` ? <span className="motion-pop"><Check size={14} /></span> : <Copy size={14} />}
                    </button>
                  </div>
                  <div className="sh-pw-row">
                    <span className="sh-pw-label">密码</span>
                    <code key={isShown ? 'shown' : 'masked'} className={`sh-pw-value motion-view-enter${isShown ? '' : ' is-masked'}`}>
                      {isShown ? entry.password : '••••••••••••'}
                    </code>
                    <button
                      type="button"
                      className="icon-button"
                      title={isShown ? '隐藏密码' : '显示明文密码'}
                      onClick={() => toggleReveal(entry.id)}
                    >
                      {isShown ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    <button
                      type="button"
                      className={`icon-button${copiedKey === `${entry.id}-pwd` ? ' is-copied-ok' : ''}`}
                      title="复制密码"
                      onClick={() => void copyText(`${entry.id}-pwd`, entry.password, '密码')}
                    >
                      {copiedKey === `${entry.id}-pwd` ? <span className="motion-pop"><Check size={14} /></span> : <Copy size={14} />}
                    </button>
                  </div>
                </div>

                {entry.note && <p className="sh-pw-note">{entry.note}</p>}

                <footer className="sh-pw-foot">
                  <div className="sh-pw-refs">
                    {refs.length > 0 ? refs.map(server => (
                      <button
                        key={server.id}
                        type="button"
                        className={`sh-ref-pill is-${envTone(server.env)}`}
                        title={`打开 ${server.name} 清单文档`}
                        onClick={() => onOpenServerManifest(server.manifestPath)}
                      >
                        {server.name}
                      </button>
                    )) : <span className="sh-muted">暂未关联服务器</span>}
                  </div>
                  {entry.updatedAt && <span className="sh-time">{formatEpochSeconds(entry.updatedAt)}</span>}
                </footer>
              </article>
            )
          })}
        </div>
      )}

      {editing && (
        <Dialog
          wide
          title={editing === 'new' ? '新增密码簿条目' : `编辑密码条目 · ${editing.title}`}
          onClose={() => setEditing(null)}
          onSubmit={handleSave}
          error={formError}
        >
          <div className="sh-form">
            <div className="sh-form-row">
              <label className="sh-field">
                <span>条目标题 *</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formTitle}
                  onChange={e => setFormTitle(e.target.value)}
                  placeholder="例如：订单生产主节点 - appuser"
                  required
                />
              </label>
              <label className="sh-field">
                <span>条目 ID（留空自动生成）</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formId}
                  onChange={e => setFormId(e.target.value)}
                  placeholder="cred-prod-order-01"
                  disabled={editing !== 'new'}
                />
              </label>
            </div>
            <div className="sh-form-row">
              <label className="sh-field">
                <span>登录账号 *</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formUsername}
                  onChange={e => setFormUsername(e.target.value)}
                  placeholder="root / appuser"
                  required
                />
              </label>
              <label className="sh-field">
                <span>关联 IP 提示（可选）</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formHostHint}
                  onChange={e => setFormHostHint(e.target.value)}
                  placeholder="10.20.30.40"
                />
              </label>
            </div>
            <label className="sh-field">
              <span>登录密码 *</span>
              <div className="sh-pwd-input">
                <input
                  {...NO_AUTOCORRECT}
                  type={formShowPwd ? 'text' : 'password'}
                  value={formPassword}
                  onChange={e => setFormPassword(e.target.value)}
                  placeholder="输入服务器登录密码"
                  autoComplete="new-password"
                  required
                />
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => setFormShowPwd(v => !v)}
                  aria-label={formShowPwd ? '隐藏密码' : '显示密码'}
                >
                  {formShowPwd ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>
            <label className="sh-field">
              <span>备注（可选）</span>
              <input
                {...NO_AUTOCORRECT}
                autoComplete="off"
                value={formNote}
                onChange={e => setFormNote(e.target.value)}
                placeholder="例如：需连公司 VPN；季度轮换"
              />
            </label>
            <div className="dialog-actions">
              <button type="button" className="secondary" onClick={() => setEditing(null)} disabled={busy}>取消</button>
              <button type="submit" className="primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
            </div>
          </div>
        </Dialog>
      )}

      {deleting && (
        <Dialog title="删除密码条目" onClose={() => setDeleting(null)}>
          <div className="sh-confirm">
            <p>确定删除密码簿条目 <strong>{deleting.title}</strong>（<code>{deleting.id}</code>）吗？</p>
            {(refsByCred.get(deleting.id)?.length ?? 0) > 0 && (
              <div className="sh-confirm-warn">
                以下服务器正在引用此密码，删除后将无法通过 SSH 连接：
                <ul>
                  {refsByCred.get(deleting.id)!.map(s => (
                    <li key={s.id}><strong>{s.name}</strong>（<code>{s.id}</code> · {s.env.toUpperCase()}）</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="dialog-actions">
              <button type="button" className="secondary" onClick={() => setDeleting(null)} disabled={busy}>取消</button>
              <button type="button" className="danger" onClick={() => void handleDelete()} disabled={busy}>
                {busy ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
