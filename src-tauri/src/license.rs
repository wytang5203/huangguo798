/*! 离线激活码校验。
 *
 * 码表来源：`licenses/codes.txt`（**不入库**，构建时必须有这个文件）。
 *  - 本地构建：直接把码表放在 `licenses/codes.txt`
 *  - CI：由 secret `HG_LICENSE_CODES_B64` 在构建前解出来
 *
 * 码表格式（一行一个码，`#` 开头是注释）：
 *   AB12CD34        永久（老码没有后缀，天然兼容）
 *   AB12CD34:30d    首次激活后 30 天
 *   AB12CD34:365d   首次激活后 365 天
 *
 * 校验方式是「内置码表成员比对」：码是 8 位随机串（A-Z0-9），没有签名，
 * 所以只能比对，无法做防伪/一码一用。激活状态写在应用数据目录的 license.json，
 * 带一个校验串（v2 覆盖 code/first_at/exp），防止随手改文件改到期日。
 *
 * 有效期从首次激活那一刻算起，并且记录在本机：同一个码重复输入不会重新计时；
 * 换新码才会重算（续费即发新码）。
 * 另外记录了见过的最大时间戳 seen_at，把系统时钟往回拨并不能延长有效期
 * —— 离线场景下挡不住改二进制，但能挡住「调表续命」。
 */
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CODES: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../licenses/codes.txt"));

const DAY_MS: i64 = 86_400_000;
/// 天数上限（100 年），防止码表里手滑写成天文数字
const MAX_DAYS: i64 = 36_500;
/// 系统时钟回拨的容忍度：超过这个差值就认为时间被调过
const CLOCK_SKEW_MS: i64 = 24 * 3600 * 1000;

/// 码 → 有效天数（0 = 永久）
fn codes() -> &'static HashMap<String, i64> {
    static CACHE: OnceLock<HashMap<String, i64>> = OnceLock::new();
    CACHE.get_or_init(|| {
        let mut map = HashMap::new();
        for line in CODES.lines() {
            let raw = line.trim();
            if raw.is_empty() || raw.starts_with('#') {
                continue;
            }
            let (head, suffix) = match raw.split_once(':') {
                Some((a, b)) => (a, b.trim()),
                None => (raw, ""),
            };
            let code = normalize(head);
            if code.len() != 8 {
                continue;
            }
            let mut days = 0i64;
            if !suffix.is_empty() {
                // 后缀写错（如 `:3Od`）整行作废，绝不能悄悄当成永久
                let digits = suffix.trim_end_matches(['d', 'D']).trim();
                match digits.parse::<i64>() {
                    Ok(n) if n >= 0 => days = n.min(MAX_DAYS),
                    _ => continue,
                }
            }
            map.insert(code, days);
        }
        map
    })
}

