use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Write as StdWrite;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

/// Set when the user explicitly quits (tray menu / close dialog), so the
/// close-request interception in lib.rs lets the window actually close.
pub static QUITTING: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_fs::{FilePath as FsFilePath, FsExt, OpenOptions as FsOpenOptions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::storage;

const API: &str = "https://api.github.com";
/// Files at or above this size go through Git LFS instead of the Contents API.
const LFS_THRESHOLD: u64 = 25 * 1024 * 1024;
const VERSION_LINES: &str = "version https://git-lfs.github.com/spec/v1";

/// OAuth App Client ID baked into distributed builds. A Client ID is a
/// public identifier (not a secret), and the device flow needs no secret,
/// so maintainers can embed theirs for one-click sign-in by end users:
/// create an OAuth App under your GitHub account (Settings → Developer
/// settings → OAuth Apps), then either fill this constant or build with
/// the GITDRIVE_OAUTH_CLIENT_ID environment variable set. A Client ID the
/// user saves in Settings always takes precedence over these.
const EMBEDDED_OAUTH_CLIENT_ID: &str = "Ov23liyo6jL3XKHVJXFq";
const BUILD_TIME_OAUTH_CLIENT_ID: Option<&str> = option_env!("GITDRIVE_OAUTH_CLIENT_ID");

fn pick_client_id(
    stored: Option<String>,
    build_time: Option<&str>,
    embedded: &str,
) -> Option<String> {
    if let Some(s) = stored.filter(|s| !s.trim().is_empty()) {
        return Some(s);
    }
    if let Some(e) = build_time.filter(|s| !s.trim().is_empty()) {
        return Some(e.trim().to_string());
    }
    if !embedded.trim().is_empty() {
        return Some(embedded.trim().to_string());
    }
    None
}

fn effective_oauth_client_id() -> Option<String> {
    pick_client_id(
        storage::get_oauth_client_id(),
        BUILD_TIME_OAUTH_CLIENT_ID,
        EMBEDDED_OAUTH_CLIENT_ID,
    )
}

fn has_builtin_client_id() -> bool {
    BUILD_TIME_OAUTH_CLIENT_ID.is_some_and(|s| !s.trim().is_empty())
        || !EMBEDDED_OAUTH_CLIENT_ID.trim().is_empty()
}

/// Appends a timestamped line to %LOCALAPPDATA%\GitDrive\gitdrive.log.
/// Never logs tokens or file contents — endpoints, statuses, and timings only.
pub fn log_line(msg: &str) {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("GitDrive");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("gitdrive.log");
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{secs}] {msg}");
    }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("GitDrive/0.1 (Tauri)")
            .build()
            .expect("http client")
    })
}

fn enc_seg(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn enc_path(p: &str) -> String {
    p.split('/')
        .filter(|s| !s.is_empty())
        .map(enc_seg)
        .collect::<Vec<_>>()
        .join("/")
}

fn api_req(
    token: &str,
    method: reqwest::Method,
    url: String,
) -> reqwest::RequestBuilder {
    http().request(method, url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        // API JSON calls must never hang forever. Large downloads and LFS
        // uploads override this on their own request builders.
        .timeout(std::time::Duration::from_secs(60))
}

fn err_msg(status: reqwest::StatusCode, v: &Value) -> String {
    let m = v.get("message").and_then(|x| x.as_str()).unwrap_or("request failed");
    match v.get("errors") {
        Some(e) => format!("GitHub API {status}: {m} ({e})"),
        None => format!("GitHub API {status}: {m}"),
    }
}

async fn json_resp(resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid response from GitHub: {e}"))?;
    if status.is_success() {
        Ok(v)
    } else {
        Err(err_msg(status, &v))
    }
}

fn client_token() -> Result<String, String> {
    storage::require_token()
}

// ---------------------------------------------------------------------------
// Types returned to the frontend
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UserInfo {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: String,
    pub html_url: String,
    pub public_repos: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    pub id: u64,
    pub name: String,
    pub full_name: String,
    pub owner: String,
    pub description: Option<String>,
    pub private: bool,
    pub html_url: String,
    pub default_branch: String,
    pub size_kb: u64,
    pub stargazers_count: u64,
    pub forks_count: u64,
    pub updated_at: Option<String>,
    pub language: Option<String>,
    pub archived: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub sha: String,
    pub size: u64,
    pub html_url: Option<String>,
    pub download_url: Option<String>,
    pub is_lfs: bool,
    pub lfs_oid: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub kind: String, // image | text | binary
    pub mime: String,
    pub data: String,
    pub size: u64,
    pub is_lfs: bool,
    pub message: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub name: String,
    pub path: String,
    pub html_url: String,
    pub repo: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UploadSummary {
    pub uploaded: u64,
    pub bytes: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    id: String,
    label: String,
    file: String,
    done: u64,
    total: u64,
    percent: u32,
    phase: String,
}

fn emit(app: &AppHandle, id: &str, label: &str, file: &str, done: u64, total: u64, phase: &str) {
    let percent = if total == 0 {
        0
    } else {
        ((done as f64 / total as f64) * 100.0).min(100.0) as u32
    };
    let _ = app.emit(
        "transfer-progress",
        Progress {
            id: id.to_string(),
            label: label.to_string(),
            file: file.to_string(),
            done,
            total,
            percent,
            phase: phase.to_string(),
        },
    );
}

fn parse_user(v: &Value) -> UserInfo {
    UserInfo {
        login: v["login"].as_str().unwrap_or_default().into(),
        name: v["name"].as_str().map(|s| s.to_string()),
        avatar_url: v["avatar_url"].as_str().unwrap_or_default().into(),
        html_url: v["html_url"].as_str().unwrap_or_default().into(),
        public_repos: v["public_repos"].as_u64(),
    }
}

fn parse_repo(v: &Value) -> Repo {
    Repo {
        id: v["id"].as_u64().unwrap_or_default(),
        name: v["name"].as_str().unwrap_or_default().into(),
        full_name: v["full_name"].as_str().unwrap_or_default().into(),
        owner: v["owner"]["login"].as_str().unwrap_or_default().into(),
        description: v["description"].as_str().map(|s| s.to_string()),
        private: v["private"].as_bool().unwrap_or(false),
        html_url: v["html_url"].as_str().unwrap_or_default().into(),
        default_branch: v["default_branch"].as_str().unwrap_or("main").into(),
        size_kb: v["size"].as_u64().unwrap_or_default(),
        stargazers_count: v["stargazers_count"].as_u64().unwrap_or_default(),
        forks_count: v["forks_count"].as_u64().unwrap_or_default(),
        updated_at: v["updated_at"].as_str().map(|s| s.to_string()),
        language: v["language"].as_str().map(|s| s.to_string()),
        archived: v["archived"].as_bool().unwrap_or(false),
    }
}

fn parse_entry(v: &Value) -> Entry {
    Entry {
        name: v["name"].as_str().unwrap_or_default().into(),
        path: v["path"].as_str().unwrap_or_default().into(),
        type_: v["type"].as_str().unwrap_or("file").into(),
        sha: v["sha"].as_str().unwrap_or_default().into(),
        size: v["size"].as_u64().unwrap_or_default(),
        html_url: v["html_url"].as_str().map(|s| s.to_string()),
        download_url: v["download_url"].as_str().map(|s| s.to_string()),
        is_lfs: false,
        lfs_oid: None,
    }
}

// ---------------------------------------------------------------------------
// Auth commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn auth_has_token() -> bool {
    storage::get_token().is_some()
}

#[tauri::command]
pub fn auth_clear_token() {
    storage::clear_token();
}

async fn fetch_user(token: &str) -> Result<UserInfo, String> {
    let resp = api_req(token, reqwest::Method::GET, format!("{API}/user"))
        .send()
        .await
        .map_err(|e| format!("Network error talking to GitHub: {e}"))?;
    Ok(parse_user(&json_resp(resp).await?))
}

#[tauri::command]
pub async fn auth_set_token(token: String) -> Result<UserInfo, String> {
    let t = token.trim().to_string();
    if t.is_empty() {
        return Err("Paste a token first.".into());
    }
    let user = fetch_user(&t).await?;
    log_line("auth_set_token: GitHub validated token");
    storage::set_token(&t)?;
    log_line("auth_set_token: token saved to credential store and read back");
    Ok(user)
}

#[tauri::command]
pub async fn auth_get_user() -> Result<UserInfo, String> {
    let token = client_token()?;
    let user = fetch_user(&token).await?;
    log_line("auth_get_user: ok");
    Ok(user)
}

#[tauri::command]
pub fn auth_token_kind() -> String {
    storage::token_kind()
}

/// Granted OAuth scopes for classic/OAuth tokens (empty for fine-grained
/// PATs, which don't report scopes this way). Never returns the token.
#[tauri::command]
pub async fn auth_scopes() -> String {
    let Ok(token) = client_token() else {
        return String::new();
    };
    let Ok(resp) = api_req(&token, reqwest::Method::GET, format!("{API}/user"))
        .send()
        .await
    else {
        return String::new();
    };
    resp.headers()
        .get("x-oauth-scopes")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

// ---------------------------------------------------------------------------
// OAuth device flow (browser sign-in, no client secret required)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DevicePoll {
    /// "success" | "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | other GitHub error
    pub status: String,
    pub access_token: Option<String>,
    pub error_description: Option<String>,
}

fn validate_client_id(raw: &str) -> Result<String, String> {
    let id = raw.trim().to_string();
    if id.is_empty() {
        return Err("Enter your OAuth App Client ID first.".into());
    }
    if id.len() < 10 || id.len() > 100 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("That doesn't look like a GitHub Client ID (it should be the ID from your OAuth App settings page).".into());
    }
    Ok(id)
}

fn parse_device_start(v: &Value) -> Result<DeviceStart, String> {
    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        let desc = v.get("error_description").and_then(|e| e.as_str()).unwrap_or("");
        return Err(if desc.is_empty() {
            format!("GitHub device sign-in failed: {err}")
        } else {
            format!("GitHub device sign-in failed: {desc}")
        });
    }
    Ok(DeviceStart {
        device_code: v["device_code"].as_str().unwrap_or_default().into(),
        user_code: v["user_code"].as_str().unwrap_or_default().into(),
        verification_uri: v["verification_uri"]
            .as_str()
            .unwrap_or("https://github.com/login/device")
            .into(),
        expires_in: v["expires_in"].as_u64().unwrap_or(900),
        interval: v["interval"].as_u64().unwrap_or(5),
    })
}

