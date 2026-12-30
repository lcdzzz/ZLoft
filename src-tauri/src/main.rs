#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_setup;
mod hub;
mod knowledge_bases;
mod library;
mod platform;
mod server_hub;
mod ssh_askpass;
mod text_file;
mod uninstaller;
mod vault;

use agent_setup::{
    AgentSetupInspection, AgentSetupState, ApplyAgentSetupInput, ApplyAgentSetupResult,
    McpProbeResult, WorkbuddyTarget,
};
use knowledge_bases::{KnowledgeBaseInfo, KnowledgeBaseInput};
use library::{Attachment, Document, Entry, HistoryItem, Result, SearchHit, TrashItem};
use server_hub::{
    ConnectionTestResult, GitIgnoreStatus, PasswordEntry, PasswordEntryInput, ServerListResult,
    ServerSummary, ServerUpsertInput,
};
use std::{fs, path::PathBuf, sync::Mutex};
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;
use uninstaller::{UninstallOptions, UninstallPlan, UninstallReport};

struct LibraryState {
    preference: PathBuf,
    root: Mutex<Option<PathBuf>>,
}

impl LibraryState {
    fn new(preference: PathBuf) -> Self {
        let root = fs::read_to_string(&preference)
            .ok()
            .and_then(|stored| crate::platform::canonicalize(stored).ok())
            .filter(|path| path.is_dir());
        Self {
            preference,
            root: Mutex::new(root),
        }
    }

    fn recent(&self) -> Vec<String> {
        fs::read(self.preference.with_file_name("library-recent.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn select(&self, folder: PathBuf) -> Result<String> {
        let folder = crate::platform::canonicalize(folder).map_err(|error| error.to_string())?;
        if !folder.is_dir() {
            return Err("请选择一个本地文件夹。".into());
        }
        fs::read_dir(&folder).map_err(|error| error.to_string())?;
        let path = folder.to_str().ok_or("文件夹名称无法读取。")?.to_owned();
        let mut root = self.root.lock().map_err(|error| error.to_string())?;
        if let Some(parent) = self.preference.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut recent = self.recent();
        recent.retain(|item| item != &path);
        if let Some(previous) = root.as_deref().and_then(std::path::Path::to_str) {
            if previous != path && !recent.iter().any(|item| item == previous) {
                recent.insert(0, previous.to_owned());
            }
        }
        recent.insert(0, path.clone());
        recent.truncate(20);
        let bytes = serde_json::to_vec(&recent).map_err(|error| error.to_string())?;
        library::atomic_write(
            &self.preference.with_file_name("library-recent.json"),
            &bytes,
            false,
        )?;
        library::atomic_write(&self.preference, path.as_bytes(), false)?;
        *root = Some(folder);
        Ok(path)
    }

    fn knowledge_bases_file(&self) -> PathBuf {
        self.preference.with_file_name("knowledge-bases.json")
    }

    fn switch(&self, path: String) -> Result<String> {
        let current = self.root.lock().map_err(|error| error.to_string())?.clone();
        let allowed = self.recent().contains(&path)
            || knowledge_bases::is_registered_path(
                &self.knowledge_bases_file(),
                current.as_deref(),
                &path,
            )?;
        if !allowed {
            return Err("请通过文件夹选择器或知识库配置添加此目录。".into());
        }
        self.select(PathBuf::from(path))
    }

    fn remove_recent(&self, path: &str) -> Result<Vec<String>> {
        let current = self
            .root
            .lock()
            .map_err(|error| error.to_string())?
            .as_deref()
            .and_then(std::path::Path::to_str)
            .map(str::to_owned);
        if current.as_deref() == Some(path) {
            return Ok(self.recent());
        }
        let mut recent = self.recent();
        recent.retain(|item| item != path);
        if let Some(parent) = self.preference.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let bytes = serde_json::to_vec(&recent).map_err(|error| error.to_string())?;
        library::atomic_write(
            &self.preference.with_file_name("library-recent.json"),
            &bytes,
            false,
        )?;
        Ok(recent)
    }

    fn with_root<T>(&self, action: impl FnOnce(&std::path::Path) -> Result<T>) -> Result<T> {
        let root = self.root.lock().map_err(|error| error.to_string())?;
        let root = root
            .as_deref()
            .filter(|root| root.is_dir())
            .ok_or("请重新选择笔记库文件夹。")?;
        action(root)
    }

    fn resolve_document_target(&self, path: &str) -> Result<(PathBuf, String, bool)> {
        if let Some(file_name) = path.strip_prefix(server_hub::MANIFEST_PATH_PREFIX) {
            let hub = server_hub::global_hub_dir()?;
            return Ok((hub, format!("servers/{file_name}"), true));
        }
        let root = self.with_root(|root| Ok(root.to_path_buf()))?;
        Ok((root, path.to_owned(), false))
    }
}

#[tauri::command]
fn current_library(state: State<LibraryState>) -> Result<Option<String>> {
    let root = state.root.lock().map_err(|error| error.to_string())?;
    Ok(root
        .as_ref()
        .filter(|root| root.is_dir())
        .map(|root| root.to_string_lossy().into_owned()))
}

#[tauri::command]
async fn select_library(
    app: tauri::AppHandle,
    state: State<'_, LibraryState>,
) -> Result<Option<String>> {
    let folder = app
        .dialog()
        .file()
        .set_title("选择 ZLoft 笔记库")
        .blocking_pick_folder();
    let Some(folder) = folder else {
        return Ok(None);
    };
    let folder = folder.into_path().map_err(|error| error.to_string())?;
    state.select(folder).map(Some)
}

#[tauri::command]
fn recent_libraries(state: State<LibraryState>) -> Vec<String> {
    state.recent()
}

#[tauri::command]
fn switch_library(state: State<LibraryState>, path: String) -> Result<String> {
    state.switch(path)
}

#[tauri::command]
fn remove_recent_library(state: State<LibraryState>, path: String) -> Result<Vec<String>> {
    state.remove_recent(&path)
}

#[tauri::command]
fn reveal_library(state: State<LibraryState>) -> Result<()> {
    state.with_root(|root| platform::open(root, false, "无法打开工作区目录。"))
}

#[tauri::command]
fn list_entries(state: State<LibraryState>) -> Result<Vec<Entry>> {
    state.with_root(library::tree)
}

#[tauri::command]
fn create_entry(
    state: State<LibraryState>,
    parent: String,
    name: String,
    kind: String,
    data: String,
) -> Result<String> {
    state.with_root(|root| library::create(root, &parent, &name, &kind, &data))
}

#[tauri::command]
fn create_untitled(
    state: State<LibraryState>,
    parent: String,
    format: Option<String>,
    data: Option<String>,
) -> Result<String> {
    state.with_root(|root| {
        library::create_untitled(root, &parent, format.as_deref(), data.as_deref())
    })
}

#[tauri::command]
fn read_document(state: State<LibraryState>, path: String) -> Result<Document> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::read(&root, &rel)
}

#[tauri::command]
fn save_document(
    state: State<LibraryState>,
    path: String,
    data: String,
    expected: String,
) -> Result<String> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::save(&root, &rel, &data, &expected)
}

