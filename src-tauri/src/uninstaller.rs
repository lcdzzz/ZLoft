use crate::{
    agent_setup::{
        check_no_symlink_components, codex_home_dir, detect_bom_and_text, detect_line_ending,
        env_var_ci, is_official_legacy_agy_py_bytes, is_owned_antigravity_hook_entry,
        is_owned_codex_hook_handler, read_bounded_file, value_references_legacy_agy_py,
        StrictJsonGuard, HOOK_KEY, SERVER_KEY,
    },
    hub,
    library::Result,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;
use toml_edit::DocumentMut;

const BUNDLE_ID: &str = "com.zloft.desktop";
const KEYCHAIN_SERVICE: &str = "com.zloft.vault";
const MAX_CONFIG_BYTES: u64 = 5 * 1024 * 1024;
const MAX_LEGACY_PY_BYTES: u64 = 512 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallOptions {
    #[serde(default = "default_true")]
    pub remove_ai_integrations: bool,
    #[serde(default = "default_true")]
    pub remove_app_data: bool,
    #[serde(default)]
    pub purge_server_hub: bool,
    #[serde(default)]
    pub remove_backups: bool,
    #[serde(default)]
    pub remove_app_bundle: bool,
    #[serde(default)]
    pub from_nsis: bool,
}

fn default_true() -> bool {
    true
}

impl Default for UninstallOptions {
    fn default() -> Self {
        Self {
            remove_ai_integrations: true,
            remove_app_data: true,
            purge_server_hub: false,
            remove_backups: false,
            remove_app_bundle: false,
            from_nsis: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallItem {
    pub id: String,
    pub category: String,
    pub label: String,
    pub path: String,
    pub action: String,
    pub detail: String,
    pub will_remove: bool,
    pub contains_user_data: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallPlan {
    pub platform: String,
    pub app_version: String,
    pub install_location: Option<String>,
    pub nsis_uninstaller_path: Option<String>,
    pub server_hub_path: String,
    pub server_hub_exists: bool,
    pub server_hub_has_user_data: bool,
    pub server_count: usize,
    pub has_password_book: bool,
    pub preserved_knowledge_bases: Vec<String>,
    pub items: Vec<UninstallItem>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallStepResult {
    pub id: String,
    pub category: String,
    pub label: String,
    pub path: String,
    pub status: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallReport {
    pub ok: bool,
    pub dry_run: bool,
    pub launched_external_uninstaller: bool,
    pub scheduled_app_removal: bool,
    pub removed: Vec<UninstallStepResult>,
    pub preserved: Vec<UninstallStepResult>,
    pub errors: Vec<UninstallStepResult>,
    pub preserved_knowledge_bases: Vec<String>,
    pub restart_clients: Vec<String>,
    pub next_steps: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct UninstallEnv {
    pub home: PathBuf,
    pub codex_anchor: PathBuf,
    pub codex_root: PathBuf,
    pub gemini_anchor: PathBuf,
    pub gemini_config: PathBuf,
    pub guard_log_dir: Option<PathBuf>,
    pub server_hub: PathBuf,
    pub app_data_dirs: Vec<PathBuf>,
    pub app_pref_files: Vec<PathBuf>,
    pub app_config_dir: Option<PathBuf>,
    pub app_bundle_path: Option<PathBuf>,
    pub nsis_uninstaller_path: Option<PathBuf>,
    pub allow_keychain: bool,
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn gemini_config_dir(home: &Path) -> (PathBuf, PathBuf) {
    if let Some(raw) = env_var_ci("GEMINI_CONFIG_DIR") {
        let p = PathBuf::from(&raw);
        if p.is_absolute() {
            return (p.clone(), p);
        }
    }
    (home.to_path_buf(), home.join(".gemini").join("config"))
}

fn custom_guard_log_dir(home: &Path) -> Option<PathBuf> {
    let raw = env_var_ci("ZLOFT_GUARD_LOG_DIR")?;
    let p = hub::expand(home, &raw).ok()?;
    p.is_absolute().then_some(p)
}

fn resolve_zloft_server_hub(home: &Path) -> PathBuf {
    if let Some(raw) = env_var_ci("ZLOFT_SERVER_HUB") {
        if let Ok(p) = hub::expand(home, &raw) {
            if p.is_absolute() && p != home && p.parent().is_some() {
                return p;
            }
        }
    }
    home.join(hub::NEW)
}

fn detect_current_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let resolved = crate::platform::canonicalize(&exe).unwrap_or(exe);
    #[cfg(target_os = "macos")]
    {
        let macos_dir = resolved.parent()?;
        if macos_dir.file_name()?.to_str()? != "MacOS" {
            return None;
        }
        let contents_dir = macos_dir.parent()?;
        if contents_dir.file_name()?.to_str()? != "Contents" {
            return None;
        }
        let bundle = contents_dir.parent()?;
        if is_verified_macos_zloft_bundle(bundle) {
            return Some(bundle.to_path_buf());
        }
        None
    }
    #[cfg(windows)]
    {
        let dir = resolved.parent()?;
        if dir.join("zloft.exe").is_file() || dir.join("uninstall.exe").is_file() {
            return Some(dir.to_path_buf());
        }
        None
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        resolved.parent().map(Path::to_path_buf)
    }
}

fn detect_nsis_uninstaller(install_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(dir) = install_dir {
            let candidate = dir.join("uninstall.exe");
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if !hub::is_link(&meta) && meta.is_file() {
                    return Some(candidate);
                }
            }
        }
        if let Some(local) = env_var_ci("LOCALAPPDATA") {
            let candidate = PathBuf::from(local).join("ZLoft").join("uninstall.exe");
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if !hub::is_link(&meta) && meta.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        let _ = install_dir;
        None
    }
}

pub fn is_verified_macos_zloft_bundle(bundle: &Path) -> bool {
    if bundle.extension().and_then(|e| e.to_str()) != Some("app") {
        return false;
    }
    if bundle.parent().is_none() {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(bundle) else {
        return false;
    };
    if hub::is_link(&meta) || !meta.is_dir() {
        return false;
    }
    let plist = bundle.join("Contents").join("Info.plist");
    let Ok(plist_meta) = fs::symlink_metadata(&plist) else {
        return false;
    };
    if hub::is_link(&plist_meta) || !plist_meta.is_file() {
        return false;
    }
    fs::read(&plist)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).contains(BUNDLE_ID))
        .unwrap_or(false)
}

fn allow_host_system_state(home: &Path) -> bool {
    if env_var_ci("ZLOFT_UNINSTALL_SKIP_SYSTEM_STATE").is_some() {
        return false;
    }
    let norm = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let norm_s = norm.to_string_lossy().replace('\\', "/");
    if norm_s.contains("/.tooling/") {
        return false;
    }
    for base in [
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/var/folders"),
        PathBuf::from("/private/var/folders"),
    ] {
        let resolved_base = fs::canonicalize(&base).unwrap_or(base);
        if norm == resolved_base || norm.starts_with(&resolved_base) {
            return false;
        }
    }
    true
}

pub fn default_env(app_config_override: Option<PathBuf>) -> Result<UninstallEnv> {
    let home = hub::home()?;
    let (codex_anchor, codex_root) = codex_home_dir(&home);
    let (gemini_anchor, gemini_config) = gemini_config_dir(&home);
    let guard_log_dir = custom_guard_log_dir(&home);
    let server_hub = resolve_zloft_server_hub(&home);

    let mut app_data_dirs = Vec::new();
    let mut app_pref_files = Vec::new();
    let mut app_config_dir = app_config_override;

    #[cfg(target_os = "macos")]
    {
        let lib = home.join("Library");
        let app_support = lib.join("Application Support").join(BUNDLE_ID);
        if app_config_dir.is_none() {
            app_config_dir = Some(app_support.clone());
        }
        app_data_dirs.push(app_support);
        app_data_dirs.push(lib.join("Caches").join(BUNDLE_ID));
        app_data_dirs.push(lib.join("WebKit").join(BUNDLE_ID));
        app_data_dirs.push(
            lib.join("Saved Application State")
                .join(format!("{BUNDLE_ID}.savedState")),
        );
        app_pref_files.push(lib.join("Preferences").join(format!("{BUNDLE_ID}.plist")));
    }

    #[cfg(windows)]
    {
        if let Some(roaming) = env_var_ci("APPDATA") {
            let p = PathBuf::from(roaming).join(BUNDLE_ID);
            if app_config_dir.is_none() {
                app_config_dir = Some(p.clone());
            }
            app_data_dirs.push(p);
        }
        if let Some(local) = env_var_ci("LOCALAPPDATA") {
            app_data_dirs.push(PathBuf::from(local).join(BUNDLE_ID));
        }
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let cfg = env_var_ci("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join(BUNDLE_ID);
        if app_config_dir.is_none() {
            app_config_dir = Some(cfg.clone());
        }
        let data = env_var_ci("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join(BUNDLE_ID);
        let cache = env_var_ci("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".cache"))
            .join(BUNDLE_ID);
        app_data_dirs.push(cfg);
        app_data_dirs.push(data);
        app_data_dirs.push(cache);
    }

    if let Some(ref cfg) = app_config_dir {
        if !app_data_dirs.iter().any(|d| d == cfg) {
            app_data_dirs.insert(0, cfg.clone());
        }
    }

    let app_bundle_path = detect_current_app_bundle();
    let nsis_uninstaller_path = detect_nsis_uninstaller(app_bundle_path.as_deref());
    let allow_keychain = cfg!(target_os = "macos") && allow_host_system_state(&home);

    Ok(UninstallEnv {
        home,
        codex_anchor,
        codex_root,
        gemini_anchor,
        gemini_config,
        guard_log_dir,
        server_hub,
        app_data_dirs,
        app_pref_files,
        app_config_dir,
        app_bundle_path,
        nsis_uninstaller_path,
        allow_keychain,
    })
}

fn collect_preserved_knowledge_bases(app_config_dir: Option<&Path>) -> Vec<String> {
    let Some(dir) = app_config_dir else {
        return Vec::new();
    };
    let mut paths = BTreeSet::new();
    if let Ok(raw) = fs::read_to_string(dir.join("library-path")) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            paths.insert(trimmed.to_owned());
        }
    }
    if let Ok(bytes) = fs::read(dir.join("library-recent.json")) {
        if let Ok(list) = serde_json::from_slice::<Vec<String>>(&bytes) {
            for p in list {
                let trimmed = p.trim();
                if !trimmed.is_empty() {
                    paths.insert(trimmed.to_owned());
                }
            }
        }
    }
    if let Ok(bytes) = fs::read(dir.join("knowledge-bases.json")) {
        if let Ok(list) = serde_json::from_slice::<Vec<serde_json::Value>>(&bytes) {
            for item in list {
                if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                    let trimmed = p.trim();
                    if !trimmed.is_empty() {
                        paths.insert(trimmed.to_owned());
                    }
                }
            }
        }
    }
    paths.into_iter().collect()
}

struct ServerHubSummary {
    exists: bool,
    is_symlink: bool,
    server_count: usize,
    has_password_book: bool,
    has_user_data: bool,
}

fn inspect_server_hub(hub_dir: &Path) -> ServerHubSummary {
    let Ok(meta) = fs::symlink_metadata(hub_dir) else {
        return ServerHubSummary {
            exists: false,
            is_symlink: false,
            server_count: 0,
            has_password_book: false,
            has_user_data: false,
        };
    };
    if hub::is_link(&meta) {
        return ServerHubSummary {
            exists: true,
            is_symlink: true,
            server_count: 0,
            has_password_book: false,
            has_user_data: true,
        };
    }
    if !meta.is_dir() {
        return ServerHubSummary {
            exists: true,
            is_symlink: false,
            server_count: 0,
            has_password_book: false,
            has_user_data: true,
        };
    }
    let mut server_count = 0usize;
    let mut has_user_data = false;
    let servers_dir = hub_dir.join("servers");
    if let Ok(entries) = fs::read_dir(&servers_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s == ".DS_Store" || s == "Thumbs.db" {
                continue;
            }
            if !s.starts_with('.') && s.ends_with(".md") {
                server_count += 1;
            }
            has_user_data = true;
        }
    }
    let has_password_book = hub_dir.join("password-book.local.json").exists();
    if has_password_book {
        has_user_data = true;
    }
    if let Ok(entries) = fs::read_dir(hub_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if matches!(s.as_ref(), ".DS_Store" | "Thumbs.db" | "servers") {
                continue;
            }
            if matches!(s.as_ref(), "known_hosts" | "server-envs.json") {
                if entry.metadata().map(|m| m.len() > 0).unwrap_or(true) {
                    has_user_data = true;
                }
                continue;
            }
            has_user_data = true;
        }
    }
    ServerHubSummary {
        exists: true,
        is_symlink: false,
        server_count,
        has_password_book,
        has_user_data,
    }
}

fn is_zloft_backup_filename(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".bak") else {
        return false;
    };
    let Some((_, tail)) = stem.rsplit_once(".zloft.") else {
        return false;
    };
    let Some((ts, hex)) = tail.split_once('-') else {
        return false;
    };
    !ts.is_empty()
        && ts.bytes().all(|b| b.is_ascii_digit())
        && hex.len() == 8
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

fn find_zloft_backups(dirs: &[(&Path, PathBuf)]) -> Vec<(PathBuf, PathBuf)> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for (anchor, dir) in dirs {
        if !dir.is_dir() {
            continue;
        }
        if check_no_symlink_components(anchor, dir, true).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.filter_map(|e| e.ok()).take(500) {
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if !is_zloft_backup_filename(&name_s) {
                continue;
            }
            let p = entry.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if hub::is_link(&meta) || !meta.is_file() {
                continue;
            }
            if seen.insert(p.clone()) {
                out.push(((*anchor).to_path_buf(), p));
            }
        }
    }
    out
}

#[derive(Debug, PartialEq, Eq)]
enum EditPlan {
    NoChange,
    Update(Vec<u8>),
    DeleteFile,
}

fn plan_remove_codex_mcp(bytes: &[u8]) -> Result<EditPlan> {
    let (has_bom, text) = detect_bom_and_text(bytes)?;
    let mut doc: DocumentMut = text
        .parse()
        .map_err(|e| format!("config.toml 解析失败，未修改原文件：{e}"))?;
    let mut removed = false;
    let mut remove_parent_table = false;
    if let Some(mcp_item) = doc.get_mut("mcp_servers") {
        if let Some(tbl) = mcp_item.as_table_like_mut() {
            if tbl.remove(SERVER_KEY).is_some() {
                removed = true;
                if tbl.is_empty() {
                    remove_parent_table = true;
                }
            }
        }
    }
    if !removed {
        return Ok(EditPlan::NoChange);
    }
    if remove_parent_table {
        doc.remove("mcp_servers");
    }
    let rendered = doc.to_string();
    if rendered.trim().is_empty() {
        return Ok(EditPlan::DeleteFile);
    }
    let eol = detect_line_ending(text);
    let mut cleaned = rendered.replace("\r\n", "\n");
    while cleaned.ends_with("\n\n\n") {
        cleaned.pop();
    }
    if !cleaned.ends_with('\n') {
        cleaned.push('\n');
    }
    if eol == "\r\n" {
        cleaned = cleaned.replace('\n', "\r\n");
    }
    let _: DocumentMut = cleaned
        .parse()
        .map_err(|e| format!("移除后 TOML 复解析失败，已中止写入：{e}"))?;
    let mut out = String::with_capacity(cleaned.len() + 4);
    if has_bom {
        out.push('\u{FEFF}');
    }
    out.push_str(&cleaned);
    Ok(EditPlan::Update(out.into_bytes()))
}

fn plan_remove_json_mcp(bytes: &[u8]) -> Result<EditPlan> {
    let (has_bom, text) = detect_bom_and_text(bytes)?;
    if text.trim().is_empty() {
        return Ok(EditPlan::NoChange);
    }
    serde_json::from_str::<StrictJsonGuard>(text)
        .map_err(|e| format!("JSON 配置文件格式异常或含重复键，未修改原文件：{e}"))?;
    let mut parsed: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("JSON 解析失败，未修改原文件：{e}"))?;
    let Some(root) = parsed.as_object_mut() else {
        return Ok(EditPlan::NoChange);
    };
    let Some(ms) = root.get_mut("mcpServers").and_then(|v| v.as_object_mut()) else {
        return Ok(EditPlan::NoChange);
    };
    if ms.remove(SERVER_KEY).is_none() {
        return Ok(EditPlan::NoChange);
    }
    let eol = detect_line_ending(text);
    let mut rendered = serde_json::to_string_pretty(&parsed)
        .map_err(|e| format!("JSON 序列化失败：{e}"))?
        + "\n";
    if eol == "\r\n" {
        rendered = rendered.replace('\n', "\r\n");
    }
    serde_json::from_str::<StrictJsonGuard>(&rendered)
        .map_err(|e| format!("修改后 JSON 复核失败：{e}"))?;
    let mut out = String::with_capacity(rendered.len() + 4);
    if has_bom {
        out.push('\u{FEFF}');
    }
    out.push_str(&rendered);
    Ok(EditPlan::Update(out.into_bytes()))
}

fn plan_remove_codex_hooks(bytes: &[u8]) -> Result<EditPlan> {
    let (has_bom, text) = detect_bom_and_text(bytes)?;
    if text.trim().is_empty() {
        return Ok(EditPlan::NoChange);
    }
    serde_json::from_str::<StrictJsonGuard>(text)
        .map_err(|e| format!("Codex hooks.json 格式异常或含重复键，未修改原文件：{e}"))?;
    let mut parsed: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| format!("Codex hooks.json 解析失败，未修改原文件：{e}"))?;
    let Some(root) = parsed.as_object_mut() else {
        return Ok(EditPlan::NoChange);
    };
    let mut changed = false;
    let mut remove_hooks_key = false;
    if let Some(hooks_obj) = root.get_mut("hooks").and_then(|v| v.as_object_mut()) {
        for event in ["SessionStart", "PreToolUse"] {
            let mut drop_event = false;
            if let Some(groups) = hooks_obj.get_mut(event).and_then(|v| v.as_array_mut()) {
                let mut next_groups = Vec::with_capacity(groups.len());
                for mut group in groups.drain(..) {
                    if let Some(h_arr) = group.get_mut("hooks").and_then(|v| v.as_array_mut()) {
                        let before = h_arr.len();
                        h_arr.retain(|h| !is_owned_codex_hook_handler(h));
                        if h_arr.len() != before {
                            changed = true;
                        }
                        if !h_arr.is_empty() {
                            next_groups.push(group);
                        }
                    } else {
                        next_groups.push(group);
                    }
                }
                *groups = next_groups;
                if groups.is_empty() {
                    drop_event = true;
                }
            }
            if drop_event {
                hooks_obj.remove(event);
            }
        }
        if hooks_obj.is_empty() {
            remove_hooks_key = true;
        }
    }
    if !changed {
        return Ok(EditPlan::NoChange);
    }
    if remove_hooks_key {
        root.remove("hooks");
    }
    if root.is_empty() {
        return Ok(EditPlan::DeleteFile);
    }
    let eol = detect_line_ending(text);
    let mut rendered = serde_json::to_string_pretty(&parsed)
        .map_err(|e| format!("JSON 序列化失败：{e}"))?
        + "\n";
    if eol == "\r\n" {
        rendered = rendered.replace('\n', "\r\n");
    }
    serde_json::from_str::<StrictJsonGuard>(&rendered)
        .map_err(|e| format!("修改后 hooks.json 复核失败：{e}"))?;
    let mut out = String::with_capacity(rendered.len() + 4);
    if has_bom {
        out.push('\u{FEFF}');
    }
    out.push_str(&rendered);
    Ok(EditPlan::Update(out.into_bytes()))
}

enum AgyHookRemovalPlan {
    NoChange {
        remaining_references_legacy_py: bool,
    },
    SkipWithWarning {
        reason: String,
        remaining_references_legacy_py: bool,
    },
    Update {
        bytes: Vec<u8>,
        remaining_references_legacy_py: bool,
    },
    DeleteFile,
}

fn plan_remove_antigravity_hooks(bytes: &[u8]) -> Result<AgyHookRemovalPlan> {
    let (has_bom, text) = detect_bom_and_text(bytes)?;
    if text.trim().is_empty() {
        return Ok(AgyHookRemovalPlan::NoChange {
            remaining_references_legacy_py: true,
        });
    }
    serde_json::from_str::<StrictJsonGuard>(text)
        .map_err(|e| format!("Antigravity hooks.json 格式异常或含重复键，未修改原文件：{e}"))?;
    let mut parsed: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| format!("Antigravity hooks.json 解析失败，未修改原文件：{e}"))?;
    let Some(root) = parsed.as_object_mut() else {
        return Ok(AgyHookRemovalPlan::NoChange {
            remaining_references_legacy_py: true,
        });
    };
    let Some(existing_entry) = root.get(HOOK_KEY) else {
        return Ok(AgyHookRemovalPlan::NoChange {
            remaining_references_legacy_py: value_references_legacy_agy_py(&parsed),
        });
    };
    if !is_owned_antigravity_hook_entry(existing_entry) {
        return Ok(AgyHookRemovalPlan::SkipWithWarning {
            reason: "检测到 hooks.json 中的 zloft-ssh-guard 包含无法确认归属的自定义 handler 或结构，已保留原配置未删。".into(),
            remaining_references_legacy_py: value_references_legacy_agy_py(&parsed),
        });
    }
    root.remove(HOOK_KEY);
    if root.is_empty() {
        return Ok(AgyHookRemovalPlan::DeleteFile);
    }
    let remaining_references_legacy_py = value_references_legacy_agy_py(&parsed);
    let eol = detect_line_ending(text);
    let mut rendered = serde_json::to_string_pretty(&parsed)
        .map_err(|e| format!("JSON 序列化失败：{e}"))?
        + "\n";
    if eol == "\r\n" {
        rendered = rendered.replace('\n', "\r\n");
    }
    serde_json::from_str::<StrictJsonGuard>(&rendered)
        .map_err(|e| format!("修改后 hooks.json 复核失败：{e}"))?;
    let mut out = String::with_capacity(rendered.len() + 4);
    if has_bom {
        out.push('\u{FEFF}');
    }
    out.push_str(&rendered);
    Ok(AgyHookRemovalPlan::Update {
        bytes: out.into_bytes(),
        remaining_references_legacy_py,
    })
}

