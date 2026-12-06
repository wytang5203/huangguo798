//! 业务命令：登录 / 列表 / 详情 / 播放 / 互动。

use crate::net::{base, edge};
use crate::session::SessionStore;
use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

pub struct Api {
    pub session: SessionStore,
}

impl Api {
    pub fn new() -> Self {
        Self {
            session: SessionStore::new(),
        }
    }

    async fn get(&self, path: &str) -> Result<Value, String> {
        let origin = base();
        let token = self.session.token(&origin);
        edge(&origin, "GET", path, None, token.as_deref()).await
    }

    /// POST（游客也可调用，有登录态时带上 token）：新播放接口需要。
    async fn post(&self, path: &str, body: Option<Value>) -> Result<Value, String> {
        let origin = base();
        let token = self.session.token(&origin);
        edge(&origin, "POST", path, body, token.as_deref()).await
    }

    async fn authed(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
        let origin = base();
        let token = self
            .session
            .token(&origin)
            .ok_or_else(|| "请先登录".to_string())?;
        edge(&origin, method, path, body, Some(&token)).await
    }
}

/// API/运行错误与自检统一写入 debug.log，每行附 RFC 3339 UTC 时间和进程编号。
#[tauri::command]
pub async fn debug_log(app: tauri::AppHandle, msg: String) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::logging::append_debug(&dir, &msg)
}

/// 网络自检：系统代理 / DNS / 连通性快照，用于远程定位「打不开」。
#[tauri::command]
pub async fn net_diag() -> Result<Value, String> {
    Ok(crate::net::diagnose().await)
}

/// 「官网顺序」链路的自检快照：抓没抓到页面、解析出多少 id、榜单来自页面还是接口。
///
/// 排序出问题时，用户点「网络诊断」就能把这段连同其它信息一起复制出来 ——
/// 不用再靠猜「到底是没抓到页面，还是装了旧包」。
pub async fn order_diag() -> Value {
    let origin = base();
    let order_page = match fetch_order_page(&format!("{origin}/original/")).await {
        Ok((ids, total)) => json!({
            "ok": true,
            "ids": ids.len(),
            "total": total,
            "first": ids.iter().take(5).copied().collect::<Vec<i64>>(),
        }),
        Err(e) => json!({ "ok": false, "error": e }),
    };
    let rank_page = match fetch_rank_page("hot").await {
        Ok(items) => json!({
            "ok": true,
            "items": items.len(),
            "first": items
                .iter()
                .take(3)
                .filter_map(|v| v.get("video_id").and_then(|x| x.as_i64()))
                .collect::<Vec<i64>>(),
        }),
        Err(e) => json!({ "ok": false, "error": e }),
    };
    json!({
        "base": origin,
        "page_hosts": page_hosts().await,
        "original": order_page,
        "rank_hot": rank_page,
    })
}

/* ───────────────────────── 线路（数据源） ───────────────────────── */

/// 当前线路 + 固定线路清单（镜像线路另外按需拉取）。
#[tauri::command]
pub async fn line_state() -> Result<Value, String> {
    Ok(json!({
        "base": base(),
        "default": crate::net::DEFAULT_BASE,
        "fixed": crate::lines::fixed(),
    }))
}

/// 手动切换线路：立即生效并落盘（下次启动沿用）。
#[tauri::command]
pub async fn line_set(state: State<'_, Api>, url: String) -> Result<String, String> {
    let previous = base();
    let next = crate::net::set_base(&url)?;
    if previous != next {
        state.session.clear();
    }
    Ok(next)
}

/// 从地址发布页抓镜像线路（只在用户点开「线路」时调用）。
#[tauri::command]
pub async fn line_mirrors() -> Result<Value, String> {
    // 用户手动点「刷新 / 打开线路」时重新读一次系统代理：代理软件开关过之后旧客户端会卡死
    crate::net::refresh_client();
    crate::lines::mirrors().await
}

/// 可达性探测：只报结果，不做自动检查 / 自动切换。
#[tauri::command]
pub async fn line_probe(urls: Vec<String>) -> Result<Value, String> {
    crate::net::refresh_client();
    Ok(crate::lines::probe(urls).await)
}

/// 「获取最新网址」自愈：拉导航源（国内免代理 hgai10.com 优先）拿当下在线线路，
/// 并发探测挑出第一条可用线路并自动切换（`set_base` + 清 session）。
///
/// 背景：最新网址经常失效，用户每次都要手动"获取最新网址"。这条命令把
/// "拉最新 → 探测 → 切到能用的" 做成一键：业务/登录失败时前端自动调它重试。
/// 返回 `{ picked, switched, source, candidates, ok_count, probes, base }`：
/// - `picked`：挑出的可用线路（null = 没找到，保持原线路）；
/// - `switched`：是否真的切换了（picked 与当前 base 不同才为 true）；
/// - `base`：切换后的当前 base（供前端更新 lineVersion）。
#[tauri::command]
pub async fn line_refresh(state: State<'_, Api>) -> Result<Value, String> {
    crate::net::refresh_client();
    let r = crate::lines::refresh().await;
    let previous = base();
    let picked = r.get("picked").and_then(|v| v.as_str()).map(|s| s.to_string());
    let mut switched = false;
    let mut next_base = previous.clone();
    if let Some(p) = picked.as_ref() {
        if p != &previous {
            let _ = crate::net::set_base(p); // 切换 + 落盘；线路已是纯 HTTPS origin（refresh 里构造）
            state.session.clear();
            switched = true;
            next_base = crate::net::base();
        }
    }
    Ok(json!({
        "picked": picked,
        "switched": switched,
        "source": r.get("source").cloned().unwrap_or(Value::Null),
        "candidates": r.get("candidates").cloned().unwrap_or(Value::from(0)),
        "ok_count": r.get("ok_count").cloned().unwrap_or(Value::from(0)),
        "probes": r.get("probes").cloned().unwrap_or(Value::Array(Vec::new())),
        "base": next_base,
    }))
}

/* ───────────────────────── 更新检查 ───────────────────────── */

// 检查更新必须对准本 fork 的 Release：上游已转向插件版并重置为 0.0.x，
// 继续查 Minireel/HGhub 会让 1.x 客户端永远判定「已是最新」。
const REPO: &str = "wytang5203/huangguo798";

