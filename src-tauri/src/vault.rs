use crate::{hub, library::Result};
use aes_gcm::{
    aead::{rand_core::RngCore, AeadInPlace, KeyInit, OsRng},
    Aes256Gcm, Nonce, Tag,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{SystemTime, UNIX_EPOCH},
};

const LEGACY_SERVICE: &str = "com.znote.vault"; // legacy compatibility
const LEGACY_AAD: &[u8] = b"znote-password-book-v2"; // legacy compatibility
const KEYCHAIN_SERVICE: &str = "com.zloft.vault";
const AAD: &[u8] = b"zloft-password-book-v2";
pub const KEY_FILE_NAME: &str = ".vault.key";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedBookEnvelope {
    pub version: u32,
    pub cipher: String,
    pub key_storage: String,
    pub updated_at: String,
    pub iv: String,
    pub tag: String,
    pub ciphertext: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VaultKeyResolution {
    pub key: [u8; 32],
    pub storage: String,
}

fn now_epoch_secs() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format!("{secs}")
}

fn is_temporary_workspace(workspace_root: &Path) -> bool {
    let norm = fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let mut candidates = vec![
        std::env::temp_dir(),
        PathBuf::from("/tmp"),
        PathBuf::from("/private/tmp"),
        PathBuf::from("/var/folders"),
        PathBuf::from("/private/var/folders"),
    ];
    for base in candidates.drain(..) {
        let resolved_base = fs::canonicalize(&base).unwrap_or(base);
        if norm == resolved_base || norm.starts_with(&resolved_base) {
            return true;
        }
    }
    false
}

fn derived(path: &Path) -> String {
    let digest = format!("{:x}", Sha256::digest(path.to_string_lossy().as_bytes()));
    format!("master-key:{}", &digest[..12])
}
fn accounts(root: &Path) -> Result<Vec<String>> {
    let home = hub::home()?;
    let real = hub::canonical(root)?;
    let logical = hub::absolute(root)?;
    let mut out = vec![];
    for name in [hub::NEW, hub::OLD] {
        if real == hub::canonical(&home.join(name))? {
            out.push("master-key".to_string());
            break;
        }
    }
    for p in [real, logical] {
        let mut legacy = PathBuf::new();
        for c in p.components() {
            if c.as_os_str() == hub::NEW {
                legacy.push(hub::OLD)
            } else {
                legacy.push(c)
            }
        }
        for candidate in [p, legacy] {
            let id = derived(&candidate);
            if !out.contains(&id) {
                out.push(id)
            }
        }
    }
    Ok(out)
}