#[tauri::command]
async fn search_library(state: State<'_, LibraryState>, query: String) -> Result<Vec<SearchHit>> {
    let root = state.with_root(|root| Ok(root.to_path_buf()))?;
    tauri::async_runtime::spawn_blocking(move || library::search(&root, &query))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn read_office_search(
    state: State<'_, LibraryState>,
    path: String,
) -> Result<Option<String>> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    let target = library::system_path(&root, &rel)?;
    tauri::async_runtime::spawn_blocking(move || library::office_search_data(&target))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
fn rename_entry(state: State<LibraryState>, path: String, name: String) -> Result<String> {
    let (root, rel, is_server) = state.resolve_document_target(&path)?;
    let renamed = library::rename(&root, &rel, &name)?;
    if is_server {
        Ok(renamed
            .strip_prefix("servers/")
            .map(|f| format!("{}{f}", server_hub::MANIFEST_PATH_PREFIX))
            .unwrap_or(renamed))
    } else {
        Ok(renamed)
    }
}

#[tauri::command]
fn move_entry(state: State<LibraryState>, path: String, parent: String) -> Result<String> {
    state.with_root(|root| library::move_document(root, &path, &parent))
}

#[tauri::command]
fn trash_entry(state: State<LibraryState>, path: String) -> Result<()> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::trash(&root, &rel)
}

#[tauri::command]
fn list_trash(state: State<LibraryState>) -> Result<Vec<TrashItem>> {
    state.with_root(library::list_trash)
}

#[tauri::command]
fn restore_trash(state: State<LibraryState>, id: String) -> Result<String> {
    state.with_root(|root| library::restore_trash(root, &id))
}

#[tauri::command]
fn delete_trash(state: State<LibraryState>, id: String) -> Result<()> {
    state.with_root(|root| library::delete_trash(root, &id))
}

#[tauri::command]
fn clear_trash(state: State<LibraryState>) -> Result<()> {
    state.with_root(library::clear_trash)
}

fn resolve_entry_path(
    root: &std::path::Path,
    relative: &str,
    directory_only: bool,
) -> Result<PathBuf> {
    let target = if relative.is_empty() {
        root.to_path_buf()
    } else {
        library::system_path(root, relative)?
    };
    if directory_only && !target.is_dir() {
        Ok(target.parent().unwrap_or(root).to_path_buf())
    } else {
        Ok(target)
    }
}

#[tauri::command]
fn copy_entry_path(
    state: State<LibraryState>,
    path: String,
    directory_only: bool,
) -> Result<String> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    let target = resolve_entry_path(&root, &rel, directory_only)?;
    let absolute = target.to_string_lossy().into_owned();
    platform::copy_text(&absolute)?;
    Ok(absolute)
}

#[tauri::command]
fn open_system_entry(state: State<LibraryState>, path: String, reveal: bool) -> Result<()> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    let target = library::system_path(&root, &rel)?;
    platform::open(&target, reveal, "无法打开文件。")
}

#[tauri::command]
fn quick_look_entry(state: State<LibraryState>, path: String) -> Result<()> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    let target = library::system_path(&root, &rel)?;
    platform::preview(&target)
}

#[tauri::command]
fn list_history(state: State<LibraryState>, path: String) -> Result<Vec<HistoryItem>> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::history(&root, &rel)
}

#[tauri::command]
fn restore_history(
    state: State<LibraryState>,
    path: String,
    id: String,
    expected: String,
) -> Result<()> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::restore_history(&root, &rel, &id, &expected)
}

#[tauri::command]
fn store_attachment(
    state: State<LibraryState>,
    path: String,
    name: String,
    data: String,
) -> Result<String> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::store_attachment(&root, &rel, &name, &data)
}

#[tauri::command]
fn read_image(state: State<LibraryState>, path: String, link: String) -> Result<Attachment> {
    let (root, rel, _) = state.resolve_document_target(&path)?;
    library::read_image(&root, &rel, &link)
}

#[tauri::command]
fn open_document_link(
    state: State<LibraryState>,
    path: String,
    link: String,
) -> Result<Option<String>> {
    let (root, rel, is_server) = state.resolve_document_target(&path)?;
    let target = library::resolve_link(&root, &rel, &link)?;
    if let Some(document) = library::linked_document(&root, &target) {
        if is_server {
            if let Some(file_name) = document.strip_prefix("servers/") {
                return Ok(Some(format!(
                    "{}{file_name}",
                    server_hub::MANIFEST_PATH_PREFIX
                )));
            }
        }
        return Ok(Some(document));
    }
    platform::open(&target, false, "无法打开附件。")?;
    Ok(None)
}

#[tauri::command]
fn open_external_link(url: String) -> Result<()> {
    if !["https://", "http://", "mailto:"]
        .iter()
        .any(|scheme| url.starts_with(scheme))
    {
        return Err("不支持此类外部链接。".into());
    }
    platform::open(std::path::Path::new(&url), false, "无法打开链接。")
}

#[tauri::command]
fn list_knowledge_bases(state: State<LibraryState>) -> Result<Vec<KnowledgeBaseInfo>> {
    let active = state.root.lock().map_err(|e| e.to_string())?.clone();
    knowledge_bases::list_knowledge_bases(&state.knowledge_bases_file(), active.as_deref())
}