fn ver_parts(v: &str) -> Vec<u64> {
    v.trim()
        .trim_start_matches(['v', 'V'])
        .split(['.', '-', '+'])
        .map(|s| s.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// 只比较数字段：`v1.2.0` > `1.1.9`；解析不出的段按 0 处理。
fn is_newer(latest: &str, current: &str) -> bool {
    let (a, b) = (ver_parts(latest), ver_parts(current));
    for i in 0..a.len().max(b.len()) {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 对比 GitHub Release 的 tag 与当前版本（未认证 60 次/小时/IP，够用）。
#[tauri::command]
pub async fn check_update() -> Result<Value, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let resp = crate::net::get(
        &url,
        std::time::Duration::from_secs(12),
        Some("application/vnd.github+json"),
        None,
    )
    .await?;

    let status = resp.status();
    if status.as_u16() == 404 {
        // 还没发过 release
        return Ok(json!({
            "current": current, "latest": "", "has_update": false,
            "url": format!("https://github.com/{REPO}/releases"),
        }));
    }
    if !status.is_success() {
        return Err(format!("GitHub 返回 HTTP {status}"));
    }

    let v: Value = resp.json().await.map_err(|e| crate::net::err_text(&e))?;
    let tag = v
        .get("tag_name")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let html = v
        .get("html_url")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("https://github.com/{REPO}/releases"));
    let notes = v.get("body").and_then(|x| x.as_str()).unwrap_or("");

    Ok(json!({
        "current": current,
        "latest": tag.trim_start_matches(['v', 'V']).to_string(),
        "tag": tag,
        "has_update": !tag.is_empty() && is_newer(&tag, &current),
        "url": html,
        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "published_at": v.get("published_at").and_then(|x| x.as_str()).unwrap_or(""),
        "notes": notes.chars().take(800).collect::<String>(),
    }))
}

/// 用系统默认浏览器打开链接（只允许 http/https）。
#[tauri::command]
pub async fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let target = crate::network_policy::parse_target(&url)?;
    // 固定使用默认处理器；不向前端暴露可指定程序的 opener 命令。
    app.opener()
        .open_url(target.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// 切换移动端屏幕方向。
/// - landscape=true：横屏（SENSOR_LANDSCAPE）
/// - landscape=false：竖屏（PORTRAIT）。**不能**用 UNSPECIFIED：它遵守系统「自动旋转」开关，
///   关掉自动旋转的手机退出全屏后会一直横着（用户反馈的「返回没转屏」就是这个）。
/// - unlock=true：恢复系统默认方向（UNSPECIFIED），让手机重新可自由旋转。
#[tauri::command]
pub async fn set_orientation(
    app: tauri::AppHandle,
    landscape: bool,
    unlock: Option<bool>,
) -> Result<(), String> {
    let unlock = unlock.unwrap_or(false);
    #[cfg(target_os = "ios")]
    {
        let _ = app.run_on_main_thread(move || {
            request_ios_orientation(landscape);
        });
        let _ = unlock;
    }
    #[cfg(target_os = "android")]
    {
        // 0=竖屏 1=横屏 其它(-1)=恢复系统默认
        let mode: i32 = if unlock { -1 } else if landscape { 1 } else { 0 };
        // 安卓 WebView 不支持 screen.orientation.lock()，只能由原生侧改 Activity 方向。
        if app
            .run_on_main_thread(move || request_android_orientation(mode))
            .is_err()
        {
            request_android_orientation(mode);
        }
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        let _ = (&app, landscape, unlock);
    }
    Ok(())
}

/// 安卓：Activity.setRequestedOrientation(...)
/// - 横屏：SCREEN_ORIENTATION_SENSOR_LANDSCAPE(6)，左右横屏都能用
/// - 退出：SCREEN_ORIENTATION_UNSPECIFIED(-1)，回到系统默认（不把屏幕方向锁死，
///   否则用户之后手动横置手机就不会自动全屏了）
#[cfg(target_os = "android")]
fn request_android_orientation(mode: i32) {
    use jni::JNIEnv;

    // ndk_context 未初始化时会 panic，统一兜住，别把整个命令搞崩。
    let outcome = std::panic::catch_unwind(|| -> Result<(), String> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { jni::JavaVM::from_raw(ctx.vm() as *mut jni::sys::JavaVM) }
            .map_err(|e| format!("JavaVM::from_raw: {e}"))?;
        let mut guard = vm
            .attach_current_thread()
            .map_err(|e| format!("attach_current_thread: {e}"))?;
        let env: &mut JNIEnv = &mut guard;

        let result =
            call_main_activity_orientation(env, ctx.context() as *mut jni::sys::_jobject, mode);

        if result.is_err() && env.exception_check().unwrap_or(false) {
            // 关键：把挂起的 Java 异常描述到 logcat 并清掉，
            // 否则下一次 JNI 调用会直接 abort 整个进程。
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        result
    });

    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!("[orientation] android 切换方向失败: {e}"),
        Err(_) => eprintln!("[orientation] android JNI 调用 panic（ndk_context 可能未初始化）"),
    }
}

/// 取 Application 的 ClassLoader 加载 MainActivity，调它的静态方法 `setAppOrientation(I)V`。
/// 注意：tao 存进 ndk_context 的是 Application（不是 Activity），直接对它调
/// `setRequestedOrientation` 会抛 NoSuchMethodError，未清理的 Java 异常会让进程
/// 在下一次 JNI 调用时 abort —— 就是「点横屏全屏闪退」的根因。
#[cfg(target_os = "android")]
fn call_main_activity_orientation(
    env: &mut jni::JNIEnv<'_>,
    app_ptr: *mut jni::sys::_jobject,
    mode: i32,
) -> Result<(), String> {
    use jni::objects::{JClass, JObject, JValue};

    let app = unsafe { JObject::from_raw(app_ptr) };
    let loader = env
        .call_method(&app, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .map_err(|e| format!("getClassLoader: {e}"))?
        .l()
        .map_err(|e| format!("loader: {e}"))?;
    let class_name = env
        .new_string("com.hghub.huangguo.MainActivity")
        .map_err(|e| format!("new_string: {e}"))?;
    let class_obj = env
        .call_method(
            &loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&class_name)],
        )
        .map_err(|e| format!("loadClass: {e}"))?
        .l()
        .map_err(|e| format!("class: {e}"))?;
    let class = unsafe { JClass::from_raw(class_obj.into_raw()) };
    env.call_static_method(
        class,
        "setAppOrientation",
        "(I)V",
        &[JValue::Int(mode)],
    )
    .map_err(|e| format!("setAppOrientation: {e}"))?;
    Ok(())
}

#[cfg(target_os = "ios")]
fn request_ios_orientation(landscape: bool) {
    use std::ffi::{c_char, c_void};
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }
    unsafe {
        let msg0: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg0_usize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> usize =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_usize: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let msg2_ptr: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());
        let msg1_void: unsafe extern "C" fn(*mut c_void, *mut c_void) =
            std::mem::transmute(objc_msgSend as *const ());

        // 1. iOS 16+ UIWindowScene.requestGeometryUpdateWithPreferences:errorHandler:
        // UIInterfaceOrientationMaskPortrait = 1 << 1 = 2
        // UIInterfaceOrientationMaskLandscapeRight = 1 << 3 = 8
        let mask: usize = if landscape { 8 } else { 2 };
        let prefs_cls = objc_getClass(b"UIWindowSceneGeometryPreferencesIOS\0".as_ptr() as *const c_char);
        let app_cls = objc_getClass(b"UIApplication\0".as_ptr() as *const c_char);
        if !prefs_cls.is_null() && !app_cls.is_null() {
            let sel_alloc = sel_registerName(b"alloc\0".as_ptr() as *const c_char);
            let sel_init = sel_registerName(b"initWithInterfaceOrientations:\0".as_ptr() as *const c_char);
            let raw_prefs = msg0(prefs_cls, sel_alloc);
            let prefs = if !raw_prefs.is_null() {
                msg1_usize(raw_prefs, sel_init, mask)
            } else {
                std::ptr::null_mut()
            };

            let sel_shared = sel_registerName(b"sharedApplication\0".as_ptr() as *const c_char);
            let app = msg0(app_cls, sel_shared);
            if !app.is_null() && !prefs.is_null() {
                let sel_scenes = sel_registerName(b"connectedScenes\0".as_ptr() as *const c_char);
                let scenes_set = msg0(app, sel_scenes);
                if !scenes_set.is_null() {
                    let sel_all = sel_registerName(b"allObjects\0".as_ptr() as *const c_char);
                    let arr = msg0(scenes_set, sel_all);
                    if !arr.is_null() {
                        let sel_count = sel_registerName(b"count\0".as_ptr() as *const c_char);
                        let sel_at = sel_registerName(b"objectAtIndex:\0".as_ptr() as *const c_char);
                        let sel_req = sel_registerName(
                            b"requestGeometryUpdateWithPreferences:errorHandler:\0".as_ptr() as *const c_char,
                        );
                        let sel_responds = sel_registerName(b"respondsToSelector:\0".as_ptr() as *const c_char);
                        let msg_responds: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> bool =
                            std::mem::transmute(objc_msgSend as *const ());
                        let count = msg0_usize(arr, sel_count);
                        for i in 0..count {
                            let scene = msg1_usize(arr, sel_at, i);
                            if !scene.is_null() && msg_responds(scene, sel_responds, sel_req) {
                                msg2_ptr(scene, sel_req, prefs, std::ptr::null_mut());
                            }
                        }
                    }
                }
            }
        }

        // 2. Fallback: UIDevice setValue:forKey:@"orientation" + attemptRotationToDeviceOrientation
        let dev_cls = objc_getClass(b"UIDevice\0".as_ptr() as *const c_char);
        let num_cls = objc_getClass(b"NSNumber\0".as_ptr() as *const c_char);
        let str_cls = objc_getClass(b"NSString\0".as_ptr() as *const c_char);
        let vc_cls = objc_getClass(b"UIViewController\0".as_ptr() as *const c_char);
        if !dev_cls.is_null() && !num_cls.is_null() && !str_cls.is_null() {
            let sel_cur = sel_registerName(b"currentDevice\0".as_ptr() as *const c_char);
            let dev = msg0(dev_cls, sel_cur);
            let sel_num = sel_registerName(b"numberWithInteger:\0".as_ptr() as *const c_char);
            let orient_val: usize = if landscape { 3 } else { 1 };
            let num = msg1_usize(num_cls, sel_num, orient_val);
            let sel_str = sel_registerName(b"stringWithUTF8String:\0".as_ptr() as *const c_char);
            let msg_str: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> *mut c_void =
                std::mem::transmute(objc_msgSend as *const ());
            let key = msg_str(str_cls, sel_str, b"orientation\0".as_ptr() as *const c_char);
            if !dev.is_null() && !num.is_null() && !key.is_null() {
                let sel_set_val = sel_registerName(b"setValue:forKey:\0".as_ptr() as *const c_char);
                msg2_ptr(dev, sel_set_val, num, key);
            }
            if !vc_cls.is_null() {
                let sel_attempt = sel_registerName(b"attemptRotationToDeviceOrientation\0".as_ptr() as *const c_char);
                msg1_void(vc_cls, sel_attempt);
            }
        }
    }
}

/* ───────────────────────── 会话 ───────────────────────── */

#[tauri::command]
pub async fn app_boot(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    Ok(json!({
        "user": state.session.user(&origin),
        "logged_in": state.session.token(&origin).is_some(),
        "base": origin,
        "strict_security": crate::network_policy::strict_security(),
        "cli_relaxed": crate::network_policy::cli_strict_override() == Some(false),
    }))
}

/// 切换严格安全模式（关闭后回退到兼容清洗与网络守卫模式，立即生效并落盘）。
#[tauri::command]
pub async fn security_set(strict: bool) -> Result<bool, String> {
    crate::network_policy::set_strict_security(strict)?;
    crate::net::refresh_client();
    crate::playback_log::record(
        "security.mode_changed",
        json!({"strict": crate::network_policy::strict_security()}),
    );
    Ok(crate::network_policy::strict_security())
}

