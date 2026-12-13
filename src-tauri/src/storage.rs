use keyring::Entry;

const SERVICE: &str = "GitDrive";
const USER: &str = "github-token";
const OAUTH_CLIENT_ID_USER: &str = "oauth-client-id";

fn entry_for(service: &str, user: &str) -> Result<Entry, String> {
    Entry::new(service, user).map_err(|e| format!("Credential store unavailable: {e}"))
}

fn get_for(service: &str, user: &str) -> Option<String> {
    match entry_for(service, user) {
        Ok(e) => match e.get_password() {
            Ok(t) if !t.trim().is_empty() => Some(t.trim().to_string()),
            _ => None,
        },
        Err(_) => None,
    }
}

fn set_for(service: &str, user: &str, token: &str) -> Result<(), String> {
    let t = token.trim();
    if t.is_empty() {
        return Err("Token is empty".into());
    }
    let entry = entry_for(service, user)?;
    entry
        .set_password(t)
        .map_err(|e| format!("Could not save token to the Windows credential store: {e}"))?;
    // Read it back through a fresh entry. This catches a misconfigured
    // keyring backend (e.g. keyring's in-memory mock store, which is used
    // when the `windows-native` feature is missing) instead of silently
    // "saving" a token that is gone the moment this call returns.
    let verify = entry_for(service, user)?;
    match verify.get_password() {
        Ok(back) if back.trim() == t => Ok(()),
        _ => Err(
            "Token was saved but could not be read back from the Windows credential store."
                .to_string(),
        ),
    }
}

fn clear_for(service: &str, user: &str) {
    if let Ok(e) = entry_for(service, user) {
        let _ = e.delete_credential();
    }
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
    get_token().ok_or_else(|| "Not signed in. Add a GitHub Personal Access Token in Settings.".to_string())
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
