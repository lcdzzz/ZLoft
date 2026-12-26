import { isMac, isWindows } from './platform'
import { type FormEvent, useRef, useState } from 'react'
import { Eye, EyeOff, FolderOpen, KeyRound, Plus, ShieldCheck, X } from 'lucide-react'
import { explain } from './api'
import { Dialog, NO_AUTOCORRECT } from './ui'
import { useSlidingIndicator } from './motion'
import {
  envTone,
  formatEnvLabel,
  serverApi,
  type HostKeyPolicy,
  type PasswordEntry,
  type ServerAuthType,
  type ServerSummary,
} from './serverApi'

interface Props {
  initial?: ServerSummary | null
  servers?: ServerSummary[]
  credentials: PasswordEntry[]
  availableEnvs: string[]
  onEnvsChanged?: (envs: string[]) => void
  onClose: () => void
  onSaved: (server: ServerSummary) => void
}

function suggestId(name: string, host: string): string {
  const base = (host || name)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_.]+$/g, '')
    .slice(0, 40)
  return base || 'server-01'
}

export default function ServerEditDialog({
  initial,
  servers = [],
  credentials,
  availableEnvs,
  onEnvsChanged,
  onClose,
  onSaved,
}: Props) {
  const isEdit = Boolean(initial)
  const initialAuthType: ServerAuthType =
    initial?.authType === 'key' || initial?.authType === 'agent' ? initial.authType : 'password'
  const defaultCred = !isEdit && initialAuthType === 'password' ? credentials[0] : undefined
  const initialCredId = initial?.credentialId ?? (defaultCred?.id ?? '')
  const initialUsername = initial?.username ?? (defaultCred?.username.trim() || 'root')

  const [name, setName] = useState(initial?.name ?? '')
  const [id, setId] = useState(initial?.id ?? '')
  const [idTouched, setIdTouched] = useState(isEdit)
  const [env, setEnv] = useState(initial?.env ?? (availableEnvs[0] || '生产'))
  const [customEnvInput, setCustomEnvInput] = useState('')
  const [showAddEnv, setShowAddEnv] = useState(false)
  const [envs, setEnvs] = useState<string[]>(() => {
    const base = [...availableEnvs]
    if (initial?.env && !base.includes(initial.env)) base.push(initial.env)
    return base.length ? base : ['生产', '预发', '测试', '开发']
  })
  const [host, setHost] = useState(initial?.host ?? '')
  const [port, setPort] = useState(String(initial?.port ?? 22))
  const [username, setUsername] = useState(initialUsername)
  const [usernameTouched, setUsernameTouched] = useState(isEdit)
  const [defaultDir, setDefaultDir] = useState(initial?.defaultDir ?? '')
  const [tagsText, setTagsText] = useState((initial?.tags ?? []).join(', '))

  const [authType, setAuthType] = useState<ServerAuthType>(initialAuthType)
  const [privateKeyPath, setPrivateKeyPath] = useState(initial?.privateKeyPath ?? '~/.ssh/id_ed25519')
  const [jumpHost, setJumpHost] = useState(initial?.jumpHost ?? '')
  const [hostKeyPolicy, setHostKeyPolicy] = useState<HostKeyPolicy>(initial?.hostKeyPolicy ?? 'tofu')

  const [credMode, setCredMode] = useState<'existing' | 'inline'>(
    isEdit ? (initial?.credentialId ? 'existing' : 'inline') : 'existing',
  )
  const [credentialId, setCredentialId] = useState(initialCredId)
  const [inlinePassword, setInlinePassword] = useState('')
  const [inlineNote, setInlineNote] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const authSegRef = useRef<HTMLDivElement>(null)
  const credSegRef = useRef<HTMLDivElement>(null)
  useSlidingIndicator(authSegRef, authType)
  useSlidingIndicator(credSegRef, `${authType}:${credMode}:${credentials.length}`)

  const jumpCandidates = servers.filter(s => s.id !== (initial?.id ?? id.trim()))

  function handleCredentialChange(nextId: string) {
    setCredentialId(nextId)
    if (authType === 'password') {
      const matched = credentials.find(item => item.id === nextId)
      const nextUser = matched?.username.trim()
      if (nextUser) {
        setUsername(nextUser)
        setUsernameTouched(false)
      }
    }
  }

  function handleSelectExistingMode() {
    setCredMode('existing')
    const targetId = credentialId || (authType === 'password' ? credentials[0]?.id ?? '' : '')
    if (targetId !== credentialId) setCredentialId(targetId)
    if (authType === 'password' && (!usernameTouched || !username.trim())) {
      const matched = credentials.find(item => item.id === targetId)
      const nextUser = matched?.username.trim()
      if (nextUser) setUsername(nextUser)
    }
  }

  function handleNameChange(value: string) {
    setName(value)
    if (!idTouched && !host) {
      setId(suggestId(value, ''))
    }
  }

  function handleHostChange(value: string) {
    setHost(value)
    if (!idTouched) {
      setId(suggestId(name, value))
    }
  }

  async function handlePickPrivateKey() {
    try {
      const picked = await serverApi.pickPrivateKeyPath()
      if (picked) setPrivateKeyPath(picked)
    } catch (err) {
      setError(explain(err))
    }
  }

  async function handleRemoveEnv(item: string) {
    try {
      const next = await serverApi.removeServerEnv(item)
      setEnvs(prev => prev.filter(x => next.includes(x)))
      if (env === item) setEnv(next[0] || '生产')
      onEnvsChanged?.(next)
    } catch (err) {
      setError(explain(err))
    }
  }

  async function handleAddCustomEnv() {
    const trimmed = customEnvInput.trim()
    if (!trimmed) return
    try {
      const next = await serverApi.addServerEnv(trimmed)
      setEnvs(next)
      setEnv(trimmed)
      setCustomEnvInput('')
      setShowAddEnv(false)
      onEnvsChanged?.(next)
    } catch (err) {
      setError(explain(err))
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setError('')
    const portNum = Number(port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setError('端口必须是 1~65535 之间的整数。')
      return
    }
    const finalEnv = env.trim()
    if (!finalEnv) {
      setError('请填写或选择所属环境。')
      return
    }
    if (authType === 'key' && !privateKeyPath.trim()) {
      setError('使用 SSH 私钥认证时请填写私钥路径（如 ~/.ssh/id_ed25519）。')
      return
    }

    const parsedTags = tagsText
      .split(/[,，]/)
      .map(t => t.trim())
      .filter(Boolean)

    setSaving(true)
    try {
      const saved = await serverApi.saveServer({
        originalId: initial?.id ?? null,
        id: id.trim(),
        name: name.trim(),
        env: finalEnv,
        host: host.trim(),
        port: portNum,
        username: username.trim(),
        authType,
        credentialId:
          authType === 'agent'
            ? null
            : credMode === 'existing'
              ? (credentialId || null)
              : (initial?.credentialId ?? null),
        privateKeyPath: authType === 'key' ? privateKeyPath.trim() : null,
        jumpHost: jumpHost.trim() || null,
        hostKeyPolicy,
        defaultDir: defaultDir.trim() || null,
        tags: parsedTags,
        inlinePassword: authType !== 'agent' && credMode === 'inline' && inlinePassword ? inlinePassword : null,
        inlinePasswordNote: authType !== 'agent' && credMode === 'inline' && inlineNote.trim() ? inlineNote.trim() : null,
      })
      onSaved(saved)
    } catch (err) {
      setError(explain(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      wide
      title={isEdit ? `编辑服务器 · ${initial?.name}` : '新增服务器配置'}
      onClose={onClose}
      onSubmit={handleSubmit}
      error={error}
    >
      <div className="sh-form">
        <div className="sh-form-row">
          <label className="sh-field">
            <span>服务器名称 *（给自己记）</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={name}
              onChange={e => handleNameChange(e.target.value)}
              placeholder="例如：微信支付线上1号机"
              required
            />
          </label>
          <label className="sh-field">
            <span>服务器 ID *（给 Agent 识别与文件名）</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={id}
              onChange={e => { setIdTouched(true); setId(e.target.value) }}
              placeholder="例如：prod-wxpay-01"
              required
            />
          </label>
        </div>

        <div className="sh-env-picker">
          <div className="sh-env-picker-head">
            <span>所属环境 *（可选已有，或自由输入新环境）</span>
            <button
              type="button"
              className="sh-link-btn"
              onClick={() => setShowAddEnv(v => !v)}
            >
              <Plus size={12} /> {showAddEnv ? '收起' : '新增自定义环境'}
            </button>
          </div>
          <div className="sh-env-chips">
            {envs.map(item => (
              <span key={item} className="sh-env-chip-wrap">
                <button
                  type="button"
                  className={`sh-env-chip is-${envTone(item)}${env === item ? ' is-selected' : ''}`}
                  onClick={() => setEnv(item)}
                >
                  {formatEnvLabel(item)}
                </button>
                {!['生产', '预发', '测试', '开发'].includes(item) && (
                  <button
                    type="button"
                    className="sh-env-chip-del"
                    title="删除该环境（仅限未被服务器使用）"
                    onClick={() => void handleRemoveEnv(item)}
                  >
                    <X size={10} />
                  </button>
                )}
              </span>
            ))}
          </div>
          {showAddEnv && (
            <div className="sh-inline-add">
              <input
                {...NO_AUTOCORRECT}
                autoComplete="off"
                value={customEnvInput}
                onChange={e => setCustomEnvInput(e.target.value)}
                placeholder="输入自定义环境名，如：客户A线上 / 灰度 / 上海机房"
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void handleAddCustomEnv()
                  }
                }}
              />
              <button type="button" className="secondary sh-btn-sm" onClick={() => void handleAddCustomEnv()}>
                添加并选中
              </button>
            </div>
          )}
        </div>

        <div className="sh-form-row sh-form-row-host">
          <label className="sh-field">
            <span>主机 IP / 域名 *</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={host}
              onChange={e => handleHostChange(e.target.value)}
              placeholder="10.20.30.40"
              required
            />
          </label>
          <label className="sh-field">
            <span>端口 *</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={e => setPort(e.target.value)}
              required
            />
          </label>
          <label className="sh-field">
            <span>登录账号 *</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={username}
              onChange={e => { setUsernameTouched(true); setUsername(e.target.value) }}
              placeholder="root / appuser"
              required
            />
          </label>
        </div>

        <div className="sh-form-row">
          <label className="sh-field">
            <span>默认目录（可选）</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={defaultDir}
              onChange={e => setDefaultDir(e.target.value)}
              placeholder="留空默认家目录，例如 /opt/app"
            />
          </label>
          <label className="sh-field">
            <span>标签（可选，逗号分隔，用于 Agent 按 tag 筛选）</span>
            <input
              {...NO_AUTOCORRECT}
              autoComplete="off"
              value={tagsText}
              onChange={e => setTagsText(e.target.value)}
              placeholder="例如：java, gateway, 华东"
            />
          </label>
        </div>

        <div className="sh-form-row">
          <label className="sh-field">
            <span>跳板机 ProxyJump（可选，先连跳板机再转发内网）</span>
            <select value={jumpHost} onChange={e => setJumpHost(e.target.value)}>
              <option value="">直连（不使用跳板机）</option>
              {jumpCandidates.map(srv => (
                <option key={srv.id} value={srv.id}>
                  {srv.name} ({srv.username}@{srv.host}:{srv.port}) [{srv.id}]
                </option>
              ))}
            </select>
          </label>
          <label className="sh-field">
            <span><ShieldCheck size={12} style={{ verticalAlign: '-1px', marginRight: 3 }} />主机指纹校验（known_hosts 防 MITM）</span>
            <select value={hostKeyPolicy} onChange={e => setHostKeyPolicy(e.target.value as HostKeyPolicy)}>
              <option value="tofu">TOFU · 首次信任并锁定指纹（推荐）</option>
              <option value="strict">严格模式 · 仅允许已知主机</option>
              <option value="off">关闭校验（仅限频繁重建的临时测试机）</option>
            </select>
          </label>
        </div>

        <div className="sh-cred-box">
          <div className="sh-cred-box-head">
            <span><KeyRound size={14} /> SSH 认证方式</span>
            <div className="sh-seg has-sliding-pill" ref={authSegRef}>
              <span className="sliding-pill" aria-hidden="true" />
              <button
                type="button"
                className={authType === 'password' ? 'is-active' : ''}
                onClick={() => setAuthType('password')}
              >
                密码认证
              </button>
              <button
                type="button"
                className={authType === 'key' ? 'is-active' : ''}
                onClick={() => setAuthType('key')}
              >
                SSH 私钥
              </button>
              <button
                type="button"
                className={authType === 'agent' ? 'is-active' : ''}
                onClick={() => setAuthType('agent')}
              >
                SSH Agent
              </button>
            </div>
          </div>

          {authType === 'agent' ? (
            <p className="sh-form-tip" style={{ margin: 0 }}>
              将自动通过本机 <code>{isWindows ? 'Windows OpenSSH Agent 或 SSH_AUTH_SOCK' : 'SSH_AUTH_SOCK'}</code> 使用 <code>ssh-agent</code> 已加载的密钥登录，无需在本机密码簿存任何凭据。
            </p>
          ) : (
            <>
              {authType === 'key' && (
                <label className="sh-field">
                  <span>私钥文件路径 *（支持 <code>~/.ssh/...</code>）</span>
                  <div className="sh-file-pick">
                    <input
                      {...NO_AUTOCORRECT}
                      autoComplete="off"
                      value={privateKeyPath}
                      onChange={e => setPrivateKeyPath(e.target.value)}
                      placeholder="~/.ssh/id_ed25519"
                      required
                    />
                    <button
                      type="button"
                      className="secondary sh-btn-sm"
                      onClick={() => void handlePickPrivateKey()}
                    >
                      <FolderOpen size={13} /> 选择文件
                    </button>
                  </div>
                </label>
              )}

              <div className="sh-cred-box-head" style={{ marginTop: authType === 'key' ? 6 : 0 }}>
                <span>
                  {authType === 'key'
                    ? '私钥口令 Passphrase（若私钥无加密可留空）'
                    : isMac ? '登录密码绑定（AES-256-GCM 加密存储，主密钥托管于钥匙串）' : '登录密码绑定（AES-256-GCM 加密存储）'}
                </span>
                <div className="sh-seg has-sliding-pill" ref={credSegRef}>
                  <span className="sliding-pill" aria-hidden="true" />
                  <button
                    type="button"
                    className={credMode === 'existing' ? 'is-active' : ''}
                    onClick={handleSelectExistingMode}
                  >
                    选用已有密码簿 ({credentials.length})
                  </button>
                  <button
                    type="button"
                    className={credMode === 'inline' ? 'is-active' : ''}
                    onClick={() => setCredMode('inline')}
                  >
                    直接录入/更新
                  </button>
                </div>
              </div>

              {credMode === 'existing' ? (
                <label className="sh-field">
                  <span>{authType === 'key' ? '私钥口令条目（可选）' : '密码簿条目（选中后自动填充登录账号）'}</span>
                  <select value={credentialId} onChange={e => handleCredentialChange(e.target.value)}>
                    <option value="">
                      {authType === 'key' ? '无口令（未加密私钥）' : '暂不绑定（稍后在密码簿中补充）'}
                    </option>
                    {credentials.map(cred => (
                      <option key={cred.id} value={cred.id}>
                        {cred.title} · {cred.username}{cred.hostHint ? ` (${cred.hostHint})` : ''} [{cred.id}]
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="sh-form-row">
                  <label className="sh-field">
                    <span>
                      {authType === 'key' ? '私钥口令' : '登录密码'}
                      {isEdit && initial?.credentialId ? '（留空保持原凭据不变）' : ''}
                    </span>
                    <div className="sh-pwd-input">
                      <input
                        {...NO_AUTOCORRECT}
                        type={showPwd ? 'text' : 'password'}
                        value={inlinePassword}
                        onChange={e => setInlinePassword(e.target.value)}
                        placeholder={
                          authType === 'key'
                            ? '无加密私钥可留空'
                            : (isEdit && initial?.hasCredential ? '••••••••（留空不修改）' : '输入账号密码')
                        }
                        autoComplete="new-password"
                      />
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => setShowPwd(v => !v)}
                        aria-label={showPwd ? '隐藏密码' : '显示密码'}
                        title={showPwd ? '隐藏密码' : '显示密码'}
                      >
                        {showPwd ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                  </label>
                  <label className="sh-field">
                    <span>备注（可选）</span>
                    <input
                      {...NO_AUTOCORRECT}
                      autoComplete="off"
                      value={inlineNote}
                      onChange={e => setInlineNote(e.target.value)}
                      placeholder="例如：需连公司 VPN"
                    />
                  </label>
                </div>
              )}
            </>
          )}
        </div>

        <p className="sh-form-tip">
          保存后将自动生成/无损更新 <code>servers/{id.trim() || '<id>'}.md</code>，不会覆盖正文里的自定义记录与清单；Agent 按「服务器名称」或「服务器 ID」都能匹配到这台机器。
        </p>

        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose} disabled={saving}>取消</button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? '保存中…' : isEdit ? '保存更改' : '创建服务器'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