#[tauri::command]
pub async fn api_login(
    state: State<'_, Api>,
    username: String,
    password: String,
) -> Result<Value, String> {
    let origin = base();
    let data = edge(
        &origin,
        "POST",
        "/api/account/loginByPassword",
        Some(json!({ "username": username, "password": password })),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "登录返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    if base() != origin {
        return Err("登录期间线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_register(
    state: State<'_, Api>,
    username: String,
    password: String,
    email: String,
) -> Result<Value, String> {
    let origin = base();
    let mut body = json!({
        "username": username,
        "password": password,
        "confirm_password": password,
    });
    if !email.trim().is_empty() {
        body["email"] = json!(email);
    }
    let data = edge(
        &origin,
        "POST",
        "/api/account/registerByPassword",
        Some(body),
        None,
    )
    .await?;
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "注册返回缺少 token".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    if base() != origin {
        return Err("注册期间线路已变化，请重新登录".into());
    }
    state.session.set(&origin, token, user.clone());
    Ok(json!({ "user": user }))
}

#[tauri::command]
pub async fn api_logout(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    let token = state.session.token(&origin);
    let _ = edge(
        &origin,
        "POST",
        "/api/account/logout",
        None,
        token.as_deref(),
    )
    .await;
    state.session.clear();
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn api_me(state: State<'_, Api>) -> Result<Value, String> {
    let origin = base();
    let token = state.session.token(&origin);
    let me = edge(&origin, "GET", "/api/account/me", None, token.as_deref()).await?;
    if base() != origin {
        return Err("读取账号期间线路已变化".into());
    }
    if let Some(token) = state.session.token(&origin) {
        state.session.set(&origin, token, me.clone());
    }
    Ok(me)
}

/* ───────────────────────── 列表 ───────────────────────── */

/* ───────────────────────── 首页 ───────────────────────── */

const HOME_TTL: Duration = Duration::from_secs(5 * 60);
/// 首页卡片序列 + 后续接续用的推荐池
static HOME_CACHE: Lazy<Mutex<HashMap<String, (Instant, Vec<Value>, Vec<Value>)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// 页面上的计数文本 → 数值：3.6w → 36000、1.2万 → 12000、5550 → 5550
fn count_from_text(text: &str) -> i64 {
    let s = text.trim();
    let mut num = String::new();
    for ch in s.chars() {
        if ch.is_ascii_digit() || (ch == '.' && !num.contains('.')) {
            num.push(ch);
        } else {
            break;
        }
    }
    let n: f64 = num.parse().unwrap_or(0.0);
    let mul = match s[num.len()..].chars().next() {
        Some('亿') => 1e8,
        Some('万') | Some('W') | Some('w') => 1e4,
        Some('K') | Some('k') => 1e3,
        _ => 1.0,
    };
    (n * mul).round() as i64
}

/// `key="value"` 的属性值
fn attr_of(block: &str, key: &str) -> String {
    let pat = format!("{key}=\"");
    if let Some(i) = block.find(&pat) {
        let from = i + pat.len();
        if let Some(c) = block[from..].find('"') {
            return block[from..from + c].to_string();
        }
    }
    String::new()
}

/// `<tag class="cls" ...>纯文本</tag>` 的文本（cls 精确匹配）
fn class_text(block: &str, cls: &str) -> String {
    let pat = format!("class=\"{cls}\"");
    let Some(i) = block.find(&pat) else {
        return String::new();
    };
    let after = &block[i + pat.len()..];
    let Some(gt) = after.find('>') else {
        return String::new();
    };
    let rest = &after[gt + 1..];
    match rest.find('<') {
        Some(lt) => rest[..lt].trim().to_string(),
        None => String::new(),
    }
}

/// 元素内部 HTML（到第一个 `</span>` 为止）
fn span_inner(block: &str, cls: &str) -> String {
    let pat = format!("class=\"{cls}\"");
    let Some(i) = block.find(&pat) else {
        return String::new();
    };
    let after = &block[i + pat.len()..];
    let Some(gt) = after.find('>') else {
        return String::new();
    };
    let rest = &after[gt + 1..];
    match rest.find("</span>") {
        Some(end) => rest[..end].to_string(),
        None => String::new(),
    }
}

/// 元素内部 HTML（到第一个 `</div>` 为止）
fn div_inner(block: &str, cls: &str) -> String {
    let pat = format!("class=\"{cls}\"");
    let Some(i) = block.find(&pat) else {
        return String::new();
    };
    let after = &block[i + pat.len()..];
    let Some(gt) = after.find('>') else {
        return String::new();
    };
    let rest = &after[gt + 1..];
    match rest.find("</div>") {
        Some(end) => rest[..end].to_string(),
        None => String::new(),
    }
}

/// 「9.5分」→ 9.5（保留小数，不能走四舍五入的 count_from_text）
fn score_from_text(text: &str) -> f64 {
    let mut num = String::new();
    let mut started = false;
    for ch in text.chars() {
        if ch.is_ascii_digit() || (ch == '.' && !num.contains('.')) {
            num.push(ch);
            started = true;
        } else if started {
            break;
        }
    }
    num.parse().unwrap_or(0.0)
}

fn strip_tags(html: &str) -> String {
    let mut out = String::new();
    let mut skip = false;
    for ch in html.chars() {
        match ch {
            '<' => skip = true,
            '>' => skip = false,
            _ if !skip => out.push(ch),
            _ => {}
        }
    }
    out.trim().to_string()
}

/// 「更新至10集」→ (10,false)、「全16集」→ (16,true)
/// 与 Web 的 `/(\d+)\s*集/`、`/全\s*\d+\s*集/` 完全等价：
/// 集数取**第一个**「数字 + 可选空白 + 集」里的数字（不能把所有数字拼起来，
/// 否则「第2季 更新至16集」会变成 216 集）；「全 + 数字 + 集」才算完结。
fn ep_info(text: &str) -> (i64, bool) {
    let chars: Vec<char> = text.chars().collect();
    let mut count: Option<i64> = None;
    let mut finished = false;
    for (i, c) in chars.iter().enumerate() {
        if *c != '集' {
            continue;
        }
        let mut end = i;
        while end > 0 && chars[end - 1].is_whitespace() {
            end -= 1;
        }
        let mut start = end;
        while start > 0 && chars[start - 1].is_ascii_digit() {
            start -= 1;
        }
        if start == end {
            continue; // 「集」前面没有数字，不是集数
        }
        if count.is_none() {
            let num: String = chars[start..end].iter().collect();
            count = Some(num.parse().unwrap_or(0));
        }
        let mut k = start;
        while k > 0 && chars[k - 1].is_whitespace() {
            k -= 1;
        }
        if k > 0 && chars[k - 1] == '全' {
            finished = true;
        }
    }
    (count.unwrap_or(0), finished)
}

/**
 * 官网首页的卡片顺序：黄果原创 → 精选推荐 → 最近上新 → 热播短剧，共 42 条。
 *
 * `/api/feed/recommend` 只对得上第四块「热播短剧」，而且个别位次还不一样
 * （7628/323 互换），首屏前两块接口里根本没有对应顺序 —— 首页要保持一致
 * 只能取页面顺序，详情再用列表接口池补齐。
 */
fn parse_home_cards(html: &str) -> Vec<Value> {
    const CLS: &str = "hg-drama-card";
    const ID: &str = "data-track-item-id=\"";
    // 只认卡片 div 自己的类名（`hg-drama-card__cover` 之类的子元素不算）
    let mut starts: Vec<usize> = Vec::new();
    let mut cursor = 0usize;
    while let Some(i) = html[cursor..].find(CLS) {
        let at = cursor + i;
        let tail = &html[at + CLS.len()..];
        let boundary = matches!(tail.chars().next(), Some('"') | Some(' '));
        // 卡片 div 的 id 属性紧随 class 之后（切片按字符边界回退，避免切碎中文）
        let window = tail.get(..600).unwrap_or(tail);
        if boundary && window.contains(ID) {
            starts.push(at);
        }
        cursor = at + CLS.len();
    }

    let mut out: Vec<Value> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for (n, &s) in starts.iter().enumerate() {
        let e = starts.get(n + 1).copied().unwrap_or(html.len());
        let block = &html[s..e];
        let kind = attr_of(block, "data-track-item-type");
        if !kind.is_empty() && kind != "video" {
            continue; // 首页也会混排帖子卡片
        }
        let id: i64 = attr_of(block, "data-track-item-id").parse().unwrap_or(0);
        if id == 0 || !seen.insert(id) {
            continue;
        }
        let ep_text = class_text(block, "hg-drama-card__episode");
        let (ep, finished) = ep_info(&ep_text);
        let score_text = class_text(block, "hg-drama-card__score");
        let views = strip_tags(&span_inner(block, "hg-drama-card__views"));
        let badges = strip_tags(&span_inner(block, "hg-drama-card__badges"));
        let sr = {
            let i = block.find("sr-only\">").map(|i| i + 9).unwrap_or(0);
            if i > 0 {
                let rest = &block[i..];
                rest.find('》')
                    .map(|j| {
                        let r = &rest[j + 3..];
                        r.find('<')
                            .map(|k| r[..k].trim().trim_end_matches("题材").to_string())
                            .unwrap_or_default()
                    })
                    .unwrap_or_default()
            } else {
                String::new()
            }
        };
        let tags: Vec<String> = if sr.is_empty() { Vec::new() } else { vec![sr] };
        let is_original = if badges.contains("原创") { 1 } else { 0 };
        out.push(json!({
            "id": id,
            "title": attr_of(block, "data-track-title"),
            "cover": attr_of(block, "data-src"),
            "tags": tags,
            "score": score_from_text(&score_text),
            "episode_count": ep,
            "total_episodes": 0,
            "is_finished": finished,
            "is_original": is_original,
            "hot": count_from_text(&views),
            "like_count": 0,
            "collect_count": 0,
            "comment_count": 0,
        }));
    }
    out
}

/// 图床 origin（home/latest、home/recommends 的 cover 只有半截路径）
fn image_origin(items: &[Value]) -> Option<String> {
    for v in items {
        let cover = v.get("cover").and_then(|c| c.as_str()).unwrap_or("");
        if cover.starts_with("http") {
            if let Ok(u) = url::Url::parse(cover) {
                return Some(u.origin().ascii_serialization());
            }
        }
    }
    None
}

fn fix_covers(items: &mut [Value], origin: &str) {
    for v in items.iter_mut() {
        let cover = v.get("cover").and_then(|c| c.as_str()).unwrap_or("").to_string();
        if !cover.is_empty() && !cover.starts_with("http") {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("cover".into(), json!(format!("{origin}{cover}")));
            }
        }
    }
}

/// 从完整 URL 取出 path（含查询串），换线路重抓时复用。
fn url_path(url: &str) -> Option<String> {
    let i = url.find("://")? + 3;
    let rest = &url[i..];
    let p = rest.find('/')?;
    Some(rest[p..].to_string())
}

async fn fetch_once_t(url: &str, timeout: Duration) -> Result<String, String> {
    let resp = crate::net::get(url, timeout, Some("text/html"), None).await?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().await.map_err(|e| crate::net::err_text(&e))
}

async fn fetch_once(url: &str) -> Result<String, String> {
    fetch_once_t(url, Duration::from_secs(20)).await
}

/// 页面线路缓存：base →（写入时间, 真能出 SSR 页面的 host）。
///
/// 这是「Web 顺序对、手机不对」的根因：默认线路 `hgai10.com` 是**最新地址入口
/// 导航页**，首页 200 但 `/original/`、`/ranks/{kind}/`、`/{cate}/` 全是 404。
/// API 走 `POST /api/edge/request` 信封所以还能用，页面却一条都抓不到 ——
/// 于是原创按接口原序、榜单退回接口 20 条，看起来就是「排序没生效」。
/// 因此页面源不能在 base 上吊死，必须自己在镜像里探一条真能出页面的。
static PAGE_HOST: Lazy<Mutex<HashMap<String, (Instant, String)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
const PAGE_HOST_TTL: Duration = Duration::from_secs(10 * 60);

fn page_host_cached(origin: &str) -> Option<String> {
    let guard = PAGE_HOST.lock().ok()?;
    let (at, host) = guard.get(origin)?;
    (at.elapsed() < PAGE_HOST_TTL).then(|| host.clone())
}

fn remember_page_host(origin: &str, host: &str) {
    if let Ok(mut guard) = PAGE_HOST.lock() {
        guard.insert(origin.to_string(), (Instant::now(), host.to_string()));
    }
}

/// 把站内 URL 的 origin 换成候选线路，保留 path + query。
fn with_origin(url: &str, host: &str) -> String {
    match url_path(url) {
        Some(path) => format!("{host}{path}"),
        None => url.to_string(),
    }
}

/// 页面候选线路：镜像清单里的业务线路（base 本身由调用处先试）。
async fn page_hosts() -> Vec<String> {
    let Ok(v) = crate::lines::mirrors().await else {
        return Vec::new();
    };
    let cur = crate::net::base();
    let mut out: Vec<String> = Vec::new();
    if let Some(items) = v.get("items").and_then(|i| i.as_array()) {
        for it in items {
            let url = it.get("url").and_then(|u| u.as_str()).unwrap_or("");
            if url.is_empty() || url.trim_end_matches('/') == cur.trim_end_matches('/') {
                continue;
            }
            let host = url.trim_end_matches('/').to_string();
            if !out.contains(&host) {
                out.push(host);
            }
            if out.len() >= 6 {
                break;
            }
        }
    }
    out
}

/// 抓 HTML 页面。`expect` 是这个页面**必须包含**的结构标记：
/// 光判 200 不够 —— 导航页/错误页也 200，解析出来是空的，最后悄悄退回接口序，
/// 就成了「Web 对、手机不对」。顺序：缓存线路 → 当前线路（2 次）→ 镜像并发探测。
async fn fetch_html(url: &str, expect: &str) -> Result<String, String> {
    let origin = base();
    let mut last = String::from("页面抓取失败");

    // 1) 上次探到的页面线路
    if let Some(host) = page_host_cached(&origin) {
        let target = with_origin(url, &host);
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            match fetch_once(&target).await {
                Ok(html) if html.contains(expect) => return Ok(html),
                Ok(_) => {
                    last = "页面结构不符".to_string();
                    break;
                }
                Err(e) => last = e,
            }
        }
    }

    // 2) 当前线路：与 Web 端一致两次尝试（第二次前等 300ms）
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        match fetch_once(url).await {
            Ok(html) if html.contains(expect) => {
                remember_page_host(&origin, &origin);
                return Ok(html);
            }
            Ok(_) => {
                last = "页面结构不符".to_string();
                break;
            }
            Err(e) => last = e,
        }
    }

    // 3) 镜像线路：各线路 SSR 内容一致（榜单/原创首屏实测相同），
    //    并发探前 6 条，谁先返回可用页面就用谁，并记住它
    let mut handles = Vec::new();
    for host in page_hosts().await {
        let target = with_origin(url, &host);
        handles.push((
            host,
            tokio::spawn(async move {
                fetch_once_t(&target, Duration::from_secs(8)).await
            }),
        ));
    }
    for (host, handle) in handles {
        if let Ok(Ok(html)) = handle.await {
            if html.contains(expect) {
                remember_page_host(&origin, &host);
                return Ok(html);
            }
        }
    }
    Err(last)
}

