//! Local session persistence for either the preview dev login or the current server-backed auth flow.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri::Manager;

const SESSION_FILE: &str = "session.json";
const HTTP_TIMEOUT_SECS: u64 = 10;
const KEYCHAIN_SERVICE: &str = "com.fretflow.desktop";
const KEYCHAIN_USER: &str = "session-token";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    #[serde(default = "schema_v1")]
    schema_version: u32,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    signed_in_at_unix_ms: Option<u64>,
    #[serde(default)]
    entitlements: Vec<String>,
    /// Lives in the OS keychain; only read from JSON to migrate older plaintext files.
    #[serde(default, skip_serializing)]
    session_token: Option<String>,
    #[serde(default)]
    api_base_url: Option<String>,
    #[serde(default)]
    session_expires_at_unix_ms: Option<u64>,
}

fn schema_v1() -> u32 {
    1
}

impl Default for StoredSession {
    fn default() -> Self {
        Self {
            schema_version: 1,
            kind: None,
            account_id: None,
            email: None,
            display_name: None,
            signed_in_at_unix_ms: None,
            entitlements: Vec::new(),
            session_token: None,
            api_base_url: None,
            session_expires_at_unix_ms: None,
        }
    }
}

/// Payload for [`dev_sign_in`]; mirrors frontend camelCase.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevSignInPayload {
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestCodePayload {
    pub api_base_url: String,
    pub email: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyCodePayload {
    pub api_base_url: String,
    pub email: String,
    pub code: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteAuthSessionResponse {
    #[serde(default = "schema_v1")]
    schema_version: u32,
    auth_kind: String,
    account_id: String,
    email: String,
    #[serde(default)]
    display_name: Option<String>,
    signed_in_at_unix_ms: u64,
    #[serde(default)]
    entitlements: Vec<String>,
    session_token: String,
    session_expires_at_unix_ms: u64,
}

/// Session state exposed to the UI (versioned).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSession {
    pub schema_version: u32,
    pub signed_in: bool,
    /// `Some("dev")` for local preview; `Some("email")` for the current server-backed auth flow.
    pub auth_kind: Option<String>,
    pub account_id: Option<String>,
    pub email: Option<String>,
    pub display_name: Option<String>,
    pub signed_in_at_unix_ms: Option<u64>,
    /// Placeholder entitlements until backend; dev login grants all local surfaces.
    pub entitlements: Vec<String>,
}

fn session_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|d| d.join(SESSION_FILE))
        .map_err(|e| e.to_string())
}

fn keychain() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_USER).map_err(|e| e.to_string())
}

fn load_stored(app: &AppHandle) -> Result<StoredSession, String> {
    let path = session_path(app)?;
    if !path.exists() {
        return Ok(StoredSession::default());
    }
    let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut s: StoredSession = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if s.session_token.is_some() {
        // Older builds wrote the token in plaintext: move it to the keychain and rewrite the file.
        if let Err(e) = save_stored(app, &s) {
            eprintln!("fretflow: could not move session token to keychain: {e}");
        }
    } else if s.kind.as_deref().is_some_and(|k| k != "dev") {
        s.session_token = match keychain()?.get_password() {
            Ok(t) => Some(t),
            Err(keyring::Error::NoEntry) => None,
            Err(e) => {
                eprintln!("fretflow: keychain read failed: {e}");
                None
            }
        };
    }
    Ok(s)
}

