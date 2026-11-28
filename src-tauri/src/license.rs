/*! 离线激活码校验。
 *
 * 码表来源：`licenses/codes.txt`（**不入库**，构建时必须有这个文件）。
 *  - 本地构建：直接把码表放在 `licenses/codes.txt`
 *  - CI：由 secret `HG_LICENSE_CODES_B64` 在构建前解出来
 *
 * 校验方式是「内置码表成员比对」：码是 8 位随机串（A-Z0-9），
 * 没有签名，所以只能比对，无法做防伪/一码一用。
 * 激活状态写在应用数据目录的 license.json，带一个校验串，防止随手改文件。
 */
use serde::Serialize;
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

const CODES: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../licenses/codes.txt"));

fn codes() -> &'static Vec<&'static str> {
    static CACHE: OnceLock<Vec<&'static str>> = OnceLock::new();
    CACHE.get_or_init(|| {
        let mut v: Vec<&'static str> = CODES
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        v.sort_unstable();
        v
    })
}

/// 用户输入可能带空格/连字符/小写，统一成 8 位大写字母数字
fn normalize(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn sig_for(code: &str) -> String {
    use ring::digest::{digest, SHA256};
    let d = digest(&SHA256, format!("hgg-license-v1:{code}").as_bytes());
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn state_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("license.json"))
}

#[derive(Serialize)]
pub struct LicenseStatus {
    pub activated: bool,
    /// 已激活时回显脱敏后的码（前 2 + ****），未激活为空
    pub code: String,
}

fn masked(code: &str) -> String {
    if code.len() != 8 {
        return String::new();
    }
    format!("{}****{}", &code[..2], &code[6..])
}

fn load_activated(app: &AppHandle) -> Option<String> {
    let path = state_file(app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let code = v.get("code")?.as_str()?.to_string();
    let sig = v.get("sig")?.as_str()?.to_string();
    if sig != sig_for(&code) {
        return None;
    }
    if codes().binary_search(&code.as_str()).is_err() {
        return None;
    }
    Some(code)
}

fn save(app: &AppHandle, code: &str) -> Result<(), String> {
    let path = state_file(app)?;
    let body = serde_json::json!({ "code": code, "sig": sig_for(code) });
    std::fs::write(path, serde_json::to_vec(&body).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn license_status(app: AppHandle) -> LicenseStatus {
    match load_activated(&app) {
        Some(code) => LicenseStatus { activated: true, code: masked(&code) },
        None => LicenseStatus { activated: false, code: String::new() },
    }
}

#[tauri::command]
pub fn license_activate(app: AppHandle, code: String) -> Result<LicenseStatus, String> {
    let normalized = normalize(&code);
    if normalized.len() != 8 {
        return Err("激活码格式不对：应该是 8 位字母或数字".into());
    }
    if codes().binary_search(&normalized.as_str()).is_err() {
        return Err("激活码无效，请核对后重试".into());
    }
    save(&app, &normalized)?;
    Ok(LicenseStatus { activated: true, code: masked(&normalized) })
}
