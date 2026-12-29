use crate::library::Result;
use serde::{Deserialize, Serialize};
use std::{
    env,
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    sync::atomic::{compiler_fence, Ordering},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const ENV_ENDPOINT: &str = "ZLOFT_ASKPASS_ENDPOINT";
pub const ENV_TOKEN: &str = "ZLOFT_ASKPASS_TOKEN";

const SESSION_TTL: Duration = Duration::from_secs(30);
const IO_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_REQUEST_BYTES: u64 = 4096;

#[derive(Clone, Debug)]
pub enum SecretSlotKind {
    Password { user: String, host: String },
    Passphrase { key_path: String },
}

pub struct SecretSlot {
    pub kind: SecretSlotKind,
    secret: ZeroizeString,
    consumed: bool,
}

impl SecretSlot {
    pub fn password(user: impl Into<String>, host: impl Into<String>, secret: String) -> Self {
        Self {
            kind: SecretSlotKind::Password {
                user: user.into(),
                host: host.into(),
            },
            secret: ZeroizeString(secret),
            consumed: false,
        }
    }

    pub fn passphrase(key_path: impl Into<String>, secret: String) -> Self {
        Self {
            kind: SecretSlotKind::Passphrase {
                key_path: key_path.into(),
            },
            secret: ZeroizeString(secret),
            consumed: false,
        }
    }
}

struct ZeroizeString(String);

impl ZeroizeString {
    fn take_and_wipe(&mut self) -> String {
        let out = std::mem::take(&mut self.0);
        out
    }

    fn wipe(&mut self) {
        // SAFETY: overwriting UTF-8 string bytes with NUL zeros before clearing preserves validity on clear.
        unsafe {
            let bytes = self.0.as_bytes_mut();
            for b in bytes.iter_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
        self.0.clear();
    }
}

impl Drop for ZeroizeString {
    fn drop(&mut self) {
        self.wipe();
    }
}

#[derive(Clone, Debug)]
pub struct AskpassEnv {
    pub executable: PathBuf,
    pub endpoint: String,
    pub token: String,
}

#[derive(Serialize, Deserialize)]
struct AskpassRequest {
    token: String,
    prompt: String,
}

#[derive(Serialize, Deserialize)]
struct AskpassResponse {
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
}

fn generate_token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, PartialEq, Eq)]
enum PromptKind {
    Password,
    Passphrase,
    HostKeyOrInteractive,
}

fn classify_prompt(prompt: &str) -> PromptKind {
    let lower = prompt.to_ascii_lowercase();
    if lower.contains("continue connecting")
        || lower.contains("authenticity of host")
        || lower.contains("fingerprint")
        || lower.contains("(yes/no")
        || lower.contains("verification code")
        || lower.contains("one-time")
        || lower.contains("otp")
        || lower.contains("authenticator")
        || lower.contains("2fa")
        || lower.contains("retype")
        || lower.contains("changing password")
        || (lower.contains("new ") && lower.contains("password"))
        || (lower.contains("current ") && lower.contains("password"))
    {
        return PromptKind::HostKeyOrInteractive;
    }
    if lower.contains("passphrase") {
        return PromptKind::Passphrase;
    }
    if lower.contains("password") {
        return PromptKind::Password;
    }
    PromptKind::HostKeyOrInteractive
}

fn should_hide_tty_echo(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    if lower.contains("continue connecting")
        || lower.contains("authenticity of host")
        || lower.contains("(yes/no")
    {
        return false;
    }
    lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("pin")
        || lower.contains("code")
        || lower.contains("otp")
        || lower.contains("token")
}

