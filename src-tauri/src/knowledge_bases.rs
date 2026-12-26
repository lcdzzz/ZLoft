use crate::library::{self, Entry, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseRecord {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub hidden: bool,
    pub exists: bool,
    pub has_git: bool,
    pub github_initialized: bool,
    pub git_branch: Option<String>,
    pub github_repo: Option<String>,
    pub has_remote_tracking: bool,
    pub status_kind: &'static str,
    pub status_text: String,
    pub is_active: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseInput {
    pub original_id: Option<String>,
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub hidden: Option<bool>,
}

use crate::hub::expand_home;

fn normalize_path_string(raw: &str) -> Result<String> {
    let expanded = expand_home(raw);
    if expanded.as_os_str().is_empty() {
        return Err("知识库路径不能为空。".into());
    }
    let resolved = crate::platform::canonicalize(&expanded).unwrap_or(expanded);
    resolved
        .to_str()
        .map(str::to_owned)
        .ok_or_else(|| "知识库路径包含无法解析的字符。".into())
}

fn validate_kb_id(raw: &str) -> Result<String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 64 {
        return Err("知识库 ID 不能为空且长度不能超过 64 位。".into());
    }
    if id.contains(['/', '\\', '\0']) || id.chars().any(char::is_control) {
        return Err("知识库 ID 不能包含路径分隔符或控制字符。".into());
    }
    Ok(id.to_owned())
}

fn suggest_id_from_path(path: &Path) -> String {
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("kb")
        .trim();
    if base.is_empty() {
        "kb".to_owned()
    } else {
        base.to_owned()
    }
}

pub fn load_records(
    config_file: &Path,
    active_root: Option<&Path>,
) -> Result<Vec<KnowledgeBaseRecord>> {
    if crate::hub::exists(config_file)? {
        let bytes = fs::read(config_file).map_err(|e| format!("无法读取知识库登记: {e}"))?;
        return serde_json::from_slice(&bytes)
            .map_err(|e| format!("知识库登记格式异常，未覆盖原文件: {e}"));
    }
    // Bootstrap from current active library on first use
    if let Some(root) = active_root {
        if let Some(path_str) = root.to_str() {
            let suggested = suggest_id_from_path(root);
            let initial = vec![KnowledgeBaseRecord {
                id: suggested.clone(),
                name: suggested,
                path: path_str.to_owned(),
                hidden: false,
            }];
            save_records(config_file, &initial)?;
            return Ok(initial);
        }
    }
    Ok(Vec::new())
}

fn save_records(config_file: &Path, records: &[KnowledgeBaseRecord]) -> Result<()> {
    if let Some(parent) = config_file.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(records).map_err(|e| e.to_string())?;
    library::atomic_write(config_file, &bytes, false)
}

#[derive(Default)]
struct GitInspection {
    has_git: bool,
    github_initialized: bool,
    git_branch: Option<String>,
    github_repo: Option<String>,
    has_any_remote: bool,
    has_remote_tracking: bool,
}

fn resolve_git_dir(repo_root: &Path) -> Option<PathBuf> {
    let dot_git = repo_root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let content = fs::read_to_string(&dot_git).ok()?;
        let line = content.lines().next()?.trim();
        let raw = line.strip_prefix("gitdir:")?.trim();
        if raw.is_empty() {
            return None;
        }
        let path = PathBuf::from(raw);
        let resolved = if path.is_absolute() {
            path
        } else {
            repo_root.join(path)
        };
        if resolved.is_dir() {
            return Some(resolved);
        }
    }
    None
}