fn clear_keychain_token() -> Result<(), String> {
    match keychain()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn save_stored(app: &AppHandle, s: &StoredSession) -> Result<(), String> {
    match &s.session_token {
        Some(t) => keychain()?
            .set_password(t)
            .map_err(|e| format!("Could not save the session to the system keychain: {e}"))?,
        None => clear_keychain_token()?,
    }
    let path = session_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // session_token is skip_serializing, so the file never holds it.
    let raw = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(&path, raw).map_err(|e| e.to_string())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn normalize_api_base(url: &str) -> String {
    url.trim_end_matches('/').to_string()
}

fn dev_entitlements() -> Vec<String> {
    vec![
        "local:library".into(),
        "local:practice".into(),
        "local:settings".into(),
    ]
}

fn is_expired(s: &StoredSession, now_ms: u64) -> bool {
    s.session_expires_at_unix_ms.is_some_and(|t| t <= now_ms)
}

/// Token for a non-dev, non-expired session; pure so it is testable without an `AppHandle`.
fn token_for(s: &StoredSession, now_ms: u64) -> Option<String> {
    if s.kind
        .as_deref()
        .is_none_or(|k| k.trim().is_empty() || k == "dev")
        || is_expired(s, now_ms)
    {
        return None;
    }
    s.session_token.clone()
}

/// Bearer token for protected API calls, or None when signed out / dev / expired.
pub(crate) fn current_auth_token(app: &AppHandle) -> Option<String> {
    token_for(&load_stored(app).ok()?, now_unix_ms())
}

fn to_app_session(s: &StoredSession) -> AppSession {
    let signed_in = s
        .kind
        .as_ref()
        .map(|kind| !kind.trim().is_empty())
        .unwrap_or(false)
        && !is_expired(s, now_unix_ms());
    let entitlements = if !signed_in {
        Vec::new()
    } else if s.kind.as_deref() == Some("dev") && s.entitlements.is_empty() {
        dev_entitlements()
    } else {
        s.entitlements.clone()
    };
    AppSession {
        schema_version: 1,
        signed_in,
        auth_kind: if signed_in { s.kind.clone() } else { None },
        account_id: if signed_in {
            s.account_id.clone()
        } else {
            None
        },
        email: if signed_in { s.email.clone() } else { None },
        display_name: if signed_in {
            s.display_name.clone()
        } else {
            None
        },
        signed_in_at_unix_ms: if signed_in {
            s.signed_in_at_unix_ms
        } else {
            None
        },
        entitlements,
    }
}

#[tauri::command]
pub fn get_session(app: AppHandle) -> Result<AppSession, String> {
    let s = load_stored(&app)?;
    Ok(to_app_session(&s))
}

#[tauri::command]
pub fn dev_sign_in(app: AppHandle, payload: DevSignInPayload) -> Result<AppSession, String> {
    let name = payload
        .display_name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty());
    let stored = StoredSession {
        schema_version: 1,
        kind: Some("dev".into()),
        account_id: None,
        email: None,
        display_name: name,
        signed_in_at_unix_ms: Some(now_unix_ms()),
        entitlements: dev_entitlements(),
        session_token: None,
        api_base_url: None,
        session_expires_at_unix_ms: None,
    };
    save_stored(&app, &stored)?;
    get_session(app)
}

fn http_client(timeout_secs: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| e.to_string())
}

fn clean_api_base(raw: &str) -> Result<String, String> {
    let api_base = normalize_api_base(raw.trim());
    if api_base.is_empty() {
        return Err("Service URL is empty".into());
    }
    if !(api_base.starts_with("http://") || api_base.starts_with("https://")) {
        return Err("Service URL must start with http:// or https://".into());
    }
    Ok(api_base)
}

fn clean_email(raw: &str) -> Result<String, String> {
    let email = raw.trim().to_lowercase();
    if email.is_empty() {
        return Err("Email is empty".into());
    }
    Ok(email)
}

/// Map a non-success auth response to the human-readable message from the contract.
fn auth_error(status: u16, body: &serde_json::Value, verify: bool) -> String {
    match status {
        429 => {
            let secs = body
                .get("retryAfterSec")
                .and_then(|v| v.as_f64())
                .map(|n| n.ceil() as u64)
                .unwrap_or(60);
            format!("Please wait {secs} seconds before requesting another code.")
        }
        503 => "Email sign-in is not available on this server.".into(),
        401 if verify => "That code is wrong or expired. Request a new one.".into(),
        400 if !verify => "That email address is not valid.".into(),
        _ => format!("Sign-in failed: HTTP {status}"),
    }
}