fn consume_matching_slot(slots: &mut [SecretSlot], prompt: &str) -> Option<String> {
    let kind = classify_prompt(prompt);
    let lower = prompt.to_ascii_lowercase();
    match kind {
        PromptKind::HostKeyOrInteractive => None,
        PromptKind::Passphrase => {
            // Prefer exact path or filename match, then fallback to single unconsumed passphrase slot.
            let mut exact = None;
            let mut unconsumed = Vec::new();
            for (idx, slot) in slots.iter().enumerate() {
                if slot.consumed {
                    continue;
                }
                if let SecretSlotKind::Passphrase { key_path } = &slot.kind {
                    unconsumed.push(idx);
                    let kp_lower = key_path.to_ascii_lowercase();
                    let fname = std::path::Path::new(key_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.to_ascii_lowercase());
                    if lower.contains(&kp_lower)
                        || fname.as_deref().is_some_and(|f| !f.is_empty() && lower.contains(f))
                    {
                        exact = Some(idx);
                        break;
                    }
                }
            }
            let chosen = exact.or_else(|| (unconsumed.len() == 1).then_some(unconsumed[0]))?;
            slots[chosen].consumed = true;
            Some(slots[chosen].secret.take_and_wipe())
        }
        PromptKind::Password => {
            // 1. Check all password slots (including consumed ones) so a retry for an already-consumed
            // host never falls back to a different host's secret (e.g. jump retry leaking target password).
            let mut exact_user_host = None;
            let mut exact_host = None;
            let mut password_slot_indices = Vec::new();
            for (idx, slot) in slots.iter().enumerate() {
                if let SecretSlotKind::Password { user, host } = &slot.kind {
                    password_slot_indices.push(idx);
                    let uh = format!("{}@{}", user.to_ascii_lowercase(), host.to_ascii_lowercase());
                    let h = host.to_ascii_lowercase();
                    if lower.contains(&uh) {
                        exact_user_host = Some(idx);
                        break;
                    }
                    if exact_host.is_none() && !h.is_empty() && lower.contains(&h) {
                        exact_host = Some(idx);
                    }
                }
            }
            if let Some(matched) = exact_user_host.or(exact_host) {
                if slots[matched].consumed {
                    return None;
                }
                slots[matched].consumed = true;
                return Some(slots[matched].secret.take_and_wipe());
            }
            // 2. Only allow generic host-less prompts (e.g. "Password: ") when there is a single password slot.
            if !lower.contains('@') && password_slot_indices.len() == 1 {
                let only = password_slot_indices[0];
                if !slots[only].consumed {
                    slots[only].consumed = true;
                    return Some(slots[only].secret.take_and_wipe());
                }
            }
            None
        }
    }
}

fn handle_stream<S: Read + Write>(mut stream: S, expected_token: &str, slots: &mut [SecretSlot]) {
    let mut line = String::new();
    {
        let mut reader = BufReader::new((&mut stream).take(MAX_REQUEST_BYTES));
        if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
            return;
        }
    }
    let response = match serde_json::from_str::<AskpassRequest>(line.trim()) {
        Ok(req) if constant_time_eq(req.token.as_bytes(), expected_token.as_bytes()) => {
            match consume_matching_slot(slots, &req.prompt) {
                Some(secret) => AskpassResponse {
                    action: "secret".into(),
                    value: Some(secret),
                },
                None => AskpassResponse {
                    action: "tty".into(),
                    value: None,
                },
            }
        }
        _ => AskpassResponse {
            action: "deny".into(),
            value: None,
        },
    };
    if let Ok(mut payload) = serde_json::to_string(&response) {
        payload.push('\n');
        let _ = stream.write_all(payload.as_bytes());
        let _ = stream.flush();
        // Scrub serialized payload containing secret from memory
        unsafe {
            for b in payload.as_bytes_mut().iter_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
        compiler_fence(Ordering::SeqCst);
    }
}

fn all_consumed(slots: &[SecretSlot]) -> bool {
    slots.iter().all(|s| s.consumed)
}

