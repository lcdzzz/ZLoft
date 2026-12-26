use crate::library::Result;
use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

pub const OLD: &str = ".znote"; // legacy compatibility
pub const NEW: &str = ".zloft";
const OLD_ENV: &str = "ZNOTE_"; // legacy compatibility
pub fn setting(key: &str) -> Option<String> {
    ["ZLOFT_", OLD_ENV].iter().find_map(|prefix| {
        env::var(format!("{prefix}{key}"))
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    })
}
pub fn home() -> Result<PathBuf> {
    let keys = if cfg!(windows) {
        ["USERPROFILE", "HOME"]
    } else {
        ["HOME", "USERPROFILE"]
    };
    keys.into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .find(|p| p.is_absolute())
        .ok_or_else(|| "无法确定用户主目录".to_string())
}
pub fn expand_home(raw: &str) -> PathBuf {
    let path = Path::new(raw.trim());
    if let (Ok(rest), Ok(dir)) = (path.strip_prefix("~"), home()) {
        return dir.join(rest);
    }
    path.into()
}

pub fn absolute(p: &Path) -> Result<PathBuf> {
    let mut path = PathBuf::new();
    for c in std::path::absolute(p)
        .map_err(|e| e.to_string())?
        .components()
    {
        match c {
            Component::ParentDir => {
                path.pop();
            }
            Component::CurDir => {}
            _ => path.push(c),
        }
    }
    Ok(path)
}
pub fn canonical(p: &Path) -> Result<PathBuf> {
    let p = absolute(p)?;
    match crate::platform::canonicalize(&p) {
        Ok(v) => Ok(v),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && p.file_name().is_some() => {
            if p.is_symlink() {
                return Err("路径符号链接失效".into());
            }
            Ok(canonical(p.parent().unwrap())?.join(p.file_name().unwrap()))
        }
        Err(e) => Err(e.to_string()),
    }
}
pub fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Also reject directory junctions, which are not ordinary symlinks.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}
pub fn exists(p: &Path) -> Result<bool> {
    match fs::symlink_metadata(p) {
        Ok(m) if is_link(&m) => Err(format!("拒绝内部符号链接: {}", p.display())),
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}
fn populated(p: &Path) -> Result<bool> {
    if !p.try_exists().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    for entry in fs::read_dir(p).map_err(|e| e.to_string())? {
        let f = entry.map_err(|e| e.to_string())?;
        if f.file_name() != ".DS_Store" {
            return Ok(true);
        }
    }
    Ok(false)
}
pub fn expand(home: &Path, s: &str) -> Result<PathBuf> {
    absolute(&if let Ok(rel) = Path::new(s).strip_prefix("~") {
        home.join(rel)
    } else {
        s.into()
    })
}
pub fn resolve(home: &Path, explicit: Option<&str>, space: Option<&str>) -> Result<PathBuf> {
    if let Some(s) = explicit {
        let p = expand(home, s)?;
        fs::read_dir(&p).map_err(|e| format!("服务器中心不可访问 {}: {e}", p.display()))?;
        return Ok(p);
    }
    let new = home.join(NEW);
    let old = home.join(OLD);
    if populated(&new)? {
        return Ok(new);
    }
    if populated(&old)? {
        return Ok(old);
    }
    if let Some(s) = space {
        let p = expand(home, s)?;
        if p.join("servers").is_dir() {
            return Ok(p);
        }
    }
    Ok(new)
}
pub fn check(root: &Path, home: &Path) -> Result<()> {
    let p = canonical(root)?;
    let old = home.join(OLD);
    if p.starts_with(canonical(&old)?) {
        return Err("旧服务器中心只读，请先迁移".into());
    }
    let new = canonical(&home.join(NEW))?;
    if exists(&p.join(".zloft-migrating"))?
        || (p.starts_with(&new) && exists(&new.join(".zloft-migrating"))?)
    {
        return Err("服务器中心迁移未完成，禁止写入".into());
    }
    if p.starts_with(&new) && !exists(&new.join(".zloft-migrated"))? && populated(&old)? {
        return Err("新旧服务器中心冲突或尚未迁移，禁止写入".into());
    }
    Ok(())
}
pub fn writable(p: &Path) -> Result<()> {
    check(p, &home()?)
}
pub fn global() -> Result<PathBuf> {
    let h = home()?;
    let p = resolve(
        &h,
        setting("SERVER_HUB").as_deref(),
        setting("SPACE").as_deref(),
    )?;
    if !p.try_exists().map_err(|e| e.to_string())? {
        check(&p, &h)?;
        #[cfg(unix)]
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder
            .recursive(true)
            .create(&p)
            .map_err(|e| e.to_string())?;
    }
    Ok(p)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn state_matrix() {
        let d = tempfile::tempdir().unwrap();
        let h = d.path();
        let new = h.join(NEW);
        let old = h.join(OLD);
        assert_eq!(resolve(h, None, None).unwrap(), new);
        fs::create_dir_all(h.join("space/servers")).unwrap();
        assert_eq!(resolve(h, None, Some("~/space")).unwrap(), h.join("space"));
        fs::create_dir_all(old.join("servers")).unwrap();
        fs::create_dir(&new).unwrap();
        assert_eq!(resolve(h, None, None).unwrap(), old);
        assert!(check(&old, h).is_err());
        assert!(check(&new, h).is_err());
        fs::create_dir(new.join("servers")).unwrap();
        assert!(check(&new, h).is_err());
        fs::write(new.join(".zloft-migrated"), "ok").unwrap();
        check(&new, h).unwrap();
        fs::write(new.join(".zloft-migrating"), "").unwrap();
        assert!(check(&resolve(h, Some("~/.zloft"), None).unwrap(), h).is_err());
        assert!(resolve(h, Some("~/absent"), None).is_err());
    }
}