fn parse_device_poll(v: &Value) -> DevicePoll {
    if let Some(token) = v["access_token"].as_str().filter(|t| !t.is_empty()) {
        return DevicePoll {
            status: "success".into(),
            access_token: Some(token.to_string()),
            error_description: None,
        };
    }
    DevicePoll {
        status: v["error"].as_str().unwrap_or("unknown").into(),
        access_token: None,
        error_description: v["error_description"].as_str().map(|s| s.to_string()),
    }
}

#[tauri::command]
pub fn get_oauth_client_id() -> Option<String> {
    effective_oauth_client_id()
}

/// "custom" (saved in Settings) | "custom-builtin" (both; custom wins) |
/// "builtin" (baked into this build) | "none"
#[tauri::command]
pub fn get_oauth_client_id_source() -> String {
    let custom = storage::get_oauth_client_id().is_some_and(|s| !s.trim().is_empty());
    let builtin = has_builtin_client_id();
    match (custom, builtin) {
        (true, true) => "custom-builtin".to_string(),
        (true, false) => "custom".to_string(),
        (false, true) => "builtin".to_string(),
        (false, false) => "none".to_string(),
    }
}

#[tauri::command]
pub fn clear_oauth_client_id() {
    storage::clear_oauth_client_id();
}

#[tauri::command]
pub fn set_oauth_client_id(client_id: String) -> Result<(), String> {
    let id = validate_client_id(&client_id)?;
    storage::set_oauth_client_id(&id)
}

#[tauri::command]
pub async fn oauth_device_start(client_id: String) -> Result<DeviceStart, String> {
    let id = validate_client_id(&client_id)?;
    log_line("oauth_device_start: requesting device code");
    let resp = http()
        .post("https://github.com/login/device/code")
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(30))
        .form(&[
            ("client_id", id.as_str()),
            // delete_repo is a separate scope from `repo`; without it,
            // deleting repositories via the API always 403s.
            ("scope", "repo delete_repo read:user"),
        ])
        .send()
        .await
        .map_err(|e| format!("Network error talking to GitHub: {e}"))?;
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid response from GitHub: {e}"))?;
    let start = parse_device_start(&v)?;
    log_line("oauth_device_start: code issued");
    Ok(start)
}