fn parse_github_repo(raw_url: &str) -> Option<String> {
    let url = raw_url.trim().trim_end_matches('/');
    let rest = if let Some(after) = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .or_else(|| url.strip_prefix("ssh://"))
    {
        let without_auth = after.rsplit('@').next().unwrap_or(after);
        let host_and_path = without_auth
            .strip_prefix("github.com/")
            .or_else(|| without_auth.strip_prefix("www.github.com/"))
            .or_else(|| without_auth.strip_prefix("github.com:443/"))
            .or_else(|| without_auth.strip_prefix("github.com:22/"))?;
        host_and_path
    } else if let Some(after_at) = url.split_once('@').map(|(_, rhs)| rhs) {
        after_at
            .strip_prefix("github.com:")
            .or_else(|| after_at.strip_prefix("www.github.com:"))?
    } else {
        return None;
    };

    let cleaned = rest.trim_matches('/').trim_end_matches(".git");
    let mut parts = cleaned.split('/').filter(|s| !s.is_empty());
    let owner = parts.next()?;
    let repo = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

fn parse_git_head(git_dir: &Path) -> Option<String> {
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let line = head.lines().next()?.trim();
    if let Some(branch) = line.strip_prefix("ref: refs/heads/") {
        let trimmed = branch.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    if line.len() >= 7 && line.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(line[..7].to_owned());
    }
    None
}

fn has_remote_ref(git_dir: &Path, remote_name: &str, branch: Option<&str>) -> bool {
    let remotes_dir = git_dir.join("refs").join("remotes").join(remote_name);
    if let Some(b) = branch {
        if remotes_dir.join(b).is_file() {
            return true;
        }
        let target_ref = format!("refs/remotes/{remote_name}/{b}");
        if let Ok(packed) = fs::read_to_string(git_dir.join("packed-refs")) {
            if packed.lines().any(|line| {
                !line.starts_with('#')
                    && !line.starts_with('^')
                    && line
                        .split_whitespace()
                        .nth(1)
                        .is_some_and(|r| r == target_ref)
            }) {
                return true;
            }
        }
    }
    if let Ok(mut entries) = fs::read_dir(&remotes_dir) {
        if entries.any(|entry| entry.is_ok()) {
            return true;
        }
    }
    let prefix = format!("refs/remotes/{remote_name}/");
    if let Ok(packed) = fs::read_to_string(git_dir.join("packed-refs")) {
        if packed.lines().any(|line| {
            !line.starts_with('#')
                && !line.starts_with('^')
                && line
                    .split_whitespace()
                    .nth(1)
                    .is_some_and(|r| r.starts_with(&prefix))
        }) {
            return true;
        }
    }
    false
}

fn inspect_git_state(repo_root: &Path) -> GitInspection {
    let Some(git_dir) = resolve_git_dir(repo_root) else {
        return GitInspection::default();
    };

    let git_branch = parse_git_head(&git_dir);
    let mut remotes: HashMap<String, String> = HashMap::new();
    let mut branch_remotes: HashMap<String, String> = HashMap::new();

    if let Ok(config) = fs::read_to_string(git_dir.join("config")) {
        enum Section {
            Other,
            Remote(String),
            Branch(String),
        }
        let mut section = Section::Other;
        for raw_line in config.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                let inner = line[1..line.len() - 1].trim();
                section = if let Some(rest) = inner
                    .strip_prefix("remote ")
                    .or_else(|| inner.strip_prefix("REMOTE "))
                {
                    let name = rest.trim().trim_matches('"');
                    Section::Remote(name.to_owned())
                } else if let Some(rest) = inner
                    .strip_prefix("branch ")
                    .or_else(|| inner.strip_prefix("BRANCH "))
                {
                    let name = rest.trim().trim_matches('"');
                    Section::Branch(name.to_owned())
                } else {
                    Section::Other
                };
                continue;
            }
            if let Some((key, value)) = line.split_once('=') {
                let key = key.trim().to_ascii_lowercase();
                let value = value.trim();
                match &section {
                    Section::Remote(name) if key == "url" && !value.is_empty() => {
                        remotes.insert(name.clone(), value.to_owned());
                    }
                    Section::Branch(name) if key == "remote" && !value.is_empty() => {
                        branch_remotes.insert(name.clone(), value.to_owned());
                    }
                    _ => {}
                }
            }
        }
    }

    let has_any_remote = !remotes.is_empty();
    // Prefer the current branch's tracking remote, then `origin`, then any GitHub remote.
    let mut candidate_remotes: Vec<String> = Vec::new();
    if let Some(branch) = &git_branch {
        if let Some(tracked) = branch_remotes.get(branch) {
            candidate_remotes.push(tracked.clone());
        }
    }
    if remotes.contains_key("origin") && !candidate_remotes.iter().any(|r| r == "origin") {
        candidate_remotes.push("origin".to_owned());
    }
    let mut extra_keys: Vec<String> = remotes.keys().cloned().collect();
    extra_keys.sort();
    for key in extra_keys {
        if !candidate_remotes.contains(&key) {
            candidate_remotes.push(key);
        }
    }

    let mut github_remote_name: Option<String> = None;
    let mut github_repo: Option<String> = None;
    for remote_name in candidate_remotes {
        if let Some(url) = remotes.get(&remote_name) {
            if let Some(repo) = parse_github_repo(url) {
                github_remote_name = Some(remote_name);
                github_repo = Some(repo);
                break;
            }
        }
    }

    let has_remote_tracking = github_remote_name.as_deref().is_some_and(|remote_name| {
        let configured_for_branch = git_branch
            .as_deref()
            .and_then(|b| branch_remotes.get(b))
            .is_some_and(|r| r == remote_name);
        configured_for_branch || has_remote_ref(&git_dir, remote_name, git_branch.as_deref())
    });

    let github_initialized = github_repo.is_some() && has_remote_tracking;

    GitInspection {
        has_git: true,
        github_initialized,
        git_branch,
        github_repo,
        has_any_remote,
        has_remote_tracking,
    }
}