#[tauri::command]
fn save_knowledge_base(
    state: State<LibraryState>,
    input: KnowledgeBaseInput,
) -> Result<KnowledgeBaseInfo> {
    let active = state.root.lock().map_err(|e| e.to_string())?.clone();
    knowledge_bases::save_knowledge_base(&state.knowledge_bases_file(), active.as_deref(), input)
}

#[tauri::command]
fn set_knowledge_base_hidden(
    state: State<LibraryState>,
    id: String,
    hidden: bool,
) -> Result<KnowledgeBaseInfo> {
    let active = state.root.lock().map_err(|e| e.to_string())?.clone();
    knowledge_bases::set_knowledge_base_hidden(
        &state.knowledge_bases_file(),
        active.as_deref(),
        &id,
        hidden,
    )
}

#[tauri::command]
fn delete_knowledge_base(state: State<LibraryState>, id: String) -> Result<()> {
    let active = state.root.lock().map_err(|e| e.to_string())?.clone();
    knowledge_bases::delete_knowledge_base(&state.knowledge_bases_file(), active.as_deref(), &id)
}

#[tauri::command]
fn list_kb_entries(state: State<LibraryState>, path: String) -> Result<Vec<Entry>> {
    let active = state.root.lock().map_err(|e| e.to_string())?.clone();
    knowledge_bases::list_entries_for_kb(&state.knowledge_bases_file(), active.as_deref(), &path)
}

#[tauri::command]
async fn pick_folder_path(app: tauri::AppHandle) -> Result<Option<String>> {
    let folder = app
        .dialog()
        .file()
        .set_title("选择知识库目录")
        .blocking_pick_folder();
    let Some(folder) = folder else {
        return Ok(None);
    };
    let folder = folder.into_path().map_err(|error| error.to_string())?;
    let resolved = crate::platform::canonicalize(&folder).unwrap_or(folder);
    resolved
        .to_str()
        .map(|s| Some(s.to_owned()))
        .ok_or_else(|| "文件夹路径无法读取。".into())
}

#[tauri::command]
fn list_server_envs() -> Result<Vec<String>> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::list_server_envs(&hub)
}
#[tauri::command]
fn add_server_env(env: String) -> Result<Vec<String>> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::add_server_env(&hub, &env)
}

#[tauri::command]
fn remove_server_env(env: String) -> Result<Vec<String>> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::remove_server_env(&hub, &env)
}

#[tauri::command]
fn list_servers() -> Result<Vec<ServerSummary>> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::list_servers(&hub)
}

#[tauri::command]
fn list_servers_report() -> Result<ServerListResult> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::list_servers_with_issues(&hub)
}

#[tauri::command]
fn save_server(input: ServerUpsertInput) -> Result<ServerSummary> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::save_server(&hub, input)
}

#[tauri::command]
fn delete_server(id: String) -> Result<()> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::delete_server(&hub, &id)
}

#[tauri::command]
fn list_password_book() -> Result<Vec<PasswordEntry>> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::list_password_book(&hub)
}

#[tauri::command]
fn save_password_entry(input: PasswordEntryInput) -> Result<PasswordEntry> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::save_password_entry(&hub, input)
}

#[tauri::command]
fn delete_password_entry(id: String) -> Result<()> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::delete_password_entry(&hub, &id)
}

#[tauri::command]
fn check_gitignore_status() -> Result<GitIgnoreStatus> {
    let hub = server_hub::global_hub_dir()?;
    Ok(server_hub::check_gitignore_status(&hub))
}

#[tauri::command]
fn migrate_password_book() -> Result<GitIgnoreStatus> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::migrate_password_book_to_vault(&hub)
}

#[tauri::command]
fn clear_known_host(id: String) -> Result<usize> {
    let hub = server_hub::global_hub_dir()?;
    server_hub::clear_known_host(&hub, &id)
}

#[tauri::command]
async fn pick_private_key_path(app: tauri::AppHandle) -> Result<Option<String>> {
    let mut dialog = app.dialog().file().set_title("选择 SSH 私钥文件");
    if let Ok(home) = hub::home() {
        let ssh_dir = home.join(".ssh");
        if ssh_dir.is_dir() {
            dialog = dialog.set_directory(ssh_dir);
        }
    }
    let file = dialog.blocking_pick_file();
    let Some(file) = file else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|error| error.to_string())?;
    path.to_str()
        .map(|s| Some(s.to_owned()))
        .ok_or_else(|| "私钥路径无法读取。".into())
}