async fn fetch_home_html(origin: &str) -> Result<String, String> {
    fetch_html(&format!("{origin}/"), "hg-card-grid").await
}

/// 首页卡片序列 + 推荐池；页面拿不到时返回 None（调用方退回推荐流）。
async fn official_home(state: &Api) -> Option<(Vec<Value>, Vec<Value>)> {
    let origin = base();
    if let Ok(guard) = HOME_CACHE.lock() {
        if let Some((at, items, rec)) = guard.get(&origin) {
            if at.elapsed() < HOME_TTL {
                return Some((items.clone(), rec.clone()));
            }
        }
    }

    let (page_res, videos_res, latest_res) = tokio::join!(
        fetch_home_html(&origin),
        state.get("/api/videos?page=1&size=100"),
        state.get("/api/home/latest?page=1&size=100"),
    );
    let html = page_res.ok()?;
    let videos: Vec<Value> = videos_res
        .ok()
        .and_then(|v| v.get("items").and_then(|i| i.as_array()).cloned())
        .unwrap_or_default();
    let latest: Vec<Value> = latest_res
        .ok()
        .and_then(|v| v.get("items").and_then(|i| i.as_array()).cloned())
        .unwrap_or_default();
    let cards = parse_home_cards(&html);
    if cards.is_empty() {
        return None;
    }

    let mut pooled: Vec<Value> = videos.clone();
    pooled.extend(latest.iter().cloned());
    let img_origin = image_origin(&pooled).or_else(|| image_origin(&cards));
    let by_id: HashMap<i64, Value> = pooled
        .iter()
        .filter_map(|v| v.get("id").and_then(|i| i.as_i64()).map(|id| (id, v.clone())))
        .collect();

    let mut items: Vec<Value> = Vec::with_capacity(cards.len());
    for card in cards {
        let id = card.get("id").and_then(|i| i.as_i64()).unwrap_or(0);
        match by_id.get(&id) {
            Some(extra) => {
                // 顺序按页面，字段以接口为准；封面用页面上的完整地址（带 auth_key）
                let page_cover = card.get("cover").and_then(|c| c.as_str()).unwrap_or("");
                let mut merged = extra.clone();
                if page_cover.starts_with("http") {
                    if let Some(obj) = merged.as_object_mut() {
                        obj.insert("cover".into(), json!(page_cover));
                    }
                }
                items.push(merged);
            }
            None => items.push(card),
        }
    }

    let mut rec = videos;
    if let Some(o) = img_origin {
        fix_covers(&mut items, &o);
        fix_covers(&mut rec, &o);
    }
    if let Ok(mut guard) = HOME_CACHE.lock() {
        guard.insert(origin, (Instant::now(), items.clone(), rec.clone()));
    }
    Some((items, rec))
}

#[tauri::command]
pub async fn api_feed(state: State<'_, Api>, page: u32, size: u32) -> Result<Value, String> {
    let page = page.max(1);
    let size = size.clamp(1, 50);

    if let Some((items, rec)) = official_home(&state).await {
        if !items.is_empty() {
            let home_pages = ((items.len() as u32 + size - 1) / size).max(1);
            if page <= home_pages {
                let start = ((page - 1) * size) as usize;
                let slice: Vec<Value> = items.iter().skip(start).take(size as usize).cloned().collect();
                return Ok(json!({
                    "items": slice,
                    "pagination": { "page": page, "size": size, "total": items.len(), "pages": home_pages }
                }));
            }
            // 官网首页就这几十条：翻完接着走推荐流，跳过首页里已经出现过的那批
            let seen: HashSet<i64> = items
                .iter()
                .filter_map(|v| v.get("id").and_then(|i| i.as_i64()))
                .collect();
            let rest: Vec<Value> = rec
                .iter()
                .filter(|v| !seen.contains(&v.get("id").and_then(|i| i.as_i64()).unwrap_or(0)))
                .cloned()
                .collect();
            let start = ((page - home_pages - 1) * size) as usize;
            let slice: Vec<Value> = rest.iter().skip(start).take(size as usize).cloned().collect();
            let rest_pages = ((rest.len() as f64) / (size as f64)).ceil().max(1.0) as u32;
            return Ok(json!({
                "items": slice,
                "pagination": {
                    "page": page,
                    "size": size,
                    "total": items.len() + rest.len(),
                    "pages": home_pages + rest_pages
                }
            }));
        }
    }

    // 兜底：原推荐流；接口异常或返回空列表时退回 /api/videos 默认排序。
    let path = format!("/api/feed/recommend?page={page}&size={size}");
    if let Ok(v) = state.get(&path).await {
        let has_items = v
            .get("items")
            .and_then(|i| i.as_array())
            .map_or(false, |a| !a.is_empty());
        if has_items {
            return Ok(v);
        }
    }
    state
        .get(&format!("/api/videos?page={page}&size={size}"))
        .await
}

/// 按 id 去重吸收：首次出现决定位置，重复的用新值覆盖（与 Web 端 `fetchAllPages` 的 Map 语义一致）。
fn absorb_items(list: &[Value], ids: &mut Vec<i64>, by_id: &mut HashMap<i64, Value>) {
    for v in list {
        let id = v.get("id").and_then(|i| i.as_i64()).unwrap_or(0);
        if id == 0 {
            continue;
        }
        if !by_id.contains_key(&id) {
            ids.push(id);
        }
        by_id.insert(id, v.clone());
    }
}

/// 拉全量列表（原创池 317 条，网关固定单页 100 条 = 4 页；上限 20 页）。
/// 第 1 页确定 total/per/pages，其余按 5 页一批并发，按页号顺序合并 —— 与 Web 端 `fetchAllPages` 一致。
async fn fetch_all_pages(state: &Api, path: &str) -> Result<Vec<Value>, String> {
    let joiner = if path.contains('?') { "&" } else { "?" };
    let first = state
        .get(&format!("{path}{joiner}page=1&size=200"))
        .await?;
    // 官网每天上新，分页会整体偏移 → 相邻页必然出现重复条目。
    // 不去重会导致池里同一部剧出现两次、total 虚高、后续翻页错位，
    // 表现就是「原创列表顺序和 Web 端对不上」。Web 端用 Map 按 id 去重。
    let mut ids: Vec<i64> = Vec::new();
    let mut by_id: HashMap<i64, Value> = HashMap::new();
    absorb_items(
        first
            .get("items")
            .and_then(|i| i.as_array())
            .map(|a| a.as_slice())
            .unwrap_or(&[]),
        &mut ids,
        &mut by_id,
    );

    let total = first
        .get("pagination")
        .and_then(|p| p.get("total"))
        .and_then(|t| t.as_u64())
        .unwrap_or(0);
    // 加密网关固定单页 100 条（传 200 也只回 100），页数必须按它回传的 size 算
    let per = first
        .get("pagination")
        .and_then(|p| p.get("size"))
        .and_then(|t| t.as_u64())
        .unwrap_or(200)
        .max(1);
    let total = if total == 0 { ids.len() as u64 } else { total };
    // 与 Web 端 `fetchAllPages` 同款：ceil(total / per)，上限 20 页
    let pages = ((total + per - 1) / per).max(1).min(20);

    // 按 5 页一批并发（Web 端 BATCH=5）。串行 20 页在手机上要十几秒，
    // 中途失败还会攒出残缺池子；handles 按页号入队、按页号 await，
    // 合并顺序仍是页序，去重语义与 Web 端一致。
    let origin = crate::net::base();
    let token = state.session.token(&origin);
    let mut next = 2u64;
    while next <= pages {
        let end = (next + 4).min(pages);
        let mut handles = Vec::new();
        for p in next..=end {
            let origin = origin.clone();
            let token = token.clone();
            let page_path = format!("{path}{joiner}page={p}&size=200");
            handles.push(tokio::spawn(async move {
                edge(&origin, "GET", &page_path, None, token.as_deref()).await
            }));
        }
        for handle in handles {
            if let Ok(Ok(v)) = handle.await {
                let list = v
                    .get("items")
                    .and_then(|i| i.as_array())
                    .map(|a| a.as_slice())
                    .unwrap_or(&[]);
                absorb_items(list, &mut ids, &mut by_id);
            }
        }
        next = end + 1;
    }
    Ok(ids.into_iter().filter_map(|id| by_id.remove(&id)).collect())
}

