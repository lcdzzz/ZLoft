use crate::{hub, library::Result, server_hub};
use serde::{de, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use toml_edit::{Array, DocumentMut, Item, Table, Value};
use uuid::Uuid;

const SERVER_KEY: &str = "zloft-ssh";
const MAX_CONFIG_BYTES: u64 = 5 * 1024 * 1024;
const MAX_SKILL_BYTES: u64 = 512 * 1024;
const EXPECTED_TOOLS: [&str; 6] = [
    "host_exec",
    "host_inspect",
    "host_job",
    "host_list",
    "host_read",
    "host_transfer",
];
const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

pub struct AgentSetupState {
    pub custom_node: Mutex<Option<PathBuf>>,
    pub write_lock: Mutex<()>,
}

impl AgentSetupState {
    pub fn new() -> Self {
        Self {
            custom_node: Mutex::new(None),
            write_lock: Mutex::new(()),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentClient {
    Codex,
    Antigravity,
    Workbuddy,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkbuddyTarget {
    Workbuddy,
    WorkbuddyAi,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCheckInfo {
    pub found: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub meets_baseline: bool,
    pub custom_selected: bool,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpEntryInfo {
    pub found: bool,
    pub path: Option<String>,
    pub source: String,
    pub blocked: bool,
    pub warning: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillAssetInfo {
    pub found: bool,
    pub markdown_path: Option<String>,
    pub zip_path: Option<String>,
    pub content: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerHubCheckInfo {
    pub path: String,
    pub exists: bool,
    pub writable: bool,
    pub blocked_reason: Option<String>,
    pub server_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvPair {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawMcpFields {
    pub server_name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<EnvPair>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientCandidatePath {
    pub id: String,
    pub label: String,
    pub path: String,
    pub exists: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSetupStatus {
    pub client: AgentClient,
    pub display_name: String,
    pub detected: bool,
    pub config_path: String,
    pub config_format: String,
    pub config_candidates: Vec<ClientCandidatePath>,
    pub selected_candidate: Option<String>,
    pub config_ambiguous: bool,
    pub mcp_state: String,
    pub mcp_state_detail: String,
    pub mcp_diff_fields: Vec<String>,
    pub can_auto_write_mcp: bool,
    pub skill_target_path: String,
    pub skill_state: String,
    pub skill_state_detail: String,
    pub can_auto_write_skill: bool,
    pub skill_manual_zip: bool,
    pub config_preview: String,
    pub full_new_file_preview: String,
    pub raw_fields: Option<RawMcpFields>,
    pub snapshot_fingerprint: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSetupInspection {
    pub platform: String,
    pub app_version: String,
    pub node: NodeCheckInfo,
    pub mcp_entry: McpEntryInfo,
    pub skill_asset: SkillAssetInfo,
    pub server_hub: ServerHubCheckInfo,
    pub clients: Vec<ClientSetupStatus>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub tools: Vec<String>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyAgentSetupInput {
    pub client: AgentClient,
    pub install_mcp: bool,
    pub install_skill: bool,
    pub workbuddy_target: Option<WorkbuddyTarget>,
    pub expected_fingerprint: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyItemResult {
    pub status: String,
    pub path: Option<String>,
    pub backup_path: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyAgentSetupResult {
    pub ok: bool,
    pub skill: ApplyItemResult,
    pub mcp: ApplyItemResult,
    pub next_steps: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PlannedMcp {
    command: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
}

#[derive(Debug, PartialEq, Eq)]
enum ConfigMergePlan {
    AlreadyMatched {
        detail: String,
    },
    Write {
        new_bytes: Vec<u8>,
        detail: String,
    },
    Conflict {
        detail: String,
        diff_fields: Vec<String>,
    },
    InvalidFile {
        detail: String,
    },
    Blocked {
        detail: String,
    },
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

fn env_var_ci(name: &str) -> Option<String> {
    env::vars_os()
        .find(|(k, _)| k.to_string_lossy().eq_ignore_ascii_case(name))
        .and_then(|(_, v)| v.into_string().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn format_portable_path(path: &Path) -> Result<String> {
    let resolved = crate::platform::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved
        .to_str()
        .ok_or_else(|| "路径包含无法转换为 UTF-8 的字符，请改用手工配置。".to_owned())?;
    if text.starts_with(r"\\") || text.starts_with("//") {
        return Err("暂不支持自动写入 UNC 网络路径或设备路径，请改用手工配置。".into());
    }
    if cfg!(windows) {
        if text.len() >= 3
            && text.as_bytes()[0].is_ascii_alphabetic()
            && text.as_bytes()[1] == b':'
            && (text.as_bytes()[2] == b'\\' || text.as_bytes()[2] == b'/')
        {
            return Ok(text.replace('\\', "/"));
        }
        return Err("Windows 路径必须为常规本地盘符绝对路径。".into());
    }
    Ok(text.to_owned())
}

fn windows_runtime_env() -> Result<Vec<(String, String)>> {
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    let system_root = env_var_ci("SystemRoot")
        .filter(|s| Path::new(s).is_absolute())
        .ok_or_else(|| "无法读取有效的 Windows SystemRoot 环境变量。".to_owned())?;
    let comspec = env_var_ci("ComSpec")
        .filter(|s| Path::new(s).is_absolute() && Path::new(s).is_file())
        .unwrap_or_else(|| {
            PathBuf::from(&system_root)
                .join("System32")
                .join("cmd.exe")
                .to_string_lossy()
                .into_owned()
        });
    Ok(vec![
        ("SYSTEMROOT".to_owned(), system_root),
        ("COMSPEC".to_owned(), comspec),
    ])
}

fn resolve_mcp_entry(resources: &Path) -> McpEntryInfo {
    let env_override = hub::setting("SSH_MCP_ENTRY");
    if let Some(bundled) = server_hub::find_bundled_mcp_entry(resources) {
        let canonical = crate::platform::canonicalize(&bundled).unwrap_or(bundled);
        let path_str = canonical.to_string_lossy().into_owned();
        let mut warning = None;
        #[allow(unused_mut)]
        let mut blocked = false;
        #[cfg(target_os = "macos")]
        {
            if path_str.starts_with("/Volumes/") || path_str.contains("/AppTranslocation/") {
                blocked = true;
                warning = Some(
                    "检测到当前正从磁盘映像（DMG）或临时隔离目录运行 ZLoft，请先将 ZLoft.app 移至固定目录（如 Applications）后重新打开再接入。".into(),
                );
            } else if let Ok(home) = hub::home() {
                let downloads = home.join("Downloads");
                if canonical.starts_with(&downloads) {
                    warning = Some(
                        "当前 ZLoft.app 位于 Downloads 目录；建议移至固定目录后再接入，避免日后移动导致客户端配置失效。".into(),
                    );
                }
            }
        }
        if let Some(over) = env_override {
            let extra = format!(
                "当前进程设置了 ZLOFT_SSH_MCP_ENTRY/ZNOTE_SSH_MCP_ENTRY（{over}），接入将严格使用安装包内置入口，忽略临时覆盖。"
            );
            warning = Some(match warning {
                Some(prev) => format!("{prev} {extra}"),
                None => extra,
            });
        }
        return McpEntryInfo {
            found: true,
            path: Some(path_str),
            source: "bundled".into(),
            blocked,
            warning,
        };
    }

    #[cfg(debug_assertions)]
    {
        if let Some(dev_entry) = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("mcp/ssh-server/dist/index.js"))
            .filter(|p| p.is_file())
        {
            return McpEntryInfo {
                found: true,
                path: Some(dev_entry.to_string_lossy().into_owned()),
                source: "dev".into(),
                blocked: false,
                warning: Some(
                    "当前处于本地开发模式（未打包 release 资源），预览与探测使用仓库编译产物。".into(),
                ),
            };
        }
    }

    McpEntryInfo {
        found: false,
        path: None,
        source: "missing".into(),
        blocked: true,
        warning: Some(
            "未找到安装包内置的 SSH MCP 组件（resources/mcp-ssh-server/dist/index.js），请重新下载安装最新版 ZLoft。".into(),
        ),
    }
}

fn resolve_skill_asset(resources: &Path) -> SkillAssetInfo {
    #[allow(unused_mut)]
    let (mut md_path, zip_path) = server_hub::find_bundled_skill_paths(resources);
    #[cfg(debug_assertions)]
    if md_path.is_none() {
        let dev_md = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.join("agent-assets/skills/zloft-ssh/SKILL.md"))
            .filter(|p| p.is_file());
        if dev_md.is_some() {
            md_path = dev_md;
        }
    }
    let content = md_path
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok())
        .map(|s| s.replace("\r\n", "\n"));
    SkillAssetInfo {
        found: content.is_some(),
        markdown_path: md_path.map(|p| p.to_string_lossy().into_owned()),
        zip_path: zip_path.map(|p| p.to_string_lossy().into_owned()),
        content,
    }
}

fn count_server_manifests_readonly(hub_dir: &Path) -> usize {
    let servers_dir = hub_dir.join("servers");
    let Ok(entries) = fs::read_dir(servers_dir) else {
        return 0;
    };
    entries
        .filter_map(|e| e.ok())
        .filter(|e| {
            let name = e.file_name();
            let s = name.to_string_lossy();
            !s.starts_with('.')
                && s.ends_with(".md")
                && e.file_type().map(|ft| ft.is_file()).unwrap_or(false)
        })
        .count()
}

fn inspect_server_hub_readonly(home: &Path) -> ServerHubCheckInfo {
    let explicit = hub::setting("SERVER_HUB");
    let space = hub::setting("SPACE");
    match hub::resolve(home, explicit.as_deref(), space.as_deref()) {
        Ok(path) => {
            let exists = path.is_dir();
            let (writable, blocked_reason) = match hub::check(&path, home) {
                Ok(()) => (true, None),
                Err(reason) => (false, Some(reason)),
            };
            let server_count = if exists {
                count_server_manifests_readonly(&path)
            } else {
                0
            };
            ServerHubCheckInfo {
                path: path.to_string_lossy().into_owned(),
                exists,
                writable,
                blocked_reason,
                server_count,
            }
        }
        Err(reason) => ServerHubCheckInfo {
            path: home.join(hub::NEW).to_string_lossy().into_owned(),
            exists: false,
            writable: false,
            blocked_reason: Some(reason),
            server_count: 0,
        },
    }
}

fn inspect_node(custom_node: Option<&Path>) -> NodeCheckInfo {
    if let Some(custom) = custom_node {
        if let Some((ver, semver)) = server_hub::probe_node_version(custom) {
            let ok = semver >= server_hub::MIN_NODE_SEMVER;
            return NodeCheckInfo {
                found: true,
                path: Some(custom.to_string_lossy().into_owned()),
                version: Some(ver.clone()),
                meets_baseline: ok,
                custom_selected: true,
                message: if ok {
                    format!("已选定 Node.js {ver}（满足 22.15+ 基线）")
                } else {
                    format!("已选定 Node.js {ver}，低于 22.15+ 基线，建议升级到最新 Node.js 22 LTS。")
                },
            };
        }
    }
    match server_hub::detect_best_node(None) {
        Some(detected) => {
            let ver = detected.version.clone().unwrap_or_default();
            let ok = detected
                .semver
                .is_some_and(|v| v >= server_hub::MIN_NODE_SEMVER);
            NodeCheckInfo {
                found: true,
                path: Some(detected.path.to_string_lossy().into_owned()),
                version: detected.version,
                meets_baseline: ok,
                custom_selected: false,
                message: if ok {
                    format!("已检测到 Node.js {ver}（满足 22.15+ 基线）")
                } else {
                    format!(
                        "检测到 Node.js {ver}，低于 22.15+ 基线。请安装最新 Node.js 22 LTS 后点击刷新，或手动选择已安装的 node 可执行文件。"
                    )
                },
            }
        }
        None => NodeCheckInfo {
            found: false,
            path: None,
            version: None,
            meets_baseline: false,
            custom_selected: false,
            message: "未检测到本机 Node.js（需要 22.15+）。请前往 nodejs.org 安装 22 LTS 后点击刷新，或手动定位 node 可执行文件。".into(),
        },
    }
}

fn build_planned_mcp(
    node: &NodeCheckInfo,
    entry: &McpEntryInfo,
    hub_info: &ServerHubCheckInfo,
) -> Result<PlannedMcp> {
    if !node.found || !node.meets_baseline {
        return Err(node.message.clone());
    }
    if !entry.found || entry.blocked {
        return Err(entry
            .warning
            .clone()
            .unwrap_or_else(|| "安装包内置 MCP 组件不可用。".into()));
    }
    if !hub_info.writable {
        return Err(hub_info
            .blocked_reason
            .clone()
            .unwrap_or_else(|| "服务器中心目录不可写。".into()));
    }
    let command = format_portable_path(Path::new(node.path.as_deref().unwrap()))?;
    let entry_path = format_portable_path(Path::new(entry.path.as_deref().unwrap()))?;
    let hub_path = format_portable_path(Path::new(&hub_info.path))?;
    let mut env_pairs = vec![("ZLOFT_SERVER_HUB".to_owned(), hub_path)];
    env_pairs.extend(windows_runtime_env()?);
    Ok(PlannedMcp {
        command,
        args: vec![entry_path],
        env: env_pairs,
    })
}

fn format_codex_toml_block(planned: &PlannedMcp) -> String {
    let mut doc = DocumentMut::new();
    let mut mcp_servers = Table::new();
    mcp_servers.set_implicit(true);

    let mut srv = Table::new();
    srv.insert("command", Item::Value(Value::from(planned.command.as_str())));
    let mut args = Array::new();
    for a in &planned.args {
        args.push(a.as_str());
    }
    srv.insert("args", Item::Value(Value::Array(args)));

    let mut env_tbl = Table::new();
    for (k, v) in &planned.env {
        env_tbl.insert(k, Item::Value(Value::from(v.as_str())));
    }
    srv.insert("env", Item::Table(env_tbl));
    mcp_servers.insert(SERVER_KEY, Item::Table(srv));
    doc.insert("mcp_servers", Item::Table(mcp_servers));
    doc.to_string()
}

fn format_json_server_object(planned: &PlannedMcp) -> serde_json::Value {
    let mut env_map = serde_json::Map::new();
    for (k, v) in &planned.env {
        env_map.insert(k.clone(), serde_json::Value::String(v.clone()));
    }
    let mut obj = serde_json::Map::new();
    obj.insert(
        "command".into(),
        serde_json::Value::String(planned.command.clone()),
    );
    obj.insert(
        "args".into(),
        serde_json::Value::Array(
            planned
                .args
                .iter()
                .map(|a| serde_json::Value::String(a.clone()))
                .collect(),
        ),
    );
    obj.insert("env".into(), serde_json::Value::Object(env_map));
    serde_json::Value::Object(obj)
}

fn format_json_new_file(planned: &PlannedMcp) -> String {
    let mut servers = serde_json::Map::new();
    servers.insert(SERVER_KEY.into(), format_json_server_object(planned));
    let mut root = serde_json::Map::new();
    root.insert("mcpServers".into(), serde_json::Value::Object(servers));
    serde_json::to_string_pretty(&serde_json::Value::Object(root)).unwrap_or_default() + "\n"
}

fn format_json_entry_snippet(planned: &PlannedMcp) -> String {
    let mut servers = serde_json::Map::new();
    servers.insert(SERVER_KEY.into(), format_json_server_object(planned));
    serde_json::to_string_pretty(&serde_json::Value::Object(servers)).unwrap_or_default()
}

fn detect_bom_and_text(bytes: &[u8]) -> std::result::Result<(bool, &str), String> {
    if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
        return Err("检测到 UTF-16 编码配置文件，请先转为 UTF-8 后再配置。".into());
    }
    let (has_bom, slice) = if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        (true, rest)
    } else {
        (false, bytes)
    };
    let text =
        std::str::from_utf8(slice).map_err(|_| "配置文件不是有效的 UTF-8 文本，已拒绝自动修改。".to_owned())?;
    Ok((has_bom, text))
}

fn detect_line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn normalize_path_cmp(value: &str) -> String {
    if cfg!(windows) {
        value.replace('\\', "/").to_ascii_lowercase()
    } else {
        value.to_owned()
    }
}

fn compare_planned_fields(
    cmd: Option<&str>,
    args: Option<Vec<String>>,
    env_map: Option<BTreeMap<String, String>>,
    disabled: bool,
    extra_keys: Vec<String>,
    planned: &PlannedMcp,
) -> std::result::Result<(), (String, Vec<String>)> {
    let mut diffs = Vec::new();
    if disabled {
        diffs.push("enabled (当前已禁用)".into());
    }
    match cmd {
        Some(c) if normalize_path_cmp(c) == normalize_path_cmp(&planned.command) => {}
        _ => diffs.push("command".into()),
    }
    let args_match = args.as_ref().is_some_and(|a| {
        a.len() == planned.args.len()
            && a.iter()
                .zip(planned.args.iter())
                .all(|(x, y)| normalize_path_cmp(x) == normalize_path_cmp(y))
    });
    if !args_match {
        diffs.push("args".into());
    }
    let env_ok = env_map.as_ref().is_some_and(|actual| {
        if actual.len() != planned.env.len() {
            return false;
        }
        planned.env.iter().all(|(k, expected)| {
            actual
                .iter()
                .find(|(ak, _)| {
                    if cfg!(windows) {
                        ak.eq_ignore_ascii_case(k)
                    } else {
                        *ak == k
                    }
                })
                .is_some_and(|(_, av)| normalize_path_cmp(av) == normalize_path_cmp(expected))
        })
    });
    if !env_ok {
        diffs.push("env".into());
    }
    for extra in extra_keys {
        diffs.push(format!("{extra} (已有自定义项)"));
    }
    if diffs.is_empty() {
        Ok(())
    } else {
        let detail = format!(
            "已存在同名配置 `{SERVER_KEY}`，以下字段与当前安装包不一致或含自定义设置：{}。为避免覆盖已有配置，请对照下方字段手工更新。",
            diffs.join("、")
        );
        Err((detail, diffs))
    }
}

fn toml_item_to_table_like(item: &Item) -> Option<&dyn toml_edit::TableLike> {
    item.as_table_like()
}

fn plan_codex_toml_merge(existing_bytes: Option<&[u8]>, planned: &PlannedMcp) -> ConfigMergePlan {
    let block = format_codex_toml_block(planned);
    let Some(bytes) = existing_bytes else {
        return ConfigMergePlan::Write {
            new_bytes: block.into_bytes(),
            detail: "尚未存在 config.toml，将新建并写入 zloft-ssh 配置。".into(),
        };
    };

    let (has_bom, text) = match detect_bom_and_text(bytes) {
        Ok(v) => v,
        Err(detail) => return ConfigMergePlan::InvalidFile { detail },
    };

    let doc: DocumentMut = match text.parse() {
        Ok(d) => d,
        Err(err) => {
            return ConfigMergePlan::InvalidFile {
                detail: format!("现有 config.toml 存在语法错误，已拒绝自动写入：{err}"),
            };
        }
    };

    if let Some(mcp_item) = doc.get("mcp_servers") {
        if mcp_item.is_inline_table() {
            return ConfigMergePlan::Blocked {
                detail: "现有 config.toml 中 `mcp_servers` 为闭合内联表（`mcp_servers = { ... }`），无法安全在文末追加表头，请手工编辑该内联表。".into(),
            };
        }
        let Some(mcp_table) = mcp_item.as_table() else {
            return ConfigMergePlan::Blocked {
                detail: "现有 config.toml 中 `mcp_servers` 不是标准 TOML 表结构，请手工编辑。".into(),
            };
        };

        if let Some(existing_srv) = mcp_table.get(SERVER_KEY) {
            let Some(srv_like) = toml_item_to_table_like(existing_srv) else {
                return ConfigMergePlan::Conflict {
                    detail: format!("已存在同名项 `mcp_servers.{SERVER_KEY}`，但结构非标准表，请手工核对。"),
                    diff_fields: vec![SERVER_KEY.into()],
                };
            };
            let cmd = srv_like.get("command").and_then(|i| i.as_str());
            let args = srv_like.get("args").and_then(|i| i.as_array()).and_then(|arr| {
                arr.iter()
                    .map(|v| v.as_str().map(str::to_owned))
                    .collect::<Option<Vec<String>>>()
            });
            let env_map = srv_like
                .get("env")
                .and_then(toml_item_to_table_like)
                .and_then(|et| {
                    let mut map = BTreeMap::new();
                    for (k, v) in et.iter() {
                        map.insert(k.to_owned(), v.as_str()?.to_owned());
                    }
                    Some(map)
                });
            let disabled = srv_like
                .get("enabled")
                .and_then(|i| i.as_bool())
                .is_some_and(|enabled| !enabled);
            let extra_keys: Vec<String> = srv_like
                .iter()
                .map(|(k, _)| k.to_owned())
                .filter(|k| !matches!(k.as_str(), "command" | "args" | "env" | "enabled"))
                .collect();

            return match compare_planned_fields(cmd, args, env_map, disabled, extra_keys, planned) {
                Ok(()) => ConfigMergePlan::AlreadyMatched {
                    detail: "config.toml 中已存在一致的 zloft-ssh 配置，无需重复写入。".into(),
                },
                Err((detail, diff_fields)) => ConfigMergePlan::Conflict {
                    detail,
                    diff_fields,
                },
            };
        }
    }

    let eol = detect_line_ending(text);
    let block_eol = if eol == "\r\n" {
        block.replace('\n', "\r\n")
    } else {
        block
    };
    let mut out = String::with_capacity(text.len() + block_eol.len() + 8);
    if has_bom {
        out.push('\u{FEFF}');
    }
    out.push_str(text);
    if !text.trim().is_empty() {
        if !text.ends_with('\n') {
            out.push_str(eol);
        }
        if !text.ends_with("\n\n") && !text.ends_with("\r\n\r\n") {
            out.push_str(eol);
        }
    }
    out.push_str(&block_eol);

    // Round-trip verify with toml_edit that the appended file parses cleanly and preserves all prior top-level keys.
    let stripped = out.strip_prefix('\u{FEFF}').unwrap_or(&out);
    let reparsed: DocumentMut = match stripped.parse() {
        Ok(d) => d,
        Err(err) => {
            return ConfigMergePlan::Blocked {
                detail: format!("追加后 TOML 复解析未通过，已停止自动写入（请改用手工配置）：{err}"),
            };
        }
    };
    let mut verify_copy = reparsed.clone();
    let had_mcp_servers = doc.contains_key("mcp_servers");
    if let Some(tbl) = verify_copy.get_mut("mcp_servers").and_then(|i| i.as_table_mut()) {
        tbl.remove(SERVER_KEY);
        if !had_mcp_servers && tbl.is_empty() {
            verify_copy.remove("mcp_servers");
        }
    }
    let orig_keys: Vec<String> = doc.iter().map(|(k, _)| k.to_owned()).collect();
    let next_keys: Vec<String> = verify_copy.iter().map(|(k, _)| k.to_owned()).collect();
    if orig_keys != next_keys {
        return ConfigMergePlan::Blocked {
            detail: "TOML 逻辑键一致性复核未通过，已停止自动写入（请改用手工配置）。".into(),
        };
    }

    ConfigMergePlan::Write {
        new_bytes: out.into_bytes(),
        detail: "将在保留现有 config.toml 全部内容与注释的前提下，于文件末尾安全追加 zloft-ssh 配置。".into(),
    }
}

// Strict JSON parser that rejects duplicate object keys at every nesting level.
struct StrictJsonGuard;

impl<'de> Deserialize<'de> for StrictJsonGuard {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct StrictVisitor;
        impl<'de> de::Visitor<'de> for StrictVisitor {
            type Value = StrictJsonGuard;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                write!(f, "valid JSON without duplicate keys")
            }
            fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_str<E>(self, _: &str) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> { Ok(StrictJsonGuard) }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
                while seq.next_element::<StrictJsonGuard>()?.is_some() {}
                Ok(StrictJsonGuard)
            }
            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                let mut keys = HashSet::new();
                while let Some(k) = map.next_key::<String>()? {
                    if !keys.insert(k.clone()) {
                        return Err(de::Error::custom(format!("JSON 存在重复键 `{k}`")));
                    }
                    let _: StrictJsonGuard = map.next_value()?;
                }
                Ok(StrictJsonGuard)
            }
        }
        deserializer.deserialize_any(StrictVisitor)
    }
}

#[derive(Debug)]
enum JsonInsertTarget {
    InsideMcpServers { insert_at: usize, has_entries: bool },
    InsideRoot { insert_at: usize, has_entries: bool },
}

fn skip_json_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

fn scan_json_string(bytes: &[u8], start: usize) -> Option<(usize, String)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => {
                let raw = std::str::from_utf8(&bytes[start..=i]).ok()?;
                let decoded: String = serde_json::from_str(raw).ok()?;
                return Some((i + 1, decoded));
            }
            _ => i += 1,
        }
    }
    None
}

fn skip_json_value(bytes: &[u8], start: usize) -> Option<usize> {
    let i = skip_json_ws(bytes, start);
    let b = *bytes.get(i)?;
    match b {
        b'"' => scan_json_string(bytes, i).map(|(end, _)| end),
        b'{' | b'[' => {
            let mut idx = i + 1;
            let mut depth = 1usize;
            while idx < bytes.len() && depth > 0 {
                match bytes[idx] {
                    b'"' => {
                        let (next, _) = scan_json_string(bytes, idx)?;
                        idx = next;
                    }
                    b'{' | b'[' => {
                        depth += 1;
                        idx += 1;
                    }
                    b'}' | b']' => {
                        depth -= 1;
                        idx += 1;
                    }
                    _ => idx += 1,
                }
            }
            (depth == 0).then_some(idx)
        }
        _ => {
            let mut idx = i;
            while idx < bytes.len()
                && !matches!(bytes[idx], b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n')
            {
                idx += 1;
            }
            (idx > i).then_some(idx)
        }
    }
}

fn find_json_insert_target(text: &str) -> Option<JsonInsertTarget> {
    let bytes = text.as_bytes();
    let mut i = skip_json_ws(bytes, 0);
    if bytes.get(i) != Some(&b'{') {
        return None;
    }
    i = skip_json_ws(bytes, i + 1);
    if bytes.get(i) == Some(&b'}') {
        return Some(JsonInsertTarget::InsideRoot {
            insert_at: i,
            has_entries: false,
        });
    }
    let mut mcp_obj_span: Option<(usize, usize)> = None;
    loop {
        i = skip_json_ws(bytes, i);
        let (after_key, key) = scan_json_string(bytes, i)?;
        i = skip_json_ws(bytes, after_key);
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        let val_start = skip_json_ws(bytes, i + 1);
        let val_end = skip_json_value(bytes, val_start)?;
        if key == "mcpServers" {
            mcp_obj_span = Some((val_start, val_end));
        }
        i = skip_json_ws(bytes, val_end);
        match bytes.get(i) {
            Some(&b',') => i += 1,
            Some(&b'}') => {
                if let Some((ms_start, ms_end)) = mcp_obj_span {
                    if bytes.get(ms_start) != Some(&b'{') || bytes.get(ms_end.checked_sub(1)?) != Some(&b'}') {
                        return None;
                    }
                    let inner = skip_json_ws(bytes, ms_start + 1);
                    let has_entries = inner < ms_end - 1;
                    return Some(JsonInsertTarget::InsideMcpServers {
                        insert_at: ms_end - 1,
                        has_entries,
                    });
                }
                return Some(JsonInsertTarget::InsideRoot {
                    insert_at: i,
                    has_entries: true,
                });
            }
            _ => return None,
        }
    }
}

fn indent_multiline(text: &str, spaces: usize, eol: &str) -> String {
    let pad = " ".repeat(spaces);
    text.lines()
        .enumerate()
        .map(|(idx, line)| if idx == 0 { line.to_owned() } else { format!("{pad}{line}") })
        .collect::<Vec<_>>()
        .join(eol)
}

fn plan_json_mcp_merge(existing_bytes: Option<&[u8]>, planned: &PlannedMcp) -> ConfigMergePlan {
    let Some(bytes) = existing_bytes else {
        return ConfigMergePlan::Write {
            new_bytes: format_json_new_file(planned).into_bytes(),
            detail: "尚未存在配置文件，将新建并写入 zloft-ssh MCP 配置。".into(),
        };
    };

    if bytes.is_empty() {
        return ConfigMergePlan::InvalidFile {
            detail: "现有配置文件为空（0 字节），为避免误覆写未保存文件，请先检查或手工粘贴配置。".into(),
        };
    }

    let (has_bom, text) = match detect_bom_and_text(bytes) {
        Ok(v) => v,
        Err(detail) => return ConfigMergePlan::InvalidFile { detail },
    };

    if text.trim().is_empty() {
        return ConfigMergePlan::InvalidFile {
            detail: "现有配置文件仅含空白字符，已拒绝自动覆盖，请先检查或手工粘贴配置。".into(),
        };
    }

    if let Err(err) = serde_json::from_str::<StrictJsonGuard>(text) {
        return ConfigMergePlan::InvalidFile {
            detail: format!("现有 JSON 存在语法错误、注释、尾逗号或重复键，已拒绝自动覆盖：{err}"),
        };
    }

    let parsed: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(err) => {
            return ConfigMergePlan::InvalidFile {
                detail: format!("现有 JSON 解析失败，已拒绝自动覆盖：{err}"),
            };
        }
    };

    let Some(root_obj) = parsed.as_object() else {
        return ConfigMergePlan::InvalidFile {
            detail: "现有配置文件根节点不是 JSON 对象，已拒绝自动覆盖。".into(),
        };
    };

    if let Some(mcp_val) = root_obj.get("mcpServers") {
        let Some(mcp_obj) = mcp_val.as_object() else {
            return ConfigMergePlan::Blocked {
                detail: "现有配置文件中 `mcpServers` 不是 JSON 对象，请手工编辑。".into(),
            };
        };
        if let Some(srv_val) = mcp_obj.get(SERVER_KEY) {
            let Some(srv_obj) = srv_val.as_object() else {
                return ConfigMergePlan::Conflict {
                    detail: format!("已存在同名项 `mcpServers.{SERVER_KEY}`，且值不是 JSON 对象，请手工核对。"),
                    diff_fields: vec![SERVER_KEY.into()],
                };
            };
            let cmd = srv_obj.get("command").and_then(|v| v.as_str());
            let args = srv_obj.get("args").and_then(|v| v.as_array()).and_then(|arr| {
                arr.iter()
                    .map(|v| v.as_str().map(str::to_owned))
                    .collect::<Option<Vec<String>>>()
            });
            let env_map = srv_obj.get("env").and_then(|v| v.as_object()).and_then(|obj| {
                let mut map = BTreeMap::new();
                for (k, v) in obj {
                    map.insert(k.clone(), v.as_str()?.to_owned());
                }
                Some(map)
            });
            let disabled = srv_obj
                .get("disabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || srv_obj
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .is_some_and(|e| !e);
            let extra_keys: Vec<String> = srv_obj
                .keys()
                .filter(|k| !matches!(k.as_str(), "command" | "args" | "env" | "disabled" | "enabled"))
                .cloned()
                .collect();
            return match compare_planned_fields(cmd, args, env_map, disabled, extra_keys, planned) {
                Ok(()) => ConfigMergePlan::AlreadyMatched {
                    detail: "配置文件中已存在一致的 zloft-ssh 配置，无需重复写入。".into(),
                },
                Err((detail, diff_fields)) => ConfigMergePlan::Conflict {
                    detail,
                    diff_fields,
                },
            };
        }
    }

    let Some(target) = find_json_insert_target(text) else {
        return ConfigMergePlan::Blocked {
            detail: "未能安全定位 JSON 插入位置，请复制下方配置手工合入。".into(),
        };
    };

    let eol = detect_line_ending(text);
    let srv_pretty = serde_json::to_string_pretty(&format_json_server_object(planned)).unwrap_or_default();
    let (insert_at, snippet) = match target {
        JsonInsertTarget::InsideMcpServers {
            insert_at,
            has_entries,
        } => {
            let entry = format!(
                "\"{SERVER_KEY}\": {}",
                indent_multiline(&srv_pretty, 4, eol)
            );
            let prefix = if has_entries { "," } else { "" };
            let trimmed_prefix = text[..insert_at].trim_end();
            let real_pos = trimmed_prefix.len();
            (
                real_pos,
                format!("{prefix}{eol}    {entry}{eol}  "),
            )
        }
        JsonInsertTarget::InsideRoot {
            insert_at,
            has_entries,
        } => {
            let entry = format!(
                "\"{SERVER_KEY}\": {}",
                indent_multiline(&srv_pretty, 4, eol)
            );
            let block = format!("\"mcpServers\": {{{eol}    {entry}{eol}  }}");
            let prefix = if has_entries { "," } else { "" };
            let trimmed_prefix = text[..insert_at].trim_end();
            let real_pos = trimmed_prefix.len();
            (real_pos, format!("{prefix}{eol}  {block}{eol}"))
        }
    };

    let mut merged = String::with_capacity(text.len() + snippet.len() + 8);
    if has_bom {
        merged.push('\u{FEFF}');
    }
    merged.push_str(&text[..insert_at]);
    merged.push_str(&snippet);
    let rest_start = text[insert_at..]
        .find('}')
        .map(|offset| insert_at + offset)
        .unwrap_or(insert_at);
    merged.push_str(&text[rest_start..]);

    let verify_slice = merged.strip_prefix('\u{FEFF}').unwrap_or(&merged);
    if let Err(err) = serde_json::from_str::<StrictJsonGuard>(verify_slice) {
        return ConfigMergePlan::Blocked {
            detail: format!("合并后 JSON 复解析失败，已停止自动写入（请手工配置）：{err}"),
        };
    }
    let Ok(mut reparsed) = serde_json::from_str::<serde_json::Value>(verify_slice) else {
        return ConfigMergePlan::Blocked {
            detail: "合并后 JSON 语义复核失败，已停止自动写入。".into(),
        };
    };
    let had_mcp = root_obj.contains_key("mcpServers");
    if let Some(ms) = reparsed.get_mut("mcpServers").and_then(|v| v.as_object_mut()) {
        ms.remove(SERVER_KEY);
        if !had_mcp && ms.is_empty() {
            if let Some(root_mut) = reparsed.as_object_mut() {
                root_mut.remove("mcpServers");
            }
        }
    }
    if reparsed != parsed {
        return ConfigMergePlan::Blocked {
            detail: "合并前后已有 JSON 字段一致性复核未通过，已停止自动写入。".into(),
        };
    }

    ConfigMergePlan::Write {
        new_bytes: merged.into_bytes(),
        detail: "将在完整保留原 JSON 其他字段与格式的前提下，增量写入 zloft-ssh 配置。".into(),
    }
}

fn check_no_symlink_components(anchor: &Path, target: &Path, expect_dir: bool) -> Result<()> {
    let rel = target
        .strip_prefix(anchor)
        .map_err(|_| format!("目标路径越界：{}", target.display()))?;
    let mut current = anchor.to_path_buf();
    if let Ok(meta) = fs::symlink_metadata(&current) {
        if hub::is_link(&meta) {
            return Err(format!("拒绝操作符号链接目录：{}", current.display()));
        }
    }
    let comps: Vec<Component<'_>> = rel.components().collect();
    for (idx, comp) in comps.iter().enumerate() {
        match comp {
            Component::Normal(part) => current.push(part),
            _ => return Err(format!("目标路径包含非法片段：{}", target.display())),
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if hub::is_link(&meta) {
                    return Err(format!("拒绝写入符号链接或目录联接：{}", current.display()));
                }
                let is_last = idx + 1 == comps.len();
                if is_last && !expect_dir {
                    if !meta.is_file() {
                        return Err(format!("目标路径不是普通文件：{}", current.display()));
                    }
                } else if !meta.is_dir() {
                    return Err(format!("父路径不是有效目录：{}", current.display()));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("无法检查路径 {}：{err}", current.display())),
        }
    }
    Ok(())
}

fn read_bounded_file(anchor: &Path, path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>> {
    check_no_symlink_components(anchor, path, false)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.len() > max_bytes {
                return Err(format!("文件超过大小上限（{} 字节）：{}", max_bytes, path.display()));
            }
            fs::read(path)
                .map(Some)
                .map_err(|e| format!("无法读取文件 {}：{e}", path.display()))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("无法访问文件 {}：{err}", path.display())),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn compute_snapshot_fingerprint(files: &[(&Path, Option<&[u8]>)]) -> String {
    let mut hasher = Sha256::new();
    for (path, content) in files {
        hasher.update(path.to_string_lossy().as_bytes());
        hasher.update(b"\0");
        match content {
            Some(bytes) => {
                hasher.update(b"1");
                hasher.update(sha256_hex(bytes).as_bytes());
            }
            None => hasher.update(b"0"),
        }
        hasher.update(b"\n");
    }
    format!("{:x}", hasher.finalize())
}

fn create_unique_backup(anchor: &Path, target: &Path, raw_bytes: &[u8]) -> Result<PathBuf> {
    let parent = target.parent().ok_or("无法确定备份目录。")?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("无法读取备份文件名。")?;
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let short = &Uuid::new_v4().simple().to_string()[..8];
    let backup_path = parent.join(format!("{name}.zloft.{epoch}-{short}.bak"));
    check_no_symlink_components(anchor, &backup_path, false)?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&backup_path)
        .map_err(|e| format!("创建配置备份失败（已中止修改原文件）：{e}"))?;
    f.write_all(raw_bytes)
        .map_err(|e| format!("写入配置备份失败（已中止修改原文件）：{e}"))?;
    f.sync_all()
        .map_err(|e| format!("同步配置备份失败（已中止修改原文件）：{e}"))?;
    Ok(backup_path)
}

fn write_file_safely(
    anchor: &Path,
    target: &Path,
    new_bytes: &[u8],
    existing_raw: Option<&[u8]>,
    private_mode: bool,
) -> Result<Option<PathBuf>> {
    check_no_symlink_components(anchor, target, false)?;
    let parent = target.parent().ok_or("无法确定写入目录。")?;
    if !parent.exists() {
        #[cfg(unix)]
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        if private_mode {
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(parent)
            .map_err(|e| format!("创建目录 {} 失败：{e}", parent.display()))?;
    }
    check_no_symlink_components(anchor, target, false)?;

    let backup = if let Some(prev) = existing_raw {
        Some(create_unique_backup(anchor, target, prev)?)
    } else {
        None
    };

    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|e| format!("创建临时文件失败：{e}"))?;
    temp.write_all(new_bytes)
        .map_err(|e| format!("写入临时文件失败：{e}"))?;
    if let Ok(meta) = fs::metadata(target) {
        let _ = temp.as_file().set_permissions(meta.permissions());
    } else if private_mode {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = temp
                .as_file()
                .set_permissions(fs::Permissions::from_mode(0o600));
        }
    }
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("刷盘失败：{e}"))?;
    if existing_raw.is_none() {
        temp.persist_noclobber(target)
            .map_err(|e| format!("写入新文件失败（可能已被其他程序创建）：{}", e.error))?;
    } else {
        temp.persist(target)
            .map_err(|e| format!("替换配置文件失败：{}", e.error))?;
    }

    let readback = fs::read(target).map_err(|e| format!("写入后回读校验失败：{e}"))?;
    if readback != new_bytes {
        return Err("写入后回读字节校验不一致，请立即核对备份文件。".into());
    }
    Ok(backup)
}

fn codex_home_dir(home: &Path) -> (PathBuf, PathBuf) {
    if let Some(raw) = env_var_ci("CODEX_HOME") {
        let p = PathBuf::from(&raw);
        if p.is_absolute() {
            return (p.clone(), p);
        }
    }
    (home.to_path_buf(), home.join(".codex"))
}

fn extract_skill_frontmatter_name(raw: &str) -> Option<String> {
    let norm = raw.replace("\r\n", "\n");
    let rest = norm.strip_prefix("---\n")?;
    let end = rest.find("\n---")?;
    for line in rest[..end].lines() {
        if let Some(v) = line.strip_prefix("name:") {
            let trimmed = v.trim().trim_matches('\'').trim_matches('"').trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn find_matching_skill_files(root: &Path, anchor: &Path) -> Result<Vec<PathBuf>> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    check_no_symlink_components(anchor, root, true)?;
    let mut found = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(found);
    };
    for entry in entries.filter_map(|e| e.ok()).take(200) {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if hub::is_link(&meta) || !meta.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        let skill_md = p.join("SKILL.md");
        let Ok(sm) = fs::symlink_metadata(&skill_md) else {
            continue;
        };
        if hub::is_link(&sm) {
            if dir_name == SERVER_KEY {
                return Err(format!("发现受符号链接影响的同名技能目录：{}", skill_md.display()));
            }
            continue;
        }
        if !sm.is_file() || sm.len() > MAX_SKILL_BYTES {
            if dir_name == SERVER_KEY {
                return Err(format!("同名技能文件异常或过大：{}", skill_md.display()));
            }
            continue;
        }
        if dir_name == SERVER_KEY {
            found.push(skill_md);
            continue;
        }
        if let Ok(text) = fs::read_to_string(&skill_md) {
            if extract_skill_frontmatter_name(&text)
                .is_some_and(|n| n.eq_ignore_ascii_case(SERVER_KEY))
            {
                found.push(skill_md);
            }
        }
    }
    Ok(found)
}

fn normalize_lf(raw: &str) -> String {
    raw.replace("\r\n", "\n")
}

struct SkillInspection {
    target_path: PathBuf,
    anchor: PathBuf,
    state: String,
    detail: String,
    can_auto_write: bool,
    manual_zip: bool,
}

fn inspect_client_skill(
    client: AgentClient,
    home: &Path,
    codex_anchor: &Path,
    codex_root: &Path,
    bundled_skill: Option<&str>,
) -> SkillInspection {
    let shared_root = home.join(".agents").join("skills");
    let shared_target = shared_root.join(SERVER_KEY).join("SKILL.md");

    let Some(expected_raw) = bundled_skill else {
        return SkillInspection {
            target_path: shared_target,
            anchor: home.to_path_buf(),
            state: "blocked".into(),
            detail: "安装包内未找到通用 Skill 资源，请重新安装最新版 ZLoft。".into(),
            can_auto_write: false,
            manual_zip: client == AgentClient::Workbuddy,
        };
    };
    let expected = normalize_lf(expected_raw);

    match client {
        AgentClient::Workbuddy => {
            let shared_exists = fs::read_to_string(&shared_target)
                .ok()
                .is_some_and(|s| normalize_lf(&s) == expected);
            let detail = if shared_exists {
                "共享目录 ~/.agents/skills/zloft-ssh 已存在同版技能；WorkBuddy 桌面端不同版本对本地共享目录发现不一致，推荐直接使用下方「定位/保存技能包」在 WorkBuddy「技能 → 添加技能 → 上传技能」中导入 zloft-ssh.zip。".into()
            } else {
                "WorkBuddy 桌面端官方推荐在客户端「技能 → 添加技能 → 上传技能」中导入 zloft-ssh.zip（也可复制正文新建技能），本工具不会自动上传到远端。".into()
            };
            SkillInspection {
                target_path: shared_target,
                anchor: home.to_path_buf(),
                state: "manual_import".into(),
                detail,
                can_auto_write: false,
                manual_zip: true,
            }
        }
        AgentClient::Codex => {
            let compat_root = codex_root.join("skills");
            let mut hits = Vec::new();
            for (root, anchor) in [(&shared_root, home), (&compat_root, codex_anchor)] {
                match find_matching_skill_files(root, anchor) {
                    Ok(list) => hits.extend(list),
                    Err(e) => {
                        return SkillInspection {
                            target_path: shared_target,
                            anchor: home.to_path_buf(),
                            state: "blocked".into(),
                            detail: e,
                            can_auto_write: false,
                            manual_zip: false,
                        };
                    }
                }
            }
            if hits.len() > 1 {
                return SkillInspection {
                    target_path: shared_target,
                    anchor: home.to_path_buf(),
                    state: "conflict_custom".into(),
                    detail: format!(
                        "检测到多处同名 zloft-ssh 技能（{}），为避免重复加载冲突，请先手工清理后再安装。",
                        hits.iter()
                            .map(|p| p.display().to_string())
                            .collect::<Vec<_>>()
                            .join("；")
                    ),
                    can_auto_write: false,
                    manual_zip: false,
                };
            }
            if let Some(only) = hits.first() {
                let same = fs::read_to_string(only)
                    .ok()
                    .is_some_and(|s| normalize_lf(&s) == expected);
                if same {
                    let reused_compat = only != &shared_target;
                    return SkillInspection {
                        target_path: only.clone(),
                        anchor: if reused_compat {
                            codex_anchor.to_path_buf()
                        } else {
                            home.to_path_buf()
                        },
                        state: if reused_compat {
                            "reused_shared".into()
                        } else {
                            "installed_match".into()
                        },
                        detail: if reused_compat {
                            format!("兼容目录已存在相同版本的 zloft-ssh 技能（{}），直接复用，不重复写入。", only.display())
                        } else {
                            "已安装最新通用 zloft-ssh 技能，无需重复写入。".into()
                        },
                        can_auto_write: false,
                        manual_zip: false,
                    };
                }
                return SkillInspection {
                    target_path: only.clone(),
                    anchor: home.to_path_buf(),
                    state: "conflict_custom".into(),
                    detail: format!(
                        "检测到已有自定义版本或旧版 zloft-ssh 技能（{}），已保护不覆盖；如需替换请先备份或手动复制下方正文。",
                        only.display()
                    ),
                    can_auto_write: false,
                    manual_zip: false,
                };
            }
            SkillInspection {
                target_path: shared_target,
                anchor: home.to_path_buf(),
                state: "missing".into(),
                detail: "将安装通用 zloft-ssh 技能到用户级共享目录 ~/.agents/skills/zloft-ssh/SKILL.md（Codex 桌面端自动识别）。".into(),
                can_auto_write: true,
                manual_zip: false,
            }
        }
        AgentClient::Antigravity => {
            let agy_root = home.join(".gemini").join("config").join("skills");
            let agy_target = agy_root.join(SERVER_KEY).join("SKILL.md");
            let agy_hits = match find_matching_skill_files(&agy_root, home) {
                Ok(v) => v,
                Err(e) => {
                    return SkillInspection {
                        target_path: agy_target,
                        anchor: home.to_path_buf(),
                        state: "blocked".into(),
                        detail: e,
                        can_auto_write: false,
                        manual_zip: false,
                    };
                }
            };
            let shared_hits = match find_matching_skill_files(&shared_root, home) {
                Ok(v) => v,
                Err(e) => {
                    return SkillInspection {
                        target_path: agy_target,
                        anchor: home.to_path_buf(),
                        state: "blocked".into(),
                        detail: e,
                        can_auto_write: false,
                        manual_zip: false,
                    };
                }
            };
            if agy_hits.len() > 1 {
                return SkillInspection {
                    target_path: agy_target,
                    anchor: home.to_path_buf(),
                    state: "conflict_custom".into(),
                    detail: "在 ~/.gemini/config/skills 下发现多份同名 zloft-ssh 技能，已停止自动写入。".into(),
                    can_auto_write: false,
                    manual_zip: false,
                };
            }
            if let Some(existing) = agy_hits.first() {
                let same = fs::read_to_string(existing)
                    .ok()
                    .is_some_and(|s| normalize_lf(&s) == expected);
                return if same {
                    SkillInspection {
                        target_path: existing.clone(),
                        anchor: home.to_path_buf(),
                        state: "installed_match".into(),
                        detail: "Antigravity 全局目录已安装同版 zloft-ssh 技能。".into(),
                        can_auto_write: false,
                        manual_zip: false,
                    }
                } else {
                    SkillInspection {
                        target_path: existing.clone(),
                        anchor: home.to_path_buf(),
                        state: "conflict_custom".into(),
                        detail: format!(
                            "Antigravity 目录已存在自定义版本 zloft-ssh 技能（{}），已保留原文件不覆盖。",
                            existing.display()
                        ),
                        can_auto_write: false,
                        manual_zip: false,
                    }
                };
            }
            if let Some(shared) = shared_hits.first() {
                let same = fs::read_to_string(shared)
                    .ok()
                    .is_some_and(|s| normalize_lf(&s) == expected);
                if same {
                    return SkillInspection {
                        target_path: agy_target,
                        anchor: home.to_path_buf(),
                        state: "reused_shared".into(),
                        detail: format!(
                            "共享目录已存在同版 zloft-ssh 技能（{}）；也可选择单独安装到 ~/.gemini/config/skills。",
                            shared.display()
                        ),
                        can_auto_write: true,
                        manual_zip: false,
                    };
                }
            }
            SkillInspection {
                target_path: agy_target,
                anchor: home.to_path_buf(),
                state: "missing".into(),
                detail: "将安装通用 zloft-ssh 技能到 ~/.gemini/config/skills/zloft-ssh/SKILL.md。".into(),
                can_auto_write: true,
                manual_zip: false,
            }
        }
    }
}

fn inspect_single_client(
    client: AgentClient,
    home: &Path,
    planned: Option<&PlannedMcp>,
    planned_err: Option<&str>,
    bundled_skill: Option<&str>,
    workbuddy_override: Option<WorkbuddyTarget>,
) -> ClientSetupStatus {
    let (codex_anchor, codex_root) = codex_home_dir(home);
    let skill_info = inspect_client_skill(client, home, &codex_anchor, &codex_root, bundled_skill);

    let (
        display_name,
        detected,
        anchor,
        config_path,
        config_format,
        config_candidates,
        selected_candidate,
        config_ambiguous,
    ) = match client {
        AgentClient::Codex => {
            let p = codex_root.join("config.toml");
            let detected = codex_root.is_dir();
            (
                "Codex 桌面端 / CLI".to_owned(),
                detected,
                codex_anchor.clone(),
                p,
                "toml".to_owned(),
                Vec::new(),
                None,
                false,
            )
        }
        AgentClient::Antigravity => {
            let dir = home.join(".gemini").join("config");
            let p = dir.join("mcp_config.json");
            let detected = dir.is_dir() || home.join(".gemini").is_dir();
            (
                "Antigravity 桌面端".to_owned(),
                detected,
                home.to_path_buf(),
                p,
                "json".to_owned(),
                Vec::new(),
                None,
                false,
            )
        }
        AgentClient::Workbuddy => {
            let primary_dir = home.join(".workbuddy");
            let primary_path = primary_dir.join("mcp.json");
            let alt_dir = home.join(".workbuddy-ai");
            let alt_path = alt_dir.join("mcp.json");
            let p_exists = primary_path.exists() || primary_dir.is_dir();
            let a_exists = alt_path.exists() || alt_dir.is_dir();
            let candidates = vec![
                ClientCandidatePath {
                    id: "workbuddy".into(),
                    label: "国内官方默认 (~/.workbuddy/mcp.json)".into(),
                    path: primary_path.to_string_lossy().into_owned(),
                    exists: p_exists,
                },
                ClientCandidatePath {
                    id: "workbuddy_ai".into(),
                    label: "其他版本候选 (~/.workbuddy-ai/mcp.json)".into(),
                    path: alt_path.to_string_lossy().into_owned(),
                    exists: a_exists,
                },
            ];
            let ambiguous = workbuddy_override.is_none() && ((p_exists && a_exists) || (!p_exists && a_exists));
            let chosen = match workbuddy_override {
                Some(WorkbuddyTarget::Workbuddy) => (primary_path, "workbuddy".to_owned()),
                Some(WorkbuddyTarget::WorkbuddyAi) => (alt_path, "workbuddy_ai".to_owned()),
                None => {
                    if a_exists && !p_exists {
                        (alt_path, "workbuddy_ai".to_owned())
                    } else {
                        (primary_path, "workbuddy".to_owned())
                    }
                }
            };
            (
                "WorkBuddy 桌面端".to_owned(),
                p_exists || a_exists,
                home.to_path_buf(),
                chosen.0,
                "json".to_owned(),
                candidates,
                Some(chosen.1),
                ambiguous,
            )
        }
    };

    let existing_cfg_res = read_bounded_file(&anchor, &config_path, MAX_CONFIG_BYTES);
    let existing_skill_res = read_bounded_file(&skill_info.anchor, &skill_info.target_path, MAX_SKILL_BYTES);

    let fingerprint = compute_snapshot_fingerprint(&[
        (
            &config_path,
            existing_cfg_res.as_ref().ok().and_then(|o| o.as_deref()),
        ),
        (
            &skill_info.target_path,
            existing_skill_res.as_ref().ok().and_then(|o| o.as_deref()),
        ),
    ]);

    let (config_preview, full_new_file_preview, raw_fields) = match planned {
        Some(p) => {
            let preview = if config_format == "toml" {
                format_codex_toml_block(p)
            } else {
                format_json_entry_snippet(p)
            };
            let full = if config_format == "toml" {
                format_codex_toml_block(p)
            } else {
                format_json_new_file(p)
            };
            let raw = RawMcpFields {
                server_name: SERVER_KEY.into(),
                command: p.command.clone(),
                args: p.args.clone(),
                env: p
                    .env
                    .iter()
                    .map(|(k, v)| EnvPair {
                        key: k.clone(),
                        value: v.clone(),
                    })
                    .collect(),
            };
            (preview, full, Some(raw))
        }
        None => (String::new(), String::new(), None),
    };

    let (mcp_state, mcp_state_detail, mcp_diff_fields, can_auto_write_mcp) = match (planned, existing_cfg_res) {
        (None, _) => (
            "blocked".to_owned(),
            planned_err
                .unwrap_or("运行环境尚未就绪，请先处理上方提示。")
                .to_owned(),
            Vec::new(),
            false,
        ),
        (_, Err(err)) => ("invalid_file".to_owned(), err, Vec::new(), false),
        (Some(p), Ok(existing_bytes)) => {
            let plan = if config_format == "toml" {
                plan_codex_toml_merge(existing_bytes.as_deref(), p)
            } else {
                plan_json_mcp_merge(existing_bytes.as_deref(), p)
            };
            if config_ambiguous {
                (
                    "blocked".to_owned(),
                    "检测到多个或非常规 WorkBuddy 配置目录，请先在 WorkBuddy「插件 → MCP 服务器 → 配置 MCP」中核实实际文件路径后，再在上方显式选定目标或直接复制 JSON。".into(),
                    Vec::new(),
                    false,
                )
            } else {
                match plan {
                    ConfigMergePlan::AlreadyMatched { detail } => {
                        ("configured_match".to_owned(), detail, Vec::new(), false)
                    }
                    ConfigMergePlan::Write { detail, .. } => {
                        ("missing".to_owned(), detail, Vec::new(), true)
                    }
                    ConfigMergePlan::Conflict {
                        detail,
                        diff_fields,
                    } => ("configured_conflict".to_owned(), detail, diff_fields, false),
                    ConfigMergePlan::InvalidFile { detail } => {
                        ("invalid_file".to_owned(), detail, Vec::new(), false)
                    }
                    ConfigMergePlan::Blocked { detail } => {
                        ("blocked".to_owned(), detail, Vec::new(), false)
                    }
                }
            }
        }
    };

    ClientSetupStatus {
        client,
        display_name,
        detected,
        config_path: config_path.to_string_lossy().into_owned(),
        config_format,
        config_candidates,
        selected_candidate,
        config_ambiguous,
        mcp_state,
        mcp_state_detail,
        mcp_diff_fields,
        can_auto_write_mcp,
        skill_target_path: skill_info.target_path.to_string_lossy().into_owned(),
        skill_state: skill_info.state,
        skill_state_detail: skill_info.detail,
        can_auto_write_skill: skill_info.can_auto_write,
        skill_manual_zip: skill_info.manual_zip,
        config_preview,
        full_new_file_preview,
        raw_fields,
        snapshot_fingerprint: fingerprint,
    }
}

pub fn inspect_agent_setup(
    resources: &Path,
    custom_node: Option<&Path>,
    workbuddy_target: Option<WorkbuddyTarget>,
) -> Result<AgentSetupInspection> {
    let home = hub::home()?;
    let node = inspect_node(custom_node);
    let mcp_entry = resolve_mcp_entry(resources);
    let skill_asset = resolve_skill_asset(resources);
    let server_hub = inspect_server_hub_readonly(&home);

    let planned_res = build_planned_mcp(&node, &mcp_entry, &server_hub);
    let planned = planned_res.as_ref().ok();
    let planned_err = planned_res.as_ref().err().map(String::as_str);

    let clients = [
        AgentClient::Codex,
        AgentClient::Antigravity,
        AgentClient::Workbuddy,
    ]
    .into_iter()
    .map(|client| {
        inspect_single_client(
            client,
            &home,
            planned,
            planned_err,
            skill_asset.content.as_deref(),
            if client == AgentClient::Workbuddy {
                workbuddy_target
            } else {
                None
            },
        )
    })
    .collect();

    Ok(AgentSetupInspection {
        platform: platform_name().into(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        node,
        mcp_entry,
        skill_asset,
        server_hub,
        clients,
    })
}

pub fn probe_mcp_server(resources: &Path, custom_node: Option<&Path>) -> McpProbeResult {
    let start = Instant::now();
    let home = match hub::home() {
        Ok(h) => h,
        Err(e) => {
            return McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                tools: Vec::new(),
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(e),
            };
        }
    };
    let node = inspect_node(custom_node);
    let entry = resolve_mcp_entry(resources);
    let hub_info = inspect_server_hub_readonly(&home);
    let planned = match build_planned_mcp(&node, &entry, &hub_info) {
        Ok(p) => p,
        Err(e) => {
            return McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                tools: Vec::new(),
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(e),
            };
        }
    };

    let mut cmd = Command::new(&planned.command);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000000);
    cmd.args(&planned.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NODE_NO_WARNINGS", "1");
    for (k, v) in &planned.env {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                tools: Vec::new(),
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(format!("启动 Node MCP 进程失败：{e}")),
            };
        }
    };

    let stderr_handle = child.stderr.take().map(|mut err_pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err_pipe.by_ref().take(16 * 1024).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).trim().to_owned()
        })
    });

    let stdout_pipe = child.stdout.take();
    let (tx, rx) = mpsc::channel::<std::result::Result<String, String>>();
    if let Some(out) = stdout_pipe {
        std::thread::spawn(move || {
            let mut reader = BufReader::new(out);
            let mut total = 0usize;
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(n) => {
                        total += n;
                        if n > 256 * 1024 || total > 1024 * 1024 {
                            let _ = tx.send(Err("MCP 输出超过安全体积限制".into()));
                            break;
                        }
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("读取 MCP 输出失败：{e}")));
                        break;
                    }
                }
            }
        });
    }

    let deadline = Instant::now() + Duration::from_secs(10);
    let outcome: Result<(String, String, Vec<String>)> = (|| {
        let mut stdin = child.stdin.take().ok_or("无法打开 MCP 标准输入")?;
        let init_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "zloft-setup-probe",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        });
        writeln!(stdin, "{init_req}").map_err(|e| format!("发送 initialize 失败：{e}"))?;
        stdin.flush().map_err(|e| format!("刷新 stdin 失败：{e}"))?;

        let init_msg = recv_jsonrpc_response(&rx, 1, deadline)?;
        if let Some(err) = init_msg.get("error") {
            return Err(format!("initialize 返回错误：{err}"));
        }
        let result = init_msg.get("result").ok_or("initialize 缺少 result")?;
        let info = result.get("serverInfo").ok_or("initialize 缺少 serverInfo")?;
        let server_name = info
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        let server_version = info
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        if server_name != SERVER_KEY {
            return Err(format!("服务端标识异常：期望 {SERVER_KEY}，实际 {server_name}"));
        }
        if server_version != env!("CARGO_PKG_VERSION") {
            return Err(format!(
                "MCP 版本不一致：应用为 {}，实际握手返回 {}",
                env!("CARGO_PKG_VERSION"),
                server_version
            ));
        }

        let notif = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        });
        let list_req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        });
        writeln!(stdin, "{notif}").map_err(|e| format!("发送 initialized 失败：{e}"))?;
        writeln!(stdin, "{list_req}").map_err(|e| format!("发送 tools/list 失败：{e}"))?;
        stdin.flush().map_err(|e| format!("刷新 stdin 失败：{e}"))?;

        let list_msg = recv_jsonrpc_response(&rx, 2, deadline)?;
        if let Some(err) = list_msg.get("error") {
            return Err(format!("tools/list 返回错误：{err}"));
        }
        let tools_arr = list_msg
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(|t| t.as_array())
            .ok_or("tools/list 缺少工具列表")?;
        let mut names: Vec<String> = tools_arr
            .iter()
            .filter_map(|item| item.get("name").and_then(|v| v.as_str()).map(str::to_owned))
            .collect();
        names.sort();
        let mut unique = names.clone();
        unique.dedup();
        let expected: Vec<String> = EXPECTED_TOOLS.iter().map(|s| (*s).to_owned()).collect();
        if unique.len() != names.len() || names != expected {
            return Err(format!("MCP 工具列表与预期不符：{}", names.join(", ")));
        }
        drop(stdin);
        Ok((server_name, server_version, names))
    })();

    let _ = child.kill();
    let _ = child.wait();
    let stderr_text = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    match outcome {
        Ok((server_name, server_version, tools)) => McpProbeResult {
            ok: true,
            server_name: Some(server_name),
            server_version: Some(server_version),
            tools,
            latency_ms: start.elapsed().as_millis() as u64,
            error: None,
        },
        Err(err) => {
            let clean_stderr = if stderr_text.is_empty() {
                String::new()
            } else {
                let first_line = stderr_text.lines().next().unwrap_or("");
                format!("（进程输出：{}）", &first_line.chars().take(160).collect::<String>())
            };
            McpProbeResult {
                ok: false,
                server_name: None,
                server_version: None,
                tools: Vec::new(),
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(format!("{err}{clean_stderr}")),
            }
        }
    }
}