#[tauri::command]
pub async fn oauth_device_poll(client_id: String, device_code: String) -> Result<DevicePoll, String> {
    let id = validate_client_id(&client_id)?;
    let resp = http()
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(30))
        .form(&[
            ("client_id", id.as_str()),
            ("device_code", device_code.trim()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await
        .map_err(|e| format!("Network error talking to GitHub: {e}"))?;
    let v: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid response from GitHub: {e}"))?;
    let poll = parse_device_poll(&v);
    if poll.status == "success" {
        log_line("oauth_device_poll: authorized");
    }
    Ok(poll)
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

async fn list_repos_from(token: &str, url_base: &str) -> Result<Vec<Repo>, String> {
    let mut out = Vec::new();
    for page in 1..=10u32 {
        let url = format!("{url_base}&page={page}");
        log_line(&format!("list_repos page {page}: start"));
        let token_owned = token.to_string();
        let fetch = async move {
            let resp = api_req(&token_owned, reqwest::Method::GET, url)
                .send()
                .await
                .map_err(|e| format!("Network error: {e}"))?;
            json_resp(resp).await
        };
        let v = match tokio::time::timeout(std::time::Duration::from_secs(35), fetch).await {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                log_line(&format!("list_repos page {page}: error {e}"));
                return Err(e);
            }
            Err(_) => {
                let msg = format!(
                    "Loading repositories timed out on page {page} (35s). GitHub did not respond — check your connection and try again."
                );
                log_line(&format!("list_repos page {page}: TIMEOUT"));
                return Err(msg);
            }
        };
        let arr = v.as_array().cloned().unwrap_or_default();
        let n = arr.len();
        log_line(&format!("list_repos page {page}: {n} repos"));
        if n == 0 {
            break;
        }
        out.extend(arr.iter().map(parse_repo));
        if n < 100 {
            break;
        }
    }
    log_line(&format!("list_repos done: {} repos", out.len()));
    Ok(out)
}

#[tauri::command]
pub async fn list_repos() -> Result<Vec<Repo>, String> {
    let token = client_token()?;
    list_repos_from(
        &token,
        &format!("{API}/user/repos?per_page=100&sort=updated&direction=desc&affiliation=owner,collaborator,organization_member"),
    )
    .await
}

#[tauri::command]
pub async fn list_starred_repos() -> Result<Vec<Repo>, String> {
    let token = client_token()?;
    list_repos_from(&token, &format!("{API}/user/starred?per_page=100&sort=updated"))
        .await
}

#[tauri::command]
pub async fn get_repo(owner: String, repo: String) -> Result<Repo, String> {
    let token = client_token()?;
    let url = format!("{API}/repos/{}/{}/", enc_seg(&owner), enc_seg(&repo));
    let resp = api_req(&token, reqwest::Method::GET, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    Ok(parse_repo(&json_resp(resp).await?))
}

#[tauri::command]
pub async fn create_repo(
    name: String,
    description: Option<String>,
    private: bool,
    auto_init: bool,
) -> Result<Repo, String> {
    let token = client_token()?;
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Repository name is required.".into());
    }
    let mut body = json!({
        "name": name,
        "private": private,
        "auto_init": auto_init,
    });
    if let Some(d) = description.filter(|s| !s.trim().is_empty()) {
        body["description"] = json!(d.trim());
    }
    let resp = api_req(&token, reqwest::Method::POST, format!("{API}/user/repos"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    Ok(parse_repo(&json_resp(resp).await?))
}

#[tauri::command]
pub async fn delete_repo(owner: String, repo: String) -> Result<(), String> {
    let token = client_token()?;
    let url = format!("{API}/repos/{}/{}", enc_seg(&owner), enc_seg(&repo));
    let resp = api_req(&token, reqwest::Method::DELETE, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let status = resp.status();
    if status.is_success() || status == reqwest::StatusCode::NO_CONTENT {
        Ok(())
    } else {
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        let mut msg = err_msg(status, &v);
        if status.as_u16() == 403 {
            msg.push_str(" (Deleting a repository requires admin access plus the delete_repo scope — re-sign in with GitHub to grant it, or use a token that includes it. GitHub Settings > Applications can also do this.)");
        }
        Err(msg)
    }
}

#[tauri::command]
pub async fn list_branches(owner: String, repo: String) -> Result<Vec<String>, String> {
    let token = client_token()?;
    let url = format!(
        "{API}/repos/{}/{}/branches?per_page=100",
        enc_seg(&owner),
        enc_seg(&repo)
    );
    let resp = api_req(&token, reqwest::Method::GET, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let v = json_resp(resp).await?;
    Ok(v.as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(|b| b["name"].as_str().map(|s| s.to_string()))
        .collect())
}

// ---------------------------------------------------------------------------
// Contents API helpers
// ---------------------------------------------------------------------------

fn contents_url(owner: &str, repo: &str, path: &str, branch: &Option<String>) -> String {
    let mut url = format!(
        "{API}/repos/{}/{}/contents/{}",
        enc_seg(owner),
        enc_seg(repo),
        enc_path(path)
    );
    if let Some(b) = branch {
        if !b.is_empty() {
            url.push_str(&format!("?ref={}", enc_seg(b)));
        }
    }
    url
}

async fn get_contents(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
) -> Result<Value, String> {
    let resp = api_req(
        token,
        reqwest::Method::GET,
        contents_url(owner, repo, path, branch),
    )
    .send()
    .await
    .map_err(|e| format!("Network error: {e}"))?;
    json_resp(resp).await
}

/// Returns Some(sha) when a file (not a directory) exists at `path`.
async fn existing_file_sha(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
) -> Option<String> {
    let v = get_contents(token, owner, repo, path, branch).await.ok()?;
    if v.get("type").and_then(|t| t.as_str()) == Some("file") {
        v["sha"].as_str().map(|s| s.to_string())
    } else {
        None
    }
}

async fn put_contents(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
    bytes: &[u8],
    message: &str,
    sha: Option<String>,
) -> Result<Value, String> {
    let url = format!(
        "{API}/repos/{}/{}/contents/{}",
        enc_seg(owner),
        enc_seg(repo),
        enc_path(path)
    );
    let mut body = json!({
        "message": message,
        "content": B64.encode(bytes),
    });
    if let Some(b) = branch {
        if !b.is_empty() {
            body["branch"] = json!(b);
        }
    }
    if let Some(s) = sha {
        body["sha"] = json!(s);
    }
    let resp = api_req(token, reqwest::Method::PUT, url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    json_resp(resp).await
}

async fn delete_contents(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
    sha: &str,
    message: &str,
) -> Result<(), String> {
    let url = format!(
        "{API}/repos/{}/{}/contents/{}",
        enc_seg(owner),
        enc_seg(repo),
        enc_path(path)
    );
    let mut body = json!({ "message": message, "sha": sha });
    if let Some(b) = branch {
        if !b.is_empty() {
            body["branch"] = json!(b);
        }
    }
    let resp = api_req(token, reqwest::Method::DELETE, url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let status = resp.status();
    if status.is_success() {
        Ok(())
    } else {
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        let mut msg = err_msg(status, &v);
        if status.as_u16() == 403 {
            msg.push_str(" (File deletion needs Contents write access on an unprotected branch; rapid repeated deletes can also trigger GitHub secondary rate limits — pause a minute and retry.)");
        }
        Err(msg)
    }
}

async fn resolve_branch(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
) -> Result<String, String> {
    if let Some(b) = branch {
        if !b.is_empty() {
            return Ok(b.clone());
        }
    }
    let url = format!("{API}/repos/{}/{}", enc_seg(owner), enc_seg(repo));
    let resp = api_req(token, reqwest::Method::GET, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let v = json_resp(resp).await?;
    Ok(v["default_branch"].as_str().unwrap_or("main").to_string())
}

/// Fetches the raw bytes stored in git (for LFS files this is the pointer).
/// Does NOT resolve LFS.
async fn fetch_raw_stored(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
) -> Result<Vec<u8>, String> {
    let resp = api_req(
        token,
        reqwest::Method::GET,
        contents_url(owner, repo, path, branch),
    )
    .header("Accept", "application/vnd.github.raw")
    .send()
    .await
    .map_err(|e| format!("Network error: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        return Err(err_msg(status, &v));
    }
    Ok(resp
        .bytes()
        .await
        .map_err(|e| format!("Download failed: {e}"))?
        .to_vec())
}

pub fn parse_lfs_pointer(bytes: &[u8]) -> Option<(String, u64)> {
    if bytes.len() > 1024 {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    if !text.starts_with(VERSION_LINES) {
        return None;
    }
    let mut oid: Option<String> = None;
    let mut size: Option<u64> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("oid sha256:") {
            oid = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("size ") {
            size = rest.trim().parse().ok();
        }
    }
    match (oid, size) {
        (Some(o), Some(s)) if o.len() == 64 && o.chars().all(|c| c.is_ascii_hexdigit()) => {
            Some((o, s))
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Git LFS
// ---------------------------------------------------------------------------

async fn lfs_batch(
    token: &str,
    owner: &str,
    repo: &str,
    operation: &str,
    oid: &str,
    size: u64,
) -> Result<Value, String> {
    let url = format!(
        "https://github.com/{}/{}.git/info/lfs/objects/batch",
        enc_seg(owner),
        enc_seg(repo)
    );
    let body = json!({
        "operation": operation,
        "transfers": ["basic"],
        "objects": [{ "oid": oid, "size": size }],
    });
    let resp = http()
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.git-lfs+json")
        .header("Content-Type", "application/vnd.git-lfs+json")
        .timeout(std::time::Duration::from_secs(30))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Git LFS network error: {e}"))?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        return Err(format!("Git LFS batch request failed ({status}): {v}"));
    }
    if let Some(m) = v["message"].as_str() {
        if !m.is_empty() && v.get("objects").is_none() {
            return Err(format!("Git LFS: {m}"));
        }
    }
    Ok(v)
}

async fn lfs_download_bytes(
    token: &str,
    owner: &str,
    repo: &str,
    oid: &str,
    size: u64,
) -> Result<Vec<u8>, String> {
    let v = lfs_batch(token, owner, repo, "download", oid, size).await?;
    let href = v["objects"][0]["actions"]["download"]["href"]
        .as_str()
        .ok_or_else(|| format!("Git LFS download link missing: {v}"))?
        .to_string();
    let resp = http()
        .get(&href)
        .timeout(std::time::Duration::from_secs(600))
        .send()
        .await
        .map_err(|e| format!("Git LFS download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Git LFS download failed ({})", resp.status()));
    }
    Ok(resp
        .bytes()
        .await
        .map_err(|e| format!("Git LFS download failed: {e}"))?
        .to_vec())
}

/// Fetches a file's real contents, resolving an LFS pointer when present.
async fn fetch_real_bytes(
    token: &str,
    owner: &str,
    repo: &str,
    path: &str,
    branch: &Option<String>,
) -> Result<Vec<u8>, String> {
    let stored = fetch_raw_stored(token, owner, repo, path, branch).await?;
    if let Some((oid, size)) = parse_lfs_pointer(&stored) {
        lfs_download_bytes(token, owner, repo, &oid, size).await
    } else {
        Ok(stored)
    }
}

async fn ensure_lfs_gitattributes(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
) -> Result<(), String> {
    let line = "* filter=lfs diff=lfs merge=lfs -text\n";
    match get_contents(token, owner, repo, ".gitattributes", branch).await {
        Ok(v) => {
            let sha = v["sha"].as_str().unwrap_or_default().to_string();
            let b64 = v["content"].as_str().unwrap_or_default().replace('\n', "");
            let existing = B64.decode(b64.as_bytes()).unwrap_or_default();
            let text = String::from_utf8_lossy(&existing).to_string();
            if text.contains("filter=lfs") {
                return Ok(());
            }
            let mut merged = text;
            if !merged.is_empty() && !merged.ends_with('\n') {
                merged.push('\n');
            }
            merged.push_str(line);
            put_contents(
                token,
                owner,
                repo,
                ".gitattributes",
                branch,
                merged.as_bytes(),
                "GitDrive: track files with Git LFS",
                Some(sha),
            )
            .await?;
            Ok(())
        }
        Err(_) => {
            put_contents(
                token,
                owner,
                repo,
                ".gitattributes",
                branch,
                line.as_bytes(),
                "GitDrive: track files with Git LFS",
                None,
            )
            .await?;
            Ok(())
        }
    }
}

async fn lfs_upload_file(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
    src: &Path,
    size: u64,
    oid: &str,
    app: &AppHandle,
    transfer_id: &str,
    label: &str,
    file_name: &str,
) -> Result<(), String> {
    ensure_lfs_gitattributes(token, owner, repo, branch).await?;
    let v = lfs_batch(token, owner, repo, "upload", oid, size).await?;
    let obj = &v["objects"][0];
    if obj["actions"]["upload"].is_null() {
        // Object already on the server (deduplicated by content hash).
        emit(app, transfer_id, label, file_name, size, size, "lfs");
        return Ok(());
    }
    let href = obj["actions"]["upload"]["href"]
        .as_str()
        .ok_or("Git LFS upload link missing")?
        .to_string();

    let f = tokio::fs::File::open(src)
        .await
        .map_err(|e| format!("Could not open {}: {e}", src.display()))?;
    let reader = tokio_util::io::ReaderStream::new(f);
    let mut req = http()
        .put(&href)
        .header("Content-Type", "application/octet-stream")
        .header("Content-Length", size.to_string())
        .body(reqwest::Body::wrap_stream(reader));
    if let Some(headers) = obj["actions"]["upload"]["header"].as_object() {
        for (k, val) in headers {
            if let Some(s) = val.as_str() {
                req = req.header(k.as_str(), s);
            }
        }
    }
    emit(app, transfer_id, label, file_name, 0, size, "uploading (LFS)");
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Git LFS upload failed: {e}"))?;
    if !resp.status().is_success() {
        let s = resp.status();
        let t = resp.text().await.unwrap_or_default();
        return Err(format!("Git LFS upload failed ({s}): {t}"));
    }

    if !obj["actions"]["verify"]["href"].is_null() {
        let vhref = obj["actions"]["verify"]["href"].as_str().unwrap_or_default().to_string();
        let mut vreq = http()
            .post(&vhref)
            .header("Accept", "application/vnd.git-lfs+json")
            .header("Content-Type", "application/vnd.git-lfs+json")
            .json(&json!({ "oid": oid, "size": size }));
        if let Some(headers) = obj["actions"]["verify"]["header"].as_object() {
            for (k, val) in headers {
                if let Some(s) = val.as_str() {
                    vreq = vreq.header(k.as_str(), s);
                }
            }
        }
        let vresp = vreq.send().await.map_err(|e| format!("Git LFS verify failed: {e}"))?;
        if !vresp.status().is_success() {
            return Err(format!("Git LFS verify failed ({})", vresp.status()));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Listing / preview
// ---------------------------------------------------------------------------

/// Probes every plausible-LFS-pointer file in a listing, 8 at a time.
/// Sequential probing made folders full of small files take minutes.
async fn enrich_entries(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
    entries: &mut [Entry],
) {
    let candidates: Vec<String> = entries
        .iter()
        .filter(|e| e.type_ == "file" && (80..=250).contains(&e.size))
        .map(|e| e.path.clone())
        .collect();
    for chunk in candidates.chunks(8) {
        let mut set = tokio::task::JoinSet::new();
        for path in chunk {
            let (tok, own, rep, br, p) = (
                token.to_string(),
                owner.to_string(),
                repo.to_string(),
                branch.clone(),
                path.clone(),
            );
            set.spawn(async move {
                let res = fetch_raw_stored(&tok, &own, &rep, &p, &br).await;
                (p, res)
            });
        }
        while let Some(out) = set.join_next().await {
            if let Ok((path, Ok(bytes))) = out {
                if let Some((oid, size)) = parse_lfs_pointer(&bytes) {
                    if let Some(e) = entries.iter_mut().find(|e| e.path == path) {
                        e.is_lfs = true;
                        e.lfs_oid = Some(oid);
                        e.size = size;
                    }
                }
            }
        }
    }
}

async fn enrich_lfs(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
    entry: &mut Entry,
) {
    // Real LFS pointer files are ~130 bytes. Only probe files of that size.
    if entry.type_ != "file" || !(80..=250).contains(&entry.size) {
        return;
    }
    if let Ok(bytes) = fetch_raw_stored(token, owner, repo, &entry.path, branch).await {
        if let Some((oid, size)) = parse_lfs_pointer(&bytes) {
            entry.is_lfs = true;
            entry.lfs_oid = Some(oid);
            entry.size = size;
        }
    }
}

#[tauri::command]
pub async fn list_dir(
    owner: String,
    repo: String,
    path: String,
    ref_name: Option<String>,
) -> Result<Vec<Entry>, String> {
    let token = client_token()?;
    let v = get_contents(&token, &owner, &repo, &path, &ref_name).await?;
    let mut entries: Vec<Entry> = Vec::new();
    if let Some(arr) = v.as_array() {
        entries = arr.iter().map(parse_entry).collect();
    } else if v.get("type").is_some() {
        entries = vec![parse_entry(&v)];
    }
    entries.retain(|e| e.name != ".gitkeep");
    let count = entries.len();
    enrich_entries(&token, &owner, &repo, &ref_name, &mut entries).await;
    log_line(&format!("list_dir {owner}/{repo} path='{path}': {count} entries"));
    Ok(entries)
}

fn mime_for(name: &str) -> (&'static str, &'static str) {
    // returns (kind, mime)
    let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "png" => ("image", "image/png"),
        "jpg" | "jpeg" => ("image", "image/jpeg"),
        "gif" => ("image", "image/gif"),
        "webp" => ("image", "image/webp"),
        "bmp" => ("image", "image/bmp"),
        "avif" => ("image", "image/avif"),
        "ico" => ("image", "image/x-icon"),
        "svg" => ("image", "image/svg+xml"),
        "txt" | "md" | "markdown" | "log" | "csv" | "json" | "xml" | "html" | "htm"
        | "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "rb" | "go" | "java" | "c" | "cpp"
        | "h" | "hpp" | "cs" | "css" | "scss" | "sh" | "ps1" | "yaml" | "yml" | "toml"
        | "ini" | "sql" | "vue" => ("text", "text/plain"),
        _ => ("binary", "application/octet-stream"),
    }
}

#[tauri::command]
pub async fn get_preview(
    owner: String,
    repo: String,
    path: String,
    ref_name: Option<String>,
) -> Result<Preview, String> {
    let token = client_token()?;
    let v = get_contents(&token, &owner, &repo, &path, &ref_name).await?;
    let mut entry = parse_entry(&v);
    enrich_lfs(&token, &owner, &repo, &ref_name, &mut entry).await;

    let file_name = path.rsplit('/').next().unwrap_or(&path).to_string();
    let (kind, mime) = mime_for(&file_name);

    if kind == "binary" {
        return Ok(Preview {
            kind: kind.into(),
            mime: mime.into(),
            data: String::new(),
            size: entry.size,
            is_lfs: entry.is_lfs,
            message: Some("No preview for this file type. Download it to view.".into()),
        });
    }
    let limit: u64 = if kind == "image" { 10 * 1024 * 1024 } else { 1_000_000 };
    if entry.size > limit {
        return Ok(Preview {
            kind: "binary".into(),
            mime: mime.into(),
            data: String::new(),
            size: entry.size,
            is_lfs: entry.is_lfs,
            message: Some(format!(
                "File is {} — too large to preview here (limit {}). Download it to view.",
                fmt_bytes(entry.size),
                fmt_bytes(limit)
            )),
        });
    }
    let bytes = fetch_real_bytes(&token, &owner, &repo, &path, &ref_name).await?;
    if kind == "image" {
        Ok(Preview {
            kind: kind.into(),
            mime: mime.into(),
            data: format!("data:{};base64,{}", mime, B64.encode(&bytes)),
            size: entry.size,
            is_lfs: entry.is_lfs,
            message: None,
        })
    } else {
        Ok(Preview {
            kind: kind.into(),
            mime: mime.into(),
            data: String::from_utf8_lossy(&bytes).to_string(),
            size: entry.size,
            is_lfs: entry.is_lfs,
            message: None,
        })
    }
}

pub fn fmt_bytes(n: u64) -> String {
    const U: [&str; 6] = ["B", "KB", "MB", "GB", "TB", "PB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{n} {}", U[i])
    } else if v >= 100.0 {
        format!("{v:.0} {}", U[i])
    } else {
        format!("{v:.1} {}", U[i])
    }
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

fn join_path(base: &str, rel: &str) -> String {
    let b = base.trim_matches('/');
    let r = rel.trim_matches('/');
    if b.is_empty() {
        r.to_string()
    } else if r.is_empty() {
        b.to_string()
    } else {
        format!("{b}/{r}")
    }
}

async fn hash_file(
    src: &Path,
    size: u64,
    app: &AppHandle,
    transfer_id: &str,
    label: &str,
    file_name: &str,
) -> Result<String, String> {
    let mut f = tokio::fs::File::open(src)
        .await
        .map_err(|e| format!("Could not open {}: {e}", src.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut done: u64 = 0;
    loop {
        let n = f
            .read(&mut buf)
            .await
            .map_err(|e| format!("Read failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        done += n as u64;
        emit(app, transfer_id, label, file_name, done, size, "hashing for LFS");
    }
    Ok(hex::encode(hasher.finalize()))
}

fn is_content_uri(s: &str) -> bool {
    s.starts_with("content://")
}

fn parse_fs_path(s: &str) -> Result<FsFilePath, String> {
    s.parse::<FsFilePath>()
        .map_err(|e| format!("Invalid content URI {s}: {e}"))
}

/// Reads a picked file on Android, where the dialog returns content:// URIs
/// that only the ContentResolver (via the fs plugin) can open.
fn fs_read_uri(app: &AppHandle, uri: &str) -> Result<Vec<u8>, String> {
    let fp = parse_fs_path(uri)?;
    app.fs()
        .read(fp)
        .map_err(|e| format!("Could not read picked file: {e}"))
}

fn write_to_uri(app: &AppHandle, uri: &str, bytes: &[u8]) -> Result<(), String> {
    let fp = parse_fs_path(uri)?;
    let mut opts = FsOpenOptions::new();
    opts.write(true);
    opts.create(true);
    opts.truncate(true);
    let mut f = app
        .fs()
        .open(fp, opts)
        .map_err(|e| format!("Could not open destination: {e}"))?;
    f.write_all(bytes)
        .map_err(|e| format!("Write failed: {e}"))?;
    Ok(())
}

async fn save_response(
    app: &AppHandle,
    resp: reqwest::Response,
    dest: &str,
    transfer_id: &str,
    label: &str,
    file_name: &str,
) -> Result<(), String> {
    if is_content_uri(dest) {
        let total = resp.content_length().unwrap_or(0);
        emit(app, transfer_id, label, file_name, 0, total, "downloading");
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Download failed: {e}"))?;
        let len = bytes.len() as u64;
        write_to_uri(app, dest, &bytes)?;
        emit(app, transfer_id, label, file_name, len, total.max(len), "done");
        Ok(())
    } else {
        stream_to_file(resp, Path::new(dest), app, transfer_id, label, file_name).await
    }
}

#[allow(clippy::too_many_arguments)]
async fn upload_local_internal(
    app: &AppHandle,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
    dest_path: &str,
    src: &Path,
    transfer_id: &str,
    label: &str,
) -> Result<u64, String> {
    let file_name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| dest_path.to_string());

    // Android picked files arrive as content:// URIs. Stage the bytes into
    // the app cache as a real file, then run the normal pipeline on it.
    let src_string = src.to_string_lossy().to_string();
    if is_content_uri(&src_string) {
        let bytes = fs_read_uri(app, &src_string)?;
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("Could not locate app cache directory: {e}"))?
            .join("upload-staging");
        tokio::fs::create_dir_all(&cache_dir)
            .await
            .map_err(|e| format!("Could not create staging directory: {e}"))?;
        let raw_name = src_string.rsplit('/').next().unwrap_or("picked-file");
        let decoded = percent_decode(raw_name);
        let safe: String = decoded
            .chars()
            .map(|c| if c.is_alphanumeric() || "._-".contains(c) { c } else { '_' })
            .collect::<String>();
        let safe = if safe.is_empty() { "picked-file".to_string() } else { safe };
        let staging = cache_dir.join(format!("{transfer_id}-{safe}"));
        tokio::fs::write(&staging, &bytes)
            .await
            .map_err(|e| format!("Could not stage picked file: {e}"))?;
        let result = Box::pin(upload_local_internal(
            app, token, owner, repo, branch, dest_path, &staging, transfer_id, label,
        ))
        .await;
        let _ = tokio::fs::remove_file(&staging).await;
        return result;
    }

    let size = tokio::fs::metadata(src)
        .await
        .map_err(|e| format!("Could not stat {}: {e}", src.display()))?
        .len();

    emit(app, transfer_id, label, &file_name, 0, size, "starting");

    if size >= LFS_THRESHOLD {
        let oid = hash_file(src, size, app, transfer_id, label, &file_name).await?;
        lfs_upload_file(
            token, owner, repo, branch, src, size, &oid, app, transfer_id, label, &file_name,
        )
        .await?;
        let pointer = format!("{VERSION_LINES}\noid sha256:{oid}\nsize {size}\n");
        let sha = existing_file_sha(token, owner, repo, dest_path, branch).await;
        emit(app, transfer_id, label, &file_name, size, size, "saving pointer");
        put_contents(
            token,
            owner,
            repo,
            dest_path,
            branch,
            pointer.as_bytes(),
            &format!("GitDrive: upload {file_name} (LFS)"),
            sha,
        )
        .await?;
    } else {
        emit(app, transfer_id, label, &file_name, 0, size, "reading");
        let bytes = tokio::fs::read(src)
            .await
            .map_err(|e| format!("Could not read {}: {e}", src.display()))?;
        emit(app, transfer_id, label, &file_name, size / 2, size.max(1), "uploading");
        let sha = existing_file_sha(token, owner, repo, dest_path, branch).await;
        put_contents(
            token,
            owner,
            repo,
            dest_path,
            branch,
            &bytes,
            &format!("GitDrive: upload {file_name}"),
            sha,
        )
        .await?;
    }
    emit(app, transfer_id, label, &file_name, size, size, "done");
    Ok(size)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPathInfo {
    pub is_dir: bool,
    pub size: u64,
}

#[tauri::command]
pub async fn inspect_local_path(app: AppHandle, path: String) -> Result<LocalPathInfo, String> {
    if is_content_uri(&path) {
        let fp = parse_fs_path(&path)?;
        let mut opts = FsOpenOptions::new();
        opts.read(true);
        let f = app.fs().open(fp, opts)
            .map_err(|e| format!("Could not open picked file: {e}"))?;
        let md = f
            .metadata()
            .map_err(|e| format!("Could not stat picked file: {e}"))?;
        return Ok(LocalPathInfo {
            is_dir: false,
            size: md.len(),
        });
    }
    let md = std::fs::metadata(&path)
        .map_err(|e| format!("Could not access {path}: {e}"))?;
    Ok(LocalPathInfo {
        is_dir: md.is_dir(),
        size: md.len(),
    })
}

#[tauri::command]
pub async fn upload_local_file(
    app: AppHandle,
    owner: String,
    repo: String,
    ref_name: Option<String>,
    dest_path: String,
    src_path: String,
    transfer_id: String,
) -> Result<u64, String> {
    let token = client_token()?;
    let label = Path::new(&src_path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Upload".into());
    upload_local_internal(
        &app,
        &token,
        &owner,
        &repo,
        &ref_name,
        &dest_path,
        Path::new(&src_path),
        &transfer_id,
        &label,
    )
    .await
}

fn collect_files_recursive(dir: &Path, root: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
    entries.sort();
    for p in entries {
        let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if name == ".git" {
            continue;
        }
        if p.is_dir() {
            collect_files_recursive(&p, root, out);
        } else if p.is_file() {
            out.push(p);
        }
    }
}

fn collect_dirs_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.filter_map(|e| e.ok()) {
        let p = e.path();
        let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if name == ".git" {
            continue;
        }
        if p.is_dir() {
            out.push(p.clone());
            collect_dirs_recursive(&p, out);
        }
    }
}

fn rel_slash(path: &Path, root: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

#[tauri::command]
pub async fn upload_folder(
    app: AppHandle,
    owner: String,
    repo: String,
    ref_name: Option<String>,
    dest_dir: String,
    src_dir: String,
    transfer_id: String,
) -> Result<UploadSummary, String> {
    let token = client_token()?;
    let src_root = PathBuf::from(&src_dir);
    if !src_root.is_dir() {
        return Err(format!("Folder not found: {src_dir}"));
    }
    let label = src_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "Folder".into());

    let mut files = Vec::new();
    collect_files_recursive(&src_root, &src_root, &mut files);

    // Empty directories need a .gitkeep or Git will not store them at all.
    let mut dirs = Vec::new();
    collect_dirs_recursive(&src_root, &mut dirs);
    let mut keepers: Vec<String> = Vec::new();
    for d in &dirs {
        let rel = rel_slash(d, &src_root);
        let prefix = format!("{rel}/");
        if !files.iter().any(|f| rel_slash(f, &src_root).starts_with(&prefix)) {
            keepers.push(join_path(&dest_dir, &format!("{rel}/.gitkeep")));
        }
    }
    if files.is_empty() && keepers.is_empty() {
        keepers.push(join_path(&dest_dir, ".gitkeep"));
    }

    let mut uploaded: u64 = 0;
    let mut bytes: u64 = 0;
    for f in &files {
        let rel = rel_slash(f, &src_root);
        let dest = join_path(&dest_dir, &rel);
        bytes += upload_local_internal(
            &app, &token, &owner, &repo, &ref_name, &dest, f, &transfer_id, &label,
        )
        .await?;
        uploaded += 1;
    }
    for k in &keepers {
        if existing_file_sha(&token, &owner, &repo, k, &ref_name).await.is_none() {
            put_contents(
                &token, &owner, &repo, k, &ref_name, b"",
                "GitDrive: create folder", None,
            )
            .await?;
        }
        uploaded += 1;
    }
    emit(&app, &transfer_id, &label, &label, bytes, bytes, "done");
    Ok(UploadSummary { uploaded, bytes })
}

#[tauri::command]
pub async fn create_folder(
    owner: String,
    repo: String,
    ref_name: Option<String>,
    path: String,
) -> Result<(), String> {
    let token = client_token()?;
    let p = path.trim_matches('/');
    if p.is_empty() || p == ".gitkeep" || p.ends_with("/.gitkeep") {
        return Err("Invalid folder path.".into());
    }
    let keep = format!("{p}/.gitkeep");
    if existing_file_sha(&token, &owner, &repo, &keep, &ref_name).await.is_some() {
        return Ok(());
    }
    put_contents(
        &token, &owner, &repo, &keep, &ref_name, b"",
        &format!("GitDrive: create folder {p}"), None,
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Trees (bulk operations)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct TreeItem {
    path: String,
    sha: String,
    size: u64,
    is_blob: bool,
}

async fn get_tree_recursive(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Vec<TreeItem>, String> {
    let url = format!(
        "{API}/repos/{}/{}/git/trees/{}?recursive=1",
        enc_seg(owner),
        enc_seg(repo),
        enc_seg(branch)
    );
    let resp = api_req(token, reqwest::Method::GET, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let v = json_resp(resp).await?;
    Ok(v["tree"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|t| TreeItem {
            path: t["path"].as_str().unwrap_or_default().to_string(),
            sha: t["sha"].as_str().unwrap_or_default().to_string(),
            size: t["size"].as_u64().unwrap_or_default(),
            is_blob: t["type"].as_str() == Some("blob"),
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Rename / delete
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn move_one_file(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &Option<String>,
    old_path: &str,
    new_path: &str,
    known_sha: Option<&str>,
    known_size: u64,
) -> Result<(), String> {
    if existing_file_sha(token, owner, repo, new_path, branch).await.is_some() {
        return Err(format!("'{new_path}' already exists."));
    }
    let (sha, size) = match known_sha {
        Some(s) => (s.to_string(), known_size),
        None => {
            let v = get_contents(token, owner, repo, old_path, branch).await?;
            (
                v["sha"].as_str().unwrap_or_default().to_string(),
                v["size"].as_u64().unwrap_or_default(),
            )
        }
    };

    // LFS move: copy the tiny pointer file, the object itself is untouched.
    if (80..=250).contains(&size) {
        let stored = fetch_raw_stored(token, owner, repo, old_path, branch).await?;
        if parse_lfs_pointer(&stored).is_some() {
            put_contents(
                token, owner, repo, new_path, branch, &stored,
                &format!("GitDrive: rename {old_path} to {new_path}"), None,
            )
            .await?;
            delete_contents(
                token, owner, repo, old_path, branch, &sha,
                &format!("GitDrive: rename {old_path} to {new_path}"),
            )
            .await?;
            return Ok(());
        }
    }
    if size > 100 * 1024 * 1024 {
        return Err(format!(
            "File is too large to rename here ({}) — download it, delete the original, then re-upload.",
            fmt_bytes(size)
        ));
    }
    let bytes = fetch_real_bytes(token, owner, repo, old_path, branch).await?;
    put_contents(
        token, owner, repo, new_path, branch, &bytes,
        &format!("GitDrive: rename {old_path} to {new_path}"), None,
    )
    .await?;
    delete_contents(
        token, owner, repo, old_path, branch, &sha,
        &format!("GitDrive: rename {old_path} to {new_path}"),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn rename_path(
    app: AppHandle,
    owner: String,
    repo: String,
    ref_name: Option<String>,
    old_path: String,
    new_path: String,
    entry_type: String,
    transfer_id: String,
) -> Result<(), String> {
    let token = client_token()?;
    let old = old_path.trim_matches('/').to_string();
    let new = new_path.trim_matches('/').to_string();
    if old.is_empty() || new.is_empty() || old == new {
        return Err("Invalid new name.".into());
    }
    if new.starts_with(&format!("{old}/")) {
        return Err("A folder cannot be moved into itself.".into());
    }

    if entry_type == "dir" {
        let branch = resolve_branch(&token, &owner, &repo, &ref_name).await?;
        let tree = get_tree_recursive(&token, &owner, &repo, &branch).await?;
        let prefix = format!("{old}/");
        let items: Vec<TreeItem> = tree
            .into_iter()
            .filter(|t| t.is_blob && t.path.starts_with(&prefix))
            .collect();
        if items.is_empty() {
            return Err("Folder is empty in Git, so it cannot be renamed. Create a new folder instead.".into());
        }
        let total = items.len() as u64;
        for (i, it) in items.iter().enumerate() {
            let suffix = &it.path[prefix.len()..];
            emit(&app, &transfer_id, "Rename folder", suffix, i as u64, total, "moving");
            move_one_file(
                &token, &owner, &repo, &ref_name, &it.path,
                &join_path(&new, suffix), Some(&it.sha), it.size,
            )
            .await?;
        }
        emit(&app, &transfer_id, "Rename folder", &new, total, total, "done");
        Ok(())
    } else {
        emit(&app, &transfer_id, "Rename", &new, 0, 1, "moving");
        move_one_file(&token, &owner, &repo, &ref_name, &old, &new, None, 0).await?;
        emit(&app, &transfer_id, "Rename", &new, 1, 1, "done");
        Ok(())
    }
}

#[tauri::command]
pub async fn delete_path(
    owner: String,
    repo: String,
    ref_name: Option<String>,
    path: String,
    entry_type: String,
) -> Result<(), String> {
    let token = client_token()?;
    let p = path.trim_matches('/').to_string();
    if p.is_empty() {
        return Err("Refusing to delete the repository root here. Use GitHub to delete a repository.".into());
    }
    if entry_type == "dir" {
        let branch = resolve_branch(&token, &owner, &repo, &ref_name).await?;
        let tree = get_tree_recursive(&token, &owner, &repo, &branch).await?;
        let prefix = format!("{p}/");
        let items: Vec<TreeItem> = tree
            .into_iter()
            .filter(|t| t.is_blob && t.path.starts_with(&prefix))
            .collect();
        for it in &items {
            delete_contents(
                &token, &owner, &repo, &it.path, &ref_name, &it.sha,
                &format!("GitDrive: delete {p}"),
            )
            .await?;
        }
        // Folder with only a .gitkeep, or entirely empty trees: delete the marker.
        let keep = format!("{p}/.gitkeep");
        if let Some(sha) = existing_file_sha(&token, &owner, &repo, &keep, &ref_name).await {
            let _ = delete_contents(
                &token, &owner, &repo, &keep, &ref_name, &sha,
                &format!("GitDrive: delete {p}"),
            )
            .await;
        }
        Ok(())
    } else {
        let v = get_contents(&token, &owner, &repo, &p, &ref_name).await?;
        let sha = v["sha"].as_str().unwrap_or_default().to_string();
        if sha.is_empty() {
            return Err("Could not find that file.".into());
        }
        delete_contents(&token, &owner, &repo, &p, &ref_name, &sha, &format!("GitDrive: delete {p}")).await
    }
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

async fn stream_to_file(
    mut resp: reqwest::Response,
    dest: &Path,
    app: &AppHandle,
    transfer_id: &str,
    label: &str,
    file_name: &str,
) -> Result<(), String> {
    let total = resp.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("Could not create {}: {e}", dest.display()))?;
    let mut done: u64 = 0;
    let mut last_pct: u32 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("Download failed: {e}"))? {
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Write failed: {e}"))?;
        done += chunk.len() as u64;
        if total > 0 {
            let pct = ((done as f64 / total as f64) * 100.0) as u32;
            if pct != last_pct {
                last_pct = pct;
                emit(app, transfer_id, label, file_name, done, total, "downloading");
            }
        }
    }
    file.flush().await.map_err(|e| format!("Write failed: {e}"))?;
    emit(app, transfer_id, label, file_name, done, total.max(done), "done");
    Ok(())
}

fn lfs_href(v: &Value) -> Option<String> {
    v["objects"][0]["actions"]["download"]["href"].as_str().map(|s| s.to_string())
}

#[tauri::command]
pub async fn download_file(
    app: AppHandle,
    owner: String,
    repo: String,
    path: String,
    ref_name: Option<String>,
    dest_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let token = client_token()?;
    let file_name = path.rsplit('/').next().unwrap_or(&path).to_string();

    // Probe for an LFS pointer first (only small stored files can be pointers).
    let v = get_contents(&token, &owner, &repo, &path, &ref_name).await?;
    let entry = parse_entry(&v);
    if (80..=250).contains(&entry.size) {
        let stored = fetch_raw_stored(&token, &owner, &repo, &path, &ref_name).await?;
        if let Some((oid, size)) = parse_lfs_pointer(&stored) {
            emit(&app, &transfer_id, &file_name, &file_name, 0, size, "downloading (LFS)");
            let bv = lfs_batch(&token, &owner, &repo, "download", &oid, size).await?;
            let href = lfs_href(&bv).ok_or("Git LFS download link missing")?;
            let resp = http()
                .get(&href)
                .send()
                .await
                .map_err(|e| format!("Git LFS download failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Git LFS download failed ({})", resp.status()));
            }
            return save_response(&app, resp, &dest_path, &transfer_id, &file_name, &file_name).await;
        }
    }

    let resp = api_req(
        &token,
        reqwest::Method::GET,
        contents_url(&owner, &repo, &path, &ref_name),
    )
    .header("Accept", "application/vnd.github.raw")
    .timeout(std::time::Duration::from_secs(60 * 60 * 12))
    .send()
    .await
    .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        let s = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        return Err(err_msg(s, &body));
    }
    save_response(&app, resp, &dest_path, &transfer_id, &file_name, &file_name).await
}

#[tauri::command]
pub async fn download_folder_zip(
    app: AppHandle,
    owner: String,
    repo: String,
    path: String,
    ref_name: Option<String>,
    dest_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let token = client_token()?;
    let branch = resolve_branch(&token, &owner, &repo, &ref_name).await?;
    let tree = get_tree_recursive(&token, &owner, &repo, &branch).await?;
    let prefix = if path.trim_matches('/').is_empty() {
        String::new()
    } else {
        format!("{}/", path.trim_matches('/'))
    };
    let items: Vec<TreeItem> = tree
        .into_iter()
        .filter(|t| t.is_blob && (prefix.is_empty() || t.path.starts_with(&prefix)))
        .filter(|t| !t.path.ends_with(".gitkeep"))
        .collect();
    if items.is_empty() {
        return Err("This folder has no files to download.".into());
    }
    for it in &items {
        if it.size > 200 * 1024 * 1024 {
            // Stored size is the pointer size for LFS, so this guards plain files.
            return Err(format!(
                "'{}' is too large to zip in memory. Download files individually instead.",
                it.path
            ));
        }
    }

    // Android save destinations are content:// URIs: zip to a staging file
    // in the app cache first, then copy it out through the fs plugin.
    let dest_is_uri = is_content_uri(&dest_path);
    let local_dest: PathBuf = if dest_is_uri {
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("Could not locate app cache directory: {e}"))?
            .join("download-staging");
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Could not create staging directory: {e}"))?;
        dir.join(format!("{transfer_id}.zip"))
    } else {
        PathBuf::from(&dest_path)
    };
    let file = std::fs::File::create(&local_dest)
        .map_err(|e| format!("Could not create {}: {e}", local_dest.display()))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::FileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o755);

    let total = items.len() as u64;
    for (i, it) in items.iter().enumerate() {
        emit(&app, &transfer_id, "Download folder", &it.path, i as u64, total, "zipping");
        let zip_name = if prefix.is_empty() {
            it.path.clone()
        } else {
            it.path[prefix.len()..].to_string()
        };
        let bytes = fetch_real_bytes(&token, &owner, &repo, &it.path, &ref_name).await?;
        zip.start_file(zip_name, options)
            .map_err(|e| format!("Zip error: {e}"))?;
        zip.write_all(&bytes).map_err(|e| format!("Zip write failed: {e}"))?;
    }
    zip.finish().map_err(|e| format!("Zip error: {e}"))?;
    if dest_is_uri {
        let bytes = tokio::fs::read(&local_dest)
            .await
            .map_err(|e| format!("Could not read staged ZIP: {e}"))?;
        write_to_uri(&app, &dest_path, &bytes)?;
        let _ = tokio::fs::remove_file(&local_dest).await;
    }
    emit(&app, &transfer_id, "Download folder", "done", total, total, "done");
    Ok(())
}

#[tauri::command]
pub async fn download_repo_archive(
    app: AppHandle,
    owner: String,
    repo: String,
    ref_name: Option<String>,
    dest_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let token = client_token()?;
    let branch = resolve_branch(&token, &owner, &repo, &ref_name).await?;
    let url = format!(
        "{API}/repos/{}/{}/zipball/{}",
        enc_seg(&owner),
        enc_seg(&repo),
        enc_seg(&branch)
    );
    let resp = api_req(&token, reqwest::Method::GET, url)
        .timeout(std::time::Duration::from_secs(60 * 60 * 12))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        let s = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        return Err(err_msg(s, &body));
    }
    let label = format!("{owner}/{repo}.zip");
    save_response(&app, resp, &dest_path, &transfer_id, &label, &label).await
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Launch actions (Explorer context menu, gitdrive:// protocol, single-instance)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LaunchPayload {
    /// "upload" | "upload-here" | "open-url"
    pub kind: String,
    pub paths: Vec<String>,
    pub dir: Option<String>,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub path: Option<String>,
}

static PENDING_LAUNCHES: std::sync::Mutex<Vec<LaunchPayload>> = std::sync::Mutex::new(Vec::new());

pub fn enqueue_launch(p: LaunchPayload) {
    if let Ok(mut q) = PENDING_LAUNCHES.lock() {
        q.push(p);
    }
}

#[tauri::command]
pub fn take_pending_launches() -> Vec<LaunchPayload> {
    match PENDING_LAUNCHES.lock() {
        Ok(mut q) => std::mem::take(&mut *q),
        Err(_) => Vec::new(),
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// Parses gitdrive://repo/OWNER/REPO[/PATH...] and
/// gitdrive://open?repo=OWNER/REPO&path=PATH into (owner, repo, path).
fn parse_deep_link(url: &str) -> Option<(String, String, String)> {
    let rest = url.strip_prefix("gitdrive://")?;
    if let Some(qs) = rest.strip_prefix("open?") {
        let mut repo = String::new();
        let mut path = String::new();
        for pair in qs.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                match k {
                    "repo" => repo = percent_decode(v),
                    "path" => path = percent_decode(v),
                    _ => {}
                }
            }
        }
        let (owner, name) = repo.split_once('/')?;
        if owner.is_empty() || name.is_empty() {
            return None;
        }
        return Some((owner.to_string(), name.to_string(), path.trim_matches('/').to_string()));
    }
    let rest = rest.strip_prefix("repo/")?;
    let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        return None;
    }
    let path = segs[2..].iter().map(|s| percent_decode(s)).collect::<Vec<_>>().join("/");
    Some((percent_decode(segs[0]), percent_decode(segs[1]), path))
}

pub fn payload_from_args(args: &[String]) -> Option<LaunchPayload> {
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--upload" => {
                let mut paths = Vec::new();
                let mut j = i + 1;
                while j < args.len() && !args[j].starts_with("--") {
                    paths.push(args[j].clone());
                    j += 1;
                }
                if !paths.is_empty() {
                    return Some(LaunchPayload {
                        kind: "upload".into(),
                        paths,
                        dir: None,
                        owner: None,
                        repo: None,
                        path: None,
                    });
                }
                i = j;
            }
            "--upload-here" => {
                return Some(LaunchPayload {
                    kind: "upload-here".into(),
                    paths: Vec::new(),
                    dir: args.get(i + 1).cloned(),
                    owner: None,
                    repo: None,
                    path: None,
                });
            }
            "--open-url" => {
                if let Some((owner, repo, path)) = args.get(i + 1).and_then(|u| parse_deep_link(u)) {
                    return Some(LaunchPayload {
                        kind: "open-url".into(),
                        paths: Vec::new(),
                        dir: None,
                        owner: Some(owner),
                        repo: Some(repo),
                        path: Some(path),
                    });
                }
                return None;
            }
            _ => i += 1,
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Windows Explorer integration (registry, per-user; no admin needed)
// ---------------------------------------------------------------------------

const SHELL_VERBS: [(&str, &str, &str); 3] = [
    // (registry key path, menu text, command template)
    (r"Software\Classes\*\shell\GitDrive.Upload", "Upload to GitHub with GitDrive", "--upload \"%1\""),
    (r"Software\Classes\Directory\shell\GitDrive.Upload", "Upload to GitHub with GitDrive", "--upload \"%1\""),
    (r"Software\Classes\Directory\Background\shell\GitDrive.UploadHere", "Upload files to GitHub…", "--upload-here \"%V\""),
];

const CONTEXT_MENU_CLSID: &str = "{7A3F9C21-5B4E-4D6A-9E02-1F5C8A3B7D4E}";

#[tauri::command]
pub fn shell_integration_status() -> bool {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        hkcu.open_subkey(r"Software\Classes\*\shell\GitDrive.Upload").is_ok()
            || hkcu
                .open_subkey(format!(r"Software\Classes\CLSID\{CONTEXT_MENU_CLSID}"))
                .is_ok()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(windows)]
fn delete_tree(parent: &winreg::RegKey, name: &str) -> Result<(), String> {
    let sub = parent
        .open_subkey(name)
        .map_err(|e| format!("Registry open failed for {name}: {e}"))?;
    let children: Vec<String> = sub.enum_keys().filter_map(|r| r.ok()).collect();
    for c in &children {
        delete_tree(&sub, c)?;
    }
    drop(sub);
    parent
        .delete_subkey(name)
        .map_err(|e| format!("Registry delete failed for {name}: {e}"))
}

#[tauri::command]
pub fn shell_integration_enable() -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let exe = std::env::current_exe()
            .map_err(|e| format!("Cannot locate GitDrive executable: {e}"))?
            .to_string_lossy()
            .to_string();
        let icon = format!("{exe},0");
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for (path, verb, template) in SHELL_VERBS {
            let (key, _) = hkcu
                .create_subkey(path)
                .map_err(|e| format!("Registry create failed for {path}: {e}"))?;
            key.set_value("", &verb).map_err(|e| e.to_string())?;
            key.set_value("MUIVerb", &verb).map_err(|e| e.to_string())?;
            key.set_value("Icon", &icon).map_err(|e| e.to_string())?;
            let (cmd, _) = key
                .create_subkey("command")
                .map_err(|e| format!("Registry create failed for {path}\\command: {e}"))?;
            cmd.set_value("", &format!("\"{exe}\" {template}"))
                .map_err(|e| e.to_string())?;
        }
        // gitdrive:// protocol handler
        let (proto, _) = hkcu
            .create_subkey(r"Software\Classes\gitdrive")
            .map_err(|e| format!("Registry create failed for protocol: {e}"))?;
        proto
            .set_value("", &"URL:GitDrive Protocol")
            .map_err(|e| e.to_string())?;
        proto
            .set_value("URL Protocol", &"")
            .map_err(|e| e.to_string())?;
        let (cmd, _) = proto
            .create_subkey(r"shell\open\command")
            .map_err(|e| format!("Registry create failed for protocol command: {e}"))?;
        cmd.set_value("", &format!("\"{exe}\" --open-url \"%1\""))
            .map_err(|e| e.to_string())?;

        // Modern Windows 11 context menu (IExplorerCommand COM server).
        // Registered per-user; shows in the modern menu, unlike classic verbs.
        let dll_path = std::env::current_exe().ok().and_then(|p| {
            let dir = p.parent()?;
            // Tauri installs bundle resources into a "resources" subfolder.
            let in_resources = dir.join("resources").join("GitDriveContextMenu.dll");
            if in_resources.exists() {
                Some(in_resources)
            } else {
                let beside = dir.join("GitDriveContextMenu.dll");
                if beside.exists() { Some(beside) } else { None }
            }
        });
        match dll_path.filter(|p| p.exists()) {
            Some(dll) => {
                let dll_str = dll.to_string_lossy().to_string();
                let (clsid_key, _) = hkcu
                    .create_subkey(format!(r"Software\Classes\CLSID\{CONTEXT_MENU_CLSID}"))
                    .map_err(|e| format!("Registry CLSID create failed: {e}"))?;
                let (inproc, _) = clsid_key
                    .create_subkey("InprocServer32")
                    .map_err(|e| e.to_string())?;
                inproc.set_value("", &dll_str).map_err(|e| e.to_string())?;
                inproc
                    .set_value("ThreadingModel", &"Apartment")
                    .map_err(|e| e.to_string())?;
                let (progid, _) = clsid_key
                    .create_subkey("ProgID")
                    .map_err(|e| e.to_string())?;
                progid.set_value("", &"GitDrive.UploadVerb").map_err(|e| e.to_string())?;
                let (approved, _) = hkcu
                    .create_subkey(r"Software\Microsoft\Windows\CurrentVersion\Shell Extensions\Approved")
                    .map_err(|e| e.to_string())?;
                approved.set_value(CONTEXT_MENU_CLSID, &"GitDrive").map_err(|e| e.to_string())?;
                for parent in [
                    r"Software\Classes\*\shellex\ContextMenuHandlers",
                    r"Software\Classes\Directory\shellex\ContextMenuHandlers",
                    r"Software\Classes\Directory\Background\shellex\ContextMenuHandlers",
                ] {
                    let (handlers, _) = hkcu
                        .create_subkey(parent)
                        .map_err(|e| format!("Registry create failed for {parent}: {e}"))?;
                    // Remove the legacy value-on-parent form if present from older builds.
                    let _ = handlers.delete_value("GitDrive");
                    // IExplorerCommand handlers register as a subkey whose
                    // default value is the CLSID string.
                    let (handler, _) = handlers
                        .create_subkey("GitDrive")
                        .map_err(|e| format!("Registry create failed for {parent}\\GitDrive: {e}"))?;
                    handler
                        .set_value("", &CONTEXT_MENU_CLSID)
                        .map_err(|e| e.to_string())?;
                }
                log_line("shell_integration: modern context menu registered");
            }
            None => {
                log_line("shell_integration: GitDriveContextMenu.dll not found next to exe; classic verbs only");
            }
        }
        log_line("shell_integration: enabled");
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("Windows Explorer integration is only available on Windows.".into())
    }
}

#[tauri::command]
pub fn shell_integration_disable() -> Result<(), String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        for (path, _, _) in SHELL_VERBS {
            let (classes, _) = hkcu
                .create_subkey(r"Software\Classes")
                .map_err(|e| e.to_string())?;
            let _ = classes;
            // Delete leaf verb keys (parent paths differ per verb).
            let parent_path = path.rsplit_once('\\').map(|(p, _)| p).unwrap_or(path);
            let leaf = path.rsplit('\\').next().unwrap_or(path);
            if let Ok(parent) = hkcu.open_subkey(parent_path) {
                if parent.open_subkey(leaf).is_ok() {
                    delete_tree(&parent, leaf)?;
                }
            }
        }
        if let Ok(classes) = hkcu.open_subkey(r"Software\Classes") {
            if classes.open_subkey("gitdrive").is_ok() {
                delete_tree(&classes, "gitdrive")?;
            }
        }
        // Modern context menu: CLSID, handler values, allowlist entry.
        if let Ok(clsid_root) = hkcu.open_subkey(r"Software\Classes\CLSID") {
            if clsid_root.open_subkey(CONTEXT_MENU_CLSID).is_ok() {
                delete_tree(&clsid_root, CONTEXT_MENU_CLSID)?;
            }
        }
        for parent in [
            r"Software\Classes\*\shellex\ContextMenuHandlers",
            r"Software\Classes\Directory\shellex\ContextMenuHandlers",
            r"Software\Classes\Directory\Background\shellex\ContextMenuHandlers",
        ] {
            if let Ok(handlers) = hkcu.open_subkey(parent) {
                let _ = handlers.delete_value("GitDrive");
                if handlers.open_subkey("GitDrive").is_ok() {
                    let _ = delete_tree(&handlers, "GitDrive");
                }
            }
        }
        if let Ok(approved) =
            hkcu.open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Shell Extensions\Approved")
        {
            let _ = approved.delete_value(CONTEXT_MENU_CLSID);
        }
        log_line("shell_integration: disabled");
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("Windows Explorer integration is only available on Windows.".into())
    }
}

#[tauri::command]
pub async fn search_code(query: String) -> Result<Vec<SearchItem>, String> {
    let token = client_token()?;
    let q = query.trim();
    if q.len() < 3 {
        return Ok(Vec::new());
    }
    let url = format!(
        "{API}/search/code?q={}&per_page=30",
        enc_seg(&format!("{q} in:path"))
    );
    let resp = api_req(&token, reqwest::Method::GET, url)
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let v = json_resp(resp).await?;
    Ok(v["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|it| SearchItem {
            name: it["name"].as_str().unwrap_or_default().to_string(),
            path: it["path"].as_str().unwrap_or_default().to_string(),
            html_url: it["html_url"].as_str().unwrap_or_default().to_string(),
            repo: it["repository"]["full_name"].as_str().unwrap_or_default().to_string(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lfs_pointer() {
        let oid = "a".repeat(64);
        let text = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize 123456789\n");
        let (parsed_oid, size) = parse_lfs_pointer(text.as_bytes()).expect("valid pointer");
        assert_eq!(parsed_oid, oid);
        assert_eq!(size, 123_456_789);
    }

    #[test]
    fn rejects_non_pointer_content() {
        assert!(parse_lfs_pointer(b"hello world\n").is_none());
        assert!(parse_lfs_pointer(b"").is_none());
        // Right shape, wrong oid length.
        let bad = "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 10\n";
        assert!(parse_lfs_pointer(bad.as_bytes()).is_none());
    }

    #[test]
    fn encodes_paths_per_segment() {
        assert_eq!(enc_path("my folder/my file!.txt"), "my%20folder/my%20file%21.txt");
        assert_eq!(enc_path("/a/b/"), "a/b");
        assert_eq!(enc_seg("feat/x"), "feat%2Fx");
    }

    #[test]
    fn formats_bytes() {
        assert_eq!(fmt_bytes(0), "0 B");
        assert_eq!(fmt_bytes(1024), "1.0 KB");
        assert_eq!(fmt_bytes(5 * 1024 * 1024 / 2), "2.5 MB");
    }

    /// Regression test: the frontend reads camelCase keys. Snake_case keys
    /// made every multi-word field `undefined` in JS, which crashed the
    /// repo-list render (esc(undefined)) and froze the UI on skeletons.
    #[test]
    fn serializes_camelcase_for_frontend() {
        let repo = Repo {
            id: 1,
            name: "demo".into(),
            full_name: "me/demo".into(),
            owner: "me".into(),
            description: None,
            private: true,
            html_url: "https://github.com/me/demo".into(),
            default_branch: "main".into(),
            size_kb: 42,
            stargazers_count: 3,
            forks_count: 1,
            updated_at: Some("2026-01-01T00:00:00Z".into()),
            language: Some("Rust".into()),
            archived: false,
        };
        let v = serde_json::to_value(&repo).unwrap();
        for key in ["fullName", "htmlUrl", "defaultBranch", "sizeKb", "stargazersCount", "forksCount", "updatedAt"] {
            assert!(v.get(key).is_some(), "Repo missing camelCase key {key}: {v}");
        }
        assert!(v.get("full_name").is_none(), "Repo leaked snake_case key: {v}");

        let user = UserInfo {
            login: "me".into(),
            name: None,
            avatar_url: "https://avatars.example/me".into(),
            html_url: "https://github.com/me".into(),
            public_repos: Some(2),
        };
        let v = serde_json::to_value(&user).unwrap();
        assert!(v.get("avatarUrl").is_some(), "UserInfo missing avatarUrl: {v}");
        assert!(v.get("htmlUrl").is_some(), "UserInfo missing htmlUrl: {v}");
        assert!(v.get("publicRepos").is_some(), "UserInfo missing publicRepos: {v}");

        let entry = Entry {
            name: "big.zip".into(),
            path: "big.zip".into(),
            type_: "file".into(),
            sha: "abc".into(),
            size: 130,
            html_url: Some("https://github.com/me/demo/blob/main/big.zip".into()),
            download_url: None,
            is_lfs: true,
            lfs_oid: Some("d".repeat(64)),
        };
        let v = serde_json::to_value(&entry).unwrap();
        for key in ["htmlUrl", "downloadUrl", "isLfs", "lfsOid"] {
            assert!(v.get(key).is_some(), "Entry missing camelCase key {key}: {v}");
        }
        assert_eq!(v["type"], "file");

        let info = LocalPathInfo { is_dir: true, size: 0 };
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(v["isDir"], true);
    }

    #[test]
    fn parses_device_flow_responses() {
        let start = parse_device_start(&json!({
            "device_code": "dc123",
            "user_code": "ABCD-1234",
            "verification_uri": "https://github.com/login/device",
            "expires_in": 900,
            "interval": 5
        }))
        .unwrap();
        assert_eq!(start.user_code, "ABCD-1234");
        assert_eq!(start.expires_in, 900);

        let ok = parse_device_poll(&json!({ "access_token": "gho_xyz", "token_type": "bearer" }));
        assert_eq!(ok.status, "success");
        assert_eq!(ok.access_token.as_deref(), Some("gho_xyz"));

        let pending = parse_device_poll(&json!({ "error": "authorization_pending" }));
        assert_eq!(pending.status, "authorization_pending");
        assert!(pending.access_token.is_none());

        let denied = parse_device_poll(&json!({ "error": "access_denied", "error_description": "user said no" }));
        assert_eq!(denied.status, "access_denied");
        assert_eq!(denied.error_description.as_deref(), Some("user said no"));

        assert!(parse_device_start(&json!({ "error": "Not Found" })).is_err());
    }

    #[test]
    fn validates_client_ids() {
        assert!(validate_client_id("").is_err());
        assert!(validate_client_id("short").is_err());
        assert!(validate_client_id("has spaces in it ok").is_err());
        assert!(validate_client_id("0123456789abcdef0123").is_ok());
        assert_eq!(validate_client_id(" 0123456789abcdef0123 ").unwrap(), "0123456789abcdef0123");
    }

    #[test]
    fn picks_client_id_by_precedence() {
        // User-saved beats build-time beats embedded.
        assert_eq!(
            pick_client_id(Some("custom".into()), Some("build"), "embedded").as_deref(),
            Some("custom")
        );
        assert_eq!(
            pick_client_id(None, Some("build"), "embedded").as_deref(),
            Some("build")
        );
        assert_eq!(
            pick_client_id(None, None, "embedded").as_deref(),
            Some("embedded")
        );
        // Blank values fall through.
        assert_eq!(pick_client_id(None, Some("  "), "embedded").as_deref(), Some("embedded"));
        assert_eq!(pick_client_id(Some(" ".into()), None, ""), None);
        assert_eq!(pick_client_id(None, None, ""), None);
    }

    #[test]
    fn parses_launch_args_and_deep_links() {
        let p = payload_from_args(&[
            "gitdrive.exe".into(),
            "--upload".into(),
            r"C:\tmp\a file.txt".into(),
            r"C:\tmp\folder".into(),
        ])
        .unwrap();
        assert_eq!(p.kind, "upload");
        assert_eq!(p.paths.len(), 2);

        let p = payload_from_args(&["gitdrive.exe".into(), "--upload-here".into(), r"C:\pics".into()]).unwrap();
        assert_eq!(p.kind, "upload-here");
        assert_eq!(p.dir.as_deref(), Some(r"C:\pics"));

        assert!(payload_from_args(&["gitdrive.exe".into()]).is_none());

        let (o, r, path) = parse_deep_link("gitdrive://repo/sageajnz-create/GitDrive/src/main.ts").unwrap();
        assert_eq!((o.as_str(), r.as_str(), path.as_str()), ("sageajnz-create", "GitDrive", "src/main.ts"));

        let (o, r, path) = parse_deep_link("gitdrive://open?repo=me/demo&path=my%20folder/a%20b.txt").unwrap();
        assert_eq!((o.as_str(), r.as_str(), path.as_str()), ("me", "demo", "my folder/a b.txt"));

        assert!(parse_deep_link("gitdrive://repo/onlyowner").is_none());
        assert!(parse_deep_link("https://github.com/me/demo").is_none());
    }

    #[test]
    fn joins_paths() {
        assert_eq!(join_path("", "a.txt"), "a.txt");
        assert_eq!(join_path("docs", "a.txt"), "docs/a.txt");
        assert_eq!(join_path("docs/", "/a.txt"), "docs/a.txt");
    }
}
