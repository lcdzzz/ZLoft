import { type FormEvent, useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  GitBranch,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  Star,
  X,
} from 'lucide-react'
import { explain } from './api'
import { Dialog, NO_AUTOCORRECT } from './ui'
import { useDelayedFlag, useTransientTrigger } from './motion'
import { kbApi, type KnowledgeBaseInfo } from './serverApi'

interface Props {
  initialAction?: 'new' | null
  onActionHandled?: () => void
  onClose: () => void
  onChanged: () => Promise<void>
  onActivateKb: (path: string) => Promise<void>
  onToast: (message: string) => void
}

function suggestKbId(folderPath: string): string {
  const base = folderPath.replaceAll('\\', '/').replace(/\/+$/, '').split('/').pop() || 'kb'
  return base.trim() || 'kb'
}

export default function KnowledgeBasePanel({
  initialAction = null,
  onActionHandled,
  onClose,
  onChanged,
  onActivateKb,
  onToast,
}: Props) {
  const [items, setItems] = useState<KnowledgeBaseInfo[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const [editing, setEditing] = useState<KnowledgeBaseInfo | 'new' | null>(null)
  const [deleting, setDeleting] = useState<KnowledgeBaseInfo | null>(null)
  const [formId, setFormId] = useState('')
  const [formName, setFormName] = useState('')
  const [formPath, setFormPath] = useState('')
  const [formHidden, setFormHidden] = useState(false)
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshSpin, triggerRefreshSpin] = useTransientTrigger(460)
  const showLoading = useDelayedFlag(loading, 150)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await kbApi.list()
      setItems(list)
      setSelectedId(prev => (prev && list.some(i => i.id === prev) ? prev : (list[0]?.id ?? null)))
    } catch (err) {
      setError(explain(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const openNew = useCallback(() => {
    setFormId('')
    setFormName('')
    setFormPath('')
    setFormHidden(false)
    setFormError('')
    setEditing('new')
  }, [])

  useEffect(() => {
    if (initialAction === 'new' && !loading) {
      openNew()
      onActionHandled?.()
    }
  }, [initialAction, loading, openNew, onActionHandled])

  function openEdit(item: KnowledgeBaseInfo) {
    setFormId(item.id)
    setFormName(item.name)
    setFormPath(item.path)
    setFormHidden(item.hidden)
    setFormError('')
    setEditing(item)
  }

  async function handlePickFolder() {
    try {
      const picked = await kbApi.pickFolder()
      if (!picked) return
      setFormPath(picked)
      if (!formId.trim()) setFormId(suggestKbId(picked))
      if (!formName.trim()) setFormName(suggestKbId(picked))
    } catch (err) {
      setFormError(explain(err))
    }
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault()
    setFormError('')
    setBusy(true)
    try {
      const saved = await kbApi.save({
        originalId: editing === 'new' ? null : editing?.id ?? null,
        id: formId.trim(),
        name: formName.trim(),
        path: formPath.trim(),
        hidden: formHidden,
      })
      setEditing(null)
      await Promise.all([load(), onChanged()])
      setSelectedId(saved.id)
      onToast(editing === 'new' ? `已添加知识库 ${saved.name}` : `已更新知识库 ${saved.name}`)
    } catch (err) {
      setFormError(explain(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleHidden(item: KnowledgeBaseInfo) {
    setBusy(true)
    try {
      const nextHidden = !item.hidden
      await kbApi.setHidden(item.id, nextHidden)
      await Promise.all([load(), onChanged()])
      onToast(nextHidden ? `已隐藏知识库 ${item.name}` : `已显示知识库 ${item.name}`)
    } catch (err) {
      onToast(explain(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSetPrimary(item: KnowledgeBaseInfo) {
    if (!item.exists || item.isActive) return
    setBusy(true)
    try {
      if (item.hidden) {
        await kbApi.setHidden(item.id, false)
      }
      await onActivateKb(item.path)
      await Promise.all([load(), onChanged()])
      setSelectedId(item.id)
      onToast(`已将「${item.name}」设为主工作区`)
    } catch (err) {
      onToast(explain(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete() {
    if (!deleting) return
    setBusy(true)
    try {
      await kbApi.delete(deleting.id)
      const removedName = deleting.name
      setDeleting(null)
      await Promise.all([load(), onChanged()])
      onToast(`已从知识库列表移除 ${removedName}`)
    } catch (err) {
      onToast(explain(err))
    } finally {
      setBusy(false)
    }
  }

  const selected = items.find(i => i.id === selectedId) ?? null

  return (
    <section className="sh-panel motion-view-enter" aria-label="知识库配置管理">
      <header className="sh-header">
        <div className="sh-header-title">
          <div className="sh-header-icon"><Database size={18} /></div>
          <div>
            <h1>知识库配置</h1>
            <p>管理本地知识库目录、左侧显示/隐藏、主工作区，以及本地 Git 与 GitHub 远端初始化状态</p>
          </div>
        </div>
        <div className="sh-header-right">
          <button type="button" className="icon-button" title="刷新" onClick={() => { triggerRefreshSpin(); void load() }}>
            <RefreshCw size={15} className={refreshSpin ? 'motion-spin-once' : undefined} />
          </button>
          <button type="button" className="icon-button" title="关闭" aria-label="关闭知识库配置" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </header>

      {error && (
        <div className="sh-error-banner" role="alert">
          <AlertTriangle size={15} /> {error}
        </div>
      )}

      <div className="sh-body">
        <div className="kb-table-card">
          <div className="kb-table-toolbar">
            <button type="button" className="kb-tool-btn" title="添加知识库" onClick={openNew} disabled={busy}>
              <Plus size={15} /> <span>添加</span>
            </button>
            <button
              type="button"
              className="kb-tool-btn"
              title="移除选中知识库"
              disabled={!selected || busy}
              onClick={() => selected && setDeleting(selected)}
            >
              <Minus size={15} /> <span>移除</span>
            </button>
            <button
              type="button"
              className="kb-tool-btn"
              title="编辑选中知识库"
              disabled={!selected || busy}
              onClick={() => selected && openEdit(selected)}
            >
              <Pencil size={14} /> <span>编辑</span>
            </button>
            <div className="kb-tool-spacer" />
            {selected && (
              <button
                type="button"
                className="secondary sh-btn-sm"
                disabled={busy}
                title={selected.hidden ? '在左侧工作树中重新显示此知识库' : '在左侧工作树中隐藏此知识库'}
                onClick={() => void handleToggleHidden(selected)}
              >
                {selected.hidden ? <><Eye size={13} /> 显示</> : <><EyeOff size={13} /> 隐藏</>}
              </button>
            )}
            {selected && !selected.isActive && selected.exists && (
              <button
                type="button"
                className="secondary sh-btn-sm"
                disabled={busy}
                onClick={() => void handleSetPrimary(selected)}
              >
                <Star size={13} /> 设为主工作区
              </button>
            )}
          </div>

          <div className="kb-table-wrap">
            <table className="kb-table">
              <thead>
                <tr>
                  <th style={{ width: '16%' }}>ID</th>
                  <th style={{ width: '12%' }}>名称</th>
                  <th style={{ width: '28%' }}>路径</th>
                  <th style={{ width: '24%' }}>GitHub 状态</th>
                  <th style={{ width: '20%' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  showLoading ? <tr><td colSpan={5} className="kb-table-empty">正在加载知识库列表…</td></tr> : null
                ) : items.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="kb-table-empty">
                      暂无知识库，点击左上角「添加」选择本地文件夹。
                    </td>
                  </tr>
                ) : items.map(item => (
                  <tr
                    key={item.id}
                    className={
                      (selectedId === item.id ? 'is-selected' : '') +
                      (item.hidden ? ' is-hidden-kb' : '')
                    }
                    onClick={() => setSelectedId(item.id)}
                    onDoubleClick={() => openEdit(item)}
                  >
                    <td>
                      <span className="kb-id-cell">
                        <code>{item.id}</code>
                        {item.isActive && <span className="kb-active-tag">主工作区</span>}
                        {item.hidden && <span className="kb-hidden-tag">已隐藏</span>}
                      </span>
                    </td>
                    <td><strong>{item.name}</strong></td>
                    <td className="kb-path-cell" title={item.path}><code>{item.path}</code></td>
                    <td>
                      <span
                        className={`kb-status is-${item.statusKind}`}
                        title={
                          item.githubRepo
                            ? `GitHub 仓库：${item.githubRepo}${item.gitBranch ? ` · 分支：${item.gitBranch}` : ''}${item.hasRemoteTracking ? ' · 已建立远端跟踪' : ' · 尚未推送远端分支'}`
                            : item.statusText
                        }
                      >
                        {item.statusKind === 'ok'
                          ? <CheckCircle2 size={14} />
                          : item.hasGit
                            ? <GitBranch size={14} />
                            : <AlertTriangle size={14} />}
                        <span className="kb-status-text">{item.statusText}</span>
                      </span>
                    </td>
                    <td>
                      <div className="kb-row-actions" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className="kb-inline-btn"
                          disabled={busy}
                          onClick={() => openEdit(item)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="kb-inline-btn"
                          disabled={busy}
                          onClick={() => void handleToggleHidden(item)}
                        >
                          {item.hidden ? '显示' : '隐藏'}
                        </button>
                        {!item.isActive && item.exists && (
                          <button
                            type="button"
                            className="kb-inline-btn is-primary"
                            disabled={busy}
                            onClick={() => void handleSetPrimary(item)}
                          >
                            设为主工作区
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {editing && (
        <Dialog
          wide
          title={editing === 'new' ? '添加知识库' : `编辑知识库 · ${editing.name}`}
          onClose={() => setEditing(null)}
          onSubmit={handleSave}
          error={formError}
        >
          <div className="sh-form">
            <div className="sh-form-row">
              <label className="sh-field">
                <span>ID *（唯一标识）</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formId}
                  onChange={e => setFormId(e.target.value)}
                  placeholder="例如：zloft"
                  required
                />
              </label>
              <label className="sh-field">
                <span>Name *（显示名称）</span>
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formName}
                  onChange={e => setFormName(e.target.value)}
                  placeholder="例如：个人知识库"
                  required
                />
              </label>
            </div>
            <label className="sh-field">
              <span>Path *（本地目录路径）</span>
              <div className="kb-path-picker">
                <input
                  {...NO_AUTOCORRECT}
                  autoComplete="off"
                  value={formPath}
                  onChange={e => setFormPath(e.target.value)}
                  placeholder="~/Documents/notes"
                  required
                />
                <button type="button" className="secondary sh-btn-sm" onClick={() => void handlePickFolder()}>
                  <FolderOpen size={14} /> 选择目录…
                </button>
              </div>
            </label>
            <label className="kb-checkbox-field">
              <input
                type="checkbox"
                checked={formHidden}
                onChange={e => setFormHidden(e.target.checked)}
              />
              <span>在左侧工作树中隐藏此知识库（仍可在知识库配置中随时重新显示）</span>
            </label>
            <div className="dialog-actions">
              <button type="button" className="secondary" onClick={() => setEditing(null)} disabled={busy}>取消</button>
              <button type="submit" className="primary" disabled={busy}>{busy ? '保存中…' : '保存'}</button>
            </div>
          </div>
        </Dialog>
      )}

      {deleting && (
        <Dialog title="移除知识库" onClose={() => setDeleting(null)}>
          <div className="sh-confirm">
            <p>
              确定从知识库列表中移除 <strong>{deleting.name}[{deleting.id}]</strong> 吗？
            </p>
            <p className="sh-muted">仅解除 ZLoft 登记，不会删除磁盘路径 <code>{deleting.path}</code> 中的任何文件。</p>
            <div className="dialog-actions">
              <button type="button" className="secondary" onClick={() => setDeleting(null)} disabled={busy}>取消</button>
              <button type="button" className="danger" onClick={() => void handleDelete()} disabled={busy}>
                {busy ? '移除中…' : '确认移除'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  )
}
