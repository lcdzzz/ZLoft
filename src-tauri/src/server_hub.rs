use crate::hub;
use crate::library::{self, Result};
use crate::vault;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

const PASSWORD_BOOK_FILE: &str = "password-book.local.json";
const KNOWN_HOSTS_FILE: &str = "known_hosts";
const SERVER_ENVS_FILE: &str = "server-envs.json";
const GITIGNORE_EXACT_RULE: &str = "password-book.local.json";
const GITIGNORE_KEY_RULE: &str = ".vault.key";
const GITIGNORE_WILDCARD_RULE: &str = "*.local.*";
const SERVERS_DIR: &str = "servers";
pub const MANIFEST_PATH_PREFIX: &str = "@servers/";
const DEFAULT_ENVS: &[&str] = &["生产", "预发", "测试", "开发"];

pub use crate::hub::global as global_hub_dir;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerSummary {
    pub id: String,
    pub name: String,
    pub env: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    pub credential_id: Option<String>,
    pub private_key_path: Option<String>,
    pub jump_host: Option<String>,
    pub host_key_policy: String,
    pub default_dir: Option<String>,
    pub tags: Vec<String>,
    pub manifest_path: String,
    pub has_credential: bool,
    pub services_summary: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerManifestIssue {
    pub file_name: String,
    pub manifest_path: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerListResult {
    pub servers: Vec<ServerSummary>,
    pub issues: Vec<ServerManifestIssue>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpsertInput {
    pub original_id: Option<String>,
    pub id: String,
    pub name: String,
    pub env: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub auth_type: Option<String>,
    pub credential_id: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default)]
    pub jump_host: Option<String>,
    #[serde(default)]
    pub host_key_policy: Option<String>,
    pub default_dir: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub inline_password: Option<String>,
    pub inline_password_note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PasswordEntry {
    pub id: String,
    pub title: String,
    pub username: String,
    pub password: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_hint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordEntryInput {
    pub id: Option<String>,
    pub title: String,
    pub username: String,
    pub password: String,
    pub host_hint: Option<String>,
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PasswordBookFile {
    version: u32,
    updated_at: String,
    entries: Vec<PasswordEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PasswordBookPlainPayload {
    entries: Vec<PasswordEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default)]
    pub banner: Option<String>,
    #[serde(default)]
    pub os_info: Option<String>,
    #[serde(default)]
    pub auth_type: Option<String>,
    #[serde(default)]
    pub via_jump: Option<String>,
    #[serde(default)]
    pub host_key_status: Option<String>,
    #[serde(default)]
    pub host_key_fingerprint: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitIgnoreStatus {
    pub protected: bool,
    pub gitignore_exists: bool,
    pub has_git_repo: bool,
    pub password_book_rel: String,
    pub vault_encrypted: bool,
    pub vault_version: u32,
    pub vault_key_storage: String,
}

fn now_iso_like() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{secs}")
}

fn validate_id(raw: &str, label: &str) -> Result<String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err(format!("{label} 不能为空且长度不能超过 64 位。"));
    }
    let valid = id.chars().enumerate().all(|(idx, ch)| {
        let alnum = ch.is_ascii_alphanumeric();
        if idx == 0 {
            alnum
        } else {
            alnum || matches!(ch, '-' | '_' | '.')
        }
    });
    if !valid {
        return Err(format!(
            "{label} 仅支持英文字母、数字、短横线(-)、下划线(_)与点(.)，且需以字母或数字开头。"
        ));
    }
    Ok(id.to_owned())
}

fn normalize_env(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "生产".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn normalize_auth_type(raw: Option<&str>) -> String {
    match raw
        .unwrap_or("password")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "key" | "private_key" | "privatekey" => "key".to_owned(),
        "agent" | "ssh-agent" | "ssh_agent" => "agent".to_owned(),
        _ => "password".to_owned(),
    }
}

fn normalize_host_key_policy(raw: Option<&str>) -> String {
    match raw.unwrap_or("tofu").trim().to_ascii_lowercase().as_str() {
        "strict" => "strict".to_owned(),
        "off" => "off".to_owned(),
        _ => "tofu".to_owned(),
    }
}

use crate::hub::expand_home as expand_home_path;

fn load_custom_envs(root: &Path) -> Result<Vec<String>> {
    let path = root.join(SERVER_ENVS_FILE);
    if !hub::exists(&path)? {
        return Ok(Vec::new());
    }
    serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|_| "服务器环境配置格式无效，已保留原文件".to_owned())
}

fn persist_custom_envs(root: &Path, envs: &[String]) -> Result<()> {
    let path = root.join(SERVER_ENVS_FILE);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(envs).map_err(|e| e.to_string())?;
    library::atomic_write(&path, &bytes, false)
}

pub fn list_server_envs(root: &Path) -> Result<Vec<String>> {
    let mut result: Vec<String> = DEFAULT_ENVS.iter().map(|s| (*s).to_owned()).collect();
    for env in load_custom_envs(root)? {
        let trimmed = env.trim();
        if !trimmed.is_empty() && !result.iter().any(|x| x == trimmed) {
            result.push(trimmed.to_owned());
        }
    }
    if let Ok(servers) = list_servers(root) {
        for s in servers {
            if !s.env.is_empty() && !result.iter().any(|x| x == &s.env) {
                result.push(s.env);
            }
        }
    }
    Ok(result)
}

pub fn add_server_env(root: &Path, env: &str) -> Result<Vec<String>> {
    hub::writable(root)?;
    let trimmed = env.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("环境名称不能为空且长度不能超过 32 个字符。".into());
    }
    let mut custom = load_custom_envs(root)?;
    if !custom.iter().any(|x| x == trimmed) && !DEFAULT_ENVS.contains(&trimmed) {
        custom.push(trimmed.to_owned());
        persist_custom_envs(root, &custom)?;
    }
    list_server_envs(root)
}

pub fn remove_server_env(root: &Path, env: &str) -> Result<Vec<String>> {
    hub::writable(root)?;
    let trimmed = env.trim();
    if DEFAULT_ENVS.contains(&trimmed) {
        return Err("内置环境不能删除。".into());
    }
    let mut custom = load_custom_envs(root)?;
    if let Ok(servers) = list_servers(root) {
        let used = servers.iter().filter(|s| s.env == trimmed).count();
        if used > 0 {
            return Err(format!(
                "环境「{trimmed}」仍被 {used} 台服务器使用，请先修改或删除这些服务器。"
            ));
        }
    }
    custom.retain(|x| x != trimmed);
    persist_custom_envs(root, &custom)?;
    list_server_envs(root)
}

fn yaml_scalar(value: &str) -> String {
    let needs_quote = value.is_empty()
        || value.starts_with(' ')
        || value.ends_with(' ')
        || value.contains([
            ':', '#', '"', '\'', '\n', '\r', '[', ']', '{', '}', ',', '&', '*', '!', '|', '>', '%',
            '@', '`',
        ]);
    if !needs_quote {
        return value.to_owned();
    }
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n");
    format!("\"{escaped}\"")
}

fn unquote_yaml(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(value) = serde_json::from_str::<String>(trimmed) {
            return value;
        }
        let inner = &trimmed[1..trimmed.len() - 1];
        return inner
            .replace("\\n", "\n")
            .replace("\\\"", "\"")
            .replace("\\\\", "\\");
    }
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return trimmed[1..trimmed.len() - 1].replace("''", "'");
    }
    trimmed.to_owned()
}

fn split_frontmatter(raw: &str) -> Option<(String, String)> {
    let normalized = raw.replace("\r\n", "\n");
    let stripped = normalized.strip_prefix('\u{feff}').unwrap_or(&normalized);
    let rest = stripped.strip_prefix("---\n")?;
    if let Some(idx) = rest.find("\n---\n") {
        let yaml = rest[..idx].to_owned();
        let body = rest[idx + 5..].to_owned();
        return Some((yaml, body));
    }
    if let Some(yaml) = rest.strip_suffix("\n---") {
        return Some((yaml.to_owned(), String::new()));
    }
    None
}

fn describe_frontmatter_issue(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n");
    let stripped = normalized.strip_prefix('\u{feff}').unwrap_or(&normalized);
    let first_line = stripped.lines().next().unwrap_or("");
    if first_line != "---" {
        let preview: String = first_line.chars().take(24).collect();
        if preview.is_empty() {
            return "YAML 头部格式异常：第 1 行为空，必须以 --- 开头。".to_owned();
        }
        return format!("YAML 头部格式异常：第 1 行应为 ---，当前为 \"{preview}\"。");
    }
    "YAML 头部缺少结束分隔线 ---。".to_owned()
}

struct ParsedFrontmatter {
    fields: HashMap<String, String>,
    tags: Vec<String>,
}