fn parse_hex_key(raw: &str) -> Option<[u8; 32]> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn encode_hex_key(key: &[u8; 32]) -> String {
    let mut out = String::with_capacity(64);
    for byte in key {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

#[cfg(not(target_os = "macos"))]
fn security(_: &[&str]) -> Result<std::process::Output> {
    Err("此平台不支持 macOS 钥匙串".into())
}
#[cfg(target_os = "macos")]
fn security(args: &[&str]) -> Result<std::process::Output> {
    use std::process::Stdio;
    let mut process = Command::new("/usr/bin/security")
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| "无法调用钥匙串")?;
    let start = std::time::Instant::now();
    while process.try_wait().map_err(|_| "钥匙串进程错误")?.is_none() {
        if start.elapsed() >= std::time::Duration::from_secs(5) {
            let _ = process.kill();
            let _ = process.wait();
            return Err("钥匙串访问超时".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10))
    }
    process
        .wait_with_output()
        .map_err(|_| "钥匙串返回异常".into())
}
#[cfg(test)]
thread_local! {
    pub(crate) static TEST_KEYCHAIN: std::cell::RefCell<Option<Result<Option<[u8;32]>>>> = const { std::cell::RefCell::new(None) };
}
fn keychain_read(service: &str, account: &str) -> Result<Option<[u8; 32]>> {
    #[cfg(test)]
    if let Some(mock) = TEST_KEYCHAIN.with_borrow(Clone::clone) {
        return mock;
    }
    let output = security(&["find-generic-password", "-s", service, "-a", account, "-w"])?;
    if output.status.code() == Some(44) {
        return Ok(None);
    }
    if !output.status.success() {
        return Err("钥匙串不可访问，请检查锁定状态或授权".into());
    }
    parse_hex_key(&String::from_utf8_lossy(&output.stdout))
        .map(Some)
        .ok_or_else(|| "钥匙串主密钥格式错误".into())
}
fn unique_key(
    keys: impl IntoIterator<Item = Result<Option<[u8; 32]>>>,
) -> Result<Option<[u8; 32]>> {
    let mut found = None;
    for result in keys {
        if let Some(key) = result? {
            if found.is_some_and(|v| v != key) {
                return Err("新旧钥匙串密钥冲突，禁止覆盖".into());
            }
            found = Some(key)
        }
    }
    Ok(found)
}
pub fn sync_key(root: &Path, resolved: &VaultKeyResolution) -> Result<()> {
    if resolved.storage != "macos-keychain" {
        return Ok(());
    }
    let account = &accounts(root)?[0];
    if let Some(key) = keychain_read(KEYCHAIN_SERVICE, account)? {
        if key != resolved.key {
            return Err("钥匙串主密钥冲突".into());
        }
        return Ok(());
    }
    let out = security(&[
        "add-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        account,
        "-w",
        &encode_hex_key(&resolved.key),
    ])?;
    if !out.status.success() || keychain_read(KEYCHAIN_SERVICE, account)? != Some(resolved.key) {
        return Err("主密钥同步或回读失败".into());
    }
    Ok(())
}
pub fn resolve_vault_key(root: &Path, create: bool) -> Result<VaultKeyResolution> {
    if let Some(raw) = hub::setting("VAULT_KEY_HEX") {
        return Ok(VaultKeyResolution {
            key: parse_hex_key(&raw).ok_or("环境变量主密钥格式错误")?,
            storage: "env".into(),
        });
    }
    let backend = hub::setting("VAULT_KEY_BACKEND")
        .unwrap_or_else(|| "auto".into())
        .to_ascii_lowercase();
    if !matches!(
        backend.as_str(),
        "auto" | "file" | "keychain" | "macos-keychain"
    ) {
        return Err("未知密码簿密钥后端".into());
    }
    let mac = cfg!(target_os = "macos") && backend != "file" && !is_temporary_workspace(root);
    #[cfg(test)]
    let mac = mac || TEST_KEYCHAIN.with_borrow(Option::is_some);
    if mac {
        let ids = accounts(root)?;
        if let Some(key) = unique_key(
            [KEYCHAIN_SERVICE, LEGACY_SERVICE]
                .into_iter()
                .flat_map(|service| ids.iter().map(move |id| keychain_read(service, id))),
        )? {
            return Ok(VaultKeyResolution {
                key,
                storage: "macos-keychain".into(),
            });
        }
    }
    let file = root.join(KEY_FILE_NAME);
    if hub::exists(&file)? {
        let raw = fs::read_to_string(file).map_err(|e| e.to_string())?;
        return Ok(VaultKeyResolution {
            key: parse_hex_key(&raw).ok_or("本机密钥文件格式错误")?,
            storage: "keyfile".into(),
        });
    }
    if !create {
        return Err("无法解密密码簿：未找到主密钥".into());
    }
    let mut key = [0; 32];
    OsRng.fill_bytes(&mut key);
    let resolved = VaultKeyResolution {
        key,
        storage: if mac { "macos-keychain" } else { "keyfile" }.into(),
    };
    if mac {
        sync_key(root, &resolved)?
    } else {
        #[cfg(windows)]
        create_private_key(&file, format!("{}\n", encode_hex_key(&key)).as_bytes())?;
        #[cfg(not(windows))]
        crate::library::atomic_write(
            &file,
            format!("{}\n", encode_hex_key(&key)).as_bytes(),
            true,
        )?;
    }
    Ok(resolved)
}

pub fn encrypt_book_payload(
    text: &str,
    resolved: &VaultKeyResolution,
) -> Result<EncryptedBookEnvelope> {
    seal(text, resolved, AAD)
}
fn seal(
    plaintext_json: &str,
    resolved: &VaultKeyResolution,
    aad: &[u8],
) -> Result<EncryptedBookEnvelope> {
    let cipher = Aes256Gcm::new_from_slice(&resolved.key)
        .map_err(|_| "初始化 AES-256-GCM 失败。".to_owned())?;
    let mut iv = [0u8; 12];
    OsRng.fill_bytes(&mut iv);
    let nonce = Nonce::from_slice(&iv);

    let mut buffer = plaintext_json.as_bytes().to_vec();
    let tag = cipher
        .encrypt_in_place_detached(nonce, aad, &mut buffer)
        .map_err(|_| "密码簿加密失败。".to_owned())?;

    Ok(EncryptedBookEnvelope {
        version: 2,
        cipher: "aes-256-gcm".to_owned(),
        key_storage: resolved.storage.clone(),
        updated_at: now_epoch_secs(),
        iv: BASE64.encode(iv),
        tag: BASE64.encode(tag.as_slice()),
        ciphertext: BASE64.encode(&buffer),
    })
}

pub fn decrypt_book_payload(
    envelope: &EncryptedBookEnvelope,
    resolved: &VaultKeyResolution,
    allow_old: bool,
) -> Result<String> {
    if envelope.version != 2
        || envelope.cipher != "aes-256-gcm"
        || !matches!(
            envelope.key_storage.as_str(),
            "macos-keychain" | "keyfile" | "env"
        )
    {
        return Err("密码簿信封格式异常".into());
    }
    let iv_bytes = BASE64
        .decode(&envelope.iv)
        .map_err(|_| "密码簿密文 IV 格式损坏。".to_owned())?;
    let tag_bytes = BASE64
        .decode(&envelope.tag)
        .map_err(|_| "密码簿密文 Tag 格式损坏。".to_owned())?;
    let buffer = BASE64
        .decode(&envelope.ciphertext)
        .map_err(|_| "密码簿密文内容格式损坏。".to_owned())?;

    if iv_bytes.len() != 12 || tag_bytes.len() != 16 {
        return Err("密码簿密文参数长度无效。".to_owned());
    }

    for aad in [AAD, LEGACY_AAD]
        .into_iter()
        .take(if allow_old { 2 } else { 1 })
    {
        let cipher = Aes256Gcm::new_from_slice(&resolved.key).map_err(|_| "密钥无效")?;
        let mut bytes = buffer.clone();
        if cipher
            .decrypt_in_place_detached(
                Nonce::from_slice(&iv_bytes),
                aad,
                &mut bytes,
                Tag::from_slice(&tag_bytes),
            )
            .is_ok()
        {
            return String::from_utf8(bytes).map_err(|_| "密码簿 UTF-8 无效".into());
        }
    }
    Err("密码簿解密校验失败".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn key_conflicts_and_aliases() {
        assert!(unique_key([Ok(Some([1; 32])), Ok(Some([2; 32]))]).is_err());
        assert!(unique_key([Ok(None), Err("denied".into())]).is_err());
        assert_eq!(
            unique_key([Ok(Some([1; 32])), Ok(Some([1; 32]))]).unwrap(),
            Some([1; 32])
        );
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let link = tmp.path().join("alias");
        let real = tmp.path().join(hub::NEW);
        fs::create_dir(&real).unwrap();
        #[cfg(not(unix))]
        let link = real.clone();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let ids = accounts(&link).unwrap();
        assert!(ids.contains(&derived(&link)));
        assert!(ids.contains(&derived(&hub::canonical(&real).unwrap())));
        assert!(ids.contains(&derived(
            &hub::canonical(&tmp.path().join(hub::OLD)).unwrap()
        )));
    }
    #[test]
    fn rust_typescript_old_and_new_cross_decrypt() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        let key = resolve_vault_key(p, true).unwrap();
        let plain = r#"{"entries":[{"id":"demo","title":"样例","username":"user","password":"test-only"}]}"#;
        fs::write(p.join("sample.json"), plain).unwrap();
        for (name, aad) in [("old", LEGACY_AAD), ("new", AAD)] {
            let env = seal(plain, &key, aad).unwrap();
            fs::write(
                p.join(format!("rust-{name}")),
                serde_json::to_vec(&env).unwrap(),
            )
            .unwrap();
        }
        let output = Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../mcp/ssh-server/test/interop.mjs"
            ))
            .arg(p)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        for name in ["old", "new"] {
            let raw = fs::read(p.join(format!("ts-{name}"))).unwrap();
            let mut env: EncryptedBookEnvelope = serde_json::from_slice(&raw).unwrap();
            assert_eq!(decrypt_book_payload(&env, &key, true).unwrap(), plain);
            assert_eq!(
                decrypt_book_payload(&env, &key, false).is_ok(),
                name == "new"
            );
            fs::write(p.join("password-book.local.json"), raw).unwrap();
            crate::server_hub::migrate_password_book_to_vault(p).unwrap();
            let upgraded = serde_json::from_slice::<EncryptedBookEnvelope>(
                &fs::read(p.join("password-book.local.json")).unwrap(),
            )
            .unwrap();
            assert_ne!(env.iv, upgraded.iv);
            assert_eq!(decrypt_book_payload(&upgraded, &key, false).unwrap(), plain);
            env.iv = BASE64.encode([0; 11]);
            assert!(decrypt_book_payload(&env, &key, true).is_err());
            env.iv = upgraded.iv;
            env.tag = BASE64.encode([0; 15]);
            assert!(decrypt_book_payload(&env, &key, true).is_err());
        }
    }
}

