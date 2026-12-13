//! Secret storage.
//!
//! Desktop platforms (Windows Credential Manager, Linux kernel keyring,
//! macOS/iOS Keychain) go through the `keyring` crate with the matching
//! platform feature enabled in Cargo.toml — without a feature, keyring
//! silently uses an in-memory mock that loses values between Entry
//! instances. Android has no keyring backend, so there we fall back to a
//! file inside the app-private data directory (sandboxed per-app
//! storage), written with owner-only permissions where supported.

use std::path::PathBuf;
use std::sync::OnceLock;

#[cfg(any(windows, target_os = "linux", target_os = "macos", target_os = "ios"))]
use keyring::Entry;

const SERVICE: &str = "GitDrive";
const USER: &str = "github-token";
const OAUTH_CLIENT_ID_USER: &str = "oauth-client-id";

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Called once at startup (Tauri setup hook) so the file fallback knows
/// where the app-private directory is. Harmless on keyring platforms.
pub fn init_data_dir(path: PathBuf) {
    let _ = DATA_DIR.set(path);
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "ios")))]
fn data_dir() -> PathBuf {
    DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("GitDrive"))
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", target_os = "ios"))]
fn entry_for(service: &str, user: &str) -> Result<Entry, String> {
    Entry::new(service, user).map_err(|e| format!("Credential store unavailable: {e}"))
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", target_os = "ios"))]
fn backend_get(service: &str, user: &str) -> Option<String> {
    match entry_for(service, user) {
        Ok(e) => match e.get_password() {
            Ok(t) if !t.trim().is_empty() => Some(t.trim().to_string()),
            _ => None,
        },
        Err(_) => None,
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", target_os = "ios"))]
fn backend_set(service: &str, user: &str, token: &str) -> Result<(), String> {
    let entry = entry_for(service, user)?;
    entry
        .set_password(token)
        .map_err(|e| format!("Could not save token to the system credential store: {e}"))?;
    // Read it back through a fresh entry. This catches a misconfigured
    // keyring backend (e.g. keyring's in-memory mock store, used when the
    // platform feature is missing) instead of silently "saving" a token
    // that is gone the moment this call returns.
    let verify = entry_for(service, user)?;
    match verify.get_password() {
        Ok(back) if back.trim() == token => Ok(()),
        _ => Err("Token was saved but could not be read back from the credential store.".to_string()),
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos", target_os = "ios"))]
fn backend_clear(service: &str, user: &str) {
    if let Ok(e) = entry_for(service, user) {
        let _ = e.delete_credential();
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "ios")))]
fn secret_file(service: &str, user: &str) -> PathBuf {
    data_dir().join("secrets").join(format!("{service}-{user}.token"))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "ios")))]
fn backend_get(service: &str, user: &str) -> Option<String> {
    match std::fs::read_to_string(secret_file(service, user)) {
        Ok(t) if !t.trim().is_empty() => Some(t.trim().to_string()),
        _ => None,
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "ios")))]
fn backend_set(service: &str, user: &str, token: &str) -> Result<(), String> {
    use std::io::Write;
    let path = secret_file(service, user);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create app data directory: {e}"))?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&path)
        .map_err(|e| format!("Could not save token to app data: {e}"))?;
    f.write_all(token.as_bytes())
        .map_err(|e| format!("Could not save token to app data: {e}"))?;
    drop(f);
    match backend_get(service, user) {
        Some(back) if back == token => Ok(()),
        _ => Err("Token was saved but could not be read back from app data.".to_string()),
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "ios")))]
fn backend_clear(service: &str, user: &str) {
    let _ = std::fs::remove_file(secret_file(service, user));
}

fn get_for(service: &str, user: &str) -> Option<String> {
    backend_get(service, user)
}

fn set_for(service: &str, user: &str, token: &str) -> Result<(), String> {
    let t = token.trim();
    if t.is_empty() {
        return Err("Token is empty".into());
    }
    backend_set(service, user, t)
}

fn clear_for(service: &str, user: &str) {
    backend_clear(service, user);
}

pub fn get_token() -> Option<String> {
    get_for(SERVICE, USER)
}

pub fn set_token(token: &str) -> Result<(), String> {
    set_for(SERVICE, USER, token)
}

pub fn clear_token() {
    clear_for(SERVICE, USER);
}

pub fn get_oauth_client_id() -> Option<String> {
    get_for(SERVICE, OAUTH_CLIENT_ID_USER)
}

pub fn set_oauth_client_id(client_id: &str) -> Result<(), String> {
    set_for(SERVICE, OAUTH_CLIENT_ID_USER, client_id)
}

pub fn clear_oauth_client_id() {
    clear_for(SERVICE, OAUTH_CLIENT_ID_USER);
}

/// Classifies the stored token by its prefix, without exposing it.
/// `gho_` = OAuth app token (device flow), `ghp_` = classic PAT,
/// `github_pat_` = fine-grained PAT.
pub fn token_kind() -> String {
    match get_token() {
        Some(t) if t.starts_with("gho_") => "oauth".to_string(),
        Some(t) if t.starts_with("github_pat_") => "fine-grained".to_string(),
        Some(t) if t.starts_with("ghp_") => "personal-access-token".to_string(),
        _ => "unknown".to_string(),
    }
}

pub fn require_token() -> Result<String, String> {
    get_token().ok_or_else(|| "Not signed in. Sign in with GitHub or add a token in Settings.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression test: the token must survive being read back through a
    /// brand-new Entry (i.e. a real persistent store, not keyring's mock).
    #[test]
    fn token_roundtrips_through_persistent_store() {
        let service = "GitDriveTests";
        let user = "token-probe";
        clear_for(service, user);
        set_for(service, user, "probe-token-123").expect("set probe token");
        assert_eq!(
            get_for(service, user).as_deref(),
            Some("probe-token-123"),
            "token must persist across Entry instances"
        );
        clear_for(service, user);
        assert_eq!(get_for(service, user), None);
    }
}