fn to_info(record: KnowledgeBaseRecord, active_root: Option<&Path>) -> KnowledgeBaseInfo {
    let target = PathBuf::from(&record.path);
    let exists = target.is_dir();
    let git = if exists {
        inspect_git_state(&target)
    } else {
        GitInspection::default()
    };

    let (status_kind, status_text) = if !exists {
        ("error", "目录不存在或不可访问".to_owned())
    } else if !git.has_git {
        ("warn", "未初始化 Git".to_owned())
    } else if let Some(repo) = &git.github_repo {
        if git.has_remote_tracking {
            match &git.git_branch {
                Some(branch) => ("ok", format!("GitHub 已初始化 · {repo} ({branch})")),
                None => ("ok", format!("GitHub 已初始化 · {repo}")),
            }
        } else {
            match &git.git_branch {
                Some(branch) => ("warn", format!("已关联 GitHub · 未推送分支 ({branch})")),
                None => ("warn", "已关联 GitHub · 未推送".to_owned()),
            }
        }
    } else if git.has_any_remote {
        ("warn", "Git 已启用 · 非 GitHub 远端".to_owned())
    } else {
        ("warn", "已初始化 Git · 未关联 GitHub".to_owned())
    };

    let is_active = active_root.is_some_and(|root| {
        let a = crate::platform::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let b = crate::platform::canonicalize(&target).unwrap_or_else(|_| target.clone());
        a == b
    });

    KnowledgeBaseInfo {
        id: record.id,
        name: record.name,
        path: record.path,
        hidden: record.hidden,
        exists,
        has_git: git.has_git,
        github_initialized: git.github_initialized,
        git_branch: git.git_branch,
        github_repo: git.github_repo,
        has_remote_tracking: git.has_remote_tracking,
        status_kind,
        status_text,
        is_active,
    }
}

pub fn list_knowledge_bases(
    config_file: &Path,
    active_root: Option<&Path>,
) -> Result<Vec<KnowledgeBaseInfo>> {
    Ok(load_records(config_file, active_root)?
        .into_iter()
        .map(|rec| to_info(rec, active_root))
        .collect())
}

pub fn is_registered_path(
    config_file: &Path,
    active_root: Option<&Path>,
    candidate: &str,
) -> Result<bool> {
    let target = crate::platform::canonicalize(expand_home(candidate))
        .unwrap_or_else(|_| expand_home(candidate));
    Ok(load_records(config_file, active_root)?
        .into_iter()
        .any(|rec| {
            let p = crate::platform::canonicalize(&rec.path)
                .unwrap_or_else(|_| PathBuf::from(&rec.path));
            p == target
        }))
}