#[cfg(target_os = "macos")]
pub fn start_session(mut slots: Vec<SecretSlot>) -> Result<Option<AskpassEnv>> {
    use std::fs;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::UnixListener;

    if slots.is_empty() {
        return Ok(None);
    }
    let executable = env::current_exe()
        .map_err(|e| format!("无法定位 ZLoft 可执行文件以启用自动填充：{e}"))?;
    let dir = env::temp_dir().join(format!("zloft-ap-{}", Uuid::new_v4().simple()));
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    builder
        .create(&dir)
        .map_err(|e| format!("无法创建临时安全目录：{e}"))?;
    let sock_path = dir.join("askpass.sock");
    let listener = UnixListener::bind(&sock_path).map_err(|e| {
        let _ = fs::remove_dir_all(&dir);
        format!("无法创建本地认证套接字：{e}")
    })?;
    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
    let _ = listener.set_nonblocking(true);

    let token = generate_token();
    let expected_token = token.clone();
    let endpoint = sock_path
        .to_str()
        .ok_or_else(|| {
            let _ = fs::remove_dir_all(&dir);
            "临时套接字路径包含非法 UTF-8 字符".to_owned()
        })?
        .to_owned();

    let cleanup_dir = dir.clone();
    thread::spawn(move || {
        let deadline = Instant::now() + SESSION_TTL;
        while Instant::now() < deadline && !all_consumed(&slots) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
                    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
                    handle_stream(stream, &expected_token, &mut slots);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }
        for slot in &mut slots {
            slot.secret.wipe();
        }
        drop(listener);
        let _ = fs::remove_dir_all(&cleanup_dir);
    });

    Ok(Some(AskpassEnv {
        executable,
        endpoint,
        token,
    }))
}

#[cfg(windows)]
pub fn start_session(mut slots: Vec<SecretSlot>) -> Result<Option<AskpassEnv>> {
    use std::net::TcpListener;

    if slots.is_empty() {
        return Ok(None);
    }
    let executable = env::current_exe()
        .map_err(|e| format!("无法定位 ZLoft 可执行文件以启用自动填充：{e}"))?;
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("无法创建本地回环认证监听：{e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("无法读取本地回环端口：{e}"))?;
    let _ = listener.set_nonblocking(true);

    let token = generate_token();
    let expected_token = token.clone();
    let endpoint = addr.to_string();

    thread::spawn(move || {
        let deadline = Instant::now() + SESSION_TTL;
        while Instant::now() < deadline && !all_consumed(&slots) {
            match listener.accept() {
                Ok((stream, peer)) => {
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
                    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
                    handle_stream(stream, &expected_token, &mut slots);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }
        for slot in &mut slots {
            slot.secret.wipe();
        }
        drop(listener);
    });

    Ok(Some(AskpassEnv {
        executable,
        endpoint,
        token,
    }))
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn start_session(_slots: Vec<SecretSlot>) -> Result<Option<AskpassEnv>> {
    Ok(None)
}

// ---------------------------------------------------------------- AskPass client entrypoint

fn fetch_from_endpoint(endpoint: &str, token: &str, prompt: &str) -> Option<AskpassResponse> {
    let req = AskpassRequest {
        token: token.to_owned(),
        prompt: prompt.to_owned(),
    };
    let mut payload = serde_json::to_string(&req).ok()?;
    payload.push('\n');

    #[cfg(target_os = "macos")]
    let mut stream = {
        let s = std::os::unix::net::UnixStream::connect(endpoint).ok()?;
        let _ = s.set_read_timeout(Some(IO_TIMEOUT));
        let _ = s.set_write_timeout(Some(IO_TIMEOUT));
        s
    };

    #[cfg(windows)]
    let mut stream = {
        let s = std::net::TcpStream::connect(endpoint).ok()?;
        let _ = s.set_read_timeout(Some(IO_TIMEOUT));
        let _ = s.set_write_timeout(Some(IO_TIMEOUT));
        s
    };

    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (endpoint, payload);
        return None;
    }

    #[cfg(any(target_os = "macos", windows))]
    {
        stream.write_all(payload.as_bytes()).ok()?;
        stream.flush().ok()?;
        let mut line = String::new();
        let mut reader = BufReader::new((&mut stream).take(MAX_REQUEST_BYTES));
        reader.read_line(&mut line).ok()?;
        serde_json::from_str::<AskpassResponse>(line.trim()).ok()
    }
}

#[cfg(unix)]
fn read_from_tty(prompt: &str) -> std::io::Result<String> {
    use std::fs::OpenOptions;
    use std::process::{Command, Stdio};

    let mut tty_out = OpenOptions::new().write(true).open("/dev/tty")?;
    tty_out.write_all(prompt.as_bytes())?;
    tty_out.flush()?;

    let hide = should_hide_tty_echo(prompt);
    if hide {
        if let Ok(tty_fd) = OpenOptions::new().read(true).open("/dev/tty") {
            let _ = Command::new("/bin/stty")
                .arg("-echo")
                .stdin(Stdio::from(tty_fd))
                .status();
        }
    }

    let read_res = (|| -> std::io::Result<String> {
        let tty_in = OpenOptions::new().read(true).open("/dev/tty")?;
        let mut reader = BufReader::new(tty_in);
        let mut line = String::new();
        reader.read_line(&mut line)?;
        Ok(line.trim_end_matches(&['\r', '\n'][..]).to_owned())
    })();

    if hide {
        if let Ok(tty_fd) = OpenOptions::new().read(true).open("/dev/tty") {
            let _ = Command::new("/bin/stty")
                .arg("echo")
                .stdin(Stdio::from(tty_fd))
                .status();
        }
        let _ = tty_out.write_all(b"\n");
        let _ = tty_out.flush();
    }

    read_res
}

#[cfg(windows)]
fn read_from_tty(prompt: &str) -> std::io::Result<String> {
    use std::fs::OpenOptions;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Console::{
        AttachConsole, GetConsoleMode, SetConsoleMode, ATTACH_PARENT_PROCESS, ENABLE_ECHO_INPUT,
    };

    unsafe {
        let _ = AttachConsole(ATTACH_PARENT_PROCESS);
    }

    let mut con_out = OpenOptions::new().write(true).open("CONOUT$")?;
    con_out.write_all(prompt.as_bytes())?;
    con_out.flush()?;

    let con_in = OpenOptions::new().read(true).open("CONIN$")?;
    let hide = should_hide_tty_echo(prompt);
    let mut prev_mode = 0u32;
    let mut changed_mode = false;
    let handle = con_in.as_raw_handle();
    if hide {
        unsafe {
            if GetConsoleMode(handle, &mut prev_mode) != 0 {
                if SetConsoleMode(handle, prev_mode & !ENABLE_ECHO_INPUT) != 0 {
                    changed_mode = true;
                }
            }
        }
    }

    let mut reader = BufReader::new(&con_in);
    let mut line = String::new();
    let res = reader.read_line(&mut line);

    if changed_mode {
        unsafe {
            let _ = SetConsoleMode(handle, prev_mode);
        }
        let _ = con_out.write_all(b"\r\n");
        let _ = con_out.flush();
    }

    res?;
    Ok(line.trim_end_matches(&['\r', '\n'][..]).to_owned())
}

#[cfg(not(any(unix, windows)))]
fn read_from_tty(_prompt: &str) -> std::io::Result<String> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "unsupported platform",
    ))
}