fn parse_frontmatter_yaml(yaml: &str) -> ParsedFrontmatter {
    let mut fields = HashMap::new();
    let mut tags = Vec::new();
    let mut in_tags = false;

    for raw_line in yaml.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if in_tags {
            if let Some(item) = trimmed.strip_prefix("- ") {
                let tag = unquote_yaml(item);
                if !tag.is_empty() {
                    tags.push(tag);
                }
                continue;
            }
            in_tags = false;
        }
        if let Some((key_raw, val_raw)) = trimmed.split_once(':') {
            let key = key_raw.trim();
            let val = val_raw.trim();
            if key == "tags" {
                if val.is_empty() {
                    in_tags = true;
                } else if val.starts_with('[') && val.ends_with(']') {
                    let inner = &val[1..val.len() - 1];
                    for part in inner.split(',') {
                        let tag = unquote_yaml(part);
                        if !tag.is_empty() {
                            tags.push(tag);
                        }
                    }
                } else {
                    for part in val.split(',') {
                        let tag = unquote_yaml(part);
                        if !tag.is_empty() {
                            tags.push(tag);
                        }
                    }
                }
            } else {
                fields.insert(key.to_owned(), unquote_yaml(val));
            }
        }
    }

    ParsedFrontmatter { fields, tags }
}

#[allow(clippy::too_many_arguments)]
fn render_frontmatter(
    id: &str,
    name: &str,
    env: &str,
    host: &str,
    port: u16,
    username: &str,
    auth_type: &str,
    credential_id: Option<&str>,
    private_key_path: Option<&str>,
    jump_host: Option<&str>,
    host_key_policy: &str,
    default_dir: Option<&str>,
    tags: &[String],
) -> String {
    let mut lines = vec![
        "---".to_owned(),
        format!("id: {}", yaml_scalar(id)),
        format!("name: {}", yaml_scalar(name)),
        format!("env: {}", yaml_scalar(env)),
        format!("host: {}", yaml_scalar(host)),
        format!("port: {port}"),
        format!("username: {}", yaml_scalar(username)),
        format!("auth_type: {}", yaml_scalar(auth_type)),
    ];
    if let Some(cred) = credential_id.filter(|v| !v.trim().is_empty()) {
        lines.push(format!("credential_id: {}", yaml_scalar(cred.trim())));
    }
    if let Some(key_path) = private_key_path.filter(|v| !v.trim().is_empty()) {
        lines.push(format!(
            "private_key_path: {}",
            yaml_scalar(key_path.trim())
        ));
    }
    if let Some(jump) = jump_host.filter(|v| !v.trim().is_empty()) {
        lines.push(format!("jump_host: {}", yaml_scalar(jump.trim())));
    }
    lines.push(format!("host_key_policy: {}", yaml_scalar(host_key_policy)));
    if let Some(dir) = default_dir.filter(|v| !v.trim().is_empty()) {
        lines.push(format!("default_dir: {}", yaml_scalar(dir.trim())));
    }
    let clean_tags: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty())
        .collect();
    if clean_tags.is_empty() {
        lines.push("tags: []".to_owned());
    } else {
        lines.push("tags:".to_owned());
        for tag in clean_tags {
            lines.push(format!("  - {}", yaml_scalar(&tag)));
        }
    }
    lines.push("---".to_owned());
    lines.join("\n")
}

fn default_manifest_body(id: &str, name: &str) -> String {
    format!("# {name}（{id}）\n")
}

fn clean_table_cell(raw: &str) -> String {
    raw.trim()
        .replace('`', "")
        .replace("**", "")
        .replace("__", "")
        .trim()
        .to_owned()
}

fn is_empty_cell(val: &str) -> bool {
    let t = val.trim();
    t.is_empty()
        || matches!(t, "-" | "—" | "–" | "--" | "无" | "N/A" | "n/a")
}

fn is_url_like(val: &str) -> bool {
    let lower = val.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("git@")
}

fn extract_services_summary(body: &str) -> Vec<String> {
    let mut summaries = Vec::new();
    let mut in_table = false;
    let mut skipped_sep = false;

    for raw_line in body.lines() {
        let line = raw_line.trim();
        if !line.starts_with('|') {
            in_table = false;
            skipped_sep = false;
            continue;
        }
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() < 4 {
            continue;
        }
        let cells: Vec<String> = parts[1..parts.len() - 1]
            .iter()
            .map(|c| clean_table_cell(c))
            .collect();
        if cells.len() < 2 {
            continue;
        }
        let is_sep = cells.iter().all(|cell| {
            let stripped = cell.trim_matches(':');
            stripped.len() >= 2 && stripped.chars().all(|ch| ch == '-')
        });
        if is_sep {
            in_table = true;
            skipped_sep = true;
            continue;
        }
        if !in_table {
            in_table = true;
            skipped_sep = false;
            continue;
        }
        if !skipped_sep {
            continue;
        }

        let service = cells[0].trim();
        if is_empty_cell(service) || service == "示例服务" {
            continue;
        }
        let jar = cells.get(1).map(|s| s.trim()).unwrap_or("");
        let port = cells.get(2).map(|s| s.trim()).unwrap_or("");
        let project = cells.get(3).map(|s| s.trim()).unwrap_or("");

        let mut parts_out = vec![service.to_owned()];
        let has_project = !is_empty_cell(project) && !is_url_like(project);
        let has_port = !is_empty_cell(port) && !is_url_like(port);
        if has_project && project != service {
            parts_out.push(format!("· {project}"));
        }
        if has_port && (!has_project || !port.eq_ignore_ascii_case(project)) {
            parts_out.push(format!("({port})"));
        } else if !has_project && !is_empty_cell(jar) && !is_url_like(jar) {
            if let Some(base) = Path::new(jar).file_name().and_then(|n| n.to_str()) {
                if !is_empty_cell(base) && base != service {
                    parts_out.push(format!("[{base}]"));
                }
            }
        }
        summaries.push(parts_out.join(" "));
    }

    summaries
}

fn password_book_path(root: &Path) -> Result<PathBuf> {
    let default = root.join(PASSWORD_BOOK_FILE);
    let mut selected = None;
    for dir in [root.to_path_buf(), root.join(hub::NEW), root.join(hub::OLD)] {
        if dir != root && !hub::exists(&dir)? {
            continue;
        }
        let p = dir.join(PASSWORD_BOOK_FILE);
        if hub::exists(&p)? {
            if !p.is_file() {
                return Err("密码簿路径不是普通文件".into());
            }
            if selected.is_some() {
                eprintln!("存在多个密码簿，按根目录、新目录、旧目录顺序读取，不合并");
                continue;
            }
            selected = Some(p);
        }
    }
    Ok(selected.unwrap_or(default))
}
struct LoadedPasswordBook {
    book: PasswordBookFile,
    encrypted: bool,
    key_storage: String,
    key: Option<vault::VaultKeyResolution>,
    path: PathBuf,
}
fn validate_entries(entries: &[PasswordEntry]) -> Result<()> {
    let mut ids = std::collections::HashSet::new();
    if entries
        .iter()
        .any(|item| item.id.trim().is_empty() || !ids.insert(&item.id))
    {
        return Err("密码簿条目 ID 为空或重复".into());
    }
    Ok(())
}
fn inspect_password_book(root: &Path) -> Result<LoadedPasswordBook> {
    let path = password_book_path(root)?;
    let raw = match fs::read(&path) {
        Ok(raw) => raw,
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                && !hub::exists(&path)?
                && path == root.join(PASSWORD_BOOK_FILE) =>
        {
            return Ok(LoadedPasswordBook {
                book: PasswordBookFile {
                    version: 2,
                    updated_at: now_iso_like(),
                    entries: vec![],
                },
                encrypted: true,
                key_storage: "empty".into(),
                key: None,
                path,
            })
        }
        Err(e) => return Err(format!("无法读取密码簿：{e}")),
    };
    let val: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| "密码簿 JSON 无效")?;
    let (book, key) = match val["version"].as_u64() {
        Some(1)
            if !["cipher", "ciphertext", "iv", "tag", "keyStorage"]
                .iter()
                .any(|k| val.get(k).is_some()) =>
        {
            let book: PasswordBookFile =
                serde_json::from_value(val).map_err(|_| "明文密码簿格式无效")?;
            (book, None)
        }
        Some(2) => {
            let envelope: vault::EncryptedBookEnvelope =
                serde_json::from_value(val).map_err(|_| "密码簿信封格式无效")?;
            let key = vault::resolve_vault_key(path.parent().unwrap(), false)?;
            let plain = vault::decrypt_book_payload(&envelope, &key, true)?;
            let payload: PasswordBookPlainPayload =
                serde_json::from_str(&plain).map_err(|_| "密码簿载荷格式无效")?;
            (
                PasswordBookFile {
                    version: 2,
                    updated_at: envelope.updated_at,
                    entries: payload.entries,
                },
                Some(key),
            )
        }
        _ => return Err("密码簿版本或结构无效".into()),
    };
    validate_entries(&book.entries)?;
    Ok(LoadedPasswordBook {
        book,
        encrypted: key.is_some(),
        key_storage: key
            .as_ref()
            .map(|k| k.storage.clone())
            .unwrap_or_else(|| "plaintext".into()),
        key,
        path,
    })
}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) {}