/* ───────────────── 官网原创页的展示顺序 ───────────────── */

/// 官网 `/original/` 首屏是**运营编排**（人工置顶 39 条），接口不返回这个顺序：
/// `sort=hot/score/views/order` 等参数一律被服务端忽略，排序规则也对不上
/// hot / score / created_at 任何一项。唯一可靠来源是页面本身，所以直接读 SSR 里
/// 列表容器内的 `data-track-item-id`（正好每页 39 条，容器外的推荐块不会被算进来）。
const ORIG_ORDER_TTL: Duration = Duration::from_secs(10 * 60);
/// 顺序只补到前 4 页（约 156 条 ≈ 8 屏），更靠后的翻页用接口默认序。
const ORIG_ORDER_FILL_PAGES: usize = 4;

static ORIG_ORDER: Lazy<Mutex<HashMap<String, (Instant, Vec<i64>)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// 解析官网页：返回列表容器（`hg-card-grid` 到分页器）内的 id 顺序与总条数。
fn parse_order_page(html: &str) -> (Vec<i64>, usize) {
    let start = match html.find("class=\"hg-card-grid") {
        Some(s) => s,
        None => return (Vec::new(), 0),
    };
    let end = html[start..]
        .find("hg-channel-pager")
        .map(|i| start + i)
        .unwrap_or(html.len());
    let seg = &html[start..end];

    const MARK: &str = "data-track-item-id=\"";
    let mut ids: Vec<i64> = Vec::new();
    let mut cursor = 0usize;
    while let Some(i) = seg[cursor..].find(MARK) {
        let from = cursor + i + MARK.len();
        let close = match seg[from..].find('"') {
            Some(c) => from + c,
            None => break,
        };
        if let Ok(id) = seg[from..close].parse::<i64>() {
            ids.push(id);
        }
        cursor = close;
    }

    let total = html
        .find("data-panel-total=\"")
        .and_then(|i| {
            let from = i + "data-panel-total=\"".len();
            let close = from + html[from..].find('"')?;
            html[from..close].parse::<usize>().ok()
        })
        .unwrap_or(0);
    (ids, total)
}

async fn fetch_order_page(url: &str) -> Result<(Vec<i64>, usize), String> {
    // 首页也有 data-track-item-id，不能拿它当判据；`data-panel-total` 只有原创/频道列表页才有
    let html = fetch_html(url, "data-panel-total=\"").await?;
    Ok(parse_order_page(&html))
}

/// 官网 `/original/`、`/original/duanju/`、`/original/manju/` 的展示顺序；失败返回空（退回默认序）。
/// 首屏只等第 1 页，其余页起后台任务串行补进缓存，避免一次 9 页把首屏拖到 7s 以上。
async fn official_original_order(sub: &str) -> Vec<i64> {
    let origin = crate::net::base();
    let key = format!("{origin}|{sub}");
    if let Ok(guard) = ORIG_ORDER.lock() {
        if let Some((at, ids)) = guard.get(&key) {
            if at.elapsed() < ORIG_ORDER_TTL {
                return ids.clone();
            }
        }
    }

    let seg = match sub {
        "duanju" => "duanju/",
        "manju" => "manju/",
        _ => "",
    };
    let root = format!("{origin}/original/{seg}");
    let (first, total) = match fetch_order_page(&root).await {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    let snapshot = first.clone();
    if let Ok(mut guard) = ORIG_ORDER.lock() {
        guard.insert(key.clone(), (Instant::now(), first.clone()));
    }

    let per = if first.is_empty() { 39 } else { first.len() };
    let pages = ((total.max(per) + per - 1) / per).clamp(1, ORIG_ORDER_FILL_PAGES);
    if pages > 1 {
        let root_bg = root.clone();
        tokio::spawn(async move {
            let mut seen: HashSet<i64> = first.iter().copied().collect();
            let mut ids = first;
            for n in 2..=pages {
                let url = format!("{root_bg}{n}/");
                if let Ok((more, _)) = fetch_order_page(&url).await {
                    for id in more {
                        if seen.insert(id) {
                            ids.push(id);
                        }
                    }
                }
            }
            if let Ok(mut guard) = ORIG_ORDER.lock() {
                guard.insert(key, (Instant::now(), ids));
            }
        });
    }
    snapshot
}

/// 按官网顺序重排：命中的按官网位置前置，官网有但接口没给的（已下线）自然跳过，其余保持接口原序。
fn apply_official_order(list: Vec<Value>, ids: &[i64]) -> Vec<Value> {
    if ids.is_empty() {
        return list;
    }
    // 同一 id 在页面里出现多次时取**首次**位置（Web 端 `if (!pos.has(id))` 同款），
    // 用 collect 的话后者覆盖前者，排序会和 Web 端错开
    let mut pos: HashMap<i64, usize> = HashMap::new();
    for (i, id) in ids.iter().enumerate() {
        pos.entry(*id).or_insert(i);
    }
    let mut head: Vec<(usize, Value)> = Vec::new();
    let mut tail: Vec<Value> = Vec::new();
    for v in list {
        let id = v.get("id").and_then(|i| i.as_i64()).unwrap_or(0);
        match pos.get(&id) {
            Some(i) => head.push((*i, v)),
            None => tail.push(v),
        }
    }
    head.sort_by_key(|(i, _)| *i);
    head.into_iter().map(|(_, v)| v).chain(tail).collect()
}

/* ───────────────── 官网频道页（新剧 / 短剧 / 漫剧）的展示顺序 ───────────────── */

/// 官网这三档的 SSR 顺序与接口 `sort=new` / 默认 / `sort=random` 都对不上（首屏是运营编排），
/// 只有页面本身是准确来源 —— 与 Web 端 `officialChannelOrder` 同一套规则。
const CH_ORDER_TTL: Duration = Duration::from_secs(10 * 60);
/// 最多补到第 80 页（官网 hot 51 / latest 46 / 新剧 68 页，够用且防结构变化时无限翻）
const CH_ORDER_MAX_PAGES: usize = 80;
const CH_POOL_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Clone)]
struct ChOrderEntry {
    at: Instant,
    ids: Vec<i64>,
    loaded: usize,
    pages: usize,
}

static CH_ORDER: Lazy<Mutex<HashMap<String, ChOrderEntry>>> = Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
struct ChPoolEntry {
    at: Instant,
    items: Vec<Value>,
    total: usize,
    pages: usize,
    loaded: usize,
}

static CH_POOL: Lazy<Mutex<HashMap<String, ChPoolEntry>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// 前端子分类 → 官网面板名：最近更新 = latest、当前热播 = hot、精选推荐 = random
fn sub_panel(sub: &str) -> &'static str {
    match sub {
        "new" => "latest",
        "random" => "random",
        _ => "hot",
    }
}

fn channel_page_url(cate: &str, sub: &str, n: usize) -> String {
    if cate == "new" {
        return if n == 1 {
            "/newest".to_string()
        } else {
            format!("/newest/{n}/")
        };
    }
    match sub_panel(sub) {
        "random" => {
            if n == 1 {
                format!("/{cate}/random/")
            } else {
                format!("/{cate}/random/{n}/")
            }
        }
        "hot" => {
            if n == 1 {
                format!("/{cate}/")
            } else {
                format!("/{cate}/hot/{n}/")
            }
        }
        _ => {
            if n == 1 {
                format!("/{cate}/")
            } else {
                format!("/{cate}/{n}/")
            }
        }
    }
}

fn collect_track_ids(seg: &str) -> Vec<i64> {
    const MARK: &str = "data-track-item-id=\"";
    let mut ids: Vec<i64> = Vec::new();
    let mut cursor = 0usize;
    while let Some(i) = seg[cursor..].find(MARK) {
        let from = cursor + i + MARK.len();
        let close = match seg[from..].find('"') {
            Some(c) => from + c,
            None => break,
        };
        if let Ok(id) = seg[from..close].parse::<i64>() {
            ids.push(id);
        }
        cursor = close;
    }
    ids
}