/// 用户输入可能带空格/连字符/小写，统一成 8 位大写字母数字
fn normalize(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

fn sig_for(code: &str, first_at: i64, exp: i64) -> String {
    use ring::digest::{digest, SHA256};
    let d = digest(
        &SHA256,
        format!("hgg-license-v2:{code}:{first_at}:{exp}").as_bytes(),
    );
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn sig_for_v1(code: &str) -> String {
    use ring::digest::{digest, SHA256};
    let d = digest(&SHA256, format!("hgg-license-v1:{code}").as_bytes());
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ymd(ms: i64) -> String {
    use time::OffsetDateTime;
    match OffsetDateTime::from_unix_timestamp(ms / 1000) {
        Ok(t) => format!("{:04}-{:02}-{:02}", t.year(), u8::from(t.month()), t.day()),
        Err(_) => String::new(),
    }
}

/// license.json 的内容。v1 只有 code/sig，缺省字段按 0 处理（等价永久）。
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct State {
    #[serde(default)]
    code: String,
    /// 首次激活时间（毫秒）
    #[serde(default)]
    first_at: i64,
    /// 到期时间（毫秒，0 = 永久）
    #[serde(default)]
    exp: i64,
    #[serde(default)]
    sig: String,
    /// 见过的最大时间戳，用于识别系统时钟被往回拨
    #[serde(default)]
    seen_at: i64,
}

impl State {
    fn sig_ok(&self) -> bool {
        if self.sig == sig_for(&self.code, self.first_at, self.exp) {
            return true;
        }
        // v1 老记录：只有 code + 校验串，等价永久
        self.exp == 0 && self.sig == sig_for_v1(&self.code)
    }
}

fn state_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("license.json"))
}

fn load(app: &AppHandle) -> Option<State> {
    let path = state_file(app).ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn save(app: &AppHandle, st: &State) -> Result<(), String> {
    let path = state_file(app)?;
    std::fs::write(path, serde_json::to_vec(st).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

/// 当前生效时间：取「系统时间」与「见过的时间」的较大值，往回拨不能白嫖有效期。
fn effective_now(st: &State) -> i64 {
    let sys = now_ms();
    if st.seen_at > 0 && sys + CLOCK_SKEW_MS < st.seen_at {
        return st.seen_at;
    }
    sys.max(st.seen_at)
}

#[derive(serde::Serialize)]
pub struct LicenseStatus {
    pub activated: bool,
    /// 已激活时回显脱敏后的码（前 2 + ****），未激活为空
    pub code: String,
    /// 到期时间（毫秒时间戳，0 = 永久）
    pub expires_at: i64,
    /// 曾经激活过但已过期（前端可以给「已过期」而不是「未激活」的文案）
    pub expired: bool,
}

fn masked(code: &str) -> String {
    if code.len() != 8 {
        return String::new();
    }
    format!("{}****{}", &code[..2], &code[6..])
}

fn not_activated() -> LicenseStatus {
    LicenseStatus {
        activated: false,
        code: String::new(),
        expires_at: 0,
        expired: false,
    }
}

#[tauri::command]
pub fn license_status(app: AppHandle) -> LicenseStatus {
    let Some(mut st) = load(&app) else {
        return not_activated();
    };
    if !st.sig_ok() {
        return not_activated();
    }
    // 码被从码表里删掉 = 吊销
    if !codes().contains_key(&st.code) {
        return not_activated();
    }

    let now = effective_now(&st);
    if now != st.seen_at {
        st.seen_at = now;
        let _ = save(&app, &st);
    }

    if st.exp > 0 && now > st.exp {
        return LicenseStatus {
            activated: false,
            code: masked(&st.code),
            expires_at: st.exp,
            expired: true,
        };
    }
    LicenseStatus {
        activated: true,
        code: masked(&st.code),
        expires_at: st.exp,
        expired: false,
    }
}

#[tauri::command]
pub fn license_activate(app: AppHandle, code: String) -> Result<LicenseStatus, String> {
    let normalized = normalize(&code);
    if normalized.len() != 8 {
        return Err("激活码格式不对：应该是 8 位字母或数字".into());
    }
    let Some(&days) = codes().get(&normalized) else {
        return Err("激活码无效，请核对后重试".into());
    };

    let mut st = load(&app).filter(State::sig_ok).unwrap_or_default();
    // 同一个码在本机只计一次有效期；换新码才重新计时
    if st.code != normalized || st.first_at <= 0 {
        let now = now_ms();
        st.code = normalized;
        st.first_at = now;
        st.exp = if days > 0 { now + days * DAY_MS } else { 0 };
    }

    let now = effective_now(&st);
    if st.exp > 0 && now > st.exp {
        return Err(format!(
            "这个激活码已于 {} 过期，请使用新的激活码",
            ymd(st.exp)
        ));
    }

    st.seen_at = now;
    st.sig = sig_for(&st.code, st.first_at, st.exp);
    save(&app, &st)?;
    Ok(LicenseStatus {
        activated: true,
        code: masked(&st.code),
        expires_at: st.exp,
        expired: false,
    })
}