pub fn ensure_gitignore_protected(root: &Path) -> Result<()> {
    if !root.join(".git").exists() {
        return Ok(());
    }
    let gitignore = root.join(".gitignore");
    let existing = if hub::exists(&gitignore)? {
        fs::read_to_string(&gitignore).map_err(|e| e.to_string())?
    } else {
        String::new()
    };
    let has_book_rule = existing.lines().any(|line| {
        let trimmed = line.trim();
        trimmed == GITIGNORE_EXACT_RULE || trimmed == GITIGNORE_WILDCARD_RULE
    });
    let has_key_rule = existing
        .lines()
        .any(|line| line.trim() == GITIGNORE_KEY_RULE);
    if has_book_rule && has_key_rule {
        return Ok(());
    }

    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if !next.is_empty() {
        next.push('\n');
    }
    next.push_str("# ZLoft local credentials (never commit)\n");
    if !has_book_rule {
        next.push_str(GITIGNORE_EXACT_RULE);
        next.push('\n');
        next.push_str(GITIGNORE_WILDCARD_RULE);
        next.push('\n');
    }
    if !has_key_rule {
        next.push_str(GITIGNORE_KEY_RULE);
        next.push('\n');
    }
    library::atomic_write(&gitignore, next.as_bytes(), false)
}

pub fn check_gitignore_status(root: &Path) -> GitIgnoreStatus {
    let gitignore = root.join(".gitignore");
    let gitignore_exists = gitignore.is_file();
    let has_git_repo = root.join(".git").exists();
    let protected = if !has_git_repo {
        true
    } else {
        fs::read_to_string(&gitignore)
            .ok()
            .map(|content| {
                content.lines().any(|line| {
                    let trimmed = line.trim();
                    trimmed == GITIGNORE_EXACT_RULE || trimmed == GITIGNORE_WILDCARD_RULE
                })
            })
            .unwrap_or(false)
    };
    let (vault_encrypted, vault_version, vault_key_storage) = match inspect_password_book(root) {
        Ok(loaded) => (loaded.encrypted, loaded.book.version, loaded.key_storage),
        Err(_) => (false, 0, "error".to_owned()),
    };
    GitIgnoreStatus {
        protected,
        gitignore_exists,
        has_git_repo,
        password_book_rel: password_book_path(root)
            .unwrap_or_else(|_| root.join(PASSWORD_BOOK_FILE))
            .to_string_lossy()
            .into_owned(),
        vault_encrypted,
        vault_version,
        vault_key_storage,
    }
}

// LockFileEx requires a regular file. Keep the name stable across atomic book replacement.
#[cfg(windows)]
fn lock_handle(root: &Path) -> Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    let file = root.join(".zloft.lock");
    hub::exists(&file)?;
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(3) // FILE_SHARE_READ | FILE_SHARE_WRITE, no deletion while locked
        .open(file)
        .map_err(|e| e.to_string())
}
#[cfg(not(windows))]
fn lock_handle(root: &Path) -> Result<fs::File> {
    fs::File::open(root).map_err(|e| e.to_string())
}
fn lock_book(root: &Path) -> Result<fs::File> {
    let dir = lock_handle(root)?;
    dir.lock().map_err(|e| format!("密码簿加锁失败: {e}"))?;
    Ok(dir)
}
fn save_password_book_file(root: &Path, loaded: LoadedPasswordBook) -> Result<()> {
    use std::io::Write;
    let path = loaded.path;
    let parent = path.parent().ok_or("密码簿路径无效")?;
    let entries = loaded.book.entries;
    validate_entries(&entries)?;
    ensure_gitignore_protected(root)?;
    let key = match loaded.key {
        Some(key) => key,
        None => vault::resolve_vault_key(parent, true)?,
    };
    vault::sync_key(parent, &key)?;
    let payload = PasswordBookPlainPayload { entries };
    let plain = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let envelope = vault::encrypt_book_payload(&plain, &key)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temp.write_all(&serde_json::to_vec_pretty(&envelope).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    let check = serde_json::from_slice(&fs::read(temp.path()).map_err(|e| e.to_string())?)
        .map_err(|_| "临时信封回读失败")?;
    let verified: PasswordBookPlainPayload =
        serde_json::from_str(&vault::decrypt_book_payload(&check, &key, false)?)
            .map_err(|_| "临时文件校验失败")?;
    if verified.entries != payload.entries {
        return Err("密码簿回读条目不一致".into());
    }
    temp.persist(path).map_err(|e| e.error.to_string())?;
    Ok(())
}
fn update_book(
    root: &Path,
    change: impl FnOnce(&mut PasswordBookFile) -> Result<()>,
) -> Result<()> {
    hub::writable(root)?;
    let _lock = lock_book(root)?;
    hub::writable(root)?;
    let selected = password_book_path(root)?;
    let parent = selected.parent().ok_or("密码簿目录无效")?;
    let _nested = if parent != root {
        hub::writable(parent)?;
        Some(lock_book(parent)?)
    } else {
        None
    };
    hub::writable(root)?;
    let mut loaded = inspect_password_book(root)?;
    if loaded.path != selected {
        return Err("密码簿路径已变化，请重新读取".into());
    }
    change(&mut loaded.book)?;
    save_password_book_file(root, loaded)
}
pub fn migrate_password_book_to_vault(root: &Path) -> Result<GitIgnoreStatus> {
    update_book(root, |_| Ok(()))?;
    Ok(check_gitignore_status(root))
}

// Headless coordinator. Hold an OS lock across the entire copy, verification and commit.
// The parent script cannot request arbitrary vault writes or receive secrets.
pub fn migration_session() -> Result<()> {
    use std::io::{BufRead, Write};
    let home = hub::home()?;
    let dir = lock_handle(&home)?;
    dir.try_lock().map_err(|_| "已有迁移程序正在运行")?;
    let source = home.join(hub::OLD);
    let target = home.join(hub::NEW);
    println!("LOCKED");
    std::io::stdout().flush().map_err(|e| e.to_string())?;
    for request in std::io::stdin().lock().lines() {
        let op = request.map_err(|e| e.to_string())?;
        if op == "finish" {
            return Ok(());
        }
        if op == "preflight" && hub::exists(&source)? {
            let book = inspect_password_book(&source)?;
            if !book.path.is_file() {
                return Err("迁移源密码簿缺失".into());
            }
            println!("READY {}", book.book.entries.len());
            std::io::stdout().flush().map_err(|e| e.to_string())?;
            continue;
        }
        if op != "vault"
            || !hub::exists(&target)?
            || !hub::exists(&source)?
            || !hub::exists(&target.join(".zloft-migrating"))?
        {
            return Err("迁移事务状态无效".into());
        }
        let _lock = lock_book(&target)?;
        let original = inspect_password_book(&source)?;
        let copy = inspect_password_book(&target)?;
        if !original.path.is_file()
            || !copy.path.is_file()
            || original.book.entries != copy.book.entries
        {
            return Err("迁移密码簿与原件不一致".into());
        }
        if let Some(key) = original.key.as_ref() {
            if copy.key.as_ref().map(|k| k.key) != Some(key.key) {
                return Err("迁移密钥不一致".into());
            }
        }
        save_password_book_file(&target, copy)?;
        let verified = inspect_password_book(&target)?;
        if !verified.encrypted || original.book.entries != verified.book.entries {
            return Err("密码簿迁移校验失败".into());
        }
        println!("VERIFIED {}", verified.book.entries.len());
        std::io::stdout().flush().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn list_password_book(root: &Path) -> Result<Vec<PasswordEntry>> {
    Ok(inspect_password_book(root)?.book.entries)
}

pub fn save_password_entry(root: &Path, input: PasswordEntryInput) -> Result<PasswordEntry> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("密码簿条目标题不能为空。".into());
    }
    let username = input.username.trim();
    if username.is_empty() {
        return Err("登录用户名不能为空。".into());
    }
    if input.password.is_empty() {
        return Err("登录密码不能为空。".into());
    }

    let id = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(existing) => validate_id(existing, "密码条目 ID")?,
        None => format!("cred-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
    };

    let entry = PasswordEntry {
        id: id.clone(),
        title: title.to_owned(),
        username: username.to_owned(),
        password: input.password,
        host_hint: input
            .host_hint
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty()),
        note: input
            .note
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty()),
        updated_at: Some(now_iso_like()),
    };

    update_book(root, |book| {
        if let Some(pos) = book.entries.iter().position(|item| item.id == id) {
            book.entries[pos] = entry.clone();
        } else {
            book.entries.push(entry.clone());
        }
        Ok(())
    })?;
    Ok(entry)
}

pub fn delete_password_entry(root: &Path, id: &str) -> Result<()> {
    update_book(root, |book| {
        let before = book.entries.len();
        book.entries.retain(|item| item.id != id);
        if book.entries.len() == before {
            return Err(format!("未找到密码条目 \"{id}\"。"));
        }
        Ok(())
    })
}

pub fn list_servers(root: &Path) -> Result<Vec<ServerSummary>> {
    Ok(list_servers_with_issues(root)?.servers)
}