/// 解析指定面板：从该 grid 到下一个 grid 或分页器为止（容器外的推荐块不会被算进来）
fn parse_panel(html: &str, panel: &str) -> (Vec<i64>, usize) {
    let marker = format!("data-channel-panel=\"{panel}\" data-panel-total=\"");
    let start = match html.find(&marker) {
        Some(s) => s,
        None => return (Vec::new(), 0),
    };
    let tfrom = start + marker.len();
    let total = html[tfrom..]
        .find('"')
        .and_then(|c| html[tfrom..tfrom + c].parse::<usize>().ok())
        .unwrap_or(0);
    let next_grid = html[start + 10..]
        .find("<div class=\"hg-card-grid")
        .map(|i| start + 10 + i);
    let pager = html[start..].find("hg-channel-pager").map(|i| start + i);
    let end = match (next_grid, pager) {
        (Some(a), Some(b)) => a.min(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => html.len(),
    };
    (collect_track_ids(&html[start..end]), total)
}

/// 官网 `/newest`（新剧）是单档整页列表，没有 `data-channel-panel`，页数看分页器
fn parse_single_grid(html: &str) -> (Vec<i64>, usize) {
    let start = match html.find("<div class=\"hg-card-grid") {
        Some(s) => s,
        None => return (Vec::new(), 1),
    };
    let pager = html[start..]
        .find("hg-channel-pager")
        .map(|i| start + i)
        .unwrap_or(html.len());
    let ids = collect_track_ids(&html[start..pager]);
    let pages = html
        .find("data-hg-pager-jump")
        .and_then(|i| {
            let seg = &html[i..];
            let p = seg.find("data-pages=\"")?;
            let from = p + "data-pages=\"".len();
            let close = from + seg[from..].find('"')?;
            seg[from..close].parse::<usize>().ok()
        })
        .unwrap_or(1);
    (ids, pages)
}

async fn fetch_channel_order_page(cate: &str, sub: &str, n: usize) -> Result<(Vec<i64>, usize), String> {
    let url = format!("{}{}", crate::net::base(), channel_page_url(cate, sub, n));
    // 新剧是单档整页列表（没有 data-channel-panel），用分页跳转标记区分首页
    let expect = if cate == "new" {
        "data-hg-pager-jump"
    } else {
        "data-channel-panel="
    };
    let html = fetch_html(&url, expect).await?;
    if cate == "new" {
        let (ids, pages) = parse_single_grid(&html);
        return Ok((ids, pages.clamp(1, CH_ORDER_MAX_PAGES)));
    }
    let (ids, total) = parse_panel(&html, sub_panel(sub));
    let per = if ids.is_empty() { 39 } else { ids.len() };
    let pages = ((total.max(per) + per - 1) / per).clamp(1, CH_ORDER_MAX_PAGES);
    Ok((ids, pages))
}

/// 官网短剧 / 漫剧 / 新剧的展示顺序，**按需向后补页**（一次最多补 3 页）。
async fn official_channel_order(cate: &str, sub: &str, need: usize) -> Vec<i64> {
    let panel_key = if cate == "new" {
        "newest".to_string()
    } else {
        sub_panel(sub).to_string()
    };
    let key = format!("{}|{cate}|{panel_key}", crate::net::base());

    let cached = CH_ORDER.lock().ok().and_then(|g| g.get(&key).cloned());
    let mut entry = match cached {
        Some(e) if e.at.elapsed() < CH_ORDER_TTL => e,
        _ => {
            let (ids, pages) = match fetch_channel_order_page(cate, sub, 1).await {
                Ok(v) => v,
                Err(_) => return Vec::new(),
            };
            ChOrderEntry {
                at: Instant::now(),
                ids,
                loaded: 1,
                pages: pages.max(1),
            }
        }
    };

    while entry.loaded < entry.pages && entry.ids.len() < need {
        let from = entry.loaded + 1;
        let batch = (entry.pages - entry.loaded).min(3);
        let f2 = async {
            if batch > 1 {
                fetch_channel_order_page(cate, sub, from + 1).await
            } else {
                Err(String::new())
            }
        };
        let f3 = async {
            if batch > 2 {
                fetch_channel_order_page(cate, sub, from + 2).await
            } else {
                Err(String::new())
            }
        };
        let (r1, r2, r3) = tokio::join!(fetch_channel_order_page(cate, sub, from), f2, f3);
        let mut seen: HashSet<i64> = entry.ids.iter().copied().collect();
        let mut ok = 0usize;
        for r in [r1, r2, r3] {
            match r {
                Ok((ids, _)) if !ids.is_empty() => {
                    for id in ids {
                        if seen.insert(id) {
                            entry.ids.push(id);
                        }
                    }
                    ok += 1;
                }
                // 并发返回不代表页序：中途某页失败就停在这个页号，下次再试
                _ => break,
            }
        }
        entry.loaded = (from + ok).saturating_sub(1);
        entry.at = Instant::now();
        if ok == 0 {
            break;
        }
    }
    if let Ok(mut g) = CH_ORDER.lock() {
        g.insert(key, entry.clone());
    }
    entry.ids
}

/// 频道 → 接口池路径（new 是全站 sort=new，不是分类路由）
fn channel_pool_path(cate: &str) -> String {
    match cate {
        "new" => "/api/videos?sort=new".to_string(),
        other => format!("/api/videos/category/{other}"),
    }
}

/// 短剧 / 漫剧 / 新剧的接口池（顺序无用，只用来补详情字段）。
/// 网关固定单页 100 条，首屏只等前 2 页，之后按需继续补。
async fn channel_pool_data(state: &Api, cate: &str) -> Result<ChPoolEntry, String> {
    let key = format!("{}|{cate}", crate::net::base());
    if let Some(e) = CH_POOL.lock().ok().and_then(|g| g.get(&key).cloned()) {
        if e.at.elapsed() < CH_POOL_TTL {
            return Ok(e);
        }
    }
    let path = channel_pool_path(cate);
    let joiner = if path.contains('?') { "&" } else { "?" };
    // 先把 URL 落到具名变量：join! 里对 &format!(..) 临时值的借用活不过语句
    let url1 = format!("{path}{joiner}page=1&size=100");
    let url2 = format!("{path}{joiner}page=2&size=100");
    let (first, second) = tokio::join!(state.get(&url1), state.get(&url2));
    let first = first?;

    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for it in first
        .get("items")
        .and_then(|i| i.as_array())
        .cloned()
        .unwrap_or_default()
    {
        if let Some(id) = it.get("id").and_then(|i| i.as_i64()) {
            if seen.insert(id) {
                items.push(it);
            }
        }
    }
    let mut loaded = 1usize;
    if let Ok(second) = second {
        let list = second
            .get("items")
            .and_then(|i| i.as_array())
            .cloned()
            .unwrap_or_default();
        if !list.is_empty() {
            loaded = 2;
        }
        for it in list {
            if let Some(id) = it.get("id").and_then(|i| i.as_i64()) {
                if seen.insert(id) {
                    items.push(it);
                }
            }
        }
    }
    let total = first
        .get("pagination")
        .and_then(|p| p.get("total"))
        .and_then(|t| t.as_u64())
        .unwrap_or(items.len() as u64) as usize;
    let per = first
        .get("pagination")
        .and_then(|p| p.get("size"))
        .and_then(|t| t.as_u64())
        .unwrap_or(100) as usize;
    let pages = ((total.max(per) + per - 1) / per).clamp(1, 20);
    let entry = ChPoolEntry {
        at: Instant::now(),
        items,
        total,
        pages,
        loaded,
    };
    if let Ok(mut g) = CH_POOL.lock() {
        g.insert(key, entry.clone());
    }
    Ok(entry)
}

/// 池里补到「官网前 need 条都有详情」为止，避免一进频道就把 20 页全拉一遍。
async fn channel_pool_ensure(state: &Api, cate: &str, ids: &[i64]) -> Result<ChPoolEntry, String> {
    let mut entry = channel_pool_data(state, cate).await?;
    let key = format!("{}|{cate}", crate::net::base());
    let path = channel_pool_path(cate);
    let joiner = if path.contains('?') { "&" } else { "?" };
    let mut have: HashSet<i64> = entry
        .items
        .iter()
        .filter_map(|v| v.get("id").and_then(|i| i.as_i64()))
        .collect();
    while entry.loaded < entry.pages {
        if !ids.iter().any(|id| !have.contains(id)) {
            break;
        }
        let from = entry.loaded + 1;
        let batch = (entry.pages - entry.loaded).min(3);
        // 3 页并发（Web 端 Promise.all 同款）：串行补页在手机上翻一页要多等好几秒
        let origin = crate::net::base();
        let token = state.session.token(&origin);
        let mut handles = Vec::new();
        for i in 0..batch {
            let origin = origin.clone();
            let token = token.clone();
            let page_path = format!("{path}{joiner}page={}&size=100", from + i);
            handles.push(tokio::spawn(async move {
                edge(&origin, "GET", &page_path, None, token.as_deref()).await
            }));
        }
        let mut ok = 0usize;
        for handle in handles {
            // 按页号 await，合并顺序仍是页序；某页失败就停在这个页号，下次再试
            let list = match handle.await {
                Ok(Ok(v)) => v
                    .get("items")
                    .and_then(|x| x.as_array())
                    .cloned()
                    .unwrap_or_default(),
                _ => break,
            };
            for it in list {
                if let Some(id) = it.get("id").and_then(|x| x.as_i64()) {
                    if have.insert(id) {
                        entry.items.push(it);
                    }
                }
            }
            ok += 1;
        }
        entry.loaded = (from + ok).saturating_sub(1);
        entry.at = Instant::now();
        if ok == 0 {
            break;
        }
    }
    if let Ok(mut g) = CH_POOL.lock() {
        g.insert(key, entry.clone());
    }
    Ok(entry)
}

/// 短剧 / 漫剧 / 新剧列表：接口拿详情池，官网页面拿顺序（与 Web 端 `channelPage` 一致）。
async fn channel_page(
    state: &Api,
    cate: &str,
    sub: &str,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    let size = size.max(1);
    let page = page.max(1);
    let need = page as usize * size as usize;
    let order = official_channel_order(cate, sub, need).await;
    // 官网顺序抓不到（改版/断网）就让上层回退到接口排序，别用池的默认序硬凑
    if order.is_empty() {
        return Err("官网顺序不可用".to_string());
    }
    let head: Vec<i64> = order.iter().take(need).copied().collect();
    let pool = channel_pool_ensure(state, cate, &head).await?;
    let list = apply_official_order(pool.items.clone(), &order);
    // total 用接口总数：池还在按需补页时也不会让前端分页条忽大忽小
    let total = list.len().max(pool.total);
    let start = (page as usize - 1) * size as usize;
    let items: Vec<Value> = list.into_iter().skip(start).take(size as usize).collect();
    let pages = ((total as f64) / (size as f64)).ceil().max(1.0) as u64;
    Ok(json!({
        "items": items,
        "pagination": { "page": page, "size": size, "total": total, "pages": pages }
    }))
}

/// 原创总池缓存（is_original 全量 + ai-manju 集合）。Web 端有同名缓存 `ORIG_TTL = 5min`；
/// 不缓存时每次进原创页都要把 2×(最多 20) 页接口重拉一遍 —— 慢，而且池内容会随官网
/// 上新/分页偏移变化，同一页两次打开顺序就不一样。
const ORIG_TTL: Duration = Duration::from_secs(5 * 60);
static ORIG_POOL: Lazy<Mutex<HashMap<String, (Instant, Vec<Value>, HashSet<i64>)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

async fn original_pool_data(state: &Api) -> Result<(Vec<Value>, HashSet<i64>), String> {
    let key = crate::net::base();
    if let Ok(guard) = ORIG_POOL.lock() {
        if let Some((at, all, manju)) = guard.get(&key) {
            if at.elapsed() < ORIG_TTL {
                return Ok((all.clone(), manju.clone()));
            }
        }
    }
    let (all, manju) = tokio::join!(
        fetch_all_pages(state, "/api/videos?is_original=1"),
        fetch_all_pages(state, "/api/videos/category/ai-manju"),
    );
    let all = all?;
    let manju = manju?;
    let manju_ids: HashSet<i64> = manju
        .iter()
        .filter_map(|v| v.get("id").and_then(|i| i.as_i64()))
        .collect();
    // 空池不缓存（Web 端 `origPool.all.length` 判空同款），否则一次空结果会钉住 5 分钟
    if !all.is_empty() {
        if let Ok(mut guard) = ORIG_POOL.lock() {
            guard.insert(key, (Instant::now(), all.clone(), manju_ids.clone()));
        }
    }
    Ok((all, manju_ids))
}

/// 原创列表：先用 is_original + ai-manju 集合切出总池（与官网页面命中率 100%），
/// 再按官网 SSR 的展示顺序重排 —— 官网首屏是运营编排，只有页面本身能给出这个顺序。
async fn original_page(
    state: &Api,
    sub: &str,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    // 池与页面顺序并行拉：两者互不依赖，串行会白等一个网络往返
    let (pool, order) = tokio::join!(original_pool_data(state), official_original_order(sub));
    let (all, manju_ids) = pool?;
    let base_list: Vec<Value> = all
        .into_iter()
        .filter(|v| {
            let id = v.get("id").and_then(|i| i.as_i64()).unwrap_or(0);
            if sub == "manju" {
                manju_ids.contains(&id)
            } else if sub == "duanju" {
                !manju_ids.contains(&id)
            } else {
                true
            }
        })
        .collect();
    let list = apply_official_order(base_list, &order);
    let total = list.len();
    let size = size.max(1);
    let start = (page.saturating_sub(1) as usize) * size as usize;
    let items: Vec<Value> = list.into_iter().skip(start).take(size as usize).collect();
    let pages = ((total as f64) / (size as f64)).ceil().max(1.0) as u64;
    Ok(json!({
        "items": items,
        "pagination": { "page": page, "size": size, "total": total, "pages": pages }
    }))
}

/// 频道 → 上游列表路由（声明式）：官网新增频道不用改代码，自动落到默认的
/// `/api/videos/category/{cate}`；只有接口形态特殊的频道才需要加一行。
#[derive(Clone, Copy)]
struct CategoryRoute {
    path: &'static str,
    /// 原创频道的子分类（原创短剧 / 原创漫剧）没有独立接口，按 ai-manju 集合在本地切分
    split_original: bool,
    /// 子分类是否映射成排序参数（最近更新 = sort=new，精选推荐 = sort=random）
    sub_sort: bool,
    /// 顺序是否以官网页面的 SSR 为准（新剧 / 短剧 / 漫剧：接口排序与官网展示序对不上）
    channel_pool: bool,
}

fn category_route(cate: &str) -> Option<CategoryRoute> {
    let route = match cate {
        // 官网 /original/ 独立页：官方 is_original 过滤器
        "original" => CategoryRoute {
            path: "/api/videos?is_original=1",
            split_original: true,
            sub_sort: false,
            channel_pool: false,
        },
        // 官网 /newest 独立页：单档整页列表，顺序也来自页面本身
        "new" => CategoryRoute {
            path: "/api/videos?sort=new",
            split_original: false,
            sub_sort: false,
            channel_pool: true,
        },
        "ai-duanju" => CategoryRoute {
            path: "/api/videos/category/ai-duanju",
            split_original: false,
            sub_sort: true,
            channel_pool: true,
        },
        "ai-manju" => CategoryRoute {
            path: "/api/videos/category/ai-manju",
            split_original: false,
            sub_sort: true,
            channel_pool: true,
        },
        // 官网老版「长视频」频道：独立列表接口，结构同 items + pagination
        "long" => CategoryRoute {
            path: "/api/videos/long",
            split_original: false,
            sub_sort: false,
            channel_pool: false,
        },
        _ => return None,
    };
    Some(route)
}

#[tauri::command]
pub async fn api_category(
    state: State<'_, Api>,
    cate: String,
    page: u32,
    size: u32,
    sub: Option<String>,
) -> Result<Value, String> {
    let sub = sub.unwrap_or_default();
    let spec = match category_route(&cate) {
        Some(spec) => spec,
        // 官网新增的未知频道：默认按分类列表接口透传，零代码跟随
        None => {
            return state
                .get(&format!("/api/videos/category/{cate}?page={page}&size={size}"))
                .await
        }
    };
    // 原创三档（全部/短剧/漫剧）都按官网页面顺序排，统一走本地池
    if spec.split_original {
        let key = if sub.is_empty() { "all" } else { sub.as_str() };
        return original_page(&state, key, page, size).await;
    }
    // 短剧/漫剧三档 + 新剧：顺序只能从官网页面抓（与 Web 端一致）
    if spec.channel_pool {
        let key = if sub.is_empty() {
            if cate == "new" { "new" } else { "hot" }
        } else {
            sub.as_str()
        };
        if let Ok(v) = channel_page(&state, &cate, key, page, size).await {
            return Ok(v);
        }
        // 官网改版 / 网络失败：退回接口排序，至少保证有内容
    }
    let extra = if spec.sub_sort {
        match sub.as_str() {
            "new" => "&sort=new",
            "random" => "&sort=random",
            _ => "",
        }
    } else {
        ""
    };
    let joiner = if spec.path.contains('?') { '&' } else { '?' };
    state
        .get(&format!("{}{joiner}page={page}&size={size}{extra}", spec.path))
        .await
}

/// 频道（分类）列表：从官网页脚动态解析，失败回退内置兜底。
/// 让「官网删/加了栏目」时客户端自动跟随，不必等发版。
#[tauri::command]
pub async fn api_categories() -> Result<Value, String> {
    match crate::lines::public_categories().await {
        Ok(v) => Ok(v),
        Err(_) => Ok(crate::lines::fallback_categories()),
    }
}

/* ───────────────────────── 排行榜 ───────────────────────── */

const RANK_TTL: Duration = Duration::from_secs(5 * 60);
static RANK_CACHE: Lazy<Mutex<HashMap<String, (Instant, Value)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/**
 * 官网 `/ranks/{hot|recommend|potential}/` 的 SSR 榜单。
 *
 * 热播榜是两套数据：接口 `/api/ranks/hot` 只按「热力指数」给 20 条，
 * 页面按「实时热度」排且集合都不同 —— 要跟官网一致只能以页面为准。
 * 页面里每条自带标题/封面/标签/评分/指数，不需要再逐条查详情。
 */
fn parse_rank_page(html: &str) -> Vec<Value> {
    let start = match html.find("class=\"hg-rank-list\"") {
        Some(s) => s,
        None => return Vec::new(),
    };
    let seg = &html[start..];
    const MARK: &str = "<div class=\"hg-rank-item\"";
    let mut starts: Vec<usize> = Vec::new();
    let mut cursor = 0usize;
    while let Some(i) = seg[cursor..].find(MARK) {
        starts.push(cursor + i);
        cursor += i + MARK.len();
    }

    let mut out: Vec<Value> = Vec::new();
    for (n, &s) in starts.iter().enumerate() {
        let e = starts.get(n + 1).copied().unwrap_or(seg.len());
        let block = &seg[s..e];
        let id: i64 = attr_of(block, "data-track-id").parse().unwrap_or(0);
        if id == 0 {
            continue;
        }
        let ep_text = class_text(block, "hg-rank-item__ep");
        let (ep, finished) = ep_info(&ep_text);
        let tags_html = div_inner(block, "hg-rank-item__tags");
        let tags: Vec<String> = {
            let mut list = Vec::new();
            let mut rest = tags_html.as_str();
            while let Some(i) = rest.find("<a ") {
                rest = &rest[i..];
                let gt = match rest.find('>') {
                    Some(g) => g,
                    None => break,
                };
                let href = attr_of(&rest[..gt], "href");
                let body = &rest[gt + 1..];
                let close = match body.find("</a>") {
                    Some(c) => c,
                    None => break,
                };
                if href.starts_with("/tag/") {
                    let name = body[..close].trim();
                    if !name.is_empty() {
                        list.push(name.to_string());
                    }
                }
                rest = &body[close + 4..];
            }
            list
        };
        let score_text = strip_tags(&span_inner(block, "hg-rank-item__score"));
        out.push(json!({
            "rank": out.len() + 1,
            "video_id": id,
            "title": attr_of(block, "data-track-title"),
            "cover": attr_of(block, "data-src"),
            "cate_name": attr_of(block, "data-track-type-name"),
            "tags": tags,
            "score": score_from_text(&score_text),
            "metric_label": class_text(block, "hg-rank-item__heat-label"),
            "metric_value": count_from_text(&class_text(block, "hg-rank-item__heat-value")),
            "episode_count": ep,
            "is_finished": finished,
        }));
    }
    out
}

async fn fetch_rank_page(kind: &str) -> Result<Vec<Value>, String> {
    let url = format!("{}/ranks/{kind}/", base());
    let html = fetch_html(&url, "hg-rank-list").await?;
    Ok(parse_rank_page(&html))
}

#[tauri::command]
pub async fn api_rank(state: State<'_, Api>, kind: String) -> Result<Value, String> {
    let kind = match kind.as_str() {
        "recommend" | "potential" => kind,
        _ => "hot".to_string(),
    };
    let key = format!("{}|{kind}", base());
    if let Ok(guard) = RANK_CACHE.lock() {
        if let Some((at, data)) = guard.get(&key) {
            if at.elapsed() < RANK_TTL {
                return Ok(data.clone());
            }
        }
    }

    match fetch_rank_page(&kind).await {
        Ok(items) if !items.is_empty() => {
            let data = json!({ "type": kind, "items": items });
            if let Ok(mut guard) = RANK_CACHE.lock() {
                guard.insert(key, (Instant::now(), data.clone()));
            }
            Ok(data)
        }
        // 官网改版 / 网络失败：退回接口原始榜单，至少不是空的
        _ => state.get(&format!("/api/ranks/{kind}")).await,
    }
}

#[tauri::command]
pub async fn api_search(
    state: State<'_, Api>,
    q: String,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
    state
        .get(&format!("/api/search?q={encoded}&page={page}&size={size}"))
        .await
}

#[tauri::command]
pub async fn api_posts(state: State<'_, Api>, page: u32, size: u32) -> Result<Value, String> {
    state
        .get(&format!("/api/posts?page={page}&size={size}"))
        .await
}

#[tauri::command]
pub async fn api_post(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/posts/{id}")).await
}

/* ───────────────────────── 详情 / 播放 ───────────────────────── */

#[tauri::command]
pub async fn api_video(state: State<'_, Api>, id: i64) -> Result<Value, String> {
    state.get(&format!("/api/videos/{id}")).await
}

/// 新版播放接口返回 `streams.{main,hevc,preview}`，旧接口的 `video_url` 现在恒为空串。
/// 这里把新字段回填到 `video_url` / `video_url_hevc`，前端和自检继续按原字段取流。
fn normalize_play_info(info: &mut Value) {
    fn non_empty(v: Option<&Value>) -> Option<String> {
        v.and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }
    let main = non_empty(info.get("streams").and_then(|s| s.get("main")));
    let hevc = non_empty(info.get("streams").and_then(|s| s.get("hevc")));
    let Some(obj) = info.as_object_mut() else { return };
    for (field, stream) in [("video_url", main), ("video_url_hevc", hevc)] {
        if let Some(url) = stream {
            if non_empty(obj.get(field)).is_none() {
                obj.insert(field.into(), json!(url));
            }
        }
    }
}

fn has_play_url(info: &Value) -> bool {
    info.get("video_url")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.is_empty())
}