pub fn save_knowledge_base(
    config_file: &Path,
    active_root: Option<&Path>,
    input: KnowledgeBaseInput,
) -> Result<KnowledgeBaseInfo> {
    let id = validate_kb_id(&input.id)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("知识库名称不能为空。".into());
    }
    let normalized_path = normalize_path_string(&input.path)?;
    let target = PathBuf::from(&normalized_path);
    if !target.is_dir() {
        return Err(format!("路径不是有效的本地文件夹：{normalized_path}"));
    }

    let mut records = load_records(config_file, active_root)?;
    let original_id = input
        .original_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let duplicate = records
        .iter()
        .any(|item| item.id == id && original_id != Some(item.id.as_str()));
    if duplicate {
        return Err(format!("知识库 ID \"{id}\" 已存在，请换一个 ID。"));
    }

    let existing_hidden = original_id
        .and_then(|orig| records.iter().find(|item| item.id == orig))
        .or_else(|| records.iter().find(|item| item.id == id))
        .map(|item| item.hidden)
        .unwrap_or(false);

    let record = KnowledgeBaseRecord {
        id: id.clone(),
        name: name.to_owned(),
        path: normalized_path,
        hidden: input.hidden.unwrap_or(existing_hidden),
    };

    if let Some(orig) = original_id {
        if let Some(pos) = records.iter().position(|item| item.id == orig) {
            records[pos] = record.clone();
        } else {
            records.push(record.clone());
        }
    } else if let Some(pos) = records.iter().position(|item| item.id == id) {
        records[pos] = record.clone();
    } else {
        records.push(record.clone());
    }

    save_records(config_file, &records)?;
    Ok(to_info(record, active_root))
}

pub fn set_knowledge_base_hidden(
    config_file: &Path,
    active_root: Option<&Path>,
    id: &str,
    hidden: bool,
) -> Result<KnowledgeBaseInfo> {
    let mut records = load_records(config_file, active_root)?;
    let Some(pos) = records.iter().position(|item| item.id == id) else {
        return Err(format!("未找到知识库 \"{id}\"。"));
    };
    records[pos].hidden = hidden;
    let updated = records[pos].clone();
    save_records(config_file, &records)?;
    Ok(to_info(updated, active_root))
}

pub fn delete_knowledge_base(
    config_file: &Path,
    active_root: Option<&Path>,
    id: &str,
) -> Result<()> {
    let mut records = load_records(config_file, active_root)?;
    let before = records.len();
    records.retain(|item| item.id != id);
    if records.len() == before {
        return Err(format!("未找到知识库 \"{id}\"。"));
    }
    save_records(config_file, &records)
}