pub fn list_servers_with_issues(root: &Path) -> Result<ServerListResult> {
    let dir = root.join(SERVERS_DIR);
    if !dir.is_dir() {
        return Ok(ServerListResult {
            servers: Vec::new(),
            issues: Vec::new(),
        });
    }

    let book = inspect_password_book(root)?.book;
    let cred_ids: HashMap<&str, bool> = book
        .entries
        .iter()
        .map(|e| (e.id.as_str(), !e.password.is_empty()))
        .collect();

    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"))
                && !path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with('.'))
        })
        .collect();
    files.sort();

    let mut servers = Vec::new();
    let mut issues = Vec::new();
    for file in files {
        let file_name = file
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        let manifest_path = format!("{MANIFEST_PATH_PREFIX}{file_name}");

        let raw = match fs::read_to_string(&file) {
            Ok(raw) => raw,
            Err(err) => {
                issues.push(ServerManifestIssue {
                    file_name,
                    manifest_path,
                    reason: format!("无法读取清单文件（请检查 UTF-8 编码或权限）：{err}"),
                });
                continue;
            }
        };
        let Some((yaml, body)) = split_frontmatter(&raw) else {
            issues.push(ServerManifestIssue {
                file_name,
                manifest_path,
                reason: describe_frontmatter_issue(&raw),
            });
            continue;
        };
        let parsed = parse_frontmatter_yaml(&yaml);
        let fallback_id = file
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        let id = parsed
            .fields
            .get("id")
            .cloned()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| fallback_id.to_owned());
        let host = parsed.fields.get("host").cloned().unwrap_or_default();
        if id.is_empty() || host.is_empty() {
            let missing = if id.is_empty() && host.is_empty() {
                "id 与 host"
            } else if id.is_empty() {
                "id"
            } else {
                "host"
            };
            issues.push(ServerManifestIssue {
                file_name,
                manifest_path,
                reason: format!("YAML 头部缺少必填字段：{missing}。"),
            });
            continue;
        }
        let name = parsed
            .fields
            .get("name")
            .cloned()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| id.clone());
        let env = normalize_env(
            parsed
                .fields
                .get("env")
                .map(String::as_str)
                .unwrap_or("dev"),
        );
        let port = parsed
            .fields
            .get("port")
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(22);
        let username = parsed.fields.get("username").cloned().unwrap_or_default();
        let auth_type = normalize_auth_type(parsed.fields.get("auth_type").map(String::as_str));
        let credential_id = parsed
            .fields
            .get("credential_id")
            .cloned()
            .filter(|v| !v.is_empty());
        let private_key_path = parsed
            .fields
            .get("private_key_path")
            .cloned()
            .filter(|v| !v.is_empty());
        let jump_host = parsed
            .fields
            .get("jump_host")
            .cloned()
            .filter(|v| !v.is_empty());
        let host_key_policy =
            normalize_host_key_policy(parsed.fields.get("host_key_policy").map(String::as_str));
        let default_dir = parsed
            .fields
            .get("default_dir")
            .cloned()
            .filter(|v| !v.is_empty());
        let has_credential = match auth_type.as_str() {
            "agent" => !username.is_empty(),
            "key" => private_key_path
                .as_deref()
                .map(expand_home_path)
                .is_some_and(|p| p.is_file()),
            _ => credential_id
                .as_deref()
                .and_then(|cid| cred_ids.get(cid).copied())
                .unwrap_or(false),
        };

        servers.push(ServerSummary {
            id,
            name,
            env,
            host,
            port,
            username,
            auth_type,
            credential_id,
            private_key_path,
            jump_host,
            host_key_policy,
            default_dir,
            tags: parsed.tags,
            manifest_path,
            has_credential,
            services_summary: extract_services_summary(&body),
        });
    }

    Ok(ServerListResult { servers, issues })
}

pub fn save_server(root: &Path, input: ServerUpsertInput) -> Result<ServerSummary> {
    hub::writable(root)?;
    inspect_password_book(root)?;
    hub::exists(&root.join(SERVERS_DIR))?;
    if let Some(old) = input
        .original_id
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        validate_id(old, "原服务器 ID")?;
    }
    let id = validate_id(&input.id, "服务器 ID")?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("服务器名称不能为空。".into());
    }
    let host = input.host.trim();
    if host.is_empty() {
        return Err("服务器 IP 或域名不能为空。".into());
    }
    if input.port == 0 {
        return Err("端口必须大于 0。".into());
    }
    let username = input.username.trim();
    if username.is_empty() {
        return Err("登录用户名不能为空。".into());
    }
    let env = normalize_env(&input.env);
    add_server_env(root, &env)?;
    let auth_type = normalize_auth_type(input.auth_type.as_deref());
    let host_key_policy = normalize_host_key_policy(input.host_key_policy.as_deref());
    let private_key_path = input
        .private_key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if auth_type == "key" && private_key_path.is_none() {
        return Err("使用 SSH 私钥认证时必须填写私钥文件路径（例如 ~/.ssh/id_ed25519）。".into());
    }
    let jump_host = input
        .jump_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if jump_host.as_deref() == Some(id.as_str()) {
        return Err("跳板机不能指向服务器自身。".into());
    }
    let default_dir = input
        .default_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // Optional inline password/passphrase creation/update in local encrypted vault
    let mut credential_id = if auth_type == "agent" {
        None
    } else {
        input
            .credential_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };

    if auth_type != "agent" {
        if let Some(pwd) = input.inline_password.as_deref().filter(|p| !p.is_empty()) {
            let target_cred_id = credential_id
                .clone()
                .unwrap_or_else(|| format!("cred-{id}"));
            let title = if auth_type == "key" {
                format!("{name} (私钥口令)")
            } else {
                format!("{name} ({username})")
            };
            let saved = save_password_entry(
                root,
                PasswordEntryInput {
                    id: Some(target_cred_id),
                    title,
                    username: username.to_owned(),
                    password: pwd.to_owned(),
                    host_hint: Some(host.to_owned()),
                    note: input.inline_password_note.clone(),
                },
            )?;
            credential_id = Some(saved.id);
        }
    }

    let servers_dir = root.join(SERVERS_DIR);
    fs::create_dir_all(&servers_dir).map_err(|e| e.to_string())?;

    let target_file = servers_dir.join(format!("{id}.md"));
    hub::exists(&target_file)?;
    let source_file = input
        .original_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != id)
        .map(|old| servers_dir.join(format!("{old}.md")));

    if source_file.is_some() && target_file.exists() {
        return Err(format!("服务器 ID \"{id}\" 已存在，无法重命名覆盖。"));
    }

    let existing_body = source_file
        .as_deref()
        .filter(|p| p.is_file())
        .or_else(|| target_file.is_file().then_some(target_file.as_path()))
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|raw| {
            if let Some((_, body)) = split_frontmatter(&raw) {
                Some(body)
            } else {
                let trimmed = raw.trim();
                (!trimmed.is_empty()).then_some(raw)
            }
        });

    let body = existing_body.unwrap_or_else(|| default_manifest_body(&id, name));
    let fm = render_frontmatter(
        &id,
        name,
        &env,
        host,
        input.port,
        username,
        &auth_type,
        credential_id.as_deref(),
        if auth_type == "key" {
            private_key_path.as_deref()
        } else {
            None
        },
        jump_host.as_deref(),
        &host_key_policy,
        default_dir.as_deref(),
        &input.tags,
    );

    let full_content = if body.starts_with('\n') {
        format!("{fm}\n{body}")
    } else {
        format!("{fm}\n\n{body}")
    };

    library::atomic_write(&target_file, full_content.as_bytes(), false)?;
    if let Some(old_path) = source_file.filter(|p| p.is_file()) {
        let _ = fs::remove_file(old_path);
    }

    list_servers(root)?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "服务器配置已保存，但重新读取失败。".into())
}

pub fn delete_server(root: &Path, id: &str) -> Result<()> {
    hub::writable(root)?;
    let valid = validate_id(id, "服务器 ID")?;
    let rel = format!("{SERVERS_DIR}/{valid}.md");
    library::trash(root, &rel)
}

#[cfg(target_os = "macos")]
fn hashed_host_matches(pattern: &str, target: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let Some((salt, expected)) = pattern.strip_prefix("|1|").and_then(|s| s.split_once('|')) else {
        return false;
    };
    let (Ok(salt), Ok(expected)) = (STANDARD.decode(salt), STANDARD.decode(expected)) else {
        return false;
    };
    if expected.len() != 20 {
        return false;
    }
    unsafe extern "C" {
        fn CCHmac(
            algorithm: u32,
            key: *const u8,
            keylen: usize,
            data: *const u8,
            len: usize,
            out: *mut u8,
        );
    }
    let mut digest = [0u8; 20];
    // SAFETY: CommonCrypto kCCHmacAlgSHA1 (0) writes 20 bytes. Slices live throughout this call.
    unsafe {
        CCHmac(
            0,
            salt.as_ptr(),
            salt.len(),
            target.as_ptr(),
            target.len(),
            digest.as_mut_ptr(),
        );
    }
    digest.as_slice() == expected
}
#[cfg(windows)]
fn hashed_host_matches(pattern: &str, target: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use hmac::{Hmac, Mac};
    let Some((salt, expected)) = pattern.strip_prefix("|1|").and_then(|s| s.split_once('|')) else {
        return false;
    };
    let (Ok(salt), Ok(expected)) = (STANDARD.decode(salt), STANDARD.decode(expected)) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<sha1::Sha1>::new_from_slice(&salt) else {
        return false;
    };
    mac.update(target.as_bytes());
    mac.verify_slice(&expected).is_ok()
}
#[cfg(not(any(windows, target_os = "macos")))]
fn hashed_host_matches(_: &str, _: &str) -> bool {
    false
}