#[tauri::command]
pub async fn api_play(state: State<'_, Api>, id: i64, ep: u32) -> Result<Value, String> {
    // 优先走新接口；失败或没有可用地址时再退回旧接口，两者都不行就返回新接口的结果/错误。
    let primary = state
        .post(&format!("/api/videos/{id}/episodes/{ep}/playback"), Some(json!({})))
        .await
        .map(|mut info| {
            normalize_play_info(&mut info);
            info
        });
    if let Ok(info) = &primary {
        if has_play_url(info) {
            return primary;
        }
    }
    match state
        .get(&format!("/api/videos/{id}/play?ep={ep}&page_texts=0"))
        .await
    {
        Ok(mut legacy) => {
            normalize_play_info(&mut legacy);
            if has_play_url(&legacy) || primary.is_err() {
                Ok(legacy)
            } else {
                primary
            }
        }
        Err(_) => primary,
    }
}

/* ───────────────────────── 评论 / 互动 ───────────────────────── */

#[tauri::command]
pub async fn api_comments(
    state: State<'_, Api>,
    id: i64,
    ep: u32,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!(
            "/api/videos/{id}/comments?ep={ep}&page={page}&size={size}"
        ))
        .await
}

#[tauri::command]
pub async fn api_comment_send(
    state: State<'_, Api>,
    id: i64,
    ep: u32,
    text: String,
    reply_id: Option<i64>,
) -> Result<Value, String> {
    let mut body = json!({ "text": text });
    let path = match reply_id {
        Some(rid) if rid > 0 => {
            body["reply_id"] = json!(rid);
            format!("/api/videos/{id}/comments")
        }
        _ => format!("/api/videos/{id}/comments?ep={ep}"),
    };
    state.authed("POST", &path, Some(body)).await
}