#[tauri::command]
async fn test_server_connection(app: tauri::AppHandle, id: String) -> Result<ConnectionTestResult> {
    let hub = server_hub::global_hub_dir()?;
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        server_hub::test_server_connection(&hub, &id, &resources)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn open_ssh_terminal(id: String) -> Result<()> {
    #[cfg(any(windows, target_os = "macos"))]
    return server_hub::open_terminal(&hub::global()?, &id);
    #[cfg(not(any(windows, target_os = "macos")))]
    Err(format!("当前平台不支持此终端入口：{id}"))
}

#[tauri::command]
async fn inspect_agent_setup(
    app: tauri::AppHandle,
    state: State<'_, AgentSetupState>,
    workbuddy_target: Option<WorkbuddyTarget>,
) -> Result<AgentSetupInspection> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let custom_node = state
        .custom_node
        .lock()
        .map_err(|_| "节点状态锁异常".to_owned())?
        .clone();
    tauri::async_runtime::spawn_blocking(move || {
        agent_setup::inspect_agent_setup(&resources, custom_node.as_deref(), workbuddy_target)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn probe_mcp_server(
    app: tauri::AppHandle,
    state: State<'_, AgentSetupState>,
) -> Result<McpProbeResult> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let custom_node = state
        .custom_node
        .lock()
        .map_err(|_| "节点状态锁异常".to_owned())?
        .clone();
    tauri::async_runtime::spawn_blocking(move || {
        agent_setup::probe_mcp_server(&resources, custom_node.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn apply_agent_setup(
    app: tauri::AppHandle,
    state: State<'_, AgentSetupState>,
    input: ApplyAgentSetupInput,
) -> Result<ApplyAgentSetupResult> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let custom_node = state
        .custom_node
        .lock()
        .map_err(|_| "节点状态锁异常".to_owned())?
        .clone();
    let _guard = state
        .write_lock
        .lock()
        .map_err(|_| "配置写入正忙，请稍后重试。".to_owned())?;
    agent_setup::apply_agent_setup(&resources, custom_node.as_deref(), input)
}

#[tauri::command]
async fn pick_node_binary(
    app: tauri::AppHandle,
    state: State<'_, AgentSetupState>,
) -> Result<Option<String>> {
    #[allow(unused_mut)]
    let mut dialog = app.dialog().file().set_title("选择 Node.js 可执行文件");
    #[cfg(windows)]
    {
        dialog = dialog.add_filter("Node.js (node.exe)", &["exe"]);
    }
    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = file.into_path().map_err(|e| e.to_string())?;
    let verified = tauri::async_runtime::spawn_blocking(move || {
        let Some((ver, _)) = server_hub::probe_node_version(&path) else {
            return Err("所选文件不是有效的本地 Node.js 可执行文件（或版本探测超时）。".to_owned());
        };
        Ok((path, ver))
    })
    .await
    .map_err(|e| e.to_string())??;
    let display = verified.0.to_string_lossy().into_owned();
    *state
        .custom_node
        .lock()
        .map_err(|_| "节点状态锁异常".to_owned())? = Some(verified.0);
    Ok(Some(display))
}

#[tauri::command]
fn open_server_hub_dir() -> Result<String> {
    let hub_dir = hub::global()?;
    crate::platform::open(&hub_dir, false, "无法打开服务器数据目录。")?;
    Ok(hub_dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn reveal_bundled_skill_zip(app: tauri::AppHandle) -> Result<String> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let (_, zip) = server_hub::find_bundled_skill_paths(&resources);
    let zip_path = zip.ok_or_else(|| "未找到随包技能压缩包（zloft-ssh.zip），请重新安装最新版 ZLoft。".to_owned())?;
    crate::platform::open(&zip_path, true, "无法在文件管理器中定位技能包。")?;
    Ok(zip_path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn save_bundled_skill_zip(app: tauri::AppHandle) -> Result<Option<String>> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
    let (_, zip) = server_hub::find_bundled_skill_paths(&resources);
    let zip_path = zip.ok_or_else(|| "未找到随包技能压缩包（zloft-ssh.zip），请重新安装最新版 ZLoft。".to_owned())?;
    let bytes = fs::read(&zip_path).map_err(|e| format!("读取随包技能压缩包失败：{e}"))?;
    let Some(dest) = app
        .dialog()
        .file()
        .set_title("另存 WorkBuddy 技能包")
        .set_file_name("zloft-ssh.zip")
        .add_filter("Skill ZIP", &["zip"])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let dest_path = dest.into_path().map_err(|e| e.to_string())?;
    library::atomic_write(&dest_path, &bytes, false)?;
    Ok(Some(dest_path.to_string_lossy().into_owned()))
}

#[tauri::command]
fn inspect_uninstall_plan(
    app: tauri::AppHandle,
    options: Option<UninstallOptions>,
) -> Result<UninstallPlan> {
    let config = app.path().app_config_dir().ok();
    let env = uninstaller::default_env(config)?;
    let opts = options.unwrap_or_default();
    Ok(uninstaller::inspect_with_env(&env, &opts))
}

#[tauri::command]
async fn execute_uninstall(
    app: tauri::AppHandle,
    options: UninstallOptions,
) -> Result<UninstallReport> {
    let config = app.path().app_config_dir().ok();
    let env = uninstaller::default_env(config)?;

    #[cfg(windows)]
    if options.remove_app_bundle {
        if let Some(ref nsis) = env.nsis_uninstaller_path {
            let purge = options.purge_server_hub;
            uninstaller::launch_windows_nsis_uninstaller(nsis, purge, false)?;
            let plan = uninstaller::inspect_with_env(&env, &options);
            let exit_app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(250));
                exit_app.exit(0);
            });
            return Ok(UninstallReport {
                ok: true,
                dry_run: false,
                launched_external_uninstaller: true,
                scheduled_app_removal: false,
                removed: Vec::new(),
                preserved: Vec::new(),
                errors: Vec::new(),
                preserved_knowledge_bases: plan.preserved_knowledge_bases,
                restart_clients: Vec::new(),
                next_steps: vec![
                    "已启动 Windows 卸载程序（uninstall.exe），ZLoft 将立即退出，请在系统卸载窗口中确认完成清理。".into(),
                ],
            });
        }
    }

    let env_for_run = env.clone();
    let opts_for_run = options.clone();
    let mut report = tauri::async_runtime::spawn_blocking(move || {
        uninstaller::execute_with_env(&env_for_run, &opts_for_run, false)
    })
    .await
    .map_err(|e| e.to_string())?;

    #[cfg(target_os = "macos")]
    if options.remove_app_bundle && report.ok {
        if let Some(ref bundle) = env.app_bundle_path {
            match uninstaller::schedule_macos_app_removal(bundle) {
                Ok(()) => {
                    report.scheduled_app_removal = true;
                    report.removed.push(uninstaller::UninstallStepResult {
                        id: "macos-app-bundle".into(),
                        category: "app_bundle".into(),
                        label: "ZLoft 应用程序包".into(),
                        path: bundle.to_string_lossy().into_owned(),
                        status: "scheduled".into(),
                        message: "已安排在 ZLoft 退出后自动移入废纸篓。".into(),
                    });
                    let exit_app = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(450));
                        exit_app.exit(0);
                    });
                }
                Err(e) => {
                    report.ok = false;
                    report.errors.push(uninstaller::UninstallStepResult {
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
    }

    Ok(report)
}

#[cfg(target_os = "macos")]
fn disable_macos_autocorrect() {
    use objc2_foundation::{NSString, NSUserDefaults};

    let defaults = NSUserDefaults::standardUserDefaults();
    for key in [
        "WebAutomaticSpellingCorrectionEnabled",
        "WebContinuousSpellCheckingEnabled",
        "NSAutomaticSpellingCorrectionEnabled",
        "NSAutomaticCapitalizationEnabled",
        "NSAutomaticInlinePredictionEnabled",
        "NSAutomaticPeriodSubstitutionEnabled",
    ] {
        defaults.setBool_forKey(false, &NSString::from_str(key));
    }
}

#[tauri::command]
fn read_legacy_settings(
    state: State<LibraryState>,
) -> Result<Option<std::collections::BTreeMap<String, String>>> {
    legacy_settings(&state.preference)
}
fn legacy_settings(
    preference: &std::path::Path,
) -> Result<Option<std::collections::BTreeMap<String, String>>> {
    let path = preference.with_file_name("legacy-localstorage-import.json");
    if !hub::exists(&path)? {
        return Ok(None);
    }
    let raw = fs::read(path).map_err(|e| e.to_string())?;
    serde_json::from_slice(&raw)
        .map(Some)
        .map_err(|e| e.to_string())
}
#[tauri::command]
fn confirm_legacy_settings(state: State<LibraryState>) -> Result<()> {
    let path = state
        .preference
        .with_file_name("legacy-localstorage-import.json");
    if !hub::exists(&path)? {
        return Err("导入文件不存在".into());
    }
    let imported = path.with_extension("json.imported");
    if hub::exists(&imported)? {
        return Err("导入确认文件已存在，请核对备份".into());
    }
    fs::rename(&path, imported).map_err(|e| e.to_string())
}
fn main() {
    if ssh_askpass::maybe_run_from_env() {
        return;
    }
    let first_arg = std::env::args_os().nth(1);
    if first_arg.as_deref() == Some(std::ffi::OsStr::new("--migration-session")) {
        if let Err(e) = server_hub::migration_session() {
            eprintln!("{e}");
            std::process::exit(1)
        }
        return;
    }
    if first_arg.as_deref() == Some(std::ffi::OsStr::new("--uninstall")) {
        let rest: Vec<String> = std::env::args().skip(2).collect();
        std::process::exit(uninstaller::run_cli(&rest));
    }
    // Headless diagnostics run before any WebView, preferences or application setup.
    if first_arg.as_deref() == Some(std::ffi::OsStr::new("--resource-probe")) {
        let exe = std::env::current_exe().unwrap();
        let exe = crate::platform::canonicalize(&exe).unwrap_or(exe);
        let resource = exe.parent().unwrap().to_path_buf();
        #[cfg(target_os = "macos")]
        let resource = resource.parent().unwrap().join("Resources");
        let Some(entry) = server_hub::find_mcp_probe_script(Some(&resource)) else {
            eprintln!("resource_probe_missing: {}", resource.display());
            std::process::exit(2)
        };
        if let (Some(root), Some(id)) = (std::env::args_os().nth(2), std::env::args().nth(3)) {
            match server_hub::test_server_connection(std::path::Path::new(&root), &id, &resource) {
                Ok(result) => {
                    println!("{}", serde_json::to_string(&result).unwrap());
                    if !result.ok {
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(2);
                }
            }
            return;
        }
        println!("{}", entry.display());
        return;
    }
    #[cfg(target_os = "macos")]
    disable_macos_autocorrect();

    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(target_os = "macos")]
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(|app| {
            let menu = Menu::default(app)?;
            if let Some(MenuItemKind::Submenu(application)) = menu.items()?.first() {
                let count = application.items()?.len();
                if count > 0 {
                    application.remove_at(count - 1)?;
                }
                let uninstall_item = MenuItem::with_id(
                    app,
                    "zloft-uninstall",
                    "卸载 ZLoft…",
                    true,
                    None::<&str>,
                )?;
                let quit =
                    MenuItem::with_id(app, "zloft-quit", "退出 ZLoft", true, Some("CmdOrCtrl+Q"))?;
                application.append(&uninstall_item)?;
                application.append(&quit)?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "zloft-uninstall" {
                let _ = app.emit("open-uninstall-dialog", ());
            } else if event.id() == "zloft-quit" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.close();
                } else {
                    app.exit(0);
                }
            }
        });
    builder
        .setup(|app| {
            let config = app.path().app_config_dir()?;
            #[cfg(debug_assertions)]
            let config = hub::setting("DEV_CONFIG_DIR")
                .map(|p| hub::expand(&hub::home()?, &p))
                .transpose()
                .map_err(std::io::Error::other)?
                .unwrap_or(config);
            app.manage(LibraryState::new(config.join("library-path")));
            app.manage(AgentSetupState::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_legacy_settings,
            confirm_legacy_settings,
            current_library,
            select_library,
            recent_libraries,
            switch_library,
            remove_recent_library,
            reveal_library,
            list_entries,
            create_entry,
            create_untitled,
            read_document,
            save_document,
            search_library,
            read_office_search,
            rename_entry,
            move_entry,
            trash_entry,
            list_trash,
            restore_trash,
            delete_trash,
            clear_trash,
            copy_entry_path,
            open_system_entry,
            quick_look_entry,
            list_history,
            restore_history,
            store_attachment,
            read_image,
            open_document_link,
            open_external_link,
            list_knowledge_bases,
            save_knowledge_base,
            set_knowledge_base_hidden,
            delete_knowledge_base,
            list_kb_entries,
            pick_folder_path,
            list_server_envs,
            add_server_env,
            remove_server_env,
            list_servers,
            list_servers_report,
            save_server,
            delete_server,
            list_password_book,
            save_password_entry,
            delete_password_entry,
            check_gitignore_status,
            migrate_password_book,
            clear_known_host,
            pick_private_key_path,
            test_server_connection,
            open_ssh_terminal,
            inspect_agent_setup,
            probe_mcp_server,
            apply_agent_setup,
            pick_node_binary,
            open_server_hub_dir,
            reveal_bundled_skill_zip,
            save_bundled_skill_zip,
            inspect_uninstall_plan,
            execute_uninstall,
        ])
        .run(tauri::generate_context!())
        .expect("could not run ZLoft");
}

#[cfg(test)]
mod tests {
    #[test]
    fn null_or_invalid_settings_do_not_look_absent() {
        let d = tempfile::tempdir().unwrap();
        let config = d.path().join("legacy-localstorage-import.json");
        assert!(super::legacy_settings(&config).unwrap().is_none());
        for raw in ["null", "[]", "{", r#"{"theme":false}"#] {
            std::fs::write(&config, raw).unwrap();
            assert!(super::legacy_settings(&config).is_err());
            assert_eq!(std::fs::read_to_string(&config).unwrap(), raw);
        }
    }
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};

    #[test]
    fn switches_between_recent_libraries_and_reopens_the_active_one() {
        let fixture = tempfile::tempdir().unwrap();
        let first = fixture.path().join("工作库");
        let second = fixture.path().join("存档库");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        fs::write(first.join("同名.md"), "工作库正文").unwrap();
        fs::write(second.join("同名.md"), "存档库正文").unwrap();
        let preference = fixture.path().join("config/library-path");
        let state = LibraryState::new(preference.clone());
        let first = state.select(first).unwrap();
        let second = state.select(second).unwrap();
        assert_eq!(state.recent(), [second, first.clone()]);
        assert!(state
            .switch(fixture.path().to_string_lossy().into_owned())
            .is_err());
        state.switch(first.clone()).unwrap();
        let reopened = LibraryState::new(preference);
        assert_eq!(reopened.recent()[0], first);
        assert_eq!(
            reopened
                .with_root(|root| library::search(root, "工作库正文"))
                .unwrap()
                .len(),
            1
        );
        assert!(reopened
            .with_root(|root| library::search(root, "存档库正文"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn searches_past_the_old_result_limit_and_keeps_the_keyword_in_the_excerpt() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path();
        let text = format!("{} 关键词 结果", "前文".repeat(100));
        for number in 0..85 {
            fs::write(root.join(format!("file-{number}.txt")), &text).unwrap();
        }
        fs::write(root.join("关键词.zip"), "archive").unwrap();
        let hits = library::search(root, "关键词").unwrap();
        assert_eq!(hits.len(), 86);
        assert_eq!(
            hits.iter()
                .filter(|hit| hit.content && hit.snippet.contains("关键词"))
                .count(),
            85
        );
        assert!(hits
            .iter()
            .any(|hit| hit.name == "关键词.zip" && !hit.content));
    }

    #[test]
    fn creates_selectable_formats_with_matching_extensions() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        for format in [
            "md",
            "txt",
            "sql",
            "xlsx",
            "csv",
            "tsv",
            "yaml",
            "properties",
            "java",
            "mmd",
            "mermaid",
        ] {
            let path = library::create(root, "", "示例", format, "").unwrap();
            assert_eq!(path, format!("示例.{format}"));
            assert!(root.join(path).exists());
        }
        assert!(library::create(root, "", "错误.txt", "md", "").is_err());
        assert!(!root.join("错误.txt.md").exists());
        for ext in ["xls", "xlsm", "xlsb", "ods"] {
            assert!(library::create(root, "", "旧表", ext, "").is_err());
        }
    }

    #[test]
    fn trash_deletion_is_scoped_and_clear_preserves_live_files() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::write(root.join("one.md"), "one").unwrap();
        fs::write(root.join("two.txt"), "two").unwrap();
        fs::write(root.join("live.md"), "live").unwrap();
        library::trash(root, "one.md").unwrap();
        library::trash(root, "two.txt").unwrap();
        let items = library::list_trash(root).unwrap();
        let first = items.iter().find(|item| item.path == "one.md").unwrap();
        assert!(library::delete_trash(root, "../live.md").is_err());
        library::delete_trash(root, &first.id).unwrap();
        assert_eq!(library::list_trash(root).unwrap().len(), 1);
        library::clear_trash(root).unwrap();
        assert!(library::list_trash(root).unwrap().is_empty());
        assert_eq!(fs::read_to_string(root.join("live.md")).unwrap(), "live");
        assert!(library::system_path(root, "../live.md").is_err());
        assert_eq!(
            library::system_path(root, "live.md").unwrap(),
            root.join("live.md")
        );
    }

    #[test]
    fn library_lists_documents_by_format_in_nested_folders() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::create_dir(root.join("资料")).unwrap();
        let documents = [
            ("资料/笔记.MARKDOWN", "note"),
            ("资料/报表.xlsx", "sheet"),
            ("资料/明细.CSV", "sheet"),
            ("资料/清单.tsv", "sheet"),
            ("资料/旧表.xls", "sheet"),
            ("资料/宏表.xlsm", "sheet"),
            ("资料/二进制表.xlsb", "sheet"),
            ("资料/工作表.ods", "sheet"),
            ("资料/查询.SQL", "text"),
            ("题目.txt", "text"),
            ("资料/配置.yml", "text"),
            ("资料/示例.java", "text"),
            ("资料/图片.png", "image"),
            ("资料/规范.pdf", "pdf"),
            ("资料/需求.docx", "office"),
            ("资料/汇报.ppt", "office"),
            ("资料/交付.zip", "file"),
            ("资料/LICENSE", "file"),
        ];
        for (path, _) in documents {
            fs::write(root.join(path), "包含检索词").unwrap();
        }
        fs::write(root.join("资料/~$报表.xlsx"), "lock").unwrap();

        let tree = library::tree(root).unwrap();
        let entries: Vec<_> = tree
            .iter()
            .filter(|entry| entry.kind != "folder")
            .chain(tree[0].children.iter())
            .map(|entry| (entry.path.as_str(), entry.kind))
            .collect();
        for entry in documents {
            assert!(entries.contains(&entry), "目录缺少 {entry:?}");
        }
        assert_eq!(entries.len(), documents.len());

        let hits = library::search(root, "检索词").unwrap();
        assert!(hits.iter().any(|hit| hit.path == "资料/查询.SQL"));
        assert!(hits.iter().any(|hit| hit.path == "题目.txt"));
        assert!(hits.iter().any(|hit| hit.path == "资料/配置.yml"));
        assert!(!hits.iter().any(|hit| hit.path == "资料/需求.docx"));
        assert_eq!(library::read(root, "资料/需求.docx").unwrap().data, "");
        assert!(library::save(root, "资料/需求.docx", "", "").is_err());
        assert_eq!(
            library::rename(root, "资料/LICENSE", "NOTICE").unwrap(),
            "资料/NOTICE"
        );
    }

    #[test]
    fn text_and_delimited_files_save_and_recover_the_original_version() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let sql = "SELECT '中文查询';\r\n";
        let utf16: Vec<_> = [0xff, 0xfe]
            .into_iter()
            .chain(sql.encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        fs::write(root.join("查询.sql"), &utf16).unwrap();
        let document = library::read(root, "查询.sql").unwrap();
        assert_eq!(document.text.as_deref(), Some(sql));
        assert_eq!(
            library::search(root, "中文查询").unwrap()[0].path,
            "查询.sql"
        );
        let edited = STANDARD.encode("SELECT '已更新';\r\n");
        let version = library::save(root, "查询.sql", &edited, &document.version).unwrap();
        assert!(fs::read(root.join("查询.sql"))
            .unwrap()
            .starts_with(&[0xff, 0xfe]));
        assert_eq!(
            library::read(root, "查询.sql").unwrap().text.as_deref(),
            Some("SELECT '已更新';\r\n")
        );
        assert!(library::save(root, "查询.sql", &edited, &document.version).is_err());
        let history = library::history(root, "查询.sql").unwrap();
        library::restore_history(root, "查询.sql", &history[0].id, &version).unwrap();
        assert_eq!(fs::read(root.join("查询.sql")).unwrap(), utf16);

        for (path, content) in [
            (
                "数据.CSV",
                "\u{feff}编号,说明\r\n001,\"含,逗号\n含制表\t符\"\r\n",
            ),
            ("数据.tsv", "编号\t说明\r\n001\t\"含,逗号\n含制表\t符\"\r\n"),
        ] {
            fs::write(root.join(path), content).unwrap();
            let document = library::read(root, path).unwrap();
            assert_eq!(
                document.text.as_deref(),
                Some(content.trim_start_matches('\u{feff}'))
            );
            let edited = content.replace("001", "002");
            let version = library::save(
                root,
                path,
                &STANDARD.encode(edited.trim_start_matches('\u{feff}')),
                &document.version,
            )
            .unwrap();
            assert_eq!(fs::read_to_string(root.join(path)).unwrap(), edited);
            let history = library::history(root, path).unwrap();
            library::restore_history(root, path, &history[0].id, &version).unwrap();
            assert_eq!(fs::read_to_string(root.join(path)).unwrap(), content);
        }
    }

    #[test]
    fn selected_library_reopens_and_supports_search_and_restore() {
        let workspace = tempfile::tempdir().unwrap();
        let folder = workspace.path().join("library");
        fs::create_dir(&folder).unwrap();
        let configuration = workspace.path().join("config/library-path");
        {
            let state = LibraryState::new(configuration.clone());
            state.select(folder.clone()).unwrap();
            state
                .with_root(|root| {
                    library::create(root, "", "排查记录", "folder", "")?;
                    let path = library::create(
                        root,
                        "排查记录",
                        "登录",
                        "note",
                        &STANDARD.encode("# 初稿"),
                    )?;
                    let old = library::read(root, &path)?;
                    let version =
                        library::save(root, &path, &STANDARD.encode("# 短信模板"), &old.version)?;
                    assert_eq!(library::search(root, "短信").unwrap()[0].path, path);
                    let history = library::history(root, &path)?;
                    library::restore_history(root, &path, &history[0].id, &version)?;
                    assert_eq!(library::read(root, &path)?.version, old.version);
                    library::trash(root, &path)?;
                    assert!(library::read(root, &path).is_err());
                    let items = library::list_trash(root)?;
                    assert_eq!(library::restore_trash(root, &items[0].id)?, path);
                    Ok(())
                })
                .unwrap();
        }
        let state = LibraryState::new(configuration);
        state
            .with_root(|root| {
                assert_eq!(root, crate::platform::canonicalize(&folder).unwrap());
                assert_eq!(library::tree(root)?[0].children[0].name, "登录.md");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn quick_notes_use_the_selected_folder_without_overwriting() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        library::create(&root, "", "project", "folder", "").unwrap();
        let existing = root.join("project/未命名笔记.txt");
        fs::write(&existing, b"existing").unwrap();
        assert_eq!(
            library::create_untitled(&root, "project", None, None).unwrap(),
            "project/未命名笔记 2.txt"
        );
        assert_eq!(
            library::create_untitled(&root, "project", Some("txt"), None).unwrap(),
            "project/未命名笔记 3.txt"
        );
        assert_eq!(
            library::create_untitled(&root, "project", Some("md"), None).unwrap(),
            "project/未命名笔记.md"
        );
        assert_eq!(fs::read(existing).unwrap(), b"existing");
        assert!(library::create_untitled(&root, "..", None, None).is_err());
        assert!(library::create_untitled(&root, "project", Some("exe"), None).is_err());
    }

    #[test]
    fn history_belongs_to_the_trashed_document_when_a_name_is_reused() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        let path = library::create(
            &root,
            "",
            "report",
            "note",
            &STANDARD.encode("original draft"),
        )
        .unwrap();
        let old = library::read(&root, &path).unwrap();
        library::save(
            &root,
            &path,
            &STANDARD.encode("original final"),
            &old.version,
        )
        .unwrap();
        let original = library::history(&root, &path).unwrap().pop().unwrap();
        library::trash(&root, &path).unwrap();
        let trash_id = library::list_trash(&root).unwrap().pop().unwrap().id;

        library::create(
            &root,
            "",
            "report",
            "note",
            &STANDARD.encode("replacement draft"),
        )
        .unwrap();
        assert!(library::history(&root, &path).unwrap().is_empty());
        let replacement = library::read(&root, &path).unwrap();
        library::save(
            &root,
            &path,
            &STANDARD.encode("replacement final"),
            &replacement.version,
        )
        .unwrap();
        assert!(library::restore_trash(&root, &trash_id).is_err());
        assert_eq!(fs::read(root.join(&path)).unwrap(), b"replacement final");
        library::trash(&root, &path).unwrap();

        library::restore_trash(&root, &trash_id).unwrap();
        assert_eq!(fs::read(root.join(&path)).unwrap(), b"original final");
        let restored = library::read(&root, &path).unwrap();
        library::restore_history(&root, &path, &original.id, &restored.version).unwrap();
        assert_eq!(fs::read(root.join(&path)).unwrap(), b"original draft");
    }

    #[test]
    fn folder_rename_keeps_descendant_history() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        let parent = library::create(&root, "", "journal", "folder", "").unwrap();
        let subfolder = library::create(&root, &parent, "2026", "folder", "").unwrap();
        let path = library::create(
            &root,
            &subfolder,
            "entry",
            "note",
            &STANDARD.encode("draft"),
        )
        .unwrap();
        let old = library::read(&root, &path).unwrap();
        let final_version =
            library::save(&root, &path, &STANDARD.encode("final"), &old.version).unwrap();
        let snapshot = library::history(&root, &path).unwrap().pop().unwrap();
        assert_eq!(
            library::rename(&root, &parent, "archive").unwrap(),
            "archive"
        );
        let relocated = "archive/2026/entry.md";
        let history = library::history(&root, relocated).unwrap();
        assert!(history.iter().any(|version| version.id == snapshot.id));
        library::restore_history(&root, relocated, &snapshot.id, &final_version).unwrap();
        assert_eq!(fs::read(root.join(relocated)).unwrap(), b"draft");
    }

    #[test]
    fn attachments_follow_moved_notes_and_external_edits_are_preserved() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        library::create(&root, "", "archive", "folder", "").unwrap();
        let path = library::create(&root, "", "notes", "note", "").unwrap();
        let link =
            library::store_attachment(&root, &path, "capture.png", &STANDARD.encode(b"image"))
                .unwrap();
        let old = library::read(&root, &path).unwrap();
        let version = library::save(
            &root,
            &path,
            &STANDARD.encode(format!("![capture]({link})")),
            &old.version,
        )
        .unwrap();
        let moved = library::move_document(&root, &path, "archive").unwrap();
        let note = fs::read_to_string(root.join(&moved)).unwrap();
        let updated_link = note.split_once('(').unwrap().1.strip_suffix(')').unwrap();
        assert!(updated_link.starts_with("../.zloft/"));
        assert_eq!(
            library::read_image(&root, &moved, updated_link)
                .unwrap()
                .data,
            STANDARD.encode(b"image")
        );
        assert!(library::save(&root, &moved, "", &version).is_err());
        assert_eq!(fs::read_to_string(root.join(&moved)).unwrap(), note);
        assert!(library::read(&root, "../outside.md").is_err());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("external")).unwrap();
        assert!(library::read(&root, "external/archive/notes.md").is_err());
    }

    #[test]
    fn rename_can_change_format_while_preserving_default_extension() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        let path =
            library::create(&root, "", "草稿", "txt", &STANDARD.encode("# 标题\n正文")).unwrap();
        let initial = library::read(&root, &path).unwrap();
        let saved_version = library::save(
            &root,
            &path,
            &STANDARD.encode("# 标题\n更新后的正文"),
            &initial.version,
        )
        .unwrap();
        let snapshot = library::history(&root, &path).unwrap().pop().unwrap();

        // Explicit new extension changes file format and keeps history.
        let as_markdown = library::rename(&root, &path, "草稿.md").unwrap();
        assert_eq!(as_markdown, "草稿.md");
        assert!(library::history(&root, &as_markdown)
            .unwrap()
            .iter()
            .any(|item| item.id == snapshot.id));
        library::restore_history(&root, &as_markdown, &snapshot.id, &saved_version).unwrap();
        assert_eq!(
            fs::read_to_string(root.join(&as_markdown)).unwrap(),
            "# 标题\n正文"
        );

        // Changing to other supported or custom extensions works directly.
        let as_sql = library::rename(&root, &as_markdown, "查询.sql").unwrap();
        assert_eq!(as_sql, "查询.sql");
        let as_csv = library::rename(&root, &as_sql, "数据.csv").unwrap();
        assert_eq!(as_csv, "数据.csv");
        let as_toml = library::rename(&root, &as_csv, "配置.toml").unwrap();
        assert_eq!(as_toml, "配置.toml");

        // Omitting extension or using numeric dot versions preserves the current extension.
        let renamed_plain = library::rename(&root, &as_toml, "应用配置").unwrap();
        assert_eq!(renamed_plain, "应用配置.toml");
        let renamed_version = library::rename(&root, &renamed_plain, "方案v1.2").unwrap();
        assert_eq!(renamed_version, "方案v1.2.toml");
        let renamed_date = library::rename(&root, &renamed_version, "2026.12").unwrap();
        assert_eq!(renamed_date, "2026.12.toml");

        // Trailing dots are rejected.
        assert!(library::rename(&root, &renamed_date, "无效.").is_err());

        // Extensionless files can acquire an extension directly.
        fs::write(root.join("LICENSE"), "MIT").unwrap();
        assert_eq!(
            library::rename(&root, "LICENSE", "LICENSE.md").unwrap(),
            "LICENSE.md"
        );
    }

    #[test]
    fn resolve_entry_path_returns_absolute_file_and_directory_paths() {
        let folder = tempfile::tempdir().unwrap();
        let root = crate::platform::canonicalize(folder.path()).unwrap();
        let sub = library::create(&root, "", "项目资料", "folder", "").unwrap();
        let nested = library::create(&root, &sub, "说明", "md", "").unwrap();
        let top = library::create(&root, "", "根笔记", "md", "").unwrap();

        assert_eq!(resolve_entry_path(&root, "", true).unwrap(), root);
        assert_eq!(
            resolve_entry_path(&root, &sub, true).unwrap(),
            root.join("项目资料")
        );
        assert_eq!(
            resolve_entry_path(&root, &nested, false).unwrap(),
            root.join("项目资料/说明.md")
        );
        assert_eq!(
            resolve_entry_path(&root, &nested, true).unwrap(),
            root.join("项目资料")
        );
        assert_eq!(resolve_entry_path(&root, &top, true).unwrap(), root);
        assert!(resolve_entry_path(&root, "../escape", true).is_err());
    }
}