pub fn list_entries_for_kb(
    config_file: &Path,
    active_root: Option<&Path>,
    kb_path: &str,
) -> Result<Vec<Entry>> {
    if !is_registered_path(config_file, active_root, kb_path)? {
        return Err("仅支持浏览已配置的知识库目录。".into());
    }
    let dir = PathBuf::from(kb_path);
    if !dir.is_dir() {
        return Err(format!("知识库目录不存在：{kb_path}"));
    }
    library::tree(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_github_urls() {
        assert_eq!(
            parse_github_repo("https://github.com/lcdzzz/personal-knowledge-base.git").as_deref(),
            Some("lcdzzz/personal-knowledge-base")
        );
        assert_eq!(
            parse_github_repo("git@github.com:lcdzzz/personal-knowledge-base.git").as_deref(),
            Some("lcdzzz/personal-knowledge-base")
        );
        assert_eq!(
            parse_github_repo("ssh://git@github.com/lcdzzz/personal-knowledge-base").as_deref(),
            Some("lcdzzz/personal-knowledge-base")
        );
        assert_eq!(parse_github_repo("https://gitlab.com/foo/bar.git"), None);
    }

    #[test]
    fn knowledge_bases_bootstrap_crud_hidden_and_github_status() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("knowledge-bases.json");
        let kb1 = tmp.path().join("znote-space");
        let kb2 = tmp.path().join("work-docs");
        let kb3 = tmp.path().join("gh-synced");
        fs::create_dir_all(&kb1).unwrap();
        fs::create_dir_all(kb2.join(".git")).unwrap();
        fs::write(kb2.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        fs::create_dir_all(kb3.join(".git/refs/remotes/origin")).unwrap();
        fs::write(kb3.join(".git/HEAD"), "ref: refs/heads/mszb\n").unwrap();
        fs::write(
            kb3.join(".git/config"),
            "[remote \"origin\"]\n\turl = https://github.com/lcdzzz/personal-knowledge-base.git\n[branch \"mszb\"]\n\tremote = origin\n\tmerge = refs/heads/mszb\n",
        )
        .unwrap();
        fs::write(
            kb3.join(".git/refs/remotes/origin/mszb"),
            "0123456789abcdef\n",
        )
        .unwrap();

        let initial = list_knowledge_bases(&cfg, Some(&kb1)).unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].id, "znote-space");
        assert_eq!(initial[0].status_kind, "warn");
        assert!(!initial[0].has_git);
        assert!(!initial[0].github_initialized);
        assert!(!initial[0].hidden);
        assert!(initial[0].is_active);

        let local_git_only = save_knowledge_base(
            &cfg,
            Some(&kb1),
            KnowledgeBaseInput {
                original_id: None,
                id: "work".into(),
                name: "研发知识库".into(),
                path: kb2.to_string_lossy().into_owned(),
                hidden: None,
            },
        )
        .unwrap();
        assert_eq!(local_git_only.status_kind, "warn");
        assert!(local_git_only.has_git);
        assert!(!local_git_only.github_initialized);
        assert!(!local_git_only.is_active);

        let synced = save_knowledge_base(
            &cfg,
            Some(&kb1),
            KnowledgeBaseInput {
                original_id: None,
                id: "mszb".into(),
                name: "mszb".into(),
                path: kb3.to_string_lossy().into_owned(),
                hidden: Some(false),
            },
        )
        .unwrap();
        assert_eq!(synced.status_kind, "ok");
        assert!(synced.has_git);
        assert!(synced.github_initialized);
        assert_eq!(synced.git_branch.as_deref(), Some("mszb"));
        assert_eq!(
            synced.github_repo.as_deref(),
            Some("lcdzzz/personal-knowledge-base")
        );

        let hidden = set_knowledge_base_hidden(&cfg, Some(&kb1), "mszb", true).unwrap();
        assert!(hidden.hidden);
        let shown = set_knowledge_base_hidden(&cfg, Some(&kb1), "mszb", false).unwrap();
        assert!(!shown.hidden);

        let all = list_knowledge_bases(&cfg, Some(&kb1)).unwrap();
        assert_eq!(all.len(), 3);

        delete_knowledge_base(&cfg, Some(&kb1), "work").unwrap();
        assert_eq!(list_knowledge_bases(&cfg, Some(&kb1)).unwrap().len(), 2);
        assert!(kb2.is_dir());
    }

    #[test]
    fn invalid_registry_never_bootstraps() {
        let d = tempfile::tempdir().unwrap();
        let cfg = d.path().join("knowledge-bases.json");
        let base = d.path().join("zloft-space");
        fs::create_dir(&base).unwrap();
        assert_eq!(
            load_records(&cfg, Some(&base)).unwrap()[0].id,
            "zloft-space"
        );
        fs::write(&cfg, "{broken").unwrap();
        assert!(list_knowledge_bases(&cfg, Some(&base)).is_err());
        assert!(delete_knowledge_base(&cfg, Some(&base), "zloft-space").is_err());
        assert_eq!(fs::read_to_string(&cfg).unwrap(), "{broken");
    }
}