fn post_auth(
    api_base: &str,
    path: &str,
    body: serde_json::Value,
    verify: bool,
) -> Result<reqwest::blocking::Response, String> {
    let response = http_client(HTTP_TIMEOUT_SECS)?
        .post(format!("{api_base}/api/v1/auth/{path}"))
        .json(&body)
        .send()
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body = response.json::<serde_json::Value>().unwrap_or_default();
    Err(auth_error(status.as_u16(), &body, verify))
}

#[tauri::command]
pub fn request_sign_in_code(payload: RequestCodePayload) -> Result<(), String> {
    let api_base = clean_api_base(&payload.api_base_url)?;
    let email = clean_email(&payload.email)?;
    post_auth(
        &api_base,
        "start",
        serde_json::json!({ "schemaVersion": 1, "email": email }),
        false,
    )
    .map(|_| ())
}

#[tauri::command]
pub fn verify_sign_in_code(
    app: AppHandle,
    payload: VerifyCodePayload,
) -> Result<AppSession, String> {
    let api_base = clean_api_base(&payload.api_base_url)?;
    let email = clean_email(&payload.email)?;
    let code = payload.code.trim();
    if code.is_empty() {
        return Err("Code is empty".into());
    }
    let remote = post_auth(
        &api_base,
        "verify",
        serde_json::json!({
            "schemaVersion": 1,
            "email": email,
            "code": code,
            "displayName": payload.display_name,
        }),
        true,
    )?
    .json::<RemoteAuthSessionResponse>()
    .map_err(|e| format!("Invalid auth response: {e}"))?;
    if remote.auth_kind.trim().is_empty() || remote.auth_kind == "dev" {
        return Err("Auth response did not return a non-dev auth provider".into());
    }

    let stored = StoredSession {
        schema_version: remote.schema_version,
        kind: Some(remote.auth_kind),
        account_id: Some(remote.account_id),
        email: Some(remote.email),
        display_name: remote.display_name,
        signed_in_at_unix_ms: Some(remote.signed_in_at_unix_ms),
        entitlements: remote.entitlements,
        session_token: Some(remote.session_token),
        api_base_url: Some(api_base),
        session_expires_at_unix_ms: Some(remote.session_expires_at_unix_ms),
    };
    save_stored(&app, &stored)?;
    get_session(app)
}

#[tauri::command]
pub fn get_auth_token(app: AppHandle) -> Result<Option<String>, String> {
    Ok(token_for(&load_stored(&app)?, now_unix_ms()))
}