pub fn clear_known_host(root: &Path, id: &str) -> Result<usize> {
    hub::writable(root)?;
    let valid = validate_id(id, "服务器 ID")?;
    let server = list_servers(root)?
        .into_iter()
        .find(|s| s.id == valid)
        .ok_or_else(|| format!("未找到服务器 \"{valid}\"。"))?;
    let kh_path = root.join(KNOWN_HOSTS_FILE);
    if !hub::exists(&kh_path)? {
        return Ok(0);
    }
    let raw = fs::read_to_string(&kh_path).map_err(|e| e.to_string())?;
    let target = if server.port == 22 {
        server.host.trim().to_ascii_lowercase()
    } else {
        format!(
            "[{}]:{}",
            server.host.trim().to_ascii_lowercase(),
            server.port
        )
    };
    let bare = server.host.trim().to_ascii_lowercase();
    let mut kept = Vec::new();
    let mut removed = 0usize;
    for line in raw.replace("\r\n", "\n").lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            kept.push(line.to_owned());
            continue;
        }
        let tokens: Vec<&str> = trimmed.split_whitespace().collect();
        let host_field = if tokens.first().is_some_and(|t| t.starts_with('@')) {
            tokens.get(1).copied()
        } else {
            tokens.first().copied()
        };
        let matched = host_field.is_some_and(|field| {
            field.split(',').any(|item| {
                let lower = item.trim().to_ascii_lowercase();
                lower == target
                    || (server.port == 22 && lower == bare)
                    || hashed_host_matches(item, &target)
            })
        });
        if matched {
            removed += 1;
        } else {
            kept.push(line.to_owned());
        }
    }
    if removed > 0 {
        let mut next = kept.join("\n");
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        library::atomic_write(&kh_path, next.as_bytes(), false)?;
        restrict_file_permissions(&kh_path);
    }
    Ok(removed)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DetectedNode {
    pub path: PathBuf,
    pub version: Option<String>,
    pub semver: Option<(u32, u32, u32)>,
}

pub const MIN_NODE_SEMVER: (u32, u32, u32) = (22, 15, 0);

pub fn parse_node_version(raw: &str) -> Option<(u32, u32, u32)> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_disallowed_node_path(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return true;
    }
    #[cfg(windows)]
    {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "exe" {
            return true;
        }
    }
    let norm = crate::platform::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let temp_roots = [
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
    ];
    for tmp in temp_roots {
        let resolved = crate::platform::canonicalize(&tmp).unwrap_or(tmp);
        if norm.starts_with(&resolved) {
            return true;
        }
    }
    false
}