#[tauri::command]
pub async fn api_like(state: State<'_, Api>, id: i64, ep: u32, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{id}/like?ep={ep}"), None)
        .await
}

#[tauri::command]
pub async fn api_collect(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/videos/{id}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_follow(state: State<'_, Api>, uid: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/users/{uid}/follow"), None)
        .await
}

/* ───────────────────────── 本地缓存 ───────────────────────── */

#[tauri::command]
pub async fn cache_clear() -> Result<(), String> {
    crate::media::clear_caches();
    Ok(())
}

/* ───────────────────────── 吃瓜帖子互动 ───────────────────────── */

#[tauri::command]
pub async fn api_post_like(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/like"), None)
        .await
}

#[tauri::command]
pub async fn api_post_collect(state: State<'_, Api>, id: i64, on: bool) -> Result<Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    state
        .authed(method, &format!("/api/posts/{id}/collect"), None)
        .await
}

#[tauri::command]
pub async fn api_post_comments(
    state: State<'_, Api>,
    id: i64,
    page: u32,
    size: u32,
) -> Result<Value, String> {
    state
        .get(&format!("/api/posts/{id}/comments?page={page}&size={size}"))
        .await
}
#[cfg(test)]
mod tests {
    use super::{has_play_url, is_newer, normalize_play_info};
    use serde_json::{json, Value};

    #[test]
    fn new_playback_streams_fill_legacy_url_fields() {
        let mut info = json!({
            "video_url": "",
            "streams": {"main": "https://x/main.m3u8", "hevc": "https://x/hevc.m3u8", "preview": "https://x/p.m3u8"}
        });
        normalize_play_info(&mut info);
        assert_eq!(info["video_url"], "https://x/main.m3u8");
        assert_eq!(info["video_url_hevc"], "https://x/hevc.m3u8");
        assert!(has_play_url(&info));
    }

    #[test]
    fn existing_video_url_is_kept_and_empty_streams_stay_empty() {
        let mut keep = json!({"video_url": "https://old/a.m3u8", "streams": {"main": "https://x/main.m3u8"}});
        normalize_play_info(&mut keep);
        assert_eq!(keep["video_url"], "https://old/a.m3u8");

        let mut empty = json!({"video_url": "", "streams": {"main": ""}});
        normalize_play_info(&mut empty);
        assert!(!has_play_url(&empty));
        assert!(!has_play_url(&json!({"id": 1})));
    }

    #[test]
    fn frontend_cannot_bypass_url_policy_with_opener_commands() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for permission in capability["permissions"].as_array().unwrap() {
            let name = permission
                .as_str()
                .or_else(|| permission["identifier"].as_str())
                .unwrap();
            assert!(
                !name.starts_with("opener:"),
                "frontend opener command exposed: {name}"
            );
        }
    }

    #[test]
    fn external_links_are_urls_not_shell_commands() {
        for raw in [
            "https://example.com/|calc.exe",
            "https://example.com/?a=1&b=2",
            "https://example.com/%25PATH%25",
            "https://example.com/%VAR%",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_ok());
        }
        for raw in [
            "file:///etc/passwd",
            "mailto:user@example.com",
            "tel:123",
            "data:text/html,test",
            "javascript:alert(1)",
            "https://example.com/\0cmd",
            "https://user:password@example.com/",
        ] {
            assert!(crate::network_policy::parse_target(raw).is_err());
        }
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("v1.0.2", "1.0.1"));
        assert!(is_newer("v1.1", "1.0.9"));
        assert!(is_newer("1.0.10", "1.0.9"));
        assert!(!is_newer("v1.0.1", "1.0.1"));
        assert!(!is_newer("v0.9.9", "1.0.1"));
        assert!(!is_newer("", "1.0.1"));
    }
}

/// 官网顺序链路的一次性诊断（`cargo test --lib probe_pages -- --nocapture`）。
///
/// 「Web 对、移动端不对」只能靠**移动端真实请求**判断，不能靠读代码猜：
/// 这里把页面抓取结果、解析出的 id、官网顺序长度全部打出来，
/// 在 CI（或真机 adb logcat）里一眼看出是哪一环断了。
#[cfg(test)]
mod page_probe {
    use super::*;

    fn head(ids: &[i64], n: usize) -> String {
        ids.iter()
            .take(n)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",")
    }

    #[tokio::test]
    async fn probe_pages() {
        let _ = crate::net::set_base("https://v8up.dfyywnzli.cc");
        println!("PROBE base = {}", base());
        println!("PROBE strict = {}", crate::network_policy::strict_security());
        println!("PROBE page_hosts = {:?}", page_hosts().await);

        for (path, expect) in [
            ("/original/", "data-panel-total=\""),
            ("/original/duanju/", "data-panel-total=\""),
            ("/ranks/hot/", "hg-rank-list"),
            ("/newest", "data-hg-pager-jump"),
            ("/ai-duanju/", "data-channel-panel="),
        ] {
            let url = format!("{}{}", base(), path);
            match fetch_html(&url, expect).await {
                Ok(html) => {
                    let (ids, total) = parse_order_page(&html);
                    println!(
                        "PROBE PAGE OK  {path} bytes={} has_expect={} parse_ids={} total={} first10={}",
                        html.len(),
                        html.contains(expect),
                        ids.len(),
                        total,
                        head(&ids, 10)
                    );
                }
                Err(e) => println!("PROBE PAGE ERR {path} -> {e}"),
            }
        }

        let order = official_original_order("").await;
        println!("PROBE ORDER orig len={} first10={}", order.len(), head(&order, 10));

        match fetch_rank_page("hot").await {
            Ok(items) => {
                let ids: Vec<i64> = items
                    .iter()
                    .filter_map(|v| v.get("video_id").and_then(|x| x.as_i64()))
                    .collect();
                println!("PROBE RANK items={} first10={}", items.len(), head(&ids, 10));
            }
            Err(e) => println!("PROBE RANK ERR {e}"),
        }
    }
}