#[tauri::command]
pub fn sign_out(app: AppHandle) -> Result<AppSession, String> {
    // Best-effort server-side revoke; local sign-out must succeed even when offline.
    if let Ok(s) = load_stored(&app) {
        if let (Some(token), Some(base)) = (s.session_token, s.api_base_url) {
            if let Ok(client) = http_client(5) {
                let _ = client
                    .post(format!(
                        "{}/api/v1/auth/sign-out",
                        normalize_api_base(&base)
                    ))
                    .bearer_auth(token)
                    .send();
            }
        }
    }
    if let Err(e) = clear_keychain_token() {
        eprintln!("fretflow: keychain delete failed: {e}");
    }
    let path = session_path(&app)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    crate::subscription::reset_cached_subscription(&app)?;
    get_session(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_session_json_roundtrip() {
        let s = StoredSession {
            schema_version: 1,
            kind: Some("dev".into()),
            account_id: None,
            email: None,
            display_name: Some("Test".into()),
            signed_in_at_unix_ms: Some(42),
            entitlements: dev_entitlements(),
            session_token: None,
            api_base_url: None,
            session_expires_at_unix_ms: None,
        };
        let v = serde_json::to_value(&s).unwrap();
        let back: StoredSession = serde_json::from_value(v).unwrap();
        assert_eq!(back.kind, Some("dev".into()));
        assert_eq!(back.display_name, Some("Test".into()));
    }

    #[test]
    fn token_is_never_written_to_json_but_legacy_files_still_load() {
        let s = StoredSession {
            kind: Some("email".into()),
            session_token: Some("sess_secret".into()),
            ..Default::default()
        };
        let raw = serde_json::to_string(&s).unwrap();
        assert!(!raw.contains("sess_secret") && !raw.contains("sessionToken"));
        let legacy: StoredSession =
            serde_json::from_str(r#"{"kind":"email","sessionToken":"sess_old"}"#).unwrap();
        assert_eq!(legacy.session_token.as_deref(), Some("sess_old"));
    }

    #[test]
    fn app_session_signed_out() {
        let s = StoredSession::default();
        let a = to_app_session(&s);
        assert!(!a.signed_in);
        assert!(a.entitlements.is_empty());
    }

    #[test]
    fn app_session_dev_has_entitlements() {
        let s = StoredSession {
            schema_version: 1,
            kind: Some("dev".into()),
            account_id: None,
            email: None,
            display_name: None,
            signed_in_at_unix_ms: Some(1),
            entitlements: dev_entitlements(),
            session_token: None,
            api_base_url: None,
            session_expires_at_unix_ms: None,
        };
        let a = to_app_session(&s);
        assert!(a.signed_in);
        assert_eq!(a.auth_kind, Some("dev".into()));
        assert_eq!(a.entitlements.len(), 3);
    }

    #[test]
    fn app_session_remote_auth_preserves_account_identity() {
        let s = StoredSession {
            schema_version: 1,
            kind: Some("email".into()),
            account_id: Some("acct_123".into()),
            email: Some("player@example.com".into()),
            display_name: Some("Player".into()),
            signed_in_at_unix_ms: Some(10),
            entitlements: vec!["remote:auth".into()],
            session_token: Some("sess_123".into()),
            api_base_url: None,
            session_expires_at_unix_ms: None,
        };
        let a = to_app_session(&s);
        assert!(a.signed_in);
        assert_eq!(a.auth_kind, Some("email".into()));
        assert_eq!(a.account_id, Some("acct_123".into()));
        assert_eq!(a.email, Some("player@example.com".into()));
        assert_eq!(a.entitlements, vec!["remote:auth".to_string()]);
    }

    fn email_session(expires: Option<u64>) -> StoredSession {
        StoredSession {
            kind: Some("email".into()),
            session_token: Some("sess_1".into()),
            api_base_url: Some("https://x.test".into()),
            session_expires_at_unix_ms: expires,
            ..StoredSession::default()
        }
    }

    #[test]
    fn old_session_json_without_new_fields_loads() {
        let s: StoredSession =
            serde_json::from_str(r#"{"kind":"email","sessionToken":"t","email":"a@b.c"}"#).unwrap();
        assert_eq!(s.api_base_url, None);
        assert_eq!(s.session_expires_at_unix_ms, None);
        assert!(to_app_session(&s).signed_in);
    }

    #[test]
    fn expired_session_is_signed_out() {
        assert!(!to_app_session(&email_session(Some(1))).signed_in);
        assert!(to_app_session(&email_session(Some(u64::MAX))).signed_in);
    }

    #[test]
    fn token_for_dev_email_and_expired() {
        assert_eq!(
            token_for(&email_session(Some(100)), 50),
            Some("sess_1".into())
        );
        assert_eq!(token_for(&email_session(Some(100)), 100), None);
        assert_eq!(token_for(&email_session(None), 50), Some("sess_1".into()));
        let dev = StoredSession {
            kind: Some("dev".into()),
            session_token: Some("x".into()),
            ..StoredSession::default()
        };
        assert_eq!(token_for(&dev, 0), None);
        assert_eq!(token_for(&StoredSession::default(), 0), None);
    }

    #[test]
    fn auth_error_messages() {
        let v = serde_json::json!({ "retryAfterSec": 42 });
        assert_eq!(
            auth_error(429, &v, false),
            "Please wait 42 seconds before requesting another code."
        );
        assert_eq!(
            auth_error(401, &v, true),
            "That code is wrong or expired. Request a new one."
        );
        assert_eq!(
            auth_error(503, &v, false),
            "Email sign-in is not available on this server."
        );
        assert_eq!(auth_error(500, &v, false), "Sign-in failed: HTTP 500");
    }
}