pub fn probe_node_version(path: &Path) -> Option<(String, (u32, u32, u32))> {
    if is_disallowed_node_path(path) {
        return None;
    }
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000000);
    let mut child = cmd
        .arg("--version")
        .env_remove("NODE_OPTIONS")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
                let semver = parse_node_version(&text)?;
                return Some((text, semver));
            }
            Ok(None) => {
                if start.elapsed() >= std::time::Duration::from_secs(2) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn collect_node_candidates(custom_override: Option<&Path>) -> Vec<PathBuf> {
    let mut raw: Vec<PathBuf> = Vec::new();
    if let Some(custom) = custom_override {
        raw.push(custom.to_path_buf());
    }
    #[cfg(windows)]
    {
        for env_key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(env_key) {
                raw.push(PathBuf::from(base).join("nodejs").join("node.exe"));
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local_path = PathBuf::from(local);
            raw.push(local_path.join("Programs").join("nodejs").join("node.exe"));
            raw.push(local_path.join("nodejs").join("node.exe"));
        }
        if let Some(nvm_symlink) = std::env::var_os("NVM_SYMLINK") {
            raw.push(PathBuf::from(nvm_symlink).join("node.exe"));
        }
    }
    #[cfg(not(windows))]
    {
        raw.push(PathBuf::from("/opt/homebrew/bin/node"));
        raw.push(PathBuf::from("/usr/local/bin/node"));
        raw.push(PathBuf::from("/usr/bin/node"));
        if let Ok(home_dir) = hub::home() {
            raw.push(home_dir.join(".volta/bin/node"));
            raw.push(home_dir.join(".asdf/shims/node"));
            let nvm_dir = home_dir.join(".nvm/versions/node");
            if let Ok(entries) = fs::read_dir(nvm_dir) {
                let mut versions: Vec<((u32, u32, u32), PathBuf)> = entries
                    .filter_map(|e| {
                        let entry = e.ok()?;
                        let ver = parse_node_version(&entry.file_name().to_string_lossy())?;
                        let bin = entry.path().join("bin/node");
                        bin.is_file().then_some((ver, bin))
                    })
                    .collect();
                versions.sort_by(|a, b| b.0.cmp(&a.0));
                raw.extend(versions.into_iter().map(|(_, p)| p));
            }
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
        for dir in std::env::split_paths(&path_var) {
            if dir.as_os_str().is_empty() || !dir.is_absolute() {
                continue;
            }
            raw.push(dir.join(bin_name));
        }
    }

    let mut deduped = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for candidate in raw {
        if is_disallowed_node_path(&candidate) {
            continue;
        }
        let key = crate::platform::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
        let norm_key = if cfg!(windows) {
            key.to_string_lossy().to_ascii_lowercase()
        } else {
            key.to_string_lossy().into_owned()
        };
        if seen.insert(norm_key) {
            deduped.push(key);
        }
    }
    deduped
}

pub fn detect_best_node(custom_override: Option<&Path>) -> Option<DetectedNode> {
    let candidates = collect_node_candidates(custom_override);
    let mut best_below: Option<DetectedNode> = None;
    for path in candidates.into_iter().take(12) {
        let Some((version, semver)) = probe_node_version(&path) else {
            continue;
        };
        let detected = DetectedNode {
            path,
            version: Some(version),
            semver: Some(semver),
        };
        if semver >= MIN_NODE_SEMVER {
            return Some(detected);
        }
        if best_below
            .as_ref()
            .and_then(|b| b.semver)
            .is_none_or(|prev| semver > prev)
        {
            best_below = Some(detected);
        }
    }
    best_below
}

pub fn find_node_binary() -> Option<PathBuf> {
    detect_best_node(None).map(|n| n.path)
}

pub fn find_bundled_mcp_entry(resources: &Path) -> Option<PathBuf> {
    let p = resources
        .join("resources")
        .join("mcp-ssh-server")
        .join("dist")
        .join("index.js");
    p.is_file().then_some(p)
}

pub fn find_bundled_skill_paths(resources: &Path) -> (Option<PathBuf>, Option<PathBuf>) {
    let base = resources
        .join("resources")
        .join("mcp-ssh-server")
        .join("skills");
    let md = base.join("zloft-ssh").join("SKILL.md");
    let zip = base.join("zloft-ssh.zip");
    (md.is_file().then_some(md), zip.is_file().then_some(zip))
}

pub const CODEX_HOOK_REQUIRED_FILES: [&str; 7] = [
    "guard.mjs",
    "ssh-policy.mjs",
    "confirm.mjs",
    "details.mjs",
    "local.mjs",
    "readonly.mjs",
    "trust.mjs",
];

pub const AGY_HOOK_REQUIRED_FILES: [&str; 7] = [
    "antigravity.mjs",
    "antigravity-core.mjs",
    "antigravity-context.mjs",
    "ssh-policy.mjs",
    "details.mjs",
    "local.mjs",
    "readonly.mjs",
];

pub fn missing_hook_files(guard_entry: &Path, required: &[&str]) -> Vec<String> {
    let Some(dir) = guard_entry.parent() else {
        return required.iter().map(|s| (*s).to_owned()).collect();
    };
    required
        .iter()
        .filter(|name| !dir.join(name).is_file())
        .map(|name| (*name).to_owned())
        .collect()
}

pub fn find_bundled_hook_paths(resources: &Path) -> (Option<PathBuf>, Option<PathBuf>) {
    let dir = resources
        .join("resources")
        .join("mcp-ssh-server")
        .join("hooks")
        .join("zloft-ssh-guard");
    let codex_guard = dir.join("guard.mjs");
    let agy_guard = dir.join("antigravity.mjs");
    (
        codex_guard.is_file().then_some(codex_guard),
        agy_guard.is_file().then_some(agy_guard),
    )
}

pub fn find_mcp_probe_script(resources: Option<&Path>) -> Option<PathBuf> {
    if let Some(s) = hub::setting("SSH_MCP_ENTRY") {
        let p = expand_home_path(&s);
        return p.is_file().then_some(p);
    }
    if let Some(base) = resources {
        if let Some(p) = find_bundled_mcp_entry(base) {
            return Some(p);
        }
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(exe) = std::env::current_exe() {
            for ancestor in exe.ancestors().take(6) {
                let p = ancestor.join("mcp/ssh-server/dist/index.js");
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()?
            .join("mcp/ssh-server/dist/index.js");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

pub fn test_server_connection(
    root: &Path,
    id: &str,
    resources: &Path,
) -> Result<ConnectionTestResult> {
    let valid_id = validate_id(id, "服务器 ID")?;
    let node = find_node_binary()
        .ok_or_else(|| "未找到本机 Node.js 运行时，请先安装 Node.js 22.15+ 后重启应用。".to_owned())?;
    let script = find_mcp_probe_script(Some(resources)).ok_or_else(|| {
        "未找到安装包内置的 SSH MCP 组件，请重新安装最新版 ZLoft。".to_owned()
    })?;

    let mut probe = Command::new(node);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut probe, 0x08000000);
    let output = probe
        .arg(script)
        .arg("--probe")
        .arg(root)
        .arg(&valid_id)
        .output()
        .map_err(|e| format!("启动 SSH 探测进程失败：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if let Ok(parsed) = serde_json::from_str::<ConnectionTestResult>(&stdout) {
        return Ok(parsed);
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Ok(ConnectionTestResult {
        ok: false,
        latency_ms: 0,
        banner: None,
        os_info: None,
        auth_type: None,
        via_jump: None,
        host_key_status: None,
        host_key_fingerprint: None,
        error: Some(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            "SSH 探测未返回有效结果。".to_owned()
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_server_preserves_markdown_body_and_protects_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        let created = save_server(
            root,
            ServerUpsertInput {
                original_id: None,
                id: "prod-order-01".into(),
                name: "订单生产主节点".into(),
                env: "prod".into(),
                host: "10.20.30.40".into(),
                port: 22,
                username: "appuser".into(),
                auth_type: None,
                credential_id: None,
                private_key_path: None,
                jump_host: None,
                host_key_policy: None,
                default_dir: Some("/opt/app".into()),
                tags: vec!["java".into(), "prod".into()],
                inline_password: Some("SecretPass#123".into()),
                inline_password_note: Some("VPN 直连".into()),
            },
        )
        .unwrap();

        assert_eq!(created.id, "prod-order-01");
        assert!(created.has_credential);
        assert_eq!(created.credential_id.as_deref(), Some("cred-prod-order-01"));
        assert_eq!(created.manifest_path, "@servers/prod-order-01.md");

        let gi_status = check_gitignore_status(root);
        assert!(gi_status.protected);
        assert!(!gi_status.has_git_repo);

        // When hub itself is a git repo, saving credentials protects .gitignore automatically
        fs::create_dir_all(root.join(".git")).unwrap();
        ensure_gitignore_protected(root).unwrap();
        let gi_status_git = check_gitignore_status(root);
        assert!(gi_status_git.protected);
        assert!(gi_status_git.gitignore_exists);
        assert!(gi_status_git.has_git_repo);

        // Newly created manifest should contain only the title without hardcoded placeholder paths
        let md_path = root.join("servers/prod-order-01.md");
        let original_text = fs::read_to_string(&md_path).unwrap();
        assert!(original_text.contains("# 订单生产主节点（prod-order-01）"));
        assert!(!original_text.contains("示例服务"));
        assert!(!original_text.contains("application-prod.yml"));

        // Simulate user & Agent enriching the markdown body
        let enriched = format!(
            "{original_text}\n## 部署服务与代码映射\n| 服务名 | 路径 | 端口 | 本地工程名 | 备注 |\n|---|---|---|---|---|\n| order-service | `/opt/app/order.jar` | 8081 | `order-center` | `order-web` |\n\nCustom Note Keep Me!"
        );
        fs::write(&md_path, enriched).unwrap();

        // Update server host & port; body must remain intact
        let updated = save_server(
            root,
            ServerUpsertInput {
                original_id: Some("prod-order-01".into()),
                id: "prod-order-01".into(),
                name: "订单生产主节点(更新)".into(),
                env: "prod".into(),
                host: "10.20.30.99".into(),
                port: 2222,
                username: "appuser".into(),
                auth_type: None,
                credential_id: Some("cred-prod-order-01".into()),
                private_key_path: None,
                jump_host: None,
                host_key_policy: None,
                default_dir: Some("/opt/app".into()),
                tags: vec!["java".into(), "prod".into()],
                inline_password: None,
                inline_password_note: None,
            },
        )
        .unwrap();

        assert_eq!(updated.host, "10.20.30.99");
        assert_eq!(updated.port, 2222);
        let after_text = fs::read_to_string(&md_path).unwrap();
        assert!(after_text.contains("Custom Note Keep Me!"));
        assert!(!after_text.contains("SecretPass#123"));

        // Password book contains the credential cleanly
        let book = list_password_book(root).unwrap();
        assert_eq!(book.len(), 1);
        assert_eq!(book[0].password, "SecretPass#123");

        // Deleting server moves markdown to trash without removing credential
        delete_server(root, "prod-order-01").unwrap();
        assert!(list_servers(root).unwrap().is_empty());
        assert_eq!(list_password_book(root).unwrap().len(), 1);
    }

    #[test]
    fn list_servers_with_issues_reports_corrupted_manifests_and_accepts_bom() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let servers_dir = root.join("servers");
        fs::create_dir_all(&servers_dir).unwrap();

        fs::write(
            servers_dir.join("broken-prefix.md"),
            "2·---\nid: broken-prefix\nhost: 10.0.0.1\n---\n\n# Broken\n",
        )
        .unwrap();
        fs::write(
            servers_dir.join("missing-host.md"),
            "---\nid: missing-host\nname: No Host\n---\n\n# No Host\n",
        )
        .unwrap();
        fs::write(
            servers_dir.join("bom-ok.md"),
            "\u{feff}---\nid: bom-ok\nname: BOM Server\nenv: 开发\nhost: 10.0.0.2\nport: 22\nusername: root\n---\n\n# OK\n",
        )
        .unwrap();

        let report = list_servers_with_issues(root).unwrap();
        assert_eq!(report.servers.len(), 1);
        assert_eq!(report.servers[0].id, "bom-ok");
        assert_eq!(report.issues.len(), 2);
        assert_eq!(report.issues[0].file_name, "broken-prefix.md");
        assert_eq!(report.issues[0].manifest_path, "@servers/broken-prefix.md");
        assert!(report.issues[0].reason.contains("2·---"));
        assert_eq!(report.issues[1].file_name, "missing-host.md");
        assert!(report.issues[1].reason.contains("host"));
    }

    #[test]
    fn vault_encryption_migration_key_auth_jump_and_clear_known_host() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // 1. Legacy v1 plaintext password book is readable and can be migrated to encrypted v2
        let legacy_json = serde_json::json!({
            "version": 1,
            "updatedAt": "1700000000",
            "entries": [{
                "id": "cred-legacy",
                "title": "Legacy",
                "username": "ops",
                "password": "LegacyPlainPassword#99"
            }]
        });
        fs::write(
            root.join(PASSWORD_BOOK_FILE),
            serde_json::to_string_pretty(&legacy_json).unwrap(),
        )
        .unwrap();

        let status_before = check_gitignore_status(root);
        assert!(!status_before.vault_encrypted);
        assert_eq!(status_before.vault_version, 1);
        assert_eq!(
            list_password_book(root).unwrap()[0].password,
            "LegacyPlainPassword#99"
        );

        let status_after = migrate_password_book_to_vault(root).unwrap();
        assert!(status_after.vault_encrypted);
        assert_eq!(status_after.vault_version, 2);

        // Disk file must NOT contain plaintext password
        let raw_on_disk = fs::read_to_string(root.join(PASSWORD_BOOK_FILE)).unwrap();
        assert!(!raw_on_disk.contains("LegacyPlainPassword#99"));
        assert!(raw_on_disk.contains("aes-256-gcm"));
        assert_eq!(
            list_password_book(root).unwrap()[0].password,
            "LegacyPlainPassword#99"
        );

        // 2. Private key server + jump host + self-jump validation
        let fake_key = root.join("id_ed25519");
        fs::write(&fake_key, "PRIVATE KEY PLACEHOLDER").unwrap();
        let bastion = save_server(
            root,
            ServerUpsertInput {
                original_id: None,
                id: "bastion-01".into(),
                name: "跳板机".into(),
                env: "生产".into(),
                host: "10.0.0.1".into(),
                port: 2222,
                username: "ops".into(),
                auth_type: Some("key".into()),
                credential_id: None,
                private_key_path: Some(fake_key.to_string_lossy().into_owned()),
                jump_host: None,
                host_key_policy: Some("strict".into()),
                default_dir: None,
                tags: vec!["bastion".into()],
                inline_password: None,
                inline_password_note: None,
            },
        )
        .unwrap();
        assert_eq!(bastion.auth_type, "key");
        assert!(bastion.has_credential);
        assert_eq!(bastion.host_key_policy, "strict");

        let self_jump_err = save_server(
            root,
            ServerUpsertInput {
                original_id: None,
                id: "bad-loop".into(),
                name: "Loop".into(),
                env: "开发".into(),
                host: "10.0.0.2".into(),
                port: 22,
                username: "root".into(),
                auth_type: Some("agent".into()),
                credential_id: None,
                private_key_path: None,
                jump_host: Some("bad-loop".into()),
                host_key_policy: None,
                default_dir: None,
                tags: vec![],
                inline_password: None,
                inline_password_note: None,
            },
        );
        assert!(self_jump_err.is_err());

        // 3. clear_known_host removes matching host:port entries cleanly
        fs::write(
            root.join(KNOWN_HOSTS_FILE),
            "[10.0.0.1]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest\n10.9.9.9 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther\n",
        )
        .unwrap();
        assert_eq!(clear_known_host(root, "bastion-01").unwrap(), 1);
        let remaining = fs::read_to_string(root.join(KNOWN_HOSTS_FILE)).unwrap();
        assert!(!remaining.contains("10.0.0.1"));
        assert!(remaining.contains("10.9.9.9"));
    }

    fn demo(id: &str) -> PasswordEntryInput {
        PasswordEntryInput {
            id: Some(id.into()),
            title: "Test".into(),
            username: "user".into(),
            password: "test-value".into(),
            host_hint: None,
            note: None,
        }
    }
    #[test]
    fn invalid_environments_are_never_reset() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join(SERVER_ENVS_FILE);
        fs::write(&file, "{").unwrap();
        assert!(add_server_env(d.path(), "demo").is_err());
        assert!(remove_server_env(d.path(), "demo").is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "{");
    }
    #[test]
    fn authentication_failures_never_overwrite() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        save_password_entry(r, demo("one")).unwrap();
        let p = r.join(PASSWORD_BOOK_FILE);
        let encrypted = fs::read(&p).unwrap();
        let mut bad_tag: serde_json::Value = serde_json::from_slice(&encrypted).unwrap();
        bad_tag["tag"] = serde_json::json!("AAAAAAAAAAAAAAAAAAAAAA==");
        let key = r.join(".vault.key");
        let original_key = fs::read(&key).unwrap();
        for (i, raw) in [
            b"{".to_vec(),
            br#"{"version":1,"entries":[]}"#.to_vec(),
            serde_json::to_vec(&bad_tag).unwrap(),
            encrypted.clone(),
            encrypted.clone(),
            encrypted,
        ]
        .into_iter()
        .enumerate()
        {
            if i == 3 {
                vault::TEST_KEYCHAIN.set(Some(Err("模拟钥匙串拒绝访问".into())));
            }
            if i == 4 {
                vault::TEST_KEYCHAIN.set(None);
                fs::write(&key, "10".repeat(32)).unwrap()
            }
            if i == 5 {
                fs::write(&key, &original_key).unwrap();
                fs::rename(&key, r.join("saved")).unwrap()
            }
            fs::write(&p, &raw).unwrap();
            for result in [
                save_password_entry(r,demo("two")).map(|_|()),
                delete_password_entry(r,"one"),
                migrate_password_book_to_vault(r).map(|_|()),
                save_server(r,serde_json::from_value(serde_json::json!({"id":"abc","name":"abc","host":"localhost","port":22,"username":"user","env":"dev","inlinePassword":"demo"})).unwrap()).map(|_|())
            ]{assert!(result.is_err())}
            assert_eq!(check_gitignore_status(r).vault_key_storage, "error");
            assert_eq!(fs::read(&p).unwrap(), raw);
            assert_eq!(
                library::version(&fs::read(&p).unwrap()),
                library::version(&raw)
            );
        }
        vault::TEST_KEYCHAIN.set(None);
        assert!(!key.exists());
        assert_eq!(fs::read(r.join("saved")).unwrap(), original_key);
    }
    #[test]
    fn nested_book_and_locked_concurrent_writes() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        let old = root.join(hub::OLD);
        fs::create_dir(&old).unwrap();
        fs::write(
            old.join(PASSWORD_BOOK_FILE),
            r#"{"version":1,"updatedAt":"1","entries":[]}"#,
        )
        .unwrap();
        std::thread::scope(|scope| {
            for i in 0..6 {
                let direct = if i % 2 == 0 { root } else { old.as_path() };
                scope.spawn(move || save_password_entry(direct, demo(&format!("c{i}"))).unwrap());
            }
        });
        assert_eq!(list_password_book(root).unwrap().len(), 6);
        assert!(!root.join(PASSWORD_BOOK_FILE).exists());
        fs::write(root.join(".zloft-migrating"), "").unwrap();
        assert!(add_server_env(root, "new").is_err());
        assert!(save_password_entry(root, demo("c7")).is_err());
        assert!(clear_known_host(root, "demo")
            .unwrap_err()
            .contains("禁止写入"));
        assert!(library::create(root, "", "sample", "note", "").is_err());
    }
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn hashed_hosts_match_node() {
        let out=Command::new("node").args(["-e","const salt=Buffer.alloc(20,1);console.log('|1|'+salt.toString('base64')+'|'+require('crypto').createHmac('sha1',salt).update('[localhost]:2222').digest('base64'))"]).output().unwrap();
        let pattern = String::from_utf8(out.stdout).unwrap();
        assert!(hashed_host_matches(pattern.trim(), "[localhost]:2222"));
        assert!(!hashed_host_matches(pattern.trim(), "localhost"));
    }
}

struct SshTerminalPlan {
    args: Vec<String>,
    secret_slots: Vec<crate::ssh_askpass::SecretSlot>,
}

fn push_server_secret_slot(
    slots: &mut Vec<crate::ssh_askpass::SecretSlot>,
    server: &ServerSummary,
    key_path: Option<&str>,
    passwords: &[PasswordEntry],
) {
    let Some(cred_id) = server.credential_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let Some(entry) = passwords.iter().find(|e| e.id == cred_id) else {
        return;
    };
    if entry.password.is_empty() {
        return;
    }
    if server.auth_type == "password" {
        slots.push(crate::ssh_askpass::SecretSlot::password(
            server.username.clone(),
            server.host.clone(),
            entry.password.clone(),
        ));
    } else if server.auth_type == "key" {
        if let Some(kp) = key_path {
            slots.push(crate::ssh_askpass::SecretSlot::passphrase(
                kp.to_owned(),
                entry.password.clone(),
            ));
        }
    }
}

fn build_ssh_terminal_plan(root: &Path, id: &str) -> Result<SshTerminalPlan> {
    let servers = list_servers(root)?;
    let lookup = |name: &str| {
        let s = servers
            .iter()
            .find(|s| s.id == name)
            .ok_or("找不到 SSH 服务器")?;
        // OpenSSH may interpolate jump targets into ProxyCommand.
        if [&s.username, &s.host].iter().any(|v| {
            v.is_empty()
                || v.starts_with('-')
                || !v
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-:".contains(&b))
        }) {
            return Err("SSH 用户名或主机名无效");
        }
        Ok(s)
    };
    let server = lookup(id)?;
    let mut args = Vec::new();
    let mut secret_slots = Vec::new();
    let passwords = list_password_book(root).unwrap_or_default();

    if let Some(jump_id) = &server.jump_host {
        let jump = lookup(jump_id)?;
        if jump.jump_host.is_some() {
            return Err("系统终端仅支持一级跳板".into());
        }
        let host = if jump.host.contains(':') {
            format!("[{}]", jump.host)
        } else {
            jump.host.clone()
        };
        args.push("-J".into());
        args.push(format!("{}@{}:{}", jump.username, host, jump.port));
        let jump_key_path = if jump.auth_type == "key" {
            jump.private_key_path
                .as_deref()
                .map(expand_home_path)
                .and_then(|p| p.to_str().map(str::to_owned))
        } else {
            None
        };
        push_server_secret_slot(&mut secret_slots, jump, jump_key_path.as_deref(), &passwords);
    }

    let mut target_key_str = None;
    if server.auth_type == "key" {
        let key = expand_home_path(server.private_key_path.as_deref().ok_or("缺少私钥路径")?);
        if !key.is_absolute() || !key.is_file() {
            return Err("请选择有效的私钥文件".into());
        }
        let key_str = key
            .to_str()
            .ok_or_else(|| "私钥路径包含无法解析的字符".to_owned())?
            .to_owned();
        args.push("-i".into());
        args.push(key_str.clone());
        target_key_str = Some(key_str);
    }
    push_server_secret_slot(
        &mut secret_slots,
        server,
        target_key_str.as_deref(),
        &passwords,
    );

    // Also consult ZLoft's verified known_hosts when path is whitespace-safe so already-verified hosts don't re-prompt.
    if server.host_key_policy != "off" {
        let kh = root.join(KNOWN_HOSTS_FILE);
        if kh.is_file() {
            let resolved = crate::platform::canonicalize(&kh).unwrap_or(kh);
            if let Some(raw) = resolved.to_str() {
                let portable = if cfg!(windows) {
                    raw.replace('\\', "/")
                } else {
                    raw.to_owned()
                };
                if !portable.chars().any(|c| c.is_whitespace() || c == '"') {
                    args.push("-o".into());
                    args.push(format!("UserKnownHostsFile=~/.ssh/known_hosts {portable}"));
                }
            }
        }
    }

    // Never put passwords on the command line.
    args.push("-p".into());
    args.push(server.port.to_string());
    args.push("-l".into());
    args.push(server.username.clone());
    args.push(server.host.clone());
    Ok(SshTerminalPlan { args, secret_slots })
}

#[cfg(target_os = "macos")]
fn posix_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(target_os = "macos")]
fn format_macos_terminal_script(
    script_path: &Path,
    ssh_args: &[String],
    askpass: Option<&crate::ssh_askpass::AskpassEnv>,
) -> Result<String> {
    let self_path = script_path
        .to_str()
        .ok_or_else(|| "临时脚本路径包含非法字符".to_owned())?;
    let mut cmd_parts = vec!["/usr/bin/ssh".to_owned()];
    for arg in ssh_args {
        if arg.contains('\0') || arg.contains('\n') || arg.contains('\r') {
            return Err("SSH 参数包含非法控制字符".into());
        }
        cmd_parts.push(posix_single_quote(arg));
    }
    let mut lines = vec![
        "#!/bin/sh".to_owned(),
        format!("rm -f -- {}", posix_single_quote(self_path)),
    ];
    if let Some(ap) = askpass {
        let exe = ap
            .executable
            .to_str()
            .ok_or_else(|| "ZLoft 可执行文件路径包含非法字符".to_owned())?;
        lines.push(format!("export SSH_ASKPASS={}", posix_single_quote(exe)));
        lines.push("export SSH_ASKPASS_REQUIRE=force".to_owned());
        lines.push("export DISPLAY=:0".to_owned());
        lines.push(format!(
            "export {}={}",
            crate::ssh_askpass::ENV_ENDPOINT,
            posix_single_quote(&ap.endpoint)
        ));
        lines.push(format!(
            "export {}={}",
            crate::ssh_askpass::ENV_TOKEN,
            posix_single_quote(&ap.token)
        ));
    }
    lines.push("clear 2>/dev/null || true".to_owned());
    lines.push(format!("exec {}", cmd_parts.join(" ")));
    Ok(lines.join("\n") + "\n")
}

#[cfg(windows)]
pub fn open_terminal(root: &Path, id: &str) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let plan = build_ssh_terminal_plan(root, id)?;
    let askpass = crate::ssh_askpass::start_session(plan.secret_slots)?;
    // CREATE_NEW_CONSOLE. Never put passwords on the command line or on disk.
    let mut cmd = Command::new(crate::platform::system_tool("OpenSSH/ssh.exe")?);
    cmd.args(&plan.args).creation_flags(0x10);
    if let Some(ap) = &askpass {
        cmd.env("SSH_ASKPASS", &ap.executable)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", ":0")
            .env(crate::ssh_askpass::ENV_ENDPOINT, &ap.endpoint)
            .env(crate::ssh_askpass::ENV_TOKEN, &ap.token);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 Windows OpenSSH 客户端，请检查安装。{e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(target_os = "macos")]
#[derive(Debug, PartialEq, Eq)]
enum MacosTerminalLauncher {
    BundleId(&'static str),
    AppName(String),
}

#[cfg(target_os = "macos")]
fn resolve_macos_terminal_launcher(
    env_override: Option<&str>,
    home: Option<&Path>,
    system_iterm_exists: bool,
) -> MacosTerminalLauncher {
    if let Some(custom) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return MacosTerminalLauncher::AppName(custom.to_owned());
    }
    let user_iterm_exists = home
        .map(|h| h.join("Applications").join("iTerm.app").is_dir())
        .unwrap_or(false);
    if system_iterm_exists || user_iterm_exists {
        MacosTerminalLauncher::BundleId("com.googlecode.iterm2")
    } else {
        MacosTerminalLauncher::AppName("Terminal".to_owned())
    }
}

#[cfg(target_os = "macos")]
pub fn open_terminal(root: &Path, id: &str) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let plan = build_ssh_terminal_plan(root, id)?;
    let askpass = crate::ssh_askpass::start_session(plan.secret_slots)?;
    let script_path = std::env::temp_dir().join(format!(
        "zloft-ssh-{}.command",
        uuid::Uuid::new_v4().simple()
    ));
    let content = format_macos_terminal_script(&script_path, &plan.args, askpass.as_ref())?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&script_path)
        .map_err(|e| format!("无法创建临时终端启动脚本：{e}"))?;
    if let Err(e) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&script_path);
        return Err(format!("无法写入临时终端启动脚本：{e}"));
    }
    drop(file);

    let env_override = hub::setting("TERMINAL_APP");
    let home = hub::home().ok();
    let launcher = resolve_macos_terminal_launcher(
        env_override.as_deref(),
        home.as_deref(),
        Path::new("/Applications/iTerm.app").is_dir(),
    );

    let mut open_cmd = Command::new("/usr/bin/open");
    let label = match &launcher {
        MacosTerminalLauncher::BundleId(bid) => {
            open_cmd.arg("-b").arg(bid);
            "iTerm2"
        }
        MacosTerminalLauncher::AppName(name) => {
            open_cmd.arg("-a").arg(name);
            name.as_str()
        }
    };
    let status = open_cmd
        .arg(&script_path)
        .status()
        .map_err(|e| {
            let _ = fs::remove_file(&script_path);
            format!("无法启动 macOS 终端（{label}）：{e}")
        })?;
    if !status.success() {
        let _ = fs::remove_file(&script_path);
        return Err(format!("macOS 终端（{label}）启动失败，请确认应用可正常打开。"));
    }
    Ok(())
}