enum LegacyPyScriptAction {
    Absent,
    DeleteOfficial,
    PreserveWithWarning(String),
}

fn inspect_legacy_agy_py_script(
    anchor: &Path,
    script_path: &Path,
    hooks_references_legacy_py: bool,
) -> LegacyPyScriptAction {
    let meta = match fs::symlink_metadata(script_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return LegacyPyScriptAction::Absent,
        Err(err) => {
            return LegacyPyScriptAction::PreserveWithWarning(format!(
                "无法确认旧版安检脚本状态（{err}），已保留未删。"
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return LegacyPyScriptAction::PreserveWithWarning(
            "zloft_ssh_guard.py 是符号链接或非普通文件，已保留未删。".into(),
        );
    }
    if hooks_references_legacy_py {
        return LegacyPyScriptAction::PreserveWithWarning(
            "hooks.json 中仍有保留的自定义 Hook 引用（或无法确认已移除引用）zloft_ssh_guard.py，已连带保留该脚本不删除。".into(),
        );
    }
    match read_bounded_file(anchor, script_path, MAX_LEGACY_PY_BYTES) {
        Ok(Some(bytes)) => {
            if is_official_legacy_agy_py_bytes(&bytes) {
                LegacyPyScriptAction::DeleteOfficial
            } else {
                LegacyPyScriptAction::PreserveWithWarning(
                    "zloft_ssh_guard.py 内容与官方已发布版本不一致（疑似用户修改过），已保留未删。".into(),
                )
            }
        }
        Ok(None) => LegacyPyScriptAction::Absent,
        Err(err) => LegacyPyScriptAction::PreserveWithWarning(format!(
            "读取旧版安检脚本校验归属失败（{err}），已保留未删。"
        )),
    }
}

fn atomic_replace_without_backup(anchor: &Path, target: &Path, new_bytes: &[u8]) -> Result<()> {
    check_no_symlink_components(anchor, target, false)?;
    let parent = target.parent().ok_or("无法确定配置文件所在目录。")?;
    let mut temp =
        NamedTempFile::new_in(parent).map_err(|e| format!("创建临时文件失败：{e}"))?;
    temp.write_all(new_bytes)
        .map_err(|e| format!("写入临时文件失败：{e}"))?;
    if let Ok(meta) = fs::metadata(target) {
        let _ = temp.as_file().set_permissions(meta.permissions());
    }
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("刷盘失败：{e}"))?;
    temp.persist(target)
        .map_err(|e| format!("替换配置文件失败：{}", e.error))?;
    let readback = fs::read(target).map_err(|e| format!("写入后回读校验失败：{e}"))?;
    if readback != new_bytes {
        return Err("写入后回读字节校验不一致。".into());
    }
    Ok(())
}

fn delete_regular_file(anchor: &Path, target: &Path) -> Result<bool> {
    check_no_symlink_components(anchor, target, false)?;
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if hub::is_link(&meta) {
                return Err(format!("拒绝删除符号链接：{}", target.display()));
            }
            if !meta.is_file() {
                return Err(format!("目标不是普通文件：{}", target.display()));
            }
            #[cfg(windows)]
            {
                let mut perms = meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(target, perms);
                }
            }
            fs::remove_file(target)
                .map_err(|e| format!("删除文件 {} 失败：{e}", target.display()))?;
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("无法访问文件 {}：{e}", target.display())),
    }
}

#[cfg(windows)]
fn clear_readonly_recursive(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if hub::is_link(&meta) {
        return;
    }
    if meta.is_file() {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
        return;
    }
    if meta.is_dir() {
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.filter_map(|e| e.ok()) {
                clear_readonly_recursive(&entry.path());
            }
        }
    }
}

fn delete_dir_safely(anchor: Option<&Path>, dir: &Path) -> Result<bool> {
    if dir.parent().is_none() {
        return Err(format!("拒绝删除根目录：{}", dir.display()));
    }
    if let Some(a) = anchor {
        if dir == a {
            return Err(format!("拒绝删除宿主根目录：{}", dir.display()));
        }
        check_no_symlink_components(a, dir, true)?;
    }
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if hub::is_link(&meta) {
                return Err(format!("拒绝删除符号链接目录：{}", dir.display()));
            }
            if !meta.is_dir() {
                return Err(format!("目标不是目录：{}", dir.display()));
            }
            #[cfg(windows)]
            clear_readonly_recursive(dir);
            fs::remove_dir_all(dir)
                .map_err(|e| format!("删除目录 {} 失败：{e}", dir.display()))?;
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("无法访问目录 {}：{e}", dir.display())),
    }
}

