import { invoke } from '@tauri-apps/api/core'
import type { Entry } from './api'

export type ServerEnv = string
export type ServerAuthType = 'password' | 'key' | 'agent'
export type HostKeyPolicy = 'tofu' | 'strict' | 'off'

export interface ServerSummary {
  id: string
  name: string
  env: ServerEnv
  host: string
  port: number
  username: string
  authType: ServerAuthType
  credentialId: string | null
  privateKeyPath: string | null
  jumpHost: string | null
  hostKeyPolicy: HostKeyPolicy
  defaultDir: string | null
  tags: string[]
  manifestPath: string
  hasCredential: boolean
  servicesSummary: string[]
}

export interface ServerManifestIssue {
  fileName: string
  manifestPath: string
  reason: string
}

export interface ServerListResult {
  servers: ServerSummary[]
  issues: ServerManifestIssue[]
}

export interface ServerUpsertInput {
  originalId?: string | null
  id: string
  name: string
  env: ServerEnv
  host: string
  port: number
  username: string
  authType?: ServerAuthType
  credentialId?: string | null
  privateKeyPath?: string | null
  jumpHost?: string | null
  hostKeyPolicy?: HostKeyPolicy
  defaultDir?: string | null
  tags?: string[]
  inlinePassword?: string | null
  inlinePasswordNote?: string | null
}

export interface PasswordEntry {
  id: string
  title: string
  username: string
  password: string
  hostHint?: string | null
  note?: string | null
  updatedAt?: string | null
}

export interface PasswordEntryInput {
  id?: string | null
  title: string
  username: string
  password: string
  hostHint?: string | null
  note?: string | null
}

export interface ConnectionTestResult {
  ok: boolean
  latencyMs: number
  banner?: string | null
  osInfo?: string | null
  authType?: string | null
  viaJump?: string | null
  hostKeyStatus?: string | null
  hostKeyFingerprint?: string | null
  error?: string | null
}

export interface GitIgnoreStatus {
  protected: boolean
  gitignoreExists: boolean
  hasGitRepo: boolean
  passwordBookRel: string
  vaultEncrypted: boolean
  vaultVersion: number
  vaultKeyStorage: string
}

export interface KnowledgeBaseInfo {
  id: string
  name: string
  path: string
  hidden: boolean
  exists: boolean
  hasGit: boolean
  githubInitialized: boolean
  gitBranch?: string | null
  githubRepo?: string | null
  hasRemoteTracking: boolean
  statusKind: 'ok' | 'warn' | 'error'
  statusText: string
  isActive: boolean
}

export interface KnowledgeBaseInput {
  originalId?: string | null
  id: string
  name: string
  path: string
  hidden?: boolean
}

export type EnvTone = 'prod' | 'staging' | 'test' | 'dev' | 'custom'

export function envTone(env: string): EnvTone {
  const lower = env.trim().toLowerCase()
  if (/prod|生产|线上|正式|prd/.test(lower)) return 'prod'
  if (/stag|pre|预发|灰度|准生|canary/.test(lower)) return 'staging'
  if (/test|qa|uat|sit|测试/.test(lower)) return 'test'
  if (/dev|local|开发|本地/.test(lower)) return 'dev'
  return 'custom'
}

export function formatEnvLabel(env: string): string {
  const trimmed = env.trim()
  if (!trimmed) return '未分类'
  const legacy: Record<string, string> = {
    prod: '生产',
    staging: '预发',
    test: '测试',
    dev: '开发',
  }
  return legacy[trimmed.toLowerCase()] ?? trimmed
}

export function formatEpochSeconds(raw?: string | null): string {
  if (!raw) return ''
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return raw
  const ms = num > 1e12 ? num : num * 1000
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
}

export const serverApi = {
  listServers: () => invoke<ServerSummary[]>('list_servers'),
  listServersReport: () => invoke<ServerListResult>('list_servers_report'),
  saveServer: (input: ServerUpsertInput) => invoke<ServerSummary>('save_server', { input }),
  deleteServer: (id: string) => invoke<void>('delete_server', { id }),
  listServerEnvs: () => invoke<string[]>('list_server_envs'),
  removeServerEnv: (env: string) => invoke<string[]>('remove_server_env', { env }),
  addServerEnv: (env: string) => invoke<string[]>('add_server_env', { env }),
  listPasswordBook: () => invoke<PasswordEntry[]>('list_password_book'),
  savePasswordEntry: (input: PasswordEntryInput) => invoke<PasswordEntry>('save_password_entry', { input }),
  deletePasswordEntry: (id: string) => invoke<void>('delete_password_entry', { id }),
  openTerminal: (id: string) => invoke<void>('open_ssh_terminal', { id }),
  testConnection: (id: string) => invoke<ConnectionTestResult>('test_server_connection', { id }),
  checkGitignoreStatus: () => invoke<GitIgnoreStatus>('check_gitignore_status'),
  migratePasswordBook: () => invoke<GitIgnoreStatus>('migrate_password_book'),
  clearKnownHost: (id: string) => invoke<number>('clear_known_host', { id }),
  pickPrivateKeyPath: () => invoke<string | null>('pick_private_key_path'),
}

export const kbApi = {
  list: () => invoke<KnowledgeBaseInfo[]>('list_knowledge_bases'),
  save: (input: KnowledgeBaseInput) => invoke<KnowledgeBaseInfo>('save_knowledge_base', { input }),
  setHidden: (id: string, hidden: boolean) => invoke<KnowledgeBaseInfo>('set_knowledge_base_hidden', { id, hidden }),
  delete: (id: string) => invoke<void>('delete_knowledge_base', { id }),
  listEntries: (path: string) => invoke<Entry[]>('list_kb_entries', { path }),
  pickFolder: () => invoke<string | null>('pick_folder_path'),
}