#[test]
fn windows_private_key_yaml_roundtrip() {
    let path = r"C:\new folder\note\.ssh\id_ed25519";
    assert_eq!(unquote_yaml(&yaml_scalar(path)), path);
}

#[test]
fn extract_services_summary_strips_markdown_dedupes_and_skips_urls() {
    let body = r#"
## 运行服务
| 服务名 | 路径 | 端口 | 项目 |
|---|---|---|---|
| api-gateway | /srv/api | 8080 | api |
| auth-svc | /srv/auth | dev2 | dev2 |
| order-svc | /srv/order | **dev** | **dev** |
| local-ops | — | — | — |
| web-console | repo | https://git.example.com/frontend/web-console.git | stable |
"#;
    let items = extract_services_summary(body);
    assert_eq!(
        items,
        vec![
            "api-gateway · api (8080)",
            "auth-svc · dev2",
            "order-svc · dev",
            "local-ops",
            "web-console · stable",
        ]
    );
}

#[cfg(target_os = "macos")]
#[test]
fn macos_terminal_script_quotes_safely_and_cleans_up() {
    let ap = crate::ssh_askpass::AskpassEnv {
        executable: PathBuf::from("/Applications/ZLoft.app/Contents/MacOS/zloft"),
        endpoint: "/tmp/zloft-ap-1/askpass.sock".into(),
        token: "deadbeef".into(),
    };
    let script = format_macos_terminal_script(
        Path::new("/tmp/zloft-ssh-demo.command"),
        &[
            "-i".into(),
            "/Users/o'neil/my keys/id_ed25519".into(),
            "-p".into(),
            "2222".into(),
            "-l".into(),
            "ubuntu".into(),
            "10.0.0.1".into(),
        ],
        Some(&ap),
    )
    .unwrap();
    assert!(script.starts_with("#!/bin/sh\nrm -f -- '/tmp/zloft-ssh-demo.command'\n"));
    assert!(script.contains("export SSH_ASKPASS='/Applications/ZLoft.app/Contents/MacOS/zloft'\n"));
    assert!(script.contains("export SSH_ASKPASS_REQUIRE=force\n"));
    assert!(script.contains("export ZLOFT_ASKPASS_ENDPOINT='/tmp/zloft-ap-1/askpass.sock'\n"));
    assert!(script.contains("export ZLOFT_ASKPASS_TOKEN='deadbeef'\n"));
    assert!(script.contains("clear 2>/dev/null || true\nexec /usr/bin/ssh "));
    assert!(script.contains(r"'/Users/o'\''neil/my keys/id_ed25519'"));
    assert!(script.contains("'-p' '2222' '-l' 'ubuntu' '10.0.0.1'"));
}

#[cfg(target_os = "macos")]
#[test]
fn macos_terminal_launcher_prefers_iterm_with_env_override_and_terminal_fallback() {
    assert_eq!(
        resolve_macos_terminal_launcher(Some("Warp"), None, true),
        MacosTerminalLauncher::AppName("Warp".into())
    );
    assert_eq!(
        resolve_macos_terminal_launcher(None, None, true),
        MacosTerminalLauncher::BundleId("com.googlecode.iterm2")
    );
    assert_eq!(
        resolve_macos_terminal_launcher(None, None, false),
        MacosTerminalLauncher::AppName("Terminal".into())
    );
}