/// Runs before Tauri / AppKit / WebView startup when invoked by OpenSSH as `SSH_ASKPASS`.
/// Returns `true` if handled (process exits cleanly via `std::process::exit`).
pub fn maybe_run_from_env() -> bool {
    let (Some(endpoint), Some(token)) = (env::var(ENV_ENDPOINT).ok(), env::var(ENV_TOKEN).ok())
    else {
        return false;
    };
    if endpoint.trim().is_empty() || token.trim().is_empty() {
        return false;
    }

    let prompt = env::args().nth(1).unwrap_or_default();
    if let Some(resp) = fetch_from_endpoint(endpoint.trim(), token.trim(), &prompt) {
        if resp.action == "secret" {
            if let Some(mut secret) = resp.value {
                let mut stdout = std::io::stdout().lock();
                let ok = stdout
                    .write_all(secret.as_bytes())
                    .and_then(|_| stdout.write_all(b"\n"))
                    .and_then(|_| stdout.flush())
                    .is_ok();
                unsafe {
                    for b in secret.as_bytes_mut().iter_mut() {
                        std::ptr::write_volatile(b, 0);
                    }
                }
                compiler_fence(Ordering::SeqCst);
                std::process::exit(if ok { 0 } else { 1 });
            }
        }
        if resp.action == "deny" {
            std::process::exit(1);
        }
    }

    // Fallback to interactive terminal prompt (e.g. first-time host key yes/no, 2FA, wrong password retry)
    match read_from_tty(&prompt) {
        Ok(answer) => {
            let mut stdout = std::io::stdout().lock();
            let ok = stdout
                .write_all(answer.as_bytes())
                .and_then(|_| stdout.write_all(b"\n"))
                .and_then(|_| stdout.flush())
                .is_ok();
            std::process::exit(if ok { 0 } else { 1 });
        }
        Err(_) => std::process::exit(1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_classification_never_treats_host_key_or_2fa_as_password() {
        assert_eq!(
            classify_prompt("root@10.0.0.8's password: "),
            PromptKind::Password
        );
        assert_eq!(
            classify_prompt("Enter passphrase for key '/Users/demo/.ssh/id_ed25519': "),
            PromptKind::Passphrase
        );
        assert_eq!(
            classify_prompt(
                "The authenticity of host '10.0.0.8' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "
            ),
            PromptKind::HostKeyOrInteractive
        );
        assert_eq!(
            classify_prompt("Verification code: "),
            PromptKind::HostKeyOrInteractive
        );
        assert_eq!(
            classify_prompt("Enter new UNIX password: "),
            PromptKind::HostKeyOrInteractive
        );
        assert!(!should_hide_tty_echo(
            "Are you sure you want to continue connecting (yes/no/[fingerprint])? "
        ));
        assert!(should_hide_tty_echo("root@10.0.0.8's password: "));
        assert!(should_hide_tty_echo("Verification code: "));
    }

    #[test]
    fn secret_slots_match_jump_and_target_once_each_then_fallback() {
        let mut slots = vec![
            SecretSlot::password("jumpuser", "10.0.0.1", "jump-secret".into()),
            SecretSlot::password("appuser", "10.0.0.2", "target-secret".into()),
        ];

        // Host key prompt must NOT consume any slot
        assert_eq!(
            consume_matching_slot(
                &mut slots,
                "Are you sure you want to continue connecting (yes/no/[fingerprint])? "
            ),
            None
        );

        // Jump prompt consumes jump slot once
        assert_eq!(
            consume_matching_slot(&mut slots, "jumpuser@10.0.0.1's password: ").as_deref(),
            Some("jump-secret")
        );
        // Retry on jump does NOT repeat wrong password
        assert_eq!(
            consume_matching_slot(&mut slots, "jumpuser@10.0.0.1's password: "),
            None
        );

        // Target prompt consumes target slot once
        assert_eq!(
            consume_matching_slot(&mut slots, "appuser@10.0.0.2's password: ").as_deref(),
            Some("target-secret")
        );
        assert!(all_consumed(&slots));
        // Second attempt falls back to TTY
        assert_eq!(
            consume_matching_slot(&mut slots, "appuser@10.0.0.2's password: "),
            None
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn live_oneshot_session_delivers_secret_once_and_rejects_bad_token() {
        let slots = vec![SecretSlot::password("ubuntu", "10.1.2.3", "s3cr3t!".into())];
        let env = start_session(slots).unwrap().expect("expected askpass env");

        // Wrong token is denied and does not consume the secret
        let denied = fetch_from_endpoint(&env.endpoint, "wrong-token", "ubuntu@10.1.2.3's password: ")
            .expect("expected deny response");
        assert_eq!(denied.action, "deny");
        assert!(denied.value.is_none());

        // Host key prompt returns tty fallback and does not consume the secret
        let host_key = fetch_from_endpoint(
            &env.endpoint,
            &env.token,
            "Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
        )
        .expect("expected tty response");
        assert_eq!(host_key.action, "tty");
        assert!(host_key.value.is_none());

        // Valid password prompt consumes the secret once
        let ok = fetch_from_endpoint(&env.endpoint, &env.token, "ubuntu@10.1.2.3's password: ")
            .expect("expected secret response");
        assert_eq!(ok.action, "secret");
        assert_eq!(ok.value.as_deref(), Some("s3cr3t!"));

        // Listener shuts down right after all slots are consumed
        thread::sleep(Duration::from_millis(60));
        let after = fetch_from_endpoint(&env.endpoint, &env.token, "ubuntu@10.1.2.3's password: ");
        assert!(after.is_none() || after.as_ref().is_some_and(|r| r.action != "secret"));
    }
}