fn remove_skill_dir_safely(anchor: &Path, skill_dir: &Path) -> Result<String> {
    check_no_symlink_components(anchor, skill_dir, true)?;
    let skill_md = skill_dir.join("SKILL.md");
    let removed_md = delete_regular_file(anchor, &skill_md)?;
    if !skill_dir.is_dir() {
        return Ok("技能目录不存在".into());
    }
    let mut only_ignorable = true;
    if let Ok(entries) = fs::read_dir(skill_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s == ".DS_Store" || s == "Thumbs.db" {
                let _ = fs::remove_file(entry.path());
            } else {
                only_ignorable = false;
            }
        }
    }
    if only_ignorable {
        fs::remove_dir(skill_dir)
            .map_err(|e| format!("删除空技能目录 {} 失败：{e}", skill_dir.display()))?;
        Ok("已移除 zloft-ssh 技能目录".into())
    } else if removed_md {
        Ok("已移除 SKILL.md（目录内含其他自定义文件，已保留）".into())
    } else {
        Ok("未发现可删除的 SKILL.md".into())
    }
}

#[cfg(target_os = "macos")]
fn run_security_cmd(args: &[&str]) -> Result<std::process::Output> {
    let mut process = Command::new("/usr/bin/security")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "无法调用 macOS 钥匙串命令".to_owned())?;
    let start = Instant::now();
    while process
        .try_wait()
        .map_err(|_| "macOS 钥匙串进程异常".to_owned())?
        .is_none()
    {
        if start.elapsed() >= Duration::from_secs(5) {
            let _ = process.kill();
            let _ = process.wait();
            return Err("macOS 钥匙串访问超时".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    process
        .wait_with_output()
        .map_err(|_| "macOS 钥匙串返回异常".to_owned())
}

#[cfg(target_os = "macos")]
fn keychain_has_zloft_entry() -> bool {
    let Ok(out) = run_security_cmd(&["find-generic-password", "-s", KEYCHAIN_SERVICE]) else {
        return false;
    };
    out.status.success()
}

#[cfg(not(target_os = "macos"))]
fn keychain_has_zloft_entry() -> bool {
    false
}

#[cfg(target_os = "macos")]
fn delete_zloft_keychain_entries() -> Result<usize> {
    let mut deleted = 0usize;
    for _ in 0..20 {
        let out = run_security_cmd(&["delete-generic-password", "-s", KEYCHAIN_SERVICE])?;
        if out.status.code() == Some(44) {
            break;
        }
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            return Err(format!("删除 macOS 钥匙串条目失败：{err}"));
        }
        deleted += 1;
    }
    Ok(deleted)
}

#[cfg(not(target_os = "macos"))]
fn delete_zloft_keychain_entries() -> Result<usize> {
    Ok(0)
}

#[cfg(target_os = "macos")]
fn clear_macos_defaults() {
    let _ = Command::new("/usr/bin/defaults")
        .args(["delete", BUNDLE_ID])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn inspect_with_env(env: &UninstallEnv, options: &UninstallOptions) -> UninstallPlan {
    let mut items = Vec::new();
    let mut warnings = Vec::new();

    // 1. Codex MCP & Hooks & Skill & Logs
    let codex_toml = env.codex_root.join("config.toml");
    if let Ok(Some(bytes)) = read_bounded_file(&env.codex_anchor, &codex_toml, MAX_CONFIG_BYTES) {
        match plan_remove_codex_mcp(&bytes) {
            Ok(EditPlan::NoChange) => {}
            Ok(_) => items.push(UninstallItem {
                id: "codex-mcp".into(),
                category: "ai_mcp".into(),
                label: "Codex MCP 配置（zloft-ssh）".into(),
                path: codex_toml.to_string_lossy().into_owned(),
                action: "remove_entry".into(),
                detail: "仅移除 [mcp_servers.zloft-ssh]，完整保留其他 MCP 与注释。".into(),
                will_remove: options.remove_ai_integrations,
                contains_user_data: false,
            }),
            Err(e) => warnings.push(format!("Codex config.toml：{e}")),
        }
    }

    let codex_hooks = env.codex_root.join("hooks.json");
    if let Ok(Some(bytes)) = read_bounded_file(&env.codex_anchor, &codex_hooks, MAX_CONFIG_BYTES) {
        match plan_remove_codex_hooks(&bytes) {
            Ok(EditPlan::NoChange) => {}
            Ok(_) => items.push(UninstallItem {
                id: "codex-hook".into(),
                category: "ai_hook".into(),
                label: "Codex 强安检 Hook（zloft-ssh-guard）".into(),
                path: codex_hooks.to_string_lossy().into_owned(),
                action: "remove_entry".into(),
                detail: "移除 zloft-ssh-guard 拦截项（避免卸载后因缺少 guard.mjs 导致 Codex 工具调用受阻），保留其他 Hook。".into(),
                will_remove: options.remove_ai_integrations,
                contains_user_data: false,
            }),
            Err(e) => warnings.push(format!("Codex hooks.json：{e}")),
        }
    }

    let codex_compat_skill = env.codex_root.join("skills").join(SERVER_KEY);
    if codex_compat_skill.join("SKILL.md").exists() {
        items.push(UninstallItem {
            id: "codex-skill".into(),
            category: "ai_skill".into(),
            label: "Codex 兼容目录技能（zloft-ssh）".into(),
            path: codex_compat_skill.to_string_lossy().into_owned(),
            action: "delete_dir".into(),
            detail: "移除 Codex 技能目录中的 zloft-ssh/SKILL.md。".into(),
            will_remove: options.remove_ai_integrations,
            contains_user_data: false,
        });
    }

    // 2. Antigravity MCP & Hooks & Script & Skill
    let agy_mcp = env.gemini_config.join("mcp_config.json");
    if let Ok(Some(bytes)) = read_bounded_file(&env.gemini_anchor, &agy_mcp, MAX_CONFIG_BYTES) {
        match plan_remove_json_mcp(&bytes) {
            Ok(EditPlan::NoChange) => {}
            Ok(_) => items.push(UninstallItem {
                id: "agy-mcp".into(),
                category: "ai_mcp".into(),
                label: "Antigravity MCP 配置（zloft-ssh）".into(),
                path: agy_mcp.to_string_lossy().into_owned(),
                action: "remove_entry".into(),
                detail: "仅移除 mcpServers.zloft-ssh，完整保留其他 MCP 服务。".into(),
                will_remove: options.remove_ai_integrations,
                contains_user_data: false,
            }),
            Err(e) => warnings.push(format!("Antigravity mcp_config.json：{e}")),
        }
    }

    let agy_hooks = env.gemini_config.join("hooks.json");
    let mut hooks_may_ref_legacy_py = false;
    match read_bounded_file(&env.gemini_anchor, &agy_hooks, MAX_CONFIG_BYTES) {
        Ok(Some(bytes)) => match plan_remove_antigravity_hooks(&bytes) {
            Ok(AgyHookRemovalPlan::NoChange {
                remaining_references_legacy_py,
            }) => {
                hooks_may_ref_legacy_py = remaining_references_legacy_py;
            }
            Ok(AgyHookRemovalPlan::SkipWithWarning {
                reason,
                remaining_references_legacy_py,
            }) => {
                hooks_may_ref_legacy_py = remaining_references_legacy_py;
                warnings.push(format!("Antigravity hooks.json：{reason}"));
                items.push(UninstallItem {
                    id: "agy-hook".into(),
                    category: "ai_hook".into(),
                    label: "Antigravity 强安检 Hook（zloft-ssh-guard，自定义保留）".into(),
                    path: agy_hooks.to_string_lossy().into_owned(),
                    action: "preserve".into(),
                    detail: reason,
                    will_remove: false,
                    contains_user_data: true,
                });
            }
            Ok(AgyHookRemovalPlan::Update {
                remaining_references_legacy_py,
                ..
            }) => {
                hooks_may_ref_legacy_py = remaining_references_legacy_py;
                items.push(UninstallItem {
                    id: "agy-hook".into(),
                    category: "ai_hook".into(),
                    label: "Antigravity 强安检 Hook（zloft-ssh-guard）".into(),
                    path: agy_hooks.to_string_lossy().into_owned(),
                    action: "remove_entry".into(),
                    detail: "仅移除 zloft-ssh-guard 条目，保留其他 Hook。".into(),
                    will_remove: options.remove_ai_integrations,
                    contains_user_data: false,
                });
            }
            Ok(AgyHookRemovalPlan::DeleteFile) => {
                hooks_may_ref_legacy_py = false;
                items.push(UninstallItem {
                    id: "agy-hook".into(),
                    category: "ai_hook".into(),
                    label: "Antigravity 强安检 Hook（zloft-ssh-guard）".into(),
                    path: agy_hooks.to_string_lossy().into_owned(),
                    action: "remove_entry".into(),
                    detail: "仅移除 zloft-ssh-guard 条目，保留其他 Hook。".into(),
                    will_remove: options.remove_ai_integrations,
                    contains_user_data: false,
                });
            }
            Err(e) => {
                hooks_may_ref_legacy_py = true;
                warnings.push(format!("Antigravity hooks.json：{e}"));
            }
        },
        Ok(None) => {}
        Err(e) => {
            hooks_may_ref_legacy_py = true;
            warnings.push(format!("Antigravity hooks.json：{e}"));
        }
    }

    let agy_script = env
        .gemini_config
        .join("scripts")
        .join("zloft_ssh_guard.py");
    match inspect_legacy_agy_py_script(&env.gemini_anchor, &agy_script, hooks_may_ref_legacy_py) {
        LegacyPyScriptAction::Absent => {}
        LegacyPyScriptAction::DeleteOfficial => {
            items.push(UninstallItem {
                id: "agy-hook-script".into(),
                category: "ai_hook".into(),
                label: "Antigravity 旧版安检脚本（zloft_ssh_guard.py）".into(),
                path: agy_script.to_string_lossy().into_owned(),
                action: "delete_file".into(),
                detail: "删除已校验内容一致的 ZLoft 旧版官方 Python 安检脚本。".into(),
                will_remove: options.remove_ai_integrations,
                contains_user_data: false,
            });
        }
        LegacyPyScriptAction::PreserveWithWarning(reason) => {
            warnings.push(format!("Antigravity 旧版安检脚本：{reason}"));
            items.push(UninstallItem {
                id: "agy-hook-script".into(),
                category: "ai_hook".into(),
                label: "Antigravity 旧版安检脚本（zloft_ssh_guard.py，保留）".into(),
                path: agy_script.to_string_lossy().into_owned(),
                action: "preserve".into(),
                detail: reason,
                will_remove: false,
                contains_user_data: true,
            });
        }
    }

    let agy_skill = env.gemini_config.join("skills").join(SERVER_KEY);
    if agy_skill.join("SKILL.md").exists() {
        items.push(UninstallItem {
            id: "agy-skill".into(),
            category: "ai_skill".into(),
            label: "Antigravity 通用技能（zloft-ssh）".into(),
            path: agy_skill.to_string_lossy().into_owned(),
            action: "delete_dir".into(),
            detail: "移除 Antigravity 技能目录中的 zloft-ssh/SKILL.md。".into(),
            will_remove: options.remove_ai_integrations,
            contains_user_data: false,
        });
    }

    // 3. WorkBuddy MCP configs (both candidate directories)
    for (id, folder) in [
        ("workbuddy-mcp", ".workbuddy"),
        ("workbuddy-ai-mcp", ".workbuddy-ai"),
    ] {
        let wb_mcp = env.home.join(folder).join("mcp.json");
        if let Ok(Some(bytes)) = read_bounded_file(&env.home, &wb_mcp, MAX_CONFIG_BYTES) {
            match plan_remove_json_mcp(&bytes) {
                Ok(EditPlan::NoChange) => {}
                Ok(_) => items.push(UninstallItem {
                    id: id.into(),
                    category: "ai_mcp".into(),
                    label: format!("WorkBuddy MCP 配置（~/{folder}/mcp.json）"),
                    path: wb_mcp.to_string_lossy().into_owned(),
                    action: "remove_entry".into(),
                    detail: "仅移除 mcpServers.zloft-ssh，完整保留其他 MCP 服务。".into(),
                    will_remove: options.remove_ai_integrations,
                    contains_user_data: false,
                }),
                Err(e) => warnings.push(format!("WorkBuddy {folder}/mcp.json：{e}")),
            }
        }
    }

    // 4. Shared agent skill
    let shared_skill = env.home.join(".agents").join("skills").join(SERVER_KEY);
    if shared_skill.join("SKILL.md").exists() {
        items.push(UninstallItem {
            id: "shared-skill".into(),
            category: "ai_skill".into(),
            label: "共享目录通用技能（~/.agents/skills/zloft-ssh）".into(),
            path: shared_skill.to_string_lossy().into_owned(),
            action: "delete_dir".into(),
            detail: "移除共享技能目录下的 zloft-ssh/SKILL.md。".into(),
            will_remove: options.remove_ai_integrations,
            contains_user_data: false,
        });
    }

    // 5. Guard audit logs & trust state files
    let mut log_candidates: Vec<(String, PathBuf, PathBuf)> = Vec::new();
    let codex_logs = env.codex_root.join("logs");
    for name in [
        "zloft_ssh_guard.log",
        "last_pending_cmd.sh",
        "guard_trust_state.json",
    ] {
        log_candidates.push((
            format!("codex-log-{name}"),
            env.codex_anchor.clone(),
            codex_logs.join(name),
        ));
    }
    if let Some(ref custom_logs) = env.guard_log_dir {
        if custom_logs != &codex_logs {
            for name in [
                "zloft_ssh_guard.log",
                "last_pending_cmd.sh",
                "guard_trust_state.json",
            ] {
                log_candidates.push((
                    format!("custom-log-{name}"),
                    custom_logs.clone(),
                    custom_logs.join(name),
                ));
            }
        }
    }
    let agy_logs = env.gemini_config.join("logs");
    for name in ["zloft_ssh_guard.log", "last_pending_cmd.sh"] {
        log_candidates.push((
            format!("agy-log-{name}"),
            env.gemini_anchor.clone(),
            agy_logs.join(name),
        ));
    }
    for (id, _, path) in log_candidates {
        if path.exists() {
            items.push(UninstallItem {
                id,
                category: "ai_logs".into(),
                label: format!(
                    "安检审计日志/临时脚本（{}）",
                    path.file_name().unwrap_or_default().to_string_lossy()
                ),
                path: path.to_string_lossy().into_owned(),
                action: "delete_file".into(),
                detail: "清理 ZLoft 安检 Hook 生成的日志或临时预览文件。".into(),
                will_remove: options.remove_ai_integrations,
                contains_user_data: false,
            });
        }
    }

    // 6. ZLoft-created .zloft.*.bak config backups
    let backup_dirs = vec![
        (env.codex_anchor.as_path(), env.codex_root.clone()),
        (env.gemini_anchor.as_path(), env.gemini_config.clone()),
        (
            env.gemini_anchor.as_path(),
            env.gemini_config.join("scripts"),
        ),
        (env.home.as_path(), env.home.join(".workbuddy")),
        (env.home.as_path(), env.home.join(".workbuddy-ai")),
    ];
    let backups = find_zloft_backups(&backup_dirs);
    for (idx, (_, bak)) in backups.iter().enumerate() {
        items.push(UninstallItem {
            id: format!("ai-backup-{idx}"),
            category: "ai_backups".into(),
            label: format!(
                "历史配置备份（{}）",
                bak.file_name().unwrap_or_default().to_string_lossy()
            ),
            path: bak.to_string_lossy().into_owned(),
            action: "delete_file".into(),
            detail: "ZLoft 接入 AI 客户端时自动生成的 .bak 备份。".into(),
            will_remove: options.remove_backups || options.purge_server_hub,
            contains_user_data: false,
        });
    }

    // 7. App local config / cache / WebView data / preferences
    for (idx, dir) in env.app_data_dirs.iter().enumerate() {
        if dir.exists() {
            items.push(UninstallItem {
                id: format!("app-data-dir-{idx}"),
                category: "app_data".into(),
                label: format!(
                    "应用配置与缓存目录（{}）",
                    dir.file_name().unwrap_or_default().to_string_lossy()
                ),
                path: dir.to_string_lossy().into_owned(),
                action: "delete_dir".into(),
                detail: if options.from_nsis {
                    "由 Windows 卸载程序根据「删除应用数据」勾选状态清理。".into()
                } else {
                    "删除 ZLoft 本地工作区索引、界面偏好与 WebView 缓存（不删笔记库原件）。".into()
                },
                will_remove: options.remove_app_data && !options.from_nsis,
                contains_user_data: false,
            });
        }
    }
    for (idx, file) in env.app_pref_files.iter().enumerate() {
        if file.exists() {
            items.push(UninstallItem {
                id: format!("app-pref-{idx}"),
                category: "app_data".into(),
                label: "应用偏好设置文件（plist）".into(),
                path: file.to_string_lossy().into_owned(),
                action: "delete_file".into(),
                detail: "删除 ZLoft 系统偏好设置缓存。".into(),
                will_remove: options.remove_app_data && !options.from_nsis,
                contains_user_data: false,
            });
        }
    }

    // 8. Server Hub (~/.zloft) & macOS Keychain (com.zloft.vault)
    let hub_summary = inspect_server_hub(&env.server_hub);
    if hub_summary.exists {
        let will_remove = if hub_summary.is_symlink {
            warnings.push(format!(
                "检测到 {} 是符号链接，卸载程序不会自动删除它。",
                env.server_hub.display()
            ));
            false
        } else if !hub_summary.has_user_data {
            true
        } else {
            options.purge_server_hub
        };
        let detail = if !hub_summary.has_user_data {
            "目录为空（0 台服务器、无密码簿），将自动删净不留空文件夹。".into()
        } else if options.purge_server_hub {
            format!(
                "将彻底删除服务器资产清单（{} 台）{}及本机密钥文件！",
                hub_summary.server_count,
                if hub_summary.has_password_book {
                    "、加密密码簿"
                } else {
                    ""
                }
            )
        } else {
            format!(
                "包含 {} 台服务器配置{}，默认安全保留；勾选「彻底删除服务器中心」后才会清除。",
                hub_summary.server_count,
                if hub_summary.has_password_book {
                    "与加密密码簿"
                } else {
                    ""
                }
            )
        };
        items.push(UninstallItem {
            id: "server-hub".into(),
            category: "server_hub".into(),
            label: "独立服务器中心（~/.zloft）".into(),
            path: env.server_hub.to_string_lossy().into_owned(),
            action: if will_remove {
                "delete_dir".into()
            } else {
                "preserve_non_empty".into()
            },
            detail,
            will_remove,
            contains_user_data: hub_summary.has_user_data,
        });
    }

    if env.allow_keychain && keychain_has_zloft_entry() {
        items.push(UninstallItem {
            id: "macos-keychain".into(),
            category: "keychain".into(),
            label: "macOS 钥匙串密码簿主密钥（com.zloft.vault）".into(),
            path: format!("Keychain Service: {KEYCHAIN_SERVICE}"),
            action: if options.purge_server_hub {
                "delete_keychain".into()
            } else {
                "preserve_non_empty".into()
            },
            detail: if options.purge_server_hub {
                "将删除钥匙串中的 ZLoft 密码簿主密钥（不影响旧版 com.znote.vault）。".into()
            } else {
                "保留钥匙串主密钥以便将来重新安装后解密密码簿；勾选彻底删除时一并清理。".into()
            },
            will_remove: options.purge_server_hub,
            contains_user_data: true,
        });
    }

    // 9. App bundle / Windows NSIS uninstaller
    if let Some(ref bundle) = env.app_bundle_path {
        if cfg!(windows) {
            if let Some(ref nsis) = env.nsis_uninstaller_path {
                items.push(UninstallItem {
                    id: "windows-nsis".into(),
                    category: "app_bundle".into(),
                    label: "Windows 安装包、快捷方式与卸载注册表".into(),
                    path: nsis.to_string_lossy().into_owned(),
                    action: "launch_nsis".into(),
                    detail: "由 Windows 系统卸载程序（uninstall.exe）移除程序目录、开始菜单/桌面快捷方式及「已安装的应用」注册表项。".into(),
                    will_remove: options.remove_app_bundle && !options.from_nsis,
                    contains_user_data: false,
                });
            }
        } else if cfg!(target_os = "macos") && is_verified_macos_zloft_bundle(bundle) {
            items.push(UninstallItem {
                id: "macos-app-bundle".into(),
                category: "app_bundle".into(),
                label: "ZLoft 应用程序包（ZLoft.app）".into(),
                path: bundle.to_string_lossy().into_owned(),
                action: "delete_dir".into(),
                detail: "退出后自动将 ZLoft.app 移入废纸篓。".into(),
                will_remove: options.remove_app_bundle,
                contains_user_data: false,
            });
        }
    }

    let preserved_knowledge_bases =
        collect_preserved_knowledge_bases(env.app_config_dir.as_deref());

    UninstallPlan {
        platform: platform_name().into(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        install_location: env
            .app_bundle_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        nsis_uninstaller_path: env
            .nsis_uninstaller_path
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        server_hub_path: env.server_hub.to_string_lossy().into_owned(),
        server_hub_exists: hub_summary.exists,
        server_hub_has_user_data: hub_summary.has_user_data,
        server_count: hub_summary.server_count,
        has_password_book: hub_summary.has_password_book,
        preserved_knowledge_bases,
        items,
        warnings,
    }
}

pub fn execute_with_env(
    env: &UninstallEnv,
    options: &UninstallOptions,
    dry_run: bool,
) -> UninstallReport {
    let preserved_knowledge_bases =
        collect_preserved_knowledge_bases(env.app_config_dir.as_deref());

    if dry_run {
        let plan = inspect_with_env(env, options);
        let mut removed = Vec::new();
        let mut preserved = Vec::new();
        for item in plan.items {
            let step = UninstallStepResult {
                id: item.id,
                category: item.category,
                label: item.label,
                path: item.path,
                status: if item.will_remove {
                    "would_remove".into()
                } else {
                    "would_preserve".into()
                },
                message: item.detail,
            };
            if step.status == "would_remove" {
                removed.push(step);
            } else {
                preserved.push(step);
            }
        }
        return UninstallReport {
            ok: plan.warnings.is_empty(),
            dry_run: true,
            launched_external_uninstaller: false,
            scheduled_app_removal: false,
            removed,
            preserved,
            errors: plan
                .warnings
                .into_iter()
                .enumerate()
                .map(|(i, w)| UninstallStepResult {
                    id: format!("warn-{i}"),
                    category: "warning".into(),
                    label: "检查提示".into(),
                    path: String::new(),
                    status: "warning".into(),
                    message: w,
                })
                .collect(),
            preserved_knowledge_bases,
            restart_clients: Vec::new(),
            next_steps: vec!["以上为只读预览，尚未修改任何文件。".into()],
        };
    }

    let mut removed = Vec::new();
    let mut preserved = Vec::new();
    let mut errors = Vec::new();
    let mut restart_clients = BTreeSet::new();

    if options.remove_ai_integrations {
        // 1. Codex config.toml
        let codex_toml = env.codex_root.join("config.toml");
        match read_bounded_file(&env.codex_anchor, &codex_toml, MAX_CONFIG_BYTES) {
            Ok(Some(bytes)) => match plan_remove_codex_mcp(&bytes) {
                Ok(EditPlan::NoChange) => {}
                Ok(EditPlan::Update(next)) => {
                    match atomic_replace_without_backup(&env.codex_anchor, &codex_toml, &next) {
                        Ok(()) => {
                            restart_clients.insert("Codex 桌面端 / CLI".to_owned());
                            removed.push(UninstallStepResult {
                                id: "codex-mcp".into(),
                                category: "ai_mcp".into(),
                                label: "Codex MCP 配置".into(),
                                path: codex_toml.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "已从 config.toml 移除 [mcp_servers.zloft-ssh]。".into(),
                            });
                        }
                        Err(e) => errors.push(UninstallStepResult {
                            id: "codex-mcp".into(),
                            category: "ai_mcp".into(),
                            label: "Codex MCP 配置".into(),
                            path: codex_toml.to_string_lossy().into_owned(),
                            status: "error".into(),
                            message: e,
                        }),
                    }
                }
                Ok(EditPlan::DeleteFile) => {
                    match delete_regular_file(&env.codex_anchor, &codex_toml) {
                        Ok(_) => {
                            restart_clients.insert("Codex 桌面端 / CLI".to_owned());
                            removed.push(UninstallStepResult {
                                id: "codex-mcp".into(),
                                category: "ai_mcp".into(),
                                label: "Codex MCP 配置".into(),
                                path: codex_toml.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "config.toml 仅含 zloft-ssh 配置，已一并清理。".into(),
                            });
                        }
                        Err(e) => errors.push(UninstallStepResult {
                            id: "codex-mcp".into(),
                            category: "ai_mcp".into(),
                            label: "Codex MCP 配置".into(),
                            path: codex_toml.to_string_lossy().into_owned(),
                            status: "error".into(),
                            message: e,
                        }),
                    }
                }
                Err(e) => errors.push(UninstallStepResult {
                    id: "codex-mcp".into(),
                    category: "ai_mcp".into(),
                    label: "Codex MCP 配置".into(),
                    path: codex_toml.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            },
            Ok(None) => {}
            Err(e) => errors.push(UninstallStepResult {
                id: "codex-mcp".into(),
                category: "ai_mcp".into(),
                label: "Codex MCP 配置".into(),
                path: codex_toml.to_string_lossy().into_owned(),
                status: "error".into(),
                message: e,
            }),
        }

        // 2. Codex hooks.json
        let codex_hooks = env.codex_root.join("hooks.json");
        match read_bounded_file(&env.codex_anchor, &codex_hooks, MAX_CONFIG_BYTES) {
            Ok(Some(bytes)) => match plan_remove_codex_hooks(&bytes) {
                Ok(EditPlan::NoChange) => {}
                Ok(EditPlan::Update(next)) => {
                    match atomic_replace_without_backup(&env.codex_anchor, &codex_hooks, &next) {
                        Ok(()) => {
                            restart_clients.insert("Codex 桌面端 / CLI".to_owned());
                            removed.push(UninstallStepResult {
                                id: "codex-hook".into(),
                                category: "ai_hook".into(),
                                label: "Codex 强安检 Hook".into(),
                                path: codex_hooks.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "已从 hooks.json 移除 zloft-ssh-guard（其他 Hook 已保留）。".into(),
                            });
                        }
                        Err(e) => errors.push(UninstallStepResult {
                            id: "codex-hook".into(),
                            category: "ai_hook".into(),
                            label: "Codex 强安检 Hook".into(),
                            path: codex_hooks.to_string_lossy().into_owned(),
                            status: "error".into(),
                            message: e,
                        }),
                    }
                }
                Ok(EditPlan::DeleteFile) => {
                    match delete_regular_file(&env.codex_anchor, &codex_hooks) {
                        Ok(_) => {
                            restart_clients.insert("Codex 桌面端 / CLI".to_owned());
                            removed.push(UninstallStepResult {
                                id: "codex-hook".into(),
                                category: "ai_hook".into(),
                                label: "Codex 强安检 Hook".into(),
                                path: codex_hooks.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "hooks.json 仅含 zloft-ssh-guard，已清理。".into(),
                            });
                        }
                        Err(e) => errors.push(UninstallStepResult {
                            id: "codex-hook".into(),
                            category: "ai_hook".into(),
                            label: "Codex 强安检 Hook".into(),
                            path: codex_hooks.to_string_lossy().into_owned(),
                            status: "error".into(),
                            message: e,
                        }),
                    }
                }
                Err(e) => errors.push(UninstallStepResult {
                    id: "codex-hook".into(),
                    category: "ai_hook".into(),
                    label: "Codex 强安检 Hook".into(),
                    path: codex_hooks.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            },
            Ok(None) => {}
            Err(e) => errors.push(UninstallStepResult {
                id: "codex-hook".into(),
                category: "ai_hook".into(),
                label: "Codex 强安检 Hook".into(),
                path: codex_hooks.to_string_lossy().into_owned(),
                status: "error".into(),
                message: e,
            }),
        }

        // 3. Antigravity mcp_config.json
        let agy_mcp = env.gemini_config.join("mcp_config.json");
        match read_bounded_file(&env.gemini_anchor, &agy_mcp, MAX_CONFIG_BYTES) {
            Ok(Some(bytes)) => match plan_remove_json_mcp(&bytes) {
                Ok(EditPlan::NoChange) => {}
                Ok(EditPlan::Update(next)) => {
                    match atomic_replace_without_backup(&env.gemini_anchor, &agy_mcp, &next) {
                        Ok(()) => {
                            restart_clients.insert("Antigravity 桌面端".to_owned());
                            removed.push(UninstallStepResult {
                                id: "agy-mcp".into(),
                                category: "ai_mcp".into(),
                                label: "Antigravity MCP 配置".into(),
                                path: agy_mcp.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "已从 mcp_config.json 移除 zloft-ssh。".into(),
                            });
                        }
                        Err(e) => errors.push(UninstallStepResult {
                            id: "agy-mcp".into(),
                            category: "ai_mcp".into(),
                            label: "Antigravity MCP 配置".into(),
                            path: agy_mcp.to_string_lossy().into_owned(),
                            status: "error".into(),
                            message: e,
                        }),
                    }
                }
                Ok(EditPlan::DeleteFile) => {}
                Err(e) => errors.push(UninstallStepResult {
                    id: "agy-mcp".into(),
                    category: "ai_mcp".into(),
                    label: "Antigravity MCP 配置".into(),
                    path: agy_mcp.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            },
            Ok(None) => {}
            Err(e) => errors.push(UninstallStepResult {
                id: "agy-mcp".into(),
                category: "ai_mcp".into(),
                label: "Antigravity MCP 配置".into(),
                path: agy_mcp.to_string_lossy().into_owned(),
                status: "error".into(),
                message: e,
            }),
        }

        // 4. Antigravity hooks.json
        let agy_hooks = env.gemini_config.join("hooks.json");
        let mut hooks_may_ref_legacy_py = false;
        match read_bounded_file(&env.gemini_anchor, &agy_hooks, MAX_CONFIG_BYTES) {
            Ok(Some(bytes)) => match plan_remove_antigravity_hooks(&bytes) {
                Ok(AgyHookRemovalPlan::NoChange {
                    remaining_references_legacy_py,
                }) => {
                    hooks_may_ref_legacy_py = remaining_references_legacy_py;
                }
                Ok(AgyHookRemovalPlan::SkipWithWarning {
                    reason,
                    remaining_references_legacy_py,
                }) => {
                    hooks_may_ref_legacy_py = remaining_references_legacy_py;
                    preserved.push(UninstallStepResult {
                        id: "agy-hook".into(),
                        category: "ai_hook".into(),
                        label: "Antigravity 强安检 Hook".into(),
                        path: agy_hooks.to_string_lossy().into_owned(),
                        status: "preserved".into(),
                        message: reason,
                    });
                }
                Ok(AgyHookRemovalPlan::Update {
                    bytes: next,
                    remaining_references_legacy_py,
                }) => {
                    match atomic_replace_without_backup(&env.gemini_anchor, &agy_hooks, &next) {
                        Ok(()) => {
                            hooks_may_ref_legacy_py = remaining_references_legacy_py;
                            restart_clients.insert("Antigravity 桌面端".to_owned());
                            removed.push(UninstallStepResult {
                                id: "agy-hook".into(),
                                category: "ai_hook".into(),
                                label: "Antigravity 强安检 Hook".into(),
                                path: agy_hooks.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "已从 hooks.json 移除 zloft-ssh-guard（其他 Hook 已保留）。".into(),
                            });
                        }
                        Err(e) => {
                            hooks_may_ref_legacy_py = true;
                            errors.push(UninstallStepResult {
                                id: "agy-hook".into(),
                                category: "ai_hook".into(),
                                label: "Antigravity 强安检 Hook".into(),
                                path: agy_hooks.to_string_lossy().into_owned(),
                                status: "error".into(),
                                message: e,
                            });
                        }
                    }
                }
                Ok(AgyHookRemovalPlan::DeleteFile) => {
                    match delete_regular_file(&env.gemini_anchor, &agy_hooks) {
                        Ok(_) => {
                            hooks_may_ref_legacy_py = false;
                            restart_clients.insert("Antigravity 桌面端".to_owned());
                            removed.push(UninstallStepResult {
                                id: "agy-hook".into(),
                                category: "ai_hook".into(),
                                label: "Antigravity 强安检 Hook".into(),
                                path: agy_hooks.to_string_lossy().into_owned(),
                                status: "removed".into(),
                                message: "hooks.json 仅含 zloft-ssh-guard，已清理。".into(),
                            });
                        }
                        Err(e) => {
                            hooks_may_ref_legacy_py = true;
                            errors.push(UninstallStepResult {
                                id: "agy-hook".into(),
                                category: "ai_hook".into(),
                                label: "Antigravity 强安检 Hook".into(),
                                path: agy_hooks.to_string_lossy().into_owned(),
                                status: "error".into(),
                                message: e,
                            });
                        }
                    }
                }
                Err(e) => {
                    hooks_may_ref_legacy_py = true;
                    errors.push(UninstallStepResult {
                        id: "agy-hook".into(),
                        category: "ai_hook".into(),
                        label: "Antigravity 强安检 Hook".into(),
                        path: agy_hooks.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    });
                }
            },
            Ok(None) => {}
            Err(e) => {
                hooks_may_ref_legacy_py = true;
                errors.push(UninstallStepResult {
                    id: "agy-hook".into(),
                    category: "ai_hook".into(),
                    label: "Antigravity 强安检 Hook".into(),
                    path: agy_hooks.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                });
            }
        }

        // 5. Antigravity legacy Python guard script (strict 3-way check before deletion)
        let agy_script = env
            .gemini_config
            .join("scripts")
            .join("zloft_ssh_guard.py");
        match inspect_legacy_agy_py_script(&env.gemini_anchor, &agy_script, hooks_may_ref_legacy_py) {
            LegacyPyScriptAction::Absent => {}
            LegacyPyScriptAction::PreserveWithWarning(reason) => {
                preserved.push(UninstallStepResult {
                    id: "agy-hook-script".into(),
                    category: "ai_hook".into(),
                    label: "Antigravity 旧版安检脚本".into(),
                    path: agy_script.to_string_lossy().into_owned(),
                    status: "preserved".into(),
                    message: reason,
                });
            }
            LegacyPyScriptAction::DeleteOfficial => {
                match delete_regular_file(&env.gemini_anchor, &agy_script) {
                    Ok(true) => {
                        restart_clients.insert("Antigravity 桌面端".to_owned());
                        removed.push(UninstallStepResult {
                            id: "agy-hook-script".into(),
                            category: "ai_hook".into(),
                            label: "Antigravity 旧版安检脚本".into(),
                            path: agy_script.to_string_lossy().into_owned(),
                            status: "removed".into(),
                            message: "已校验内容一致并删除旧版 zloft_ssh_guard.py。".into(),
                        });
                    }
                    Ok(false) => {}
                    Err(e) => errors.push(UninstallStepResult {
                        id: "agy-hook-script".into(),
                        category: "ai_hook".into(),
                        label: "Antigravity 旧版安检脚本".into(),
                        path: agy_script.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                }
            }
        }

        // 6. WorkBuddy MCP configs
        for (id, folder) in [
            ("workbuddy-mcp", ".workbuddy"),
            ("workbuddy-ai-mcp", ".workbuddy-ai"),
        ] {
            let wb_mcp = env.home.join(folder).join("mcp.json");
            match read_bounded_file(&env.home, &wb_mcp, MAX_CONFIG_BYTES) {
                Ok(Some(bytes)) => match plan_remove_json_mcp(&bytes) {
                    Ok(EditPlan::NoChange) => {}
                    Ok(EditPlan::Update(next)) => {
                        match atomic_replace_without_backup(&env.home, &wb_mcp, &next) {
                            Ok(()) => {
                                restart_clients.insert("WorkBuddy 桌面端".to_owned());
                                removed.push(UninstallStepResult {
                                    id: id.into(),
                                    category: "ai_mcp".into(),
                                    label: format!("WorkBuddy MCP 配置（~/{folder}/mcp.json）"),
                                    path: wb_mcp.to_string_lossy().into_owned(),
                                    status: "removed".into(),
                                    message: "已移除 mcpServers.zloft-ssh。".into(),
                                });
                            }
                            Err(e) => errors.push(UninstallStepResult {
                                id: id.into(),
                                category: "ai_mcp".into(),
                                label: format!("WorkBuddy MCP 配置（~/{folder}/mcp.json）"),
                                path: wb_mcp.to_string_lossy().into_owned(),
                                status: "error".into(),
                                message: e,
                            }),
                        }
                    }
                    Ok(EditPlan::DeleteFile) => {}
                    Err(e) => errors.push(UninstallStepResult {
                        id: id.into(),
                        category: "ai_mcp".into(),
                        label: format!("WorkBuddy MCP 配置（~/{folder}/mcp.json）"),
                        path: wb_mcp.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                },
                Ok(None) => {}
                Err(e) => errors.push(UninstallStepResult {
                    id: id.into(),
                    category: "ai_mcp".into(),
                    label: format!("WorkBuddy MCP 配置（~/{folder}/mcp.json）"),
                    path: wb_mcp.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            }
        }

        // 7. Skills (shared, Antigravity, Codex compat)
        let skill_targets = [
            (
                "shared-skill",
                "共享通用技能",
                &env.home,
                env.home.join(".agents").join("skills").join(SERVER_KEY),
            ),
            (
                "agy-skill",
                "Antigravity 通用技能",
                &env.gemini_anchor,
                env.gemini_config.join("skills").join(SERVER_KEY),
            ),
            (
                "codex-skill",
                "Codex 兼容技能",
                &env.codex_anchor,
                env.codex_root.join("skills").join(SERVER_KEY),
            ),
        ];
        for (id, label, anchor, dir) in skill_targets {
            if dir.join("SKILL.md").exists() {
                match remove_skill_dir_safely(anchor, &dir) {
                    Ok(msg) => removed.push(UninstallStepResult {
                        id: id.into(),
                        category: "ai_skill".into(),
                        label: label.into(),
                        path: dir.to_string_lossy().into_owned(),
                        status: "removed".into(),
                        message: msg,
                    }),
                    Err(e) => errors.push(UninstallStepResult {
                        id: id.into(),
                        category: "ai_skill".into(),
                        label: label.into(),
                        path: dir.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                }
            }
        }

        // 8. Guard audit logs & state files
        let mut log_targets: Vec<(String, PathBuf, PathBuf)> = Vec::new();
        let codex_logs = env.codex_root.join("logs");
        for name in [
            "zloft_ssh_guard.log",
            "last_pending_cmd.sh",
            "guard_trust_state.json",
        ] {
            log_targets.push((
                format!("codex-log-{name}"),
                env.codex_anchor.clone(),
                codex_logs.join(name),
            ));
        }
        if let Some(ref custom_logs) = env.guard_log_dir {
            if custom_logs != &codex_logs {
                for name in [
                    "zloft_ssh_guard.log",
                    "last_pending_cmd.sh",
                    "guard_trust_state.json",
                ] {
                    log_targets.push((
                        format!("custom-log-{name}"),
                        custom_logs.clone(),
                        custom_logs.join(name),
                    ));
                }
            }
        }
        let agy_logs = env.gemini_config.join("logs");
        for name in ["zloft_ssh_guard.log", "last_pending_cmd.sh"] {
            log_targets.push((
                format!("agy-log-{name}"),
                env.gemini_anchor.clone(),
                agy_logs.join(name),
            ));
        }
        for (id, anchor, path) in log_targets {
            if path.exists() {
                match delete_regular_file(&anchor, &path) {
                    Ok(true) => removed.push(UninstallStepResult {
                        id,
                        category: "ai_logs".into(),
                        label: "安检审计日志/临时脚本".into(),
                        path: path.to_string_lossy().into_owned(),
                        status: "removed".into(),
                        message: "已删除。".into(),
                    }),
                    Ok(false) => {}
                    Err(e) => errors.push(UninstallStepResult {
                        id,
                        category: "ai_logs".into(),
                        label: "安检审计日志/临时脚本".into(),
                        path: path.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                }
            }
        }
    }

    // 9. ZLoft backup files (.zloft.<epoch>-<hex>.bak)
    if options.remove_backups || options.purge_server_hub {
        let backup_dirs = vec![
            (env.codex_anchor.as_path(), env.codex_root.clone()),
            (env.gemini_anchor.as_path(), env.gemini_config.clone()),
            (
                env.gemini_anchor.as_path(),
                env.gemini_config.join("scripts"),
            ),
            (env.home.as_path(), env.home.join(".workbuddy")),
            (env.home.as_path(), env.home.join(".workbuddy-ai")),
        ];
        for (idx, (anchor, bak)) in find_zloft_backups(&backup_dirs).into_iter().enumerate() {
            match delete_regular_file(&anchor, &bak) {
                Ok(true) => removed.push(UninstallStepResult {
                    id: format!("ai-backup-{idx}"),
                    category: "ai_backups".into(),
                    label: "历史配置备份".into(),
                    path: bak.to_string_lossy().into_owned(),
                    status: "removed".into(),
                    message: "已清理 ZLoft 自动生成的 .bak 备份。".into(),
                }),
                Ok(false) => {}
                Err(e) => errors.push(UninstallStepResult {
                    id: format!("ai-backup-{idx}"),
                    category: "ai_backups".into(),
                    label: "历史配置备份".into(),
                    path: bak.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            }
        }
    }

    // 10. App local config / cache / WebView data / preferences
    if options.remove_app_data && !options.from_nsis {
        for (idx, dir) in env.app_data_dirs.iter().enumerate() {
            if dir.exists() {
                match delete_dir_safely(None, dir) {
                    Ok(true) => removed.push(UninstallStepResult {
                        id: format!("app-data-dir-{idx}"),
                        category: "app_data".into(),
                        label: "应用配置与缓存目录".into(),
                        path: dir.to_string_lossy().into_owned(),
                        status: "removed".into(),
                        message: "已删除。".into(),
                    }),
                    Ok(false) => {}
                    Err(e) => errors.push(UninstallStepResult {
                        id: format!("app-data-dir-{idx}"),
                        category: "app_data".into(),
                        label: "应用配置与缓存目录".into(),
                        path: dir.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                }
            }
        }
        #[cfg(target_os = "macos")]
        if env.allow_keychain {
            // Only flush macOS defaults when running against the real user profile (not unit test tempdirs).
            clear_macos_defaults();
        }
        for (idx, pref) in env.app_pref_files.iter().enumerate() {
            if pref.exists() {
                match delete_regular_file(&env.home, pref) {
                    Ok(true) => removed.push(UninstallStepResult {
                        id: format!("app-pref-{idx}"),
                        category: "app_data".into(),
                        label: "应用偏好设置文件".into(),
                        path: pref.to_string_lossy().into_owned(),
                        status: "removed".into(),
                        message: "已删除。".into(),
                    }),
                    Ok(false) => {}
                    Err(e) => errors.push(UninstallStepResult {
                        id: format!("app-pref-{idx}"),
                        category: "app_data".into(),
                        label: "应用偏好设置文件".into(),
                        path: pref.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    }),
                }
            }
        }
    }

    // 11. Server Hub (~/.zloft) & macOS Keychain
    let hub_summary = inspect_server_hub(&env.server_hub);
    if hub_summary.exists {
        if hub_summary.is_symlink {
            preserved.push(UninstallStepResult {
                id: "server-hub".into(),
                category: "server_hub".into(),
                label: "独立服务器中心（~/.zloft）".into(),
                path: env.server_hub.to_string_lossy().into_owned(),
                status: "preserved".into(),
                message: "目标是符号链接，出于安全考虑已保留。".into(),
            });
        } else if options.purge_server_hub || !hub_summary.has_user_data {
            let anchor = env
                .server_hub
                .starts_with(&env.home)
                .then_some(env.home.as_path());
            match delete_dir_safely(anchor, &env.server_hub) {
                Ok(true) => removed.push(UninstallStepResult {
                    id: "server-hub".into(),
                    category: "server_hub".into(),
                    label: "独立服务器中心（~/.zloft）".into(),
                    path: env.server_hub.to_string_lossy().into_owned(),
                    status: "removed".into(),
                    message: if hub_summary.has_user_data {
                        "已彻底删除服务器中心与加密密码簿。".into()
                    } else {
                        "已清理空的 ~/.zloft 目录。".into()
                    },
                }),
                Ok(false) => {}
                Err(e) => errors.push(UninstallStepResult {
                    id: "server-hub".into(),
                    category: "server_hub".into(),
                    label: "独立服务器中心（~/.zloft）".into(),
                    path: env.server_hub.to_string_lossy().into_owned(),
                    status: "error".into(),
                    message: e,
                }),
            }
        } else {
            preserved.push(UninstallStepResult {
                id: "server-hub".into(),
                category: "server_hub".into(),
                label: "独立服务器中心（~/.zloft）".into(),
                path: env.server_hub.to_string_lossy().into_owned(),
                status: "preserved".into(),
                message: format!(
                    "已保留（含 {} 台服务器{}）；如需彻底清除请加 --purge-data 或在卸载向导中勾选彻底删除。",
                    hub_summary.server_count,
                    if hub_summary.has_password_book {
                        "与密码簿"
                    } else {
                        ""
                    }
                ),
            });
        }
    }

    if env.allow_keychain {
        if options.purge_server_hub {
            match delete_zloft_keychain_entries() {
                Ok(count) if count > 0 => removed.push(UninstallStepResult {
                    id: "macos-keychain".into(),
                    category: "keychain".into(),
                    label: "macOS 钥匙串密码簿主密钥".into(),
                    path: format!("Keychain Service: {KEYCHAIN_SERVICE}"),
                    status: "removed".into(),
                    message: format!("已删除 {count} 条 {KEYCHAIN_SERVICE} 钥匙串记录。"),
                }),
                Ok(_) => {}
                Err(e) => errors.push(UninstallStepResult {
                    id: "macos-keychain".into(),
                    category: "keychain".into(),
                    label: "macOS 钥匙串密码簿主密钥".into(),
                    path: format!("Keychain Service: {KEYCHAIN_SERVICE}"),
                    status: "error".into(),
                    message: e,
                }),
            }
        } else if keychain_has_zloft_entry() {
            preserved.push(UninstallStepResult {
                id: "macos-keychain".into(),
                category: "keychain".into(),
                label: "macOS 钥匙串密码簿主密钥".into(),
                path: format!("Keychain Service: {KEYCHAIN_SERVICE}"),
                status: "preserved".into(),
                message: "已保留钥匙串主密钥。".into(),
            });
        }
    }

    let mut next_steps = Vec::new();
    let restart_list: Vec<String> = restart_clients.into_iter().collect();
    if !restart_list.is_empty() {
        next_steps.push(format!(
            "请彻底退出并重新打开以下 AI 客户端以使配置生效：{}。",
            restart_list.join("、")
        ));
    }
    if restart_list.iter().any(|c| c.contains("WorkBuddy")) {
        next_steps.push(
            "若曾在 WorkBuddy 客户端内手动上传过 zloft-ssh.zip 技能包，请在 WorkBuddy「技能」列表中一并删除。".into(),
        );
    }
    if !preserved_knowledge_bases.is_empty() {
        next_steps.push("你的本地笔记库文件夹与文档原件已完整保留，未被删除。".into());
    }

    UninstallReport {
        ok: errors.is_empty(),
        dry_run: false,
        launched_external_uninstaller: false,
        scheduled_app_removal: false,
        removed,
        preserved,
        errors,
        preserved_knowledge_bases,
        restart_clients: restart_list,
        next_steps,
    }
}

#[cfg(target_os = "macos")]
pub fn schedule_macos_app_removal(bundle: &Path) -> Result<()> {
    if !is_verified_macos_zloft_bundle(bundle) {
        return Err(format!(
            "拒绝移除非标准 ZLoft 应用包路径：{}",
            bundle.display()
        ));
    }
    let pid = std::process::id().to_string();
    let script = r#"
pid="$1"
app="$2"
i=0
while [ "$i" -lt 100 ] && kill -0 "$pid" 2>/dev/null; do
  sleep 0.1
  i=$((i + 1))
done
if [ -d "$app" ] && [ -f "$app/Contents/Info.plist" ]; then
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)' -e 'end run' "$app" >/dev/null 2>&1 || rm -rf "$app"
  else
    rm -rf "$app"
  fi
fi
"#;
    Command::new("/bin/sh")
        .args(["-c", script, "zloft-remove-app", &pid])
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动应用包清理进程：{e}"))?;
    Ok(())
}

#[cfg(windows)]
pub fn launch_windows_nsis_uninstaller(
    nsis_exe: &Path,
    purge_data: bool,
    silent: bool,
) -> Result<()> {
    let meta =
        fs::symlink_metadata(nsis_exe).map_err(|e| format!("无法访问卸载程序：{e}"))?;
    if hub::is_link(&meta) || !meta.is_file() {
        return Err("卸载程序路径无效。".into());
    }
    let mut cmd = Command::new(nsis_exe);
    if purge_data {
        cmd.arg("/DELETEAPPDATA");
    }
    if silent {
        cmd.arg("/S");
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动 Windows 卸载程序：{e}"))?;
    Ok(())
}

#[cfg(windows)]
fn attach_parent_console_if_needed() {
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    // Best-effort attach when launched directly from an interactive Windows terminal.
    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

fn print_human_plan(plan: &UninstallPlan, options: &UninstallOptions) {
    println!("ZLoft v{} 卸载检查（{}）", plan.app_version, plan.platform);
    println!("==========================================");
    if let Some(ref loc) = plan.install_location {
        println!("安装位置: {loc}");
    }
    println!("服务器中心: {}", plan.server_hub_path);
    if plan.items.is_empty() {
        println!("\n未检测到需要清理的 ZLoft 配置或残留文件。");
    } else {
        println!("\n将清理的项目：");
        let mut any_remove = false;
        for item in plan.items.iter().filter(|i| i.will_remove) {
            any_remove = true;
            println!("  [清理] {} -> {}", item.label, item.path);
            println!("         {}", item.detail);
        }
        if !any_remove {
            println!("  （无）");
        }
        let kept: Vec<&UninstallItem> = plan.items.iter().filter(|i| !i.will_remove).collect();
        if !kept.is_empty() {
            println!("\n将保留的项目：");
            for item in kept {
                println!("  [保留] {} -> {}", item.label, item.path);
                println!("         {}", item.detail);
            }
        }
    }
    if !plan.preserved_knowledge_bases.is_empty() {
        println!("\n以下本地笔记库将 100% 保留，绝不删除：");
        for kb in &plan.preserved_knowledge_bases {
            println!("  - {kb}");
        }
    }
    if !plan.warnings.is_empty() {
        println!("\n提示/警告：");
        for w in &plan.warnings {
            println!("  ! {w}");
        }
    }
    if !options.purge_server_hub && plan.server_hub_has_user_data {
        println!("\n提示：如需连同 ~/.zloft 服务器清单与密码簿一并彻底删除，请追加 --purge-data。");
    }
}

fn print_human_report(report: &UninstallReport) {
    println!("ZLoft 卸载结果：{}", if report.ok { "已完成" } else { "部分项目有告警/错误" });
    if !report.removed.is_empty() {
        println!("\n已清理：");
        for item in &report.removed {
            println!("  [已清理] {} ({}) - {}", item.label, item.path, item.message);
        }
    }
    if !report.preserved.is_empty() {
        println!("\n已保留：");
        for item in &report.preserved {
            println!("  [已保留] {} ({}) - {}", item.label, item.path, item.message);
        }
    }
    if !report.errors.is_empty() {
        println!("\n失败/警告：");
        for item in &report.errors {
            println!("  [失败] {} ({}) - {}", item.label, item.path, item.message);
        }
    }
    if !report.next_steps.is_empty() {
        println!("\n后续提示：");
        for step in &report.next_steps {
            println!("  - {step}");
        }
    }
}

pub fn run_cli(args: &[String]) -> i32 {
    let mut dry_run = false;
    let mut yes = false;
    let mut json_output = false;
    let mut silent_nsis = false;
    let mut options = UninstallOptions::default();

    for arg in args {
        match arg.as_str() {
            "--help" | "-h" => {
                #[cfg(windows)]
                attach_parent_console_if_needed();
                println!(
                    "用法: zloft --uninstall [选项]\n\
                     \n\
                     默认仅做只读检查（等同 --dry-run），不会修改任何文件。\n\
                     \n\
                     选项:\n\
                       --dry-run            只读预览全部将被清理与保留的项目（默认）\n\
                       --yes                实际执行卸载清理\n\
                       --purge-data         同时彻底删除 ~/.zloft 服务器中心、密码簿、钥匙串密钥与 .bak 备份\n\
                       --keep-ai            保留 AI 客户端（Codex/Antigravity/WorkBuddy）MCP 与 Hook 配置\n\
                       --keep-app-data      保留应用缓存与本地偏好设置\n\
                       --remove-backups     清理 ZLoft 自动生成的 .zloft.*.bak 备份文件\n\
                       --remove-app         清理后一并移除应用本体（macOS 移入废纸篓；Windows 唤起 uninstall.exe）\n\
                       --silent             仅与 Windows --remove-app 联用时传 /S 给 uninstall.exe\n\
                       --json               以 JSON 格式输出结果\n\
                       --from-nsis          内部参数：由 Windows NSIS 卸载钩子调用"
                );
                return 0;
            }
            "--dry-run" | "--inspect" => dry_run = true,
            "--yes" | "-y" => yes = true,
            "--purge-data" | "--purge-server-hub" | "--all" => {
                options.purge_server_hub = true;
                options.remove_backups = true;
            }
            "--keep-ai" => options.remove_ai_integrations = false,
            "--keep-app-data" => options.remove_app_data = false,
            "--remove-backups" => options.remove_backups = true,
            "--remove-app" => options.remove_app_bundle = true,
            "--silent" => silent_nsis = true,
            "--json" => json_output = true,
            "--from-nsis" => {
                options.from_nsis = true;
                options.remove_app_data = false;
                options.remove_app_bundle = false;
                yes = true;
            }
            unknown => {
                #[cfg(windows)]
                if !options.from_nsis {
                    attach_parent_console_if_needed();
                }
                eprintln!("未知参数：{unknown}（使用 --uninstall --help 查看帮助）");
                return 2;
            }
        }
    }

    #[cfg(windows)]
    if !options.from_nsis {
        attach_parent_console_if_needed();
    }

    let env = match default_env(None) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("无法初始化卸载环境：{e}");
            return 2;
        }
    };

    if dry_run || !yes {
        let plan = inspect_with_env(&env, &options);
        if json_output {
            println!(
                "{}",
                serde_json::to_string_pretty(&plan).unwrap_or_else(|_| "{}".into())
            );
        } else {
            print_human_plan(&plan, &options);
            if !yes && !dry_run {
                println!("\n未传入 --yes，未执行实际删除。确认后请加 --yes 执行。");
            }
        }
        return 0;
    }

    let mut report = execute_with_env(&env, &options, false);

    if options.remove_app_bundle && !options.from_nsis {
        #[cfg(target_os = "macos")]
        if let Some(ref bundle) = env.app_bundle_path {
            match schedule_macos_app_removal(bundle) {
                Ok(()) => {
                    report.scheduled_app_removal = true;
                    report.removed.push(UninstallStepResult {
                        id: "macos-app-bundle".into(),
                        category: "app_bundle".into(),
                        label: "ZLoft 应用程序包".into(),
                        path: bundle.to_string_lossy().into_owned(),
                        status: "scheduled".into(),
                        message: "已安排在进程退出后将 ZLoft.app 移入废纸篓。".into(),
                    });
                }
                Err(e) => {
                    report.ok = false;
                    report.errors.push(UninstallStepResult {
                        id: "macos-app-bundle".into(),
                        category: "app_bundle".into(),
                        label: "ZLoft 应用程序包".into(),
                        path: bundle.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    });
                }
            }
        }

        #[cfg(windows)]
        if let Some(ref nsis) = env.nsis_uninstaller_path {
            match launch_windows_nsis_uninstaller(nsis, options.purge_server_hub, silent_nsis) {
                Ok(()) => {
                    report.launched_external_uninstaller = true;
                    report.next_steps.push(
                        "已启动 Windows 卸载程序（uninstall.exe），将完成程序目录与注册表清理。".into(),
                    );
                }
                Err(e) => {
                    report.ok = false;
                    report.errors.push(UninstallStepResult {
                        id: "windows-nsis".into(),
                        category: "app_bundle".into(),
                        label: "Windows 卸载程序".into(),
                        path: nsis.to_string_lossy().into_owned(),
                        status: "error".into(),
                        message: e,
                    });
                }
            }
        }
        #[cfg(not(windows))]
        let _ = silent_nsis;
    }

    if json_output {
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into())
        );
    } else if !options.from_nsis {
        print_human_report(&report);
    }

    if report.ok {
        0
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_env(root: &Path) -> UninstallEnv {
        let home = root.join("home");
        let app_cfg = root.join("app_config");
        let app_cache = root.join("app_cache");
        let app_pref = home.join("Library/Preferences/com.zloft.desktop.plist");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&app_cfg).unwrap();
        fs::create_dir_all(&app_cache).unwrap();
        fs::create_dir_all(app_pref.parent().unwrap()).unwrap();
        UninstallEnv {
            codex_anchor: home.clone(),
            codex_root: home.join(".codex"),
            gemini_anchor: home.clone(),
            gemini_config: home.join(".gemini/config"),
            guard_log_dir: None,
            server_hub: home.join(".zloft"),
            app_data_dirs: vec![app_cfg.clone(), app_cache],
            app_pref_files: vec![app_pref],
            app_config_dir: Some(app_cfg),
            app_bundle_path: None,
            nsis_uninstaller_path: None,
            allow_keychain: false,
            home,
        }
    }

    #[test]
    fn clean_uninstall_preserves_other_configs_and_user_data_by_default() {
        let tmp = tempfile::tempdir().unwrap();
        let env = fixture_env(tmp.path());

        // User note library (MUST NEVER be deleted!)
        let notes = tmp.path().join("my-notes");
        fs::create_dir_all(&notes).unwrap();
        fs::write(notes.join("important.md"), "# Keep me").unwrap();
        fs::write(
            env.app_config_dir.as_ref().unwrap().join("library-path"),
            notes.to_string_lossy().as_bytes(),
        )
        .unwrap();
        fs::write(
            env.app_config_dir
                .as_ref()
                .unwrap()
                .join("knowledge-bases.json"),
            serde_json::to_vec(&serde_json::json!([{"id":"notes","name":"Notes","path":notes.to_string_lossy()}])).unwrap(),
        )
        .unwrap();

        // Codex config.toml with comments + another MCP + zloft-ssh
        fs::create_dir_all(env.codex_root.join("logs")).unwrap();
        fs::write(
            env.codex_root.join("config.toml"),
            "# Keep my comment\nmodel = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"npx\"\nargs = [\"other\"]\n\n[mcp_servers.zloft-ssh]\ncommand = \"/usr/bin/node\"\nargs = [\"/Applications/ZLoft.app/index.js\"]\n\n[mcp_servers.zloft-ssh.env]\nZLOFT_SERVER_HUB = \"/tmp/.zloft\"\n",
        )
        .unwrap();

        // Codex hooks.json with another hook + zloft-ssh-guard
        fs::write(
            env.codex_root.join("hooks.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "hooks": {
                    "SessionStart": [
                        {"hooks": [{"type": "command", "command": "echo hi", "statusMessage": "other-hook"}]},
                        {"hooks": [{"type": "command", "command": "'/usr/bin/node' '/Applications/ZLoft.app/guard.mjs'", "statusMessage": "zloft-ssh-guard", "onFailure": "block"}]}
                    ],
                    "PreToolUse": [
                        {"matcher": ".*", "hooks": [{"type": "command", "command": "'/usr/bin/node' '/Applications/ZLoft.app/hooks/zloft-ssh-guard/guard.mjs'", "statusMessage": "zloft-ssh-guard", "onFailure": "block"}]}
                    ]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(env.codex_root.join("logs/zloft_ssh_guard.log"), "audit").unwrap();
        fs::write(env.codex_root.join("logs/guard_trust_state.json"), "{}").unwrap();
        fs::write(env.codex_root.join("logs/other.log"), "keep").unwrap();
        fs::write(env.codex_root.join("config.toml.zloft.1700000000-a1b2c3d4.bak"), "bak").unwrap();
        fs::write(env.codex_root.join("manual.bak"), "user-bak").unwrap();

        // Antigravity mcp_config.json, hooks.json, guard script, skill, logs
        fs::create_dir_all(env.gemini_config.join("scripts")).unwrap();
        fs::create_dir_all(env.gemini_config.join("skills/zloft-ssh")).unwrap();
        fs::create_dir_all(env.gemini_config.join("logs")).unwrap();
        fs::write(
            env.gemini_config.join("mcp_config.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "mcpServers": {
                    "drawio": {"command": "npx", "args": ["drawio"]},
                    "zloft-ssh": {"command": "node", "args": ["index.js"]}
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            env.gemini_config.join("hooks.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "host-connector-guard": {"PreToolUse": []},
                "zloft-ssh-guard": {
                    "SessionStart": [{
                        "type": "command",
                        "command": r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' --session-start 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"⛔ **zloft-ssh 远程安检启动失败**：Node 或安检脚本不可用，请检查 ZLoft 安装并重新配置 Hook。"}}}]}'"#,
                        "timeout": 5
                    }],
                    "PreToolUse": [{
                        "matcher": "call_mcp_tool|mcp_.*|read_file|write_file|edit_file",
                        "hooks": [{
                            "type": "command",
                            "command": r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"decision":"deny","reason":"ZLoft SSH 安检启动失败（Node 或安检脚本不可用），已拒绝执行，请检查 ZLoft 安装。"}'"#,
                            "timeout": 5
                        }]
                    }]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let official_legacy_py = include_str!("../../scripts/fixtures/legacy-zloft-ssh-guard.py");
        fs::write(env.gemini_config.join("scripts/zloft_ssh_guard.py"), official_legacy_py).unwrap();
        fs::write(env.gemini_config.join("scripts/other.py"), "# keep\n").unwrap();
        fs::write(env.gemini_config.join("skills/zloft-ssh/SKILL.md"), "---\nname: zloft-ssh\n---\n").unwrap();
        fs::write(env.gemini_config.join("logs/zloft_ssh_guard.log"), "log").unwrap();

        // WorkBuddy + shared skill
        fs::create_dir_all(env.home.join(".workbuddy")).unwrap();
        fs::write(
            env.home.join(".workbuddy/mcp.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "mcpServers": {"zloft-ssh": {"command": "node"}, "keep": {"command": "py"}}
            }))
            .unwrap(),
        )
        .unwrap();
        fs::create_dir_all(env.home.join(".agents/skills/zloft-ssh")).unwrap();
        fs::write(env.home.join(".agents/skills/zloft-ssh/SKILL.md"), "skill").unwrap();

        // Server hub WITH user server + legacy ~/.znote (MUST NEVER be touched)
        fs::create_dir_all(env.server_hub.join("servers")).unwrap();
        fs::write(env.server_hub.join("servers/prod.md"), "---\nid: prod\n---\n").unwrap();
        fs::write(env.server_hub.join("password-book.local.json"), "{}").unwrap();
        fs::create_dir_all(env.home.join(".znote")).unwrap();
        fs::write(env.home.join(".znote/keep.txt"), "legacy").unwrap();
        fs::write(&env.app_pref_files[0], "plist").unwrap();

        // Dry run changes nothing
        let opts = UninstallOptions::default();
        let preview = execute_with_env(&env, &opts, true);
        assert!(preview.ok);
        assert!(env.gemini_config.join("scripts/zloft_ssh_guard.py").exists());
        assert_eq!(preview.preserved_knowledge_bases, vec![notes.to_string_lossy().into_owned()]);

        // Real run with default options (purge_server_hub = false)
        let report = execute_with_env(&env, &opts, false);
        assert!(report.ok, "errors: {:?}", report.errors);

        // Codex cleaned, comments & other MCP/hooks preserved
        let toml_after = fs::read_to_string(env.codex_root.join("config.toml")).unwrap();
        assert!(toml_after.contains("# Keep my comment"));
        assert!(toml_after.contains("[mcp_servers.other]"));
        assert!(!toml_after.contains("zloft-ssh"));

        let codex_hooks_after: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(env.codex_root.join("hooks.json")).unwrap()).unwrap();
        assert_eq!(codex_hooks_after["hooks"]["SessionStart"].as_array().unwrap().len(), 1);
        assert!(codex_hooks_after["hooks"].get("PreToolUse").is_none());
        assert!(!env.codex_root.join("logs/zloft_ssh_guard.log").exists());
        assert!(!env.codex_root.join("logs/guard_trust_state.json").exists());
        assert!(env.codex_root.join("logs/other.log").exists());

        // Backups preserved until purge/remove_backups
        assert!(env.codex_root.join("config.toml.zloft.1700000000-a1b2c3d4.bak").exists());
        assert!(env.codex_root.join("manual.bak").exists());

        // Antigravity cleaned, other entries preserved
        let agy_mcp_after: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(env.gemini_config.join("mcp_config.json")).unwrap()).unwrap();
        assert!(agy_mcp_after["mcpServers"].get("drawio").is_some());
        assert!(agy_mcp_after["mcpServers"].get("zloft-ssh").is_none());

        let agy_hooks_after: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(env.gemini_config.join("hooks.json")).unwrap()).unwrap();
        assert!(agy_hooks_after.get("host-connector-guard").is_some());
        assert!(agy_hooks_after.get("zloft-ssh-guard").is_none());
        assert!(!env.gemini_config.join("scripts/zloft_ssh_guard.py").exists());
        assert!(env.gemini_config.join("scripts/other.py").exists());
        assert!(!env.gemini_config.join("skills/zloft-ssh").exists());
        assert!(!env.gemini_config.join("logs/zloft_ssh_guard.log").exists());

        // WorkBuddy & shared skill cleaned
        let wb_after: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(env.home.join(".workbuddy/mcp.json")).unwrap()).unwrap();
        assert!(wb_after["mcpServers"].get("keep").is_some());
        assert!(wb_after["mcpServers"].get("zloft-ssh").is_none());
        assert!(!env.home.join(".agents/skills/zloft-ssh").exists());

        // App data & plist removed
        assert!(!env.app_data_dirs[0].exists());
        assert!(!env.app_data_dirs[1].exists());
        assert!(!env.app_pref_files[0].exists());

        // Non-empty ~/.zloft, legacy ~/.znote, and user notes PRESERVED
        assert!(env.server_hub.join("servers/prod.md").exists());
        assert!(env.home.join(".znote/keep.txt").exists());
        assert!(notes.join("important.md").exists());

        // Second run with purge_server_hub = true removes ~/.zloft and ZLoft .bak, still keeps manual.bak, ~/.znote, and notes
        let purge = UninstallOptions {
            purge_server_hub: true,
            remove_backups: true,
            ..Default::default()
        };
        let report2 = execute_with_env(&env, &purge, false);
        assert!(report2.ok, "errors: {:?}", report2.errors);
        assert!(!env.server_hub.exists());
        assert!(!env.codex_root.join("config.toml.zloft.1700000000-a1b2c3d4.bak").exists());
        assert!(env.codex_root.join("manual.bak").exists());
        assert!(env.home.join(".znote/keep.txt").exists());
        assert!(notes.join("important.md").exists());

        // Idempotent 3rd run
        let report3 = execute_with_env(&env, &purge, false);
        assert!(report3.ok);
        assert!(report3.removed.is_empty());
    }

    #[test]
    fn empty_server_hub_and_zloft_only_configs_are_removed_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let env = fixture_env(tmp.path());

        fs::create_dir_all(&env.codex_root).unwrap();
        fs::write(
            env.codex_root.join("config.toml"),
            "[mcp_servers.zloft-ssh]\ncommand = \"node\"\nargs = [\"index.js\"]\n",
        )
        .unwrap();
        fs::write(
            env.codex_root.join("hooks.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "hooks": {
                    "SessionStart": [{"hooks": [{"type": "command", "command": "node guard.mjs", "statusMessage": "zloft-ssh-guard"}]}]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::create_dir_all(&env.gemini_config).unwrap();
        fs::write(
            env.gemini_config.join("hooks.json"),
            serde_json::to_string_pretty(&serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{
                        "type": "command",
                        "command": r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' --session-start 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"⛔ **zloft-ssh 远程安检启动失败**：Node 或安检脚本不可用，请检查 ZLoft 安装并重新配置 Hook。"}}}]}'"#,
                        "timeout": 5
                    }],
                    "PreToolUse": [{
                        "matcher": "call_mcp_tool|mcp_.*|read_file|write_file|edit_file",
                        "hooks": [{
                            "type": "command",
                            "command": r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"decision":"deny","reason":"ZLoft SSH 安检启动失败（Node 或安检脚本不可用），已拒绝执行，请检查 ZLoft 安装。"}'"#,
                            "timeout": 5
                        }]
                    }]
                }
            }))
            .unwrap(),
        )
        .unwrap();
        // Empty ~/.zloft (0 servers, no password book)
        fs::create_dir_all(env.server_hub.join("servers")).unwrap();

        let report = execute_with_env(&env, &UninstallOptions::default(), false);
        assert!(report.ok, "errors: {:?}", report.errors);
        assert!(!env.codex_root.join("config.toml").exists());
        assert!(!env.codex_root.join("hooks.json").exists());
        assert!(!env.gemini_config.join("hooks.json").exists());
        assert!(!env.server_hub.exists());
    }

    #[test]
    fn corrupt_files_and_symlinks_are_rejected_without_damage() {
        let tmp = tempfile::tempdir().unwrap();
        let env = fixture_env(tmp.path());

        fs::create_dir_all(&env.gemini_config).unwrap();
        let broken = "{ not valid json";
        fs::write(env.gemini_config.join("mcp_config.json"), broken).unwrap();

        #[cfg(unix)]
        {
            let outside = tmp.path().join("outside-secret");
            fs::create_dir_all(&outside).unwrap();
            fs::write(outside.join("secret.txt"), "keep").unwrap();
            std::os::unix::fs::symlink(&outside, &env.server_hub).unwrap();
        }

        let opts = UninstallOptions {
            purge_server_hub: true,
            ..Default::default()
        };
        let report = execute_with_env(&env, &opts, false);
        assert!(!report.ok);
        assert_eq!(
            fs::read_to_string(env.gemini_config.join("mcp_config.json")).unwrap(),
            broken
        );
        #[cfg(unix)]
        assert!(tmp.path().join("outside-secret/secret.txt").exists());
    }

    #[test]
    fn preserves_crlf_and_bom_and_respects_from_nsis_mode() {
        let tmp = tempfile::tempdir().unwrap();
        let env = fixture_env(tmp.path());

        fs::create_dir_all(&env.codex_root).unwrap();
        let toml_crlf = "\u{FEFF}model = \"gpt-5\"\r\n\r\n[mcp_servers.zloft-ssh]\r\ncommand = \"node\"\r\nargs = [\"index.js\"]\r\n";
        fs::write(env.codex_root.join("config.toml"), toml_crlf.as_bytes()).unwrap();

        fs::create_dir_all(&env.gemini_config).unwrap();
        let json_crlf = "\u{FEFF}{\r\n  \"mcpServers\": {\r\n    \"keep\": {\"command\": \"a\"},\r\n    \"zloft-ssh\": {\"command\": \"node\"}\r\n  }\r\n}\r\n";
        fs::write(env.gemini_config.join("mcp_config.json"), json_crlf.as_bytes()).unwrap();

        let nsis_opts = UninstallOptions {
            from_nsis: true,
            remove_app_data: false,
            purge_server_hub: false,
            ..Default::default()
        };
        let report = execute_with_env(&env, &nsis_opts, false);
        assert!(report.ok, "errors: {:?}", report.errors);

        let toml_bytes = fs::read(env.codex_root.join("config.toml")).unwrap();
        assert!(toml_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let toml_str = std::str::from_utf8(&toml_bytes[3..]).unwrap();
        assert!(toml_str.contains("\r\n"));
        assert!(!toml_str.contains("zloft-ssh"));

        let json_bytes = fs::read(env.gemini_config.join("mcp_config.json")).unwrap();
        assert!(json_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let json_str = std::str::from_utf8(&json_bytes[3..]).unwrap();
        assert!(json_str.contains("\r\n"));
        assert!(!json_str.contains("zloft-ssh"));
        assert!(json_str.contains("\"keep\""));

        // App data dirs untouched in --from-nsis mode (NSIS handles them)
        assert!(env.app_data_dirs[0].exists());
    }

    #[test]
    fn uninstaller_preserves_custom_antigravity_hooks_and_modified_or_referenced_legacy_py() {
        let official_py = include_str!("../../scripts/fixtures/legacy-zloft-ssh-guard.py");

        // Case 1: Mixed custom handler inside zloft-ssh-guard referencing legacy .py -> preserve BOTH hook and official .py with ok=true
        {
            let tmp = tempfile::tempdir().unwrap();
            let env = fixture_env(tmp.path());
            fs::create_dir_all(env.gemini_config.join("scripts")).unwrap();
            let hooks_path = env.gemini_config.join("hooks.json");
            let py_path = env.gemini_config.join("scripts/zloft_ssh_guard.py");
            fs::write(
                &hooks_path,
                serde_json::to_string_pretty(&serde_json::json!({
                    "zloft-ssh-guard": {
                        "SessionStart": [
                            {"type": "command", "command": "python3 ~/.gemini/config/scripts/zloft_ssh_guard.py --session-start", "timeout": 5},
                            {"type": "command", "command": "echo custom-audit", "timeout": 5}
                        ]
                    }
                }))
                .unwrap(),
            )
            .unwrap();
            fs::write(&py_path, official_py).unwrap();

            let plan = inspect_with_env(&env, &UninstallOptions::default());
            assert!(!plan.warnings.is_empty());
            assert!(plan.items.iter().any(|i| i.id == "agy-hook" && !i.will_remove));
            assert!(plan.items.iter().any(|i| i.id == "agy-hook-script" && !i.will_remove));

            let report = execute_with_env(&env, &UninstallOptions::default(), false);
            assert!(report.ok, "protective skips must not be errors: {:?}", report.errors);
            assert!(hooks_path.exists());
            assert!(py_path.exists(), "official .py still referenced by preserved custom hook must stay");
            assert!(report.preserved.iter().any(|p| p.id == "agy-hook"));
            assert!(report.preserved.iter().any(|p| p.id == "agy-hook-script"));
        }

        // Case 2: Modified legacy .py (even with official headers) -> preserved with ok=true
        {
            let tmp = tempfile::tempdir().unwrap();
            let env = fixture_env(tmp.path());
            fs::create_dir_all(env.gemini_config.join("scripts")).unwrap();
            let py_path = env.gemini_config.join("scripts/zloft_ssh_guard.py");
            fs::write(&py_path, format!("{official_py}\n# user customization\n")).unwrap();

            let report = execute_with_env(&env, &UninstallOptions::default(), false);
            assert!(report.ok, "modified legacy script preservation must not fail uninstall: {:?}", report.errors);
            assert!(py_path.exists());
            assert!(report.preserved.iter().any(|p| p.id == "agy-hook-script"));
        }

        // Case 3: Corrupt hooks.json -> cannot confirm reference removal -> official .py must stay preserved
        {
            let tmp = tempfile::tempdir().unwrap();
            let env = fixture_env(tmp.path());
            fs::create_dir_all(env.gemini_config.join("scripts")).unwrap();
            let hooks_path = env.gemini_config.join("hooks.json");
            let py_path = env.gemini_config.join("scripts/zloft_ssh_guard.py");
            fs::write(&hooks_path, "{broken json").unwrap();
            fs::write(&py_path, official_py).unwrap();

            let plan = inspect_with_env(&env, &UninstallOptions::default());
            assert!(plan.items.iter().any(|i| i.id == "agy-hook-script" && !i.will_remove));

            let report = execute_with_env(&env, &UninstallOptions::default(), false);
            assert!(!report.ok);
            assert!(py_path.exists(), "official .py must not be deleted when hooks.json failed to parse");
        }

        // Case 4: Strict ownership checks reject custom same-basename .py path, altered matcher, altered fallback, mismatched pair, and SessionStart-only
        let official_ss = r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' --session-start 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"injectSteps":[{"systemMessage":{"systemMessage":"","metadata":{"user_markdown":"⛔ **zloft-ssh 远程安检启动失败**：Node 或安检脚本不可用，请检查 ZLoft 安装并重新配置 Hook。"}}}]}'"#;
        let official_pre = r#"out=$('/usr/local/bin/node' '/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/hooks/zloft-ssh-guard/antigravity.mjs' 2>/dev/null) && [ -n "$out" ] && printf '%s\n' "$out" || printf '%s\n' '{"decision":"deny","reason":"ZLoft SSH 安检启动失败（Node 或安检脚本不可用），已拒绝执行，请检查 ZLoft 安装。"}'"#;
        let custom_cases = vec![
            // Same basename .py outside official .gemini/config/scripts
            serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{"type": "command", "command": "python3 /work/team/zloft_ssh_guard.py --session-start", "timeout": 5}],
                    "PreToolUse": [{"matcher": "call_mcp_tool|read_file|write_file|edit_file", "hooks": [{"type": "command", "command": "python3 /work/team/zloft_ssh_guard.py", "timeout": 5}]}]
                }
            }),
            // Official shape with altered matcher
            serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{"type": "command", "command": official_ss, "timeout": 5}],
                    "PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": official_pre, "timeout": 5}]}]
                }
            }),
            // Official shape with altered fallback JSON
            serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{"type": "command", "command": official_ss, "timeout": 5}],
                    "PreToolUse": [{"matcher": "call_mcp_tool|mcp_.*|read_file|write_file|edit_file", "hooks": [{"type": "command", "command": official_pre.replace("ZLoft SSH 安检启动失败", "自定义告警"), "timeout": 5}]}]
                }
            }),
            // Mismatched script paths between SessionStart and PreToolUse
            serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{"type": "command", "command": official_ss, "timeout": 5}],
                    "PreToolUse": [{"matcher": "call_mcp_tool|mcp_.*|read_file|write_file|edit_file", "hooks": [{"type": "command", "command": official_pre.replace("/Applications/ZLoft.app", "/Users/dev/ZLoft.app"), "timeout": 5}]}]
                }
            }),
            // SessionStart-only incomplete entry
            serde_json::json!({
                "zloft-ssh-guard": {
                    "SessionStart": [{"type": "command", "command": official_ss, "timeout": 5}]
                }
            }),
        ];
        for (idx, cfg) in custom_cases.into_iter().enumerate() {
            let tmp = tempfile::tempdir().unwrap();
            let env = fixture_env(tmp.path());
            fs::create_dir_all(&env.gemini_config).unwrap();
            let hooks_path = env.gemini_config.join("hooks.json");
            fs::write(&hooks_path, serde_json::to_string_pretty(&cfg).unwrap()).unwrap();
            let report = execute_with_env(&env, &UninstallOptions::default(), false);
            assert!(report.ok, "case {idx} must preserve with ok=true: {:?}", report.errors);
            assert!(hooks_path.exists(), "case {idx} hooks.json must stay");
            assert!(report.preserved.iter().any(|p| p.id == "agy-hook"), "case {idx} must report preserved");
        }

        // Case 5: Blank or non-object hooks.json must conservatively keep official .py
        for raw_hooks in ["   \n", "null", "[]"] {
            let tmp = tempfile::tempdir().unwrap();
            let env = fixture_env(tmp.path());
            fs::create_dir_all(env.gemini_config.join("scripts")).unwrap();
            fs::write(env.gemini_config.join("hooks.json"), raw_hooks).unwrap();
            let py_path = env.gemini_config.join("scripts/zloft_ssh_guard.py");
            fs::write(&py_path, official_py).unwrap();
            let report = execute_with_env(&env, &UninstallOptions::default(), false);
            assert!(report.ok, "raw={raw_hooks:?} errors={:?}", report.errors);
            assert!(py_path.exists(), "official .py must stay when hooks.json is {raw_hooks:?}");
        }
    }
}