// Keep the interoperable hex format, but restrict the empty temporary file
// before any secret reaches disk. Same-directory rename preserves its DACL.
#[cfg(windows)]
fn create_private_key(file: &Path, bytes: &[u8]) -> Result<()> {
    use std::{io::Write, os::windows::process::CommandExt};
    let mut temp = tempfile::NamedTempFile::new_in(file.parent().ok_or("无密钥目录")?)
        .map_err(|e| e.to_string())?;
    let who = Command::new(crate::platform::system_tool("whoami.exe")?)
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| e.to_string())?;
    let output = String::from_utf8_lossy(&who.stdout);
    let sid = output
        .trim()
        .rsplit(',')
        .next()
        .unwrap_or("")
        .trim_matches('"');
    if !who.status.success()
        || !sid.starts_with("S-1-")
        || !sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        return Err("无法确认当前 Windows 用户".into());
    }
    let acl = Command::new(crate::platform::system_tool("icacls.exe")?)
        .arg(temp.path())
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{sid}:F"))
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| e.to_string())?;
    if !acl.status.success() {
        return Err("无法限制密钥文件权限，请使用支持 ACL 的个人目录".into());
    }
    temp.write_all(bytes).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist_noclobber(file).map_err(|e| e.to_string())?;
    Ok(())
}