fn recv_jsonrpc_response(
    rx: &mpsc::Receiver<std::result::Result<String, String>>,
    expected_id: u64,
    deadline: Instant,
) -> Result<serde_json::Value> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("MCP 握手超时（10 秒），请检查本机 Node.js 环境是否正常。".into());
        }
        let line = match rx.recv_timeout(deadline - now) {
            Ok(Ok(l)) => l,
            Ok(Err(e)) => return Err(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err("MCP 握手超时（10 秒），请检查本机 Node.js 环境是否正常。".into());
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("MCP 进程在完成握手前意外退出。".into());
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|_| "MCP 输出了非 JSON-RPC 数据，请检查环境。".to_owned())?;
        // Skip JSON-RPC notifications without an id
        let Some(id_val) = msg.get("id") else {
            continue;
        };
        if id_val.as_u64() == Some(expected_id) {
            return Ok(msg);
        }
    }
}

pub fn apply_agent_setup(
    resources: &Path,
    custom_node: Option<&Path>,
    input: ApplyAgentSetupInput,
) -> Result<ApplyAgentSetupResult> {
    if !input.install_mcp && !input.install_skill {
        return Err("请至少勾选一项要写入的内容（MCP 配置或通用技能）。".into());
    }
    let home = hub::home()?;
    let inspection = inspect_agent_setup(resources, custom_node, input.workbuddy_target)?;
    let client_status = inspection
        .clients
        .iter()
        .find(|c| c.client == input.client)
        .ok_or("未知的桌面客户端。")?;

    if client_status.snapshot_fingerprint != input.expected_fingerprint {
        return Err("检测到目标配置文件或技能在预览后发生变化，已停止写入；请刷新预览后重试。".into());
    }

    // Re-check and initialize default missing hub only when explicitly applying MCP.
    if input.install_mcp {
        if !inspection.server_hub.writable {
            return Err(inspection
                .server_hub
                .blocked_reason
                .clone()
                .unwrap_or_else(|| "服务器中心目录不可写。".into()));
        }
        let hub_path = PathBuf::from(&inspection.server_hub.path);
        if !hub_path.exists() {
            let _ = hub::global()?;
        }
    }

    let (codex_anchor, _) = codex_home_dir(&home);
    let config_anchor = if input.client == AgentClient::Codex {
        codex_anchor.clone()
    } else {
        home.clone()
    };
    let config_path = PathBuf::from(&client_status.config_path);
    let skill_path = PathBuf::from(&client_status.skill_target_path);

    // Pre-check BOTH targets before writing either one.
    let skill_bytes_to_write: Option<Vec<u8>> = if input.install_skill {
        if client_status.skill_manual_zip {
            None
        } else if matches!(
            client_status.skill_state.as_str(),
            "installed_match" | "reused_shared"
        ) && input.client != AgentClient::Antigravity
        {
            None
        } else if !client_status.can_auto_write_skill {
            return Err(client_status.skill_state_detail.clone());
        } else {
            check_no_symlink_components(&home, &skill_path, false)?;
            let content = inspection
                .skill_asset
                .content
                .as_deref()
                .ok_or("安装包内缺少通用 Skill 资源。")?;
            Some(content.as_bytes().to_vec())
        }
    } else {
        None
    };

    let mcp_plan_bytes: Option<(Vec<u8>, Option<Vec<u8>>)> = if input.install_mcp {
        if client_status.mcp_state == "configured_match" {
            None
        } else if !client_status.can_auto_write_mcp {
            return Err(client_status.mcp_state_detail.clone());
        } else {
            let planned = build_planned_mcp(
                &inspection.node,
                &inspection.mcp_entry,
                &inspection.server_hub,
            )?;
            let existing = read_bounded_file(&config_anchor, &config_path, MAX_CONFIG_BYTES)?;
            let plan = if client_status.config_format == "toml" {
                plan_codex_toml_merge(existing.as_deref(), &planned)
            } else {
                plan_json_mcp_merge(existing.as_deref(), &planned)
            };
            match plan {
                ConfigMergePlan::Write { new_bytes, .. } => Some((new_bytes, existing)),
                ConfigMergePlan::AlreadyMatched { .. } => None,
                ConfigMergePlan::Conflict { detail, .. }
                | ConfigMergePlan::InvalidFile { detail }
                | ConfigMergePlan::Blocked { detail } => return Err(detail),
            }
        }
    } else {
        None
    };

    // Step 1: Write Skill first (if requested and needed)
    let skill_result = if !input.install_skill {
        ApplyItemResult {
            status: "skipped".into(),
            path: Some(skill_path.to_string_lossy().into_owned()),
            backup_path: None,
            message: "未勾选安装技能。".into(),
        }
    } else if client_status.skill_manual_zip {
        ApplyItemResult {
            status: "manual_import".into(),
            path: inspection.skill_asset.zip_path.clone(),
            backup_path: None,
            message: "WorkBuddy 请通过「技能 → 添加技能 → 上传技能」手动导入 zloft-ssh.zip。".into(),
        }
    } else if let Some(bytes) = skill_bytes_to_write {
        let existing_skill = read_bounded_file(&home, &skill_path, MAX_SKILL_BYTES)?;
        match write_file_safely(&home, &skill_path, &bytes, existing_skill.as_deref(), false) {
            Ok(bak) => ApplyItemResult {
                status: "written".into(),
                path: Some(skill_path.to_string_lossy().into_owned()),
                backup_path: bak.map(|p| p.to_string_lossy().into_owned()),
                message: "通用 zloft-ssh 技能已写入。".into(),
            },
            Err(err) => {
                return Ok(ApplyAgentSetupResult {
                    ok: false,
                    skill: ApplyItemResult {
                        status: "error".into(),
                        path: Some(skill_path.to_string_lossy().into_owned()),
                        backup_path: None,
                        message: format!("写入技能失败（尚未改动 MCP 配置）：{err}"),
                    },
                    mcp: ApplyItemResult {
                        status: "skipped".into(),
                        path: Some(config_path.to_string_lossy().into_owned()),
                        backup_path: None,
                        message: "因前一步失败而未修改 MCP 配置。".into(),
                    },
                    next_steps: vec!["请根据报错检查目录权限后重试。".into()],
                });
            }
        }
    } else {
        ApplyItemResult {
            status: "unchanged".into(),
            path: Some(skill_path.to_string_lossy().into_owned()),
            backup_path: None,
            message: client_status.skill_state_detail.clone(),
        }
    };

    // Step 2: Write MCP config (if requested and needed)
    let mcp_result = if !input.install_mcp {
        ApplyItemResult {
            status: "skipped".into(),
            path: Some(config_path.to_string_lossy().into_owned()),
            backup_path: None,
            message: "未勾选写入 MCP 配置。".into(),
        }
    } else if let Some((new_bytes, existing_raw)) = mcp_plan_bytes {
        match write_file_safely(
            &config_anchor,
            &config_path,
            &new_bytes,
            existing_raw.as_deref(),
            true,
        ) {
            Ok(bak) => {
                // Re-parse written config to confirm syntactic integrity
                let verify_ok = if client_status.config_format == "toml" {
                    detect_bom_and_text(&new_bytes)
                        .ok()
                        .and_then(|(_, t)| t.parse::<DocumentMut>().ok())
                        .is_some()
                } else {
                    detect_bom_and_text(&new_bytes)
                        .ok()
                        .and_then(|(_, t)| serde_json::from_str::<StrictJsonGuard>(t).ok())
                        .is_some()
                };
                if !verify_ok {
                    ApplyItemResult {
                        status: "error".into(),
                        path: Some(config_path.to_string_lossy().into_owned()),
                        backup_path: bak.map(|p| p.to_string_lossy().into_owned()),
                        message: "写入后语法复核异常，请立即对照备份文件检查。".into(),
                    }
                } else {
                    ApplyItemResult {
                        status: "written".into(),
                        path: Some(config_path.to_string_lossy().into_owned()),
                        backup_path: bak.map(|p| p.to_string_lossy().into_owned()),
                        message: "MCP 配置已安全写入（保留原文件其余内容）。".into(),
                    }
                }
            }
            Err(err) => ApplyItemResult {
                status: "error".into(),
                path: Some(config_path.to_string_lossy().into_owned()),
                backup_path: None,
                message: format!("写入 MCP 配置失败：{err}"),
            },
        }
    } else {
        ApplyItemResult {
            status: "unchanged".into(),
            path: Some(config_path.to_string_lossy().into_owned()),
            backup_path: None,
            message: client_status.mcp_state_detail.clone(),
        }
    };

    let ok = skill_result.status != "error" && mcp_result.status != "error";
    let next_steps = match input.client {
        AgentClient::Codex => vec![
            "先保存工作并彻底退出 Codex 桌面端（含系统托盘或后台进程），然后重新打开。".into(),
            "在 Codex 设置 → MCP servers 中确认 zloft-ssh 为已启用状态，并在技能列表确认 zloft-ssh 可见。".into(),
            "新建对话发送：「请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情」。".into(),
        ],
        AgentClient::Antigravity => vec![
            "在 Antigravity 中重载 MCP 服务（Plugins → Installed → MCP Servers）或重开应用。".into(),
            "新建对话发送：「请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情」。".into(),
        ],
        AgentClient::Workbuddy => vec![
            "彻底退出并重新打开 WorkBuddy 桌面端，在「连接器管理 / 插件 → MCP 服务器」中对 zloft-ssh 点击「信任」并启用。".into(),
            "在 WorkBuddy「技能 → 添加技能 → 上传技能」中导入 zloft-ssh.zip 并启用。".into(),
            "新建任务发送：「请使用 zloft-ssh 技能，只调用一次 host_list，仅告诉我服务器数量，不连接主机，不输出主机详情」。".into(),
        ],
    };

    Ok(ApplyAgentSetupResult {
        ok,
        skill: skill_result,
        mcp: mcp_result,
        next_steps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_planned() -> PlannedMcp {
        PlannedMcp {
            command: if cfg!(windows) {
                "C:/Program Files/nodejs/node.exe".into()
            } else {
                "/usr/local/bin/node".into()
            },
            args: vec![if cfg!(windows) {
                "D:/应用/ZLoft/resources/mcp-ssh-server/dist/index.js".into()
            } else {
                "/Applications/ZLoft.app/Contents/Resources/resources/mcp-ssh-server/dist/index.js"
                    .into()
            }],
            env: if cfg!(windows) {
                vec![
                    ("ZLOFT_SERVER_HUB".into(), "C:/Users/张 三/.zloft".into()),
                    ("SYSTEMROOT".into(), r"C:\Windows".into()),
                    ("COMSPEC".into(), r"C:\Windows\System32\cmd.exe".into()),
                ]
            } else {
                vec![("ZLOFT_SERVER_HUB".into(), "/Users/demo/.zloft".into())]
            },
        }
    }

    #[test]
    fn toml_merge_handles_new_existing_bom_crlf_comments_and_multiline_fake_headers() {
        let planned = sample_planned();

        // 1. Missing file -> creates valid TOML
        let plan = plan_codex_toml_merge(None, &planned);
        let ConfigMergePlan::Write { new_bytes, .. } = plan else {
            panic!("expected write for missing file");
        };
        assert!(matches!(
            plan_codex_toml_merge(Some(&new_bytes), &planned),
            ConfigMergePlan::AlreadyMatched { .. }
        ));

        // 2. Existing file with BOM + CRLF + comments + multiline string containing fake [mcp_servers.zloft-ssh]
        let existing = "\u{FEFF}# user comment\r\nmodel = \"gpt-5\"\r\n\r\n[profiles.demo]\r\nnote = \"\"\"\r\n[mcp_servers.zloft-ssh]\r\ncommand = \"fake\"\r\n\"\"\"\r\n\r\n[mcp_servers.other]\r\ncommand = \"echo\" # keep inline comment\r\n";
        let ConfigMergePlan::Write { new_bytes, .. } =
            plan_codex_toml_merge(Some(existing.as_bytes()), &planned)
        else {
            panic!("expected write when fake header is inside multiline string");
        };
        assert!(new_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let text = std::str::from_utf8(&new_bytes[3..]).unwrap();
        assert!(text.contains("# user comment\r\n"));
        assert!(text.contains("# keep inline comment\r\n"));
        assert!(text.contains("[mcp_servers.zloft-ssh]\r\n"));
        // Idempotent second pass
        assert!(matches!(
            plan_codex_toml_merge(Some(&new_bytes), &planned),
            ConfigMergePlan::AlreadyMatched { .. }
        ));
    }

    #[test]
    fn toml_merge_blocks_inline_parent_and_detects_conflicts_and_disabled() {
        let planned = sample_planned();

        // Closed inline parent table
        let inline_parent = "mcp_servers = { other = { command = \"x\" } }\n";
        assert!(matches!(
            plan_codex_toml_merge(Some(inline_parent.as_bytes()), &planned),
            ConfigMergePlan::Blocked { .. }
        ));

        // Quoted existing key with different command -> conflict, never overwrite
        let conflict = "[mcp_servers.\"zloft-ssh\"]\ncommand = \"/old/node\"\nargs = [\"/old/index.js\"]\n";
        let ConfigMergePlan::Conflict { diff_fields, .. } =
            plan_codex_toml_merge(Some(conflict.as_bytes()), &planned)
        else {
            panic!("expected conflict for different existing server");
        };
        assert!(diff_fields.iter().any(|f| f == "command"));

        // Disabled flag must be surfaced and never silently enabled
        let mut disabled_toml = format_codex_toml_block(&planned);
        disabled_toml = disabled_toml.replacen(
            "[mcp_servers.zloft-ssh]\n",
            "[mcp_servers.zloft-ssh]\nenabled = false\n",
            1,
        );
        assert!(matches!(
            plan_codex_toml_merge(Some(disabled_toml.as_bytes()), &planned),
            ConfigMergePlan::Conflict { .. }
        ));

        // Malformed TOML -> invalid file
        assert!(matches!(
            plan_codex_toml_merge(Some(b"[broken\n"), &planned),
            ConfigMergePlan::InvalidFile { .. }
        ));
    }

    #[test]
    fn json_merge_preserves_existing_and_rejects_corrupt_empty_and_duplicate_keys() {
        let planned = sample_planned();

        // Missing file -> new valid JSON
        let ConfigMergePlan::Write { new_bytes, .. } = plan_json_mcp_merge(None, &planned) else {
            panic!("expected write for missing json");
        };
        assert!(matches!(
            plan_json_mcp_merge(Some(&new_bytes), &planned),
            ConfigMergePlan::AlreadyMatched { .. }
        ));

        // Empty / whitespace / JSONC / duplicate keys (including escaped) -> rejected
        for bad in [
            b"".as_slice(),
            b"   \n",
            b"{ /* comment */ }",
            b"[]",
            b"{\"mcpServers\":{},\"mcpServers\":{}}",
            b"{\"mcpServers\":{},\"mcp\\u0053ervers\":{}}",
        ] {
            assert!(
                matches!(
                    plan_json_mcp_merge(Some(bad), &planned),
                    ConfigMergePlan::InvalidFile { .. }
                ),
                "expected invalid for {:?}",
                String::from_utf8_lossy(bad)
            );
        }

        // Existing valid JSON with BOM + CRLF + huge integer + other server
        let existing = "\u{FEFF}{\r\n  \"bigId\": 9007199254740993,\r\n  \"mcpServers\": {\r\n    \"other\": {\r\n      \"command\": \"echo\"\r\n    }\r\n  }\r\n}\r\n";
        let ConfigMergePlan::Write { new_bytes, .. } =
            plan_json_mcp_merge(Some(existing.as_bytes()), &planned)
        else {
            panic!("expected surgical merge into existing mcpServers");
        };
        assert!(new_bytes.starts_with(&[0xEF, 0xBB, 0xBF]));
        let text = std::str::from_utf8(&new_bytes[3..]).unwrap();
        assert!(text.contains("9007199254740993"));
        assert!(text.contains("\"other\""));
        assert!(text.contains("\"zloft-ssh\""));
        assert!(matches!(
            plan_json_mcp_merge(Some(&new_bytes), &planned),
            ConfigMergePlan::AlreadyMatched { .. }
        ));

        // Existing root without mcpServers
        let no_ms = "{\n  \"theme\": \"dark\"\n}\n";
        let ConfigMergePlan::Write { new_bytes, .. } =
            plan_json_mcp_merge(Some(no_ms.as_bytes()), &planned)
        else {
            panic!("expected surgical insert of mcpServers");
        };
        assert!(matches!(
            plan_json_mcp_merge(Some(&new_bytes), &planned),
            ConfigMergePlan::AlreadyMatched { .. }
        ));
    }

    #[test]
    fn write_file_safely_creates_unique_backups_and_blocks_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = root.join("nested").join("config.toml");

        let bak1 = write_file_safely(root, &target, b"first = 1\n", None, true).unwrap();
        assert!(bak1.is_none());
        let bak2 =
            write_file_safely(root, &target, b"second = 2\n", Some(b"first = 1\n"), true).unwrap();
        let bak_path = bak2.expect("expected backup when updating existing file");
        assert_eq!(fs::read(&bak_path).unwrap(), b"first = 1\n");
        assert_eq!(fs::read(&target).unwrap(), b"second = 2\n");

        #[cfg(unix)]
        {
            let link = root.join("nested").join("evil.toml");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(check_no_symlink_components(root, &link, false).is_err());
        }
    }

    #[test]
    fn skill_conflict_and_reuse_detection() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let codex = home.join(".codex");
        let bundled = "---\nname: zloft-ssh\ndescription: test\n---\nbody\n";

        // Initially missing
        let s0 = inspect_client_skill(AgentClient::Codex, home, home, &codex, Some(bundled));
        assert_eq!(s0.state, "missing");
        assert!(s0.can_auto_write);

        // Install into shared dir -> Codex matches, Antigravity sees reused_shared
        let shared = home.join(".agents/skills/zloft-ssh/SKILL.md");
        fs::create_dir_all(shared.parent().unwrap()).unwrap();
        fs::write(&shared, bundled).unwrap();

        let s_codex = inspect_client_skill(AgentClient::Codex, home, home, &codex, Some(bundled));
        assert_eq!(s_codex.state, "installed_match");
        assert!(!s_codex.can_auto_write);

        let s_agy =
            inspect_client_skill(AgentClient::Antigravity, home, home, &codex, Some(bundled));
        assert_eq!(s_agy.state, "reused_shared");

        // Custom edit in shared dir -> conflict_custom protected
        fs::write(&shared, "---\nname: zloft-ssh\n---\ncustom\n").unwrap();
        let s_custom = inspect_client_skill(AgentClient::Codex, home, home, &codex, Some(bundled));
        assert_eq!(s_custom.state, "conflict_custom");
        assert!(!s_custom.can_auto_write);
    }

    #[test]
    fn version_parser_snapshot_fingerprint_and_toml_trailing_subtables() {
        assert_eq!(server_hub::parse_node_version("v22.23.1"), Some((22, 23, 1)));
        assert_eq!(server_hub::parse_node_version("v22.15.0\n"), Some((22, 15, 0)));
        assert_eq!(server_hub::parse_node_version("invalid"), None);
        assert!(server_hub::parse_node_version("v22.15.0").unwrap() >= server_hub::MIN_NODE_SEMVER);
        assert!(server_hub::parse_node_version("v22.14.9").unwrap() < server_hub::MIN_NODE_SEMVER);

        let p = Path::new("config.toml");
        let fp0 = compute_snapshot_fingerprint(&[(p, None)]);
        let fp1 = compute_snapshot_fingerprint(&[(p, Some(b"a = 1"))]);
        let fp2 = compute_snapshot_fingerprint(&[(p, Some(b"a = 2"))]);
        assert_ne!(fp0, fp1);
        assert_ne!(fp1, fp2);

        // Trailing subtable under existing [mcp_servers.zloft-ssh.tools] must be detected as conflict, never truncated
        let planned = sample_planned();
        let with_subtable = format!(
            "{}\n[mcp_servers.zloft-ssh.tools]\nallow = [\"host_list\"]\n",
            format_codex_toml_block(&planned)
        );
        let ConfigMergePlan::Conflict { diff_fields, .. } =
            plan_codex_toml_merge(Some(with_subtable.as_bytes()), &planned)
        else {
            panic!("expected conflict when extra subtable tools exists");
        };
        assert!(diff_fields.iter().any(|f| f.starts_with("tools")));

        // Appending after a trailing [profiles.foo] section must NOT nest into [profiles.foo]
        let trailing_profile = "[profiles.foo]\nmodel = \"o4-mini\"\n";
        let ConfigMergePlan::Write { new_bytes, .. } =
            plan_codex_toml_merge(Some(trailing_profile.as_bytes()), &planned)
        else {
            panic!("expected clean append after trailing profile");
        };
        let doc: DocumentMut = std::str::from_utf8(&new_bytes).unwrap().parse().unwrap();
        assert!(doc["profiles"]["foo"]["model"].as_str() == Some("o4-mini"));
        assert!(doc["profiles"]["foo"].as_table().unwrap().get("command").is_none());
        assert_eq!(
            doc["mcp_servers"]["zloft-ssh"]["command"].as_str(),
            Some(planned.command.as_str())
        );
    }
}
