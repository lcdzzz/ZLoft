use crate::library::Result;
use std::path::Path;

#[cfg(windows)]
pub use dunce::canonicalize;
#[cfg(not(windows))]
pub use std::fs::canonicalize;

#[cfg(windows)]
pub fn system_tool(name: &str) -> Result<std::path::PathBuf> {
    let root = std::env::var_os("SystemRoot").ok_or("无法定位 Windows 系统目录")?;
    Ok(std::path::PathBuf::from(root).join("System32").join(name))
}

#[cfg(windows)]
fn shell_open(value: &std::ffi::OsStr) -> Result<()> {
    use std::{os::windows::ffi::OsStrExt, ptr::null};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
    let mut wide: Vec<_> = value.encode_wide().collect();
    if wide.contains(&0) {
        return Err("路径或链接包含空字符".into());
    }
    wide.push(0);
    // SAFETY: both UTF-16 strings are terminated and live until ShellExecuteW returns.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            windows_sys::w!("open"),
            wide.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err(format!(
            "Windows 无法打开此项目，请检查默认应用（错误 {}）",
            result as isize
        ));
    }
    Ok(())
}

pub fn open(target: &Path, reveal: bool, message: &str) -> Result<()> {
    #[cfg(windows)]
    {
        if !reveal {
            return shell_open(target.as_os_str());
        }
        let explorer = system_tool("..\\explorer.exe")?;
        let mut child = std::process::Command::new(explorer)
            .arg("/select,")
            .arg(target)
            .spawn()
            .map_err(|e| format!("{message} {e}"))?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        if reveal {
            command.arg("-R");
        }
        let status = command.arg(target).status().map_err(|e| e.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err(message.into())
        }
    }
}

pub fn preview(target: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let mut preview = std::process::Command::new("/usr/bin/qlmanage")
            .arg("-p")
            .arg(target)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|error| error.to_string())?;
        std::thread::spawn(move || {
            let _ = preview.wait();
        });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    open(target, false, "无法使用默认应用打开文件。")
}

#[cfg(windows)]
pub fn copy_text(text: &str) -> Result<()> {
    clipboard_win::set_clipboard_string(text).map_err(|e| format!("无法复制到剪贴板。{e}"))
}

#[cfg(not(windows))]
pub fn copy_text(text: &str) -> Result<()> {
    use std::io::Write;
    let mut child = std::process::Command::new("/usr/bin/pbcopy")
        .env("LANG", "en_US.UTF-8")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("无法复制到剪贴板。".into())
    }
}
