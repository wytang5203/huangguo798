//! 线路（数据源）：固定线路 + 地址发布页上的镜像线路。
//!
//! 上游只是域名在变，请求链路与数据模型完全一致，所以「切线路」等价于换 `net::base()`。
//! 镜像地址来自 <https://huang-guo.pages.dev/>：那个页面本身是空壳，真正的清单在
//! `publish.js` 里（`var urls` 域名数组 + `var subdomains` 子域数组，页面自己随机拼）。
//!
//! 2026-11-17：旧发布页 `huangguoai.pages.dev` 已下线，官方迁到 `huang-guo.pages.dev`；
//! 镜像根域名也轮换为 `fvlelaqt.cc` / `bmikbxhi.cc`（从新 publish.js 自动读取，无需改代码）。
//! 默认主站已改为 `hgai10.com`（国内免代理直连）；`huangguoai.com` 仅作旧 token 兼容，
//! `huangguoai.ai` 已降级为静态导航页。

use serde_json::{json, Value};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// 固定线路：写死在客户端里，不依赖任何外部页面。
/// 四个端（Web / Windows / macOS / Android+iOS）统一：默认 hgai10.com（国内直连），
/// 备用 huangguoai.com（旧官方主站，大陆通常需代理）。
pub const FIXED: [(&str, &str); 2] = [
    ("默认线路（国内直连）", "https://hgai10.com"),
    ("备用线路（需代理）", "https://huangguoai.com"),
];

const PUBLISH_PAGE: &str = "https://huang-guo.pages.dev/";
/// 「最新地址入口」导航页（用 `data-route-share-host` / `data-route-prefix-tail` 结构）。
/// 按顺序尝试，取第一个能解析出镜像源：
/// - `hgai10.com`：官方"官方最新地址入口"页，**国内免代理直连可用**（首选）。
/// - `huangguoai.ai`：同类导航页，国内通常需要代理，作兜底。
const NAV_PAGES: [&str; 2] = ["https://hgai10.com/", "https://huangguoai.ai/"];
const SEED_MIRROR_DOMAINS: [&str; 2] = ["qxeylvrkf.cc", "hvgbwwrxd.cc"];
const DEFAULT_SUBDOMAINS: [&str; 19] = [
    "thu", "pku", "fdu", "sjtu", "zju", "nju", "xmu", "sysu", "whu", "jlu", "scu", "ruc", "bnu",
    "nku", "tju", "sdu", "hust", "xjtu", "hit",
];
/// 镜像列表上限（子域 × 域名是笛卡尔积，界面只展示这么多）
const MIRROR_MAX: usize = 60;
/// 单条线路探测超时
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

pub fn fixed() -> Value {
    json!(FIXED
        .iter()
        .map(|(name, url)| json!({ "name": name, "url": url }))
        .collect::<Vec<_>>())
}

fn build_mirror_items(domains: Vec<String>, subs: Vec<String>) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    'outer: for domain in domains {
        let domain = domain.trim_end_matches('/').to_string();
        if domain.is_empty() {
            continue;
        }
        let hosts: Vec<String> = if subs.is_empty() {
            vec![domain.clone()]
        } else {
            subs.iter().map(|s| format!("{s}.{domain}")).collect()
        };
        for host in hosts {
            if !seen.insert(host.clone()) {
                continue;
            }
            items.push(json!({ "url": format!("https://{host}"), "host": host }));
            if items.len() >= MIRROR_MAX {
                break 'outer;
            }
        }
    }
    items
}

async fn mirrors_from_publish_page() -> Result<Value, String> {
    let html = get_text(PUBLISH_PAGE).await?;
    let js_rel = script_src(&html).unwrap_or_else(|| "publish.js".to_string());
    let js_url = absolute(PUBLISH_PAGE, &js_rel);
    let js = get_text(&js_url).await?;

    let domains = js_array(&js, "var urls");
    let subs = js_array(&js, "var subdomains");
    if domains.is_empty() {
        return Err("地址发布页格式有变化：没找到镜像域名".to_string());
    }

    let items = build_mirror_items(domains, subs);
    if items.is_empty() {
        return Err("地址发布页里没有可用的镜像地址".to_string());
    }

    Ok(json!({ "source": PUBLISH_PAGE, "script": js_url, "items": items }))
}

fn extract_nav_tails(html: &str) -> Vec<String> {
    let mut tails = Vec::new();
    let mut rest = html;
    let needle = "data-route-prefix-tail=\"";
    while let Some(i) = rest.find(needle) {
        let after = &rest[i + needle.len()..];
        let Some(end) = after.find('"') else {
            break;
        };
        let candidate = after[..end].trim();
        if !candidate.is_empty() && !tails.iter().any(|x| x == candidate) {
            tails.push(candidate.to_string());
        }
        rest = &after[end..];
    }
    tails
}

/// 提取「当前实际可用线路」的完整 host（`data-route-share-host`）。
/// 导航页（如 hgai10.com）会用带随机前缀的完整 host 列出**当下真正在线**的线路
/// （例：`11782.qxeylvrkf.cc`），比按根域拼大学子域更准。没有该属性时返回空，
/// 由调用方退回 [`extract_nav_tails`] 的根域 + 子域拼接。
fn extract_nav_hosts(html: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    let mut rest = html;
    let needle = "data-route-share-host=\"";
    while let Some(i) = rest.find(needle) {
        let after = &rest[i + needle.len()..];
        let Some(end) = after.find('"') else {
            break;
        };
        let candidate = after[..end].trim();
        if !candidate.is_empty() && !hosts.iter().any(|x| x == candidate) {
            hosts.push(candidate.to_string());
        }
        rest = &after[end..];
    }
    hosts
}

async fn mirrors_from_nav_page() -> Result<Value, String> {
    // 依次尝试各导航源（国内免代理的 hgai10.com 优先），取第一个能解析出镜像源的。
    let mut last_err = String::from("没有可用的导航源");
    for &page in NAV_PAGES.iter() {
        let Ok(html) = get_text(page).await else {
            continue;
        };
        // 优先用页面列出的「当下实际可用线路」完整 host（data-route-share-host，
        // 带随机前缀，比根域拼子域更准）；没有再用根域 + 大学子域兜底。
        let hosts = extract_nav_hosts(&html);
        let items = if !hosts.is_empty() {
            // 完整 host 直接当线路（subs 传空，build_mirror_items 只输出 host 本身）
            build_mirror_items(hosts, Vec::new())
        } else {
            let tails = extract_nav_tails(&html);
            if tails.is_empty() {
                last_err = format!("{page} 未包含镜像根域名");
                continue;
            }
            let subs = DEFAULT_SUBDOMAINS.iter().map(|s| s.to_string()).collect();
            build_mirror_items(tails, subs)
        };
        if items.is_empty() {
            last_err = format!("{page} 没有可用的镜像地址");
            continue;
        }
        return Ok(json!({ "source": page, "items": items }));
    }
    Err(last_err)
}

fn push_unique_domain(out: &mut Vec<String>, host_or_url: &str) {
    let domain = host_or_url
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .trim();
    if domain.is_empty() {
        return;
    }
    let root = match domain.split_once('.') {
        Some((first, rest)) if DEFAULT_SUBDOMAINS.contains(&first) || first.len() >= 4 && rest.contains('.') => {
            rest
        }
        _ => domain,
    };
    if !root.is_empty() && root.contains('.') && !out.iter().any(|x| x == root) {
        out.push(root.to_string());
    }
}

async fn mirrors_from_seed_entries() -> Result<Value, String> {
    let mut domains: Vec<String> = Vec::new();
    for seed_dom in SEED_MIRROR_DOMAINS {
        let origin = format!("https://thu.{seed_dom}");
        if let Ok(data) = crate::net::edge(&origin, "GET", "/api/site/entries", None, None).await {
            if let Some(arr) = data.get("entries").and_then(|e| e.as_array()) {
                for entry in arr {
                    if entry.get("key").and_then(|k| k.as_str()) == Some("latest") {
                        if let Some(u) = entry.get("url").and_then(|u| u.as_str()) {
                            push_unique_domain(&mut domains, u);
                        }
                    }
                }
            }
            if !domains.is_empty() {
                break;
            }
        }
    }
    for seed_dom in SEED_MIRROR_DOMAINS {
        push_unique_domain(&mut domains, seed_dom);
    }
    let subs = DEFAULT_SUBDOMAINS.iter().map(|s| s.to_string()).collect();
    let items = build_mirror_items(domains, subs);
    Ok(json!({ "source": "seed-entries", "items": items }))
}

/// 镜像清单缓存（5 分钟）。三级来源全是网络请求，不缓存时页面抓取每次失败
/// 都要重跑一遍，首屏会卡十几秒。
const MIRROR_TTL: Duration = Duration::from_secs(5 * 60);
static MIRROR_CACHE: LazyLock<Mutex<Option<(Instant, Value)>>> = LazyLock::new(|| Mutex::new(None));

async fn mirrors_uncached() -> Result<Value, String> {
    if let Ok(v) = mirrors_from_publish_page().await {
        return Ok(v);
    }
    if let Ok(v) = mirrors_from_seed_entries().await {
        return Ok(v);
    }
    if let Ok(v) = mirrors_from_nav_page().await {
        return Ok(v);
    }
    let items = build_mirror_items(
        SEED_MIRROR_DOMAINS.iter().map(|s| s.to_string()).collect(),
        DEFAULT_SUBDOMAINS.iter().map(|s| s.to_string()).collect(),
    );
    Ok(json!({ "source": "builtin-seed", "items": items }))
}

/// 拉地址发布页 → 解析 publish.js → 拼出镜像地址；失败时依次回退种子站点接口、导航页与内置根域名。
pub async fn mirrors() -> Result<Value, String> {
    if let Ok(guard) = MIRROR_CACHE.lock() {
        if let Some((at, value)) = guard.as_ref() {
            if at.elapsed() < MIRROR_TTL {
                return Ok(value.clone());
            }
        }
    }
    let value = mirrors_uncached().await?;
    if let Ok(mut guard) = MIRROR_CACHE.lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
    Ok(value)
}

/* ───────────────────────── 获取最新网址 + 自动挑可用线路 ───────────────────────── */

/// 探测候选线路的上限（导航页列的在线 host + 根域拼子域，太多没意义）。
const REFRESH_MAX_CANDIDATES: usize = 24;
/// 单次探测的整体等待上限（ms）。最新网址经常失效，要快速拿到"还能用的那一条"。
const REFRESH_PROBE_BUDGET_MS: u64 = 12_000;

/// 获取「最新网址」并挑出一条当下可用的线路（**不负责切换**，切换走 `line_set`）。
///
/// 背景：最新网址经常失效，用户每次都要"获取最新网址"。这里做一条自愈链：
/// 1) 拉导航源（`NAV_PAGES`，国内免代理的 hgai10.com 优先）拿当下在线线路；
/// 2) 并发探测这些线路（`probe_api` 握手），限时 `REFRESH_PROBE_BUDGET_MS`；
/// 3) 返回第一条握手成功的线路（`picked`）+ 全部候选与探测结果。
///
/// 导航源全失败 / 拉不到时，回退到 [`mirrors`] 的镜像清单再探测。
/// 返回结构：`{ picked: Option<String>, source: String, candidates: N, ok_count: N,
///             probes: [{url,ok,status,ms}] }`。`picked` 为 null 表示没有可用线路。
pub async fn refresh() -> Value {
    // 1) 候选线路：优先用导航源列出的"当下在线线路"（带随机前缀的完整 host，比根域拼子域准）。
    let mut candidates: Vec<String> = Vec::new();
    let mut source = String::new();
    for &page in NAV_PAGES.iter() {
        if let Ok(html) = get_text(page).await {
            let hosts = extract_nav_hosts(&html);
            if !hosts.is_empty() {
                for h in hosts {
                    candidates.push(format!("https://{h}"));
                }
                source = page.to_string();
                break;
            }
        }
    }
    if candidates.is_empty() {
        // 导航源拉不到在线线路 → 回退到完整镜像清单再筛
        if let Ok(v) = mirrors().await {
            source = v.get("source").and_then(|s| s.as_str()).unwrap_or("mirrors").to_string();
            if let Some(arr) = v.get("items").and_then(|a| a.as_array()) {
                for it in arr {
                    if let Some(u) = it.get("url").and_then(|u| u.as_str()) {
                        candidates.push(u.to_string());
                    }
                }
            }
        }
    }
    if candidates.is_empty() {
        return json!({ "picked": null, "source": source, "candidates": 0, "ok_count": 0, "probes": [] });
    }
    candidates.truncate(REFRESH_MAX_CANDIDATES);
    // 固定线路始终参评（默认国内直连、备用需代理）：导航源与镜像全失效时仍有路可切。
    for (_, url) in FIXED.iter() {
        if !candidates.iter().any(|u| u.as_str() == *url) {
            candidates.push((*url).to_string());
        }
    }

    // 2) 并发探测，带整体时间预算。
    //    判据放宽为「握手成功 OR 明文 GET /api/home 成功」任一即算可用：
    //    加密握手（probe_api）对某些线路可能因握手协议细节误判失败，
    //    但明文 public 接口（/api/home）通就说明这条线路真实可用，能加载首页。
    //
    //    ⚠️ 两个必须遵守的细节（踩过坑）：
    //    - 明文 /api/home 只在**握手失败时**才补探，握手成功就立刻报可用。
    //      否则每条线路都要多等一次最多 10s 的抓取，快线路也会被拖到预算之外。
    //    - 用 JoinSet 取「谁先完成」，不能按候选顺序逐个 await：候选列表里第一条
    //      若是黑洞线路（包被丢弃不 RST），会先把 12s 预算耗光，后面明明可用的
    //      线路连探测结果都拿不到 → 表现为「获取最新网址」永远失败。
    let mut set = tokio::task::JoinSet::new();
    for url in &candidates {
        let u = url.clone();
        set.spawn(async move {
            let started = std::time::Instant::now();
            // 通道一：加密握手（成功即判定可用，不再多探）
            match probe_api(&u).await {
                Ok(_) => json!({
                    "url": u,
                    "ok": true,
                    "status": 200,
                    "ms": started.elapsed().as_millis() as u64,
                }),
                Err((status, e)) => {
                    // 通道二：握手失败时的兜底判据（明文 public 接口）
                    let home = get_text(&format!("{u}/api/home")).await.is_ok();
                    json!({
                        "url": u,
                        "ok": home,
                        "status": status,
                        "ms": started.elapsed().as_millis() as u64,
                        "home_ok": home,
                        "error": e,
                    })
                }
            }
        });
    }
    let mut probes: Vec<Value> = Vec::new();
    let mut picked: Option<String> = None;
    let deadline = tokio::time::Instant::now() + tokio::time::Duration::from_millis(REFRESH_PROBE_BUDGET_MS);
    while picked.is_none() {
        match tokio::time::timeout_at(deadline, set.join_next()).await {
            Ok(Some(Ok(item))) => {
                if item.get("ok").and_then(|b| b.as_bool()) == Some(true) {
                    picked = item.get("url").and_then(|u| u.as_str()).map(|s| s.to_string());
                }
                probes.push(item);
            }
            Ok(Some(Err(_))) => continue, // 任务 panic：跳过
            Ok(None) => break,            // 全部探测完成
            Err(_) => break,              // 时间预算用完
        }
    }
    // 找到可用线路就停：JoinSet 析构会中止还没跑完的探测，不再占着连接。
    drop(set);
    let ok_count = probes.iter().filter(|p| p.get("ok").and_then(|b| b.as_bool()) == Some(true)).count();
    json!({
        "picked": picked,
        "source": source,
        "candidates": candidates.len(),
        "ok_count": ok_count,
        "probes": probes,
    })
}

/* ───────────────────────── 频道（分类）列表 ───────────────────────── */

/// 内置兜底频道：顺序以官网导航为准（原创 → 新剧 → 短剧 → 漫剧），
/// 官方分类接口取不到时用它，保证分类页不空。`ai-mogai` / `ai-huanlian`
/// 官网已下线，不再出现。
pub const FALLBACK_CATEGORIES: [(&str, &str, &str); 4] = [
    ("original", "黄果原创", "官方自制 · 每日上新"),
    ("new", "新剧", "最近上新 · 每日上新"),
    ("ai-duanju", "短剧", "AI 短剧 · 每周上新"),
    ("ai-manju", "漫剧", "AI 漫剧 · 每周上新"),
];

/// 官网已下线（接口仍返回、列表为空）→ 不再展示
const HIDDEN_CATES: [&str; 2] = ["ai-huanlian", "ai-mogai"];

/// 分类清单缓存 5 分钟：探活要发多个请求，别每次进分类页都打一遍官网。缓存按线路隔离。
const CATEGORIES_TTL: Duration = Duration::from_secs(5 * 60);

static CATEGORIES_CACHE: LazyLock<Mutex<Option<(String, Instant, Value)>>> =
    LazyLock::new(|| Mutex::new(None));

/// 频道名称/描述的远端覆盖（与 Web 端同一份文件）：改文案不必重新发版；
/// 拿不到就回退内置定稿文案，不影响可用性。
const CATE_META_URL: &str =
    "https://raw.githubusercontent.com/wytang5203/huangguo798/main/server/categories.json";
const CATE_META_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// 远端不可用时的重试间隔（本地文案继续兜底）
const CATE_META_RETRY: Duration = Duration::from_secs(10 * 60);

/// 远端文案缓存：`next_at` 是下一次允许刷新的时间点（成功后 6 小时，失败后 10 分钟）。
struct CateMeta {
    next_at: Option<Instant>,
    /// cate -> (name, desc)
    map: std::collections::HashMap<String, (String, String)>,
}

static CATE_META: LazyLock<Mutex<CateMeta>> = LazyLock::new(|| {
    Mutex::new(CateMeta {
        next_at: None,
        map: std::collections::HashMap::new(),
    })
});
static CATE_META_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 读远端文案（没有就 None，调用方继续用本地定稿）。
fn meta_of(cate: &str) -> Option<(String, String)> {
    let g = CATE_META.lock().ok()?;
    g.map.get(cate).cloned().filter(|(n, _)| !n.is_empty())
}

/// 后台刷新远端文案，不阻塞分类接口（首次仍用本地定稿文案）。
fn refresh_cate_meta() {
    use std::sync::atomic::Ordering;
    {
        let Ok(g) = CATE_META.lock() else { return };
        if g.next_at.is_some_and(|t| Instant::now() < t) {
            return;
        }
    }
    if CATE_META_BUSY.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        let parsed = match get_text(CATE_META_URL).await {
            Ok(text) => serde_json::from_str::<Value>(&text).ok(),
            Err(_) => None,
        };
        let mut map = std::collections::HashMap::new();
        if let Some(v) = parsed.as_ref() {
            for it in v
                .get("items")
                .and_then(|i| i.as_array())
                .cloned()
                .unwrap_or_default()
            {
                let cate = it
                    .get("cate")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if cate.is_empty() {
                    continue;
                }
                let name = it
                    .get("name")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let desc = it
                    .get("desc")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                map.insert(cate, (name, desc));
            }
        }
        if let Ok(mut g) = CATE_META.lock() {
            // 拉到就用新文案；失败保留旧的，隔 10 分钟再试
            if parsed.is_some() {
                g.map = map;
                g.next_at = Some(Instant::now() + CATE_META_TTL);
            } else {
                g.next_at = Some(Instant::now() + CATE_META_RETRY);
            }
        }
        CATE_META_BUSY.store(false, Ordering::SeqCst);
    });
}

/// 频道探活：独立页看同源列表首条是否还有内容，分类频道看分类列表首条。
async fn cate_alive(cate: &str) -> bool {
    let origin = crate::net::base();
    let path = match cate {
        "original" => "/api/videos?is_original=1&page=1&size=1".to_string(),
        "new" => "/api/videos?sort=new&page=1&size=1".to_string(),
        other => format!("/api/videos/category/{other}?page=1&size=1"),
    };
    match crate::net::edge(&origin, "GET", &path, None, None).await {
        Ok(v) => v
            .get("items")
            .and_then(|i| i.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// 视频分类清单（官网动态驱动，不依赖本地写死的频道表）：
/// 1) 首页导航 `data-nav-route`：官网实际展示的频道（含原创）；
/// 2) 官方分类接口 `/api/site/categories/video`：补排序，也能发现导航未列的频道；
/// 3) 独立页白名单（`/original/`、`/newest`）：接口与导航都不列，但有同源列表；
/// 4) 合并后并发探活，只保留真能打开列表的频道。
/// 全部失败由调用方用 [`fallback_categories`]。
async fn categories_dynamic() -> Result<Value, String> {
    let origin = crate::net::base();
    // 导航与分类接口并发拉，少一次串行等待
    let (nav_res, api_res) = tokio::join!(
        get_text(&origin),
        crate::net::edge(&origin, "GET", "/api/site/categories/video", None, None)
    );
    let nav = match nav_res {
        Ok(html) => parse_nav_channels(&html),
        Err(_) => Vec::new(),
    };
    let nav_ok = !nav.is_empty();
    let api = api_res.ok();

    // cate -> (官网展示名, 排序权重)
    let mut found: Vec<(String, String, i64)> = Vec::new();
    for it in nav {
        let cate = it
            .get("cate")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let name = it
            .get("name")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if cate.is_empty() || name.is_empty() || HIDDEN_CATES.contains(&cate.as_str()) {
            continue;
        }
        if !found.iter().any(|(c, _, _)| c.as_str() == cate) {
            found.push((cate, name, 0));
        }
    }
    if let Some(v) = api {
        let items = v
            .get("items")
            .and_then(|i| i.as_array())
            .cloned()
            .unwrap_or_default();
        for it in items {
            let cate = it
                .get("route")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let name = it
                .get("name")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let sort = it.get("sort").and_then(|s| s.as_i64()).unwrap_or(0);
            if cate.is_empty() || name.is_empty() || HIDDEN_CATES.contains(&cate.as_str()) {
                continue;
            }
            match found.iter_mut().find(|slot| slot.0.as_str() == cate) {
                // 导航里的名字才是官网展示名；接口只补排序权重
                Some(slot) => slot.2 = slot.2.max(sort),
                None => found.push((cate, name, sort)),
            }
        }
    }
    // 独立页：官网删了就探活失败、自动消失，不再无条件补
    for cate in ["original", "new"] {
        if !found.iter().any(|(c, _, _)| c.as_str() == cate) {
            let name = FALLBACK_CATEGORIES
                .iter()
                .find(|(c, _, _)| *c == cate)
                .map(|(_, n, _)| *n)
                .unwrap_or(cate);
            found.push((cate.to_string(), name.to_string(), 0));
        }
    }
    if found.is_empty() {
        return Err("官网导航与分类接口都没有返回频道".to_string());
    }

    // 并发探活：串行逐条探会把进分类页的等待时间叠加成 N 倍
    let mut probes = Vec::with_capacity(found.len());
    for (cate, name, sort) in found {
        let target = cate.clone();
        probes.push((
            cate,
            name,
            sort,
            tokio::spawn(async move { cate_alive(&target).await }),
        ));
    }
    refresh_cate_meta();

    struct Row {
        cate: String,
        name: String,
        desc: String,
        sort: i64,
    }
    let mut rows: Vec<Row> = Vec::new();
    // 探活只用来剔掉「官网已删的栏目」；已知频道（FALLBACK_CATEGORIES，即产品固定四档）
    // 探活失败时仍然保留 —— 手机端并发探活更容易超时，一旦按失败剔除，
    // 「短剧/漫剧」会整块从分类页消失（用户实报过，与 Web 端 `known` 同款逻辑）。
    let known = |cate: &str| FALLBACK_CATEGORIES.iter().any(|(c, _, _)| *c == cate);
    for (cate, name, sort, handle) in probes {
        if !handle.await.unwrap_or(false) && !known(&cate) {
            continue;
        }
        let local = FALLBACK_CATEGORIES.iter().find(|(c, _, _)| *c == cate);
        let remote = meta_of(&cate);
        rows.push(Row {
            // 名称按「远端覆盖 → 本地定稿 → 官网展示名」：定稿文案不被官网措辞改掉，
            // 官网新增的未知频道直接沿用官网名，零配置也能显示。
            name: remote
                .as_ref()
                .map(|(n, _)| n.clone())
                .or_else(|| local.map(|(_, n, _)| n.to_string()))
                .unwrap_or(name),
            desc: remote
                .as_ref()
                .map(|(_, d)| d.clone())
                .filter(|d| !d.is_empty())
                .or_else(|| local.map(|(_, _, d)| d.to_string()))
                .unwrap_or_default(),
            sort,
            cate,
        });
    }
    if rows.is_empty() {
        return Err("官网频道全部探活失败".to_string());
    }
    // 排序只影响展示顺序：先按产品约定顺序，未知频道排最后；同序按官网 sort 降序
    let rank = |cate: &str| {
        FALLBACK_CATEGORIES
            .iter()
            .position(|(c, _, _)| *c == cate)
            .unwrap_or(FALLBACK_CATEGORIES.len())
    };
    rows.sort_by(|a, b| {
        rank(&a.cate)
            .cmp(&rank(&b.cate))
            .then(b.sort.cmp(&a.sort))
    });
    Ok(json!({
        "source": if nav_ok { "site-nav+api" } else { "site-api" },
        "items": rows
            .into_iter()
            .map(|r| json!({ "cate": r.cate, "name": r.name, "desc": r.desc }))
            .collect::<Vec<_>>(),
    }))
}

/// 分类清单入口：带 5 分钟缓存（按线路隔离），避免每次进分类页都探活一遍官网。
/// 失败抛错，由调用方回退 [`fallback_categories`]。
pub async fn public_categories() -> Result<Value, String> {
    let origin = crate::net::base();
    let cached = CATEGORIES_CACHE.lock().ok().and_then(|g| match g.as_ref() {
        Some((cached_origin, at, value))
            if *cached_origin == origin && at.elapsed() < CATEGORIES_TTL =>
        {
            Some(value.clone())
        }
        _ => None,
    });
    if let Some(v) = cached {
        return Ok(v);
    }
    let value = categories_dynamic().await?;
    if let Ok(mut g) = CATEGORIES_CACHE.lock() {
        *g = Some((origin, Instant::now(), value.clone()));
    }
    Ok(value)
}

/// 内置兜底（当官网抓不到 / 解析不出时）。
pub fn fallback_categories() -> Value {
    json!({
        "source": "builtin",
        "items": FALLBACK_CATEGORIES
            .iter()
            .map(|(cate, name, desc)| json!({ "cate": cate, "name": name, "desc": desc }))
            .collect::<Vec<_>>(),
    })
}

/// 从导航区（`hg-home-nav-list` 之后 8000 字符内）提取所有 `<a>` 标签，
/// 只保留 `data-nav-key` 以 `video_` 开头的项。
fn parse_nav_channels(html: &str) -> Vec<Value> {
    let start = match html.find("hg-home-nav-list") {
        Some(s) => s,
        None => return Vec::new(),
    };
    let region_end = (start + 8000).min(html.len());
    let mut out: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut cursor = start;
    while cursor < region_end {
        // 在剩余区间内找下一个 `<a `
        let rel = &html[cursor..region_end];
        let Some(a_rel) = rel.find("<a ") else { break };
        let a_abs = cursor + a_rel;
        // `<a ...>` 标签的结束 `>`
        let Some(gt_rel) = html[a_abs..region_end].find('>') else { break };
        let tag_abs_end = a_abs + gt_rel + 1;
        let tag = &html[a_abs..tag_abs_end];
        // `</a>` 位置（取 label）
        let close_rel = html[tag_abs_end..region_end].find("</a>");
        let label_abs_end = close_rel.map(|i| tag_abs_end + i).unwrap_or(region_end);
        let label = strip_tags(&html[tag_abs_end..label_abs_end]).trim().to_string();

        let key = attr(tag, "data-nav-key");
        let route = attr(tag, "data-nav-route");
        let href = attr(tag, "href");

        if key.starts_with("video_") && !label.is_empty() {
            let cate = if !route.is_empty() {
                route
            } else {
                href.trim_matches('/')
                    .split('/')
                    .find(|s| !s.is_empty())
                    .unwrap_or("")
                    .to_string()
            };
            if !cate.is_empty() && seen.insert(cate.clone()) {
                out.push(json!({ "cate": cate, "name": label, "desc": "" }));
            }
        }
        // 推进到 `</a>` 之后；没有 </a> 就推进到标签末尾继续找下一个 <a
        cursor = match close_rel {
            Some(i) => tag_abs_end + i + 4,
            None => tag_abs_end,
        };
    }
    out
}

/// 提取 `<a ...>` 标签里 `name="value"` 的 value（没有则空串）。
fn attr(tag: &str, name: &str) -> String {
    let prefix = format!("{name}=\"");
    let Some(start) = tag.find(&prefix) else {
        return String::new();
    };
    let vstart = start + prefix.len();
    let tail = &tag[vstart..];
    let Some(end) = tail.find('"') else {
        return String::new();
    };
    tail[..end].to_string()
}

/// 去掉 HTML 标签，保留可见文本（label 可能含内嵌 `<em>` 等）。
fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for c in s.chars() {
        if c == '<' {
            in_tag = true;
        } else if c == '>' {
            in_tag = false;
        } else if !in_tag {
            out.push(c);
        }
    }
    out
}

/// 实测线路 API 握手可用性。
pub async fn probe_api(origin: &str) -> Result<u64, (Option<u16>, String)> {
    crate::edge_crypto::probe_hello(origin, PROBE_TIMEOUT).await
}

/// 可达性探测（并发 6 条一组）。只报结果，不做自动切换。
pub async fn probe(urls: Vec<String>) -> Value {
    let mut out: Vec<Value> = Vec::new();
    for chunk in urls.chunks(6) {
        let mut handles = Vec::new();
        for u in chunk {
            let u = u.clone();
            handles.push(tokio::spawn(async move { probe_one(u).await }));
        }
        for h in handles {
            if let Ok(v) = h.await {
                out.push(v);
            }
        }
    }
    json!(out)
}

async fn probe_one(url: String) -> Value {
    let base = url.trim_end_matches('/');
    let started = Instant::now();
    match probe_api(base).await {
        Ok(ms) => json!({ "url": url, "ok": true, "status": 200, "ms": ms }),
        Err((status, e)) => {
            let ms = started.elapsed().as_millis() as u64;
            json!({ "url": url, "ok": false, "status": status, "ms": ms, "error": e })
        }
    }
}

async fn get_text(url: &str) -> Result<String, String> {
    let resp = crate::net::get_direct_first(url, Duration::from_secs(10)).await?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    resp.text().await.map_err(|e| crate::net::err_text(&e))
}

/// 从 HTML 里挑出脚本地址（发布页只有一个 `publish.js?<版本>`）。
fn script_src(html: &str) -> Option<String> {
    let mut rest = html;
    while let Some(i) = rest.find("src=\"") {
        let after = &rest[i + 5..];
        let end = after.find('"')?;
        let candidate = &after[..end];
        if candidate.contains(".js") {
            return Some(candidate.to_string());
        }
        rest = &after[end..];
    }
    None
}

fn absolute(base: &str, rel: &str) -> String {
    if rel.starts_with("http://") || rel.starts_with("https://") {
        return rel.to_string();
    }
    let origin = url::Url::parse(base)
        .ok()
        .map(|u| format!("{}://{}", u.scheme(), u.host_str().unwrap_or_default()));
    match origin {
        Some(o) if rel.starts_with('/') => format!("{o}{rel}"),
        Some(o) => format!("{o}/{rel}"),
        None => rel.to_string(),
    }
}

/// 取 JS 里 `var <name> = [ ... ]` 的字符串数组（去掉行尾 `//` 注释，但保留字符串里的 `//`）。
fn js_array(src: &str, decl: &str) -> Vec<String> {
    let Some(at) = src.find(decl) else {
        return Vec::new();
    };
    let rest = &src[at..];
    let Some(open) = rest.find('[') else {
        return Vec::new();
    };
    let Some(close) = rest[open..].find(']') else {
        return Vec::new();
    };
    strip_line_comments(&rest[open + 1..open + close])
        .split(',')
        .map(|raw| {
            raw.trim()
                .trim_matches(|c: char| c == '\'' || c == '"')
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect()
}

/// 去掉 `//` 行尾注释（引号内的 `//` 是 URL，不能动）。
fn strip_line_comments(body: &str) -> String {
    let mut out = String::with_capacity(body.len());
    let mut quote: Option<char> = None;
    let mut chars = body.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                out.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => {
                if c == '\'' || c == '"' {
                    quote = Some(c);
                    out.push(c);
                } else if c == '/' && chars.peek() == Some(&'/') {
                    for n in chars.by_ref() {
                        if n == '\n' {
                            out.push('\n');
                            break;
                        }
                    }
                } else {
                    out.push(c);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
var subdomains = [
    'thu',  // 清华
    'pku',  // 北大
];
var urls=[
	'xxbgwypx.cc/',
];
var otherUrls = [
	'https://huangguoai.pages.dev',
];
var foreverUrls = [
	  'https://huangguoai.com',
	JumpPage,
	'https://huangguoai.ai',
];
"#;

    #[test]
    fn parses_publish_js_arrays() {
        assert_eq!(js_array(SAMPLE, "var urls"), vec!["xxbgwypx.cc/"]);
        assert_eq!(js_array(SAMPLE, "var subdomains"), vec!["thu", "pku"]);
        assert_eq!(
            js_array(SAMPLE, "var foreverUrls"),
            vec![
                "https://huangguoai.com",
                "JumpPage",
                "https://huangguoai.ai"
            ]
        );
    }

    #[test]
    fn resolves_relative_script() {
        assert_eq!(
            absolute("https://huangguoai.pages.dev/", "publish.js?20261103-2"),
            "https://huangguoai.pages.dev/publish.js?20261103-2"
        );
        assert_eq!(
            absolute("https://huangguoai.pages.dev/", "/a/b.js"),
            "https://huangguoai.pages.dev/a/b.js"
        );
    }

    #[test]
    fn picks_script_src() {
        let html = r#"<link rel="stylesheet" href="publish.css?1" /><script type="text/javascript" src="publish.js?20261103-2"></script>"#;
        assert_eq!(script_src(html).as_deref(), Some("publish.js?20261103-2"));
    }

    #[test]
    fn extracts_nav_tails_uniquely() {
        let html = r#"
            <article data-go-home-route data-route-prefix-tail="qxeylvrkf.cc"></article>
            <article data-go-home-route data-route-prefix-tail="qxeylvrkf.cc"></article>
            <article data-go-home-route data-route-prefix-tail="hvgbwwrxd.cc"></article>
        "#;
        assert_eq!(
            extract_nav_tails(html),
            vec!["qxeylvrkf.cc", "hvgbwwrxd.cc"]
        );
    }

    #[test]
    fn parses_nav_channels_video_only() {
        // 模拟官网导航：data-nav-key 以 video_ 开头的才是视频分类；
        // 榜单(rank)/博客/网址/APP 等 data-nav-key 不是 video_ 开头的应被过滤掉。
        let html = r#"
            <div id="hg-home-nav-list">
            <a class="x" data-nav-key="home" data-nav-name="首页" href="/">首页</a>
            <a class="x" data-nav-key="video_original" data-nav-name="黄果原创" data-nav-route="original" href="/original/">黄果原创</a>
            <a class="x" data-nav-key="video_category_24" data-nav-name="AI短剧" data-nav-route="ai-duanju" href="/ai-duanju/">AI短剧</a>
            <a class="x" data-nav-key="video_category_25" data-nav-name="AI漫剧" data-nav-route="ai-manju" href="/ai-manju/">AI漫剧</a>
            <a class="x" data-nav-key="topic" data-nav-name="专题" href="/topics/">专题</a>
            <a class="x" data-nav-key="rank" data-nav-name="排行榜" href="/ranks/hot/">排行榜</a>
            <a class="x" data-nav-key="community" data-nav-name="博客" href="/blog/">博客</a>
            </div>
        "#;
        let items = parse_nav_channels(html);
        let cates: Vec<String> = items
            .iter()
            .map(|v| v.get("cate").and_then(|c| c.as_str()).unwrap_or_default().to_string())
            .collect();
        assert_eq!(cates, vec!["original", "ai-duanju", "ai-manju"]);
        // name 取 <a> 文本（label），不用 data-nav-name
        assert_eq!(items[0].get("name").and_then(|n| n.as_str()), Some("黄果原创"));
    }

    #[test]
    fn nav_channels_no_anchor_returns_empty() {
        // 没有导航锚点 → 空（触发兜底）
        assert!(parse_nav_channels("<div>no anchor here</div>").is_empty());
    }

    #[test]
    fn nav_channels_route_missing_uses_href() {
        // 没有 data-nav-route 时用 href 去斜杠取第一段
        let html = r#"
            <div id="hg-home-nav-list">
            <a data-nav-key="video_x" href="/ai-duanju/">AI短剧</a>
            </div>
        "#;
        let items = parse_nav_channels(html);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].get("cate").and_then(|c| c.as_str()), Some("ai-duanju"));
    }

    #[test]
    fn extract_nav_hosts_picks_share_hosts() {
        // 模拟 hgai10.com：data-route-share-host 是带随机前缀的完整在线 host；
        // 同时存在 data-route-prefix-tail（根域）应被 extract_nav_hosts 忽略。
        let html = r#"
            <article class="route-card" data-url="https://11782.qxeylvrkf.cc" data-route-share-host="11782.qxeylvrkf.cc" data-route-prefix-tail="qxeylvrkf.cc"></article>
            <article class="route-card" data-url="https://9d8c4a.hvgbwwrxd.cc" data-route-share-host="9d8c4a.hvgbwwrxd.cc" data-route-prefix-tail="hvgbwwrxd.cc"></article>
        "#;
        let hosts = extract_nav_hosts(html);
        assert_eq!(hosts, vec!["11782.qxeylvrkf.cc", "9d8c4a.hvgbwwrxd.cc"]);
        // 没有 share-host 时返回空（退回 prefix-tail 拼接）
        assert!(extract_nav_hosts(r#"<a data-route-prefix-tail="x.cc"></a>"#).is_empty());
    }

    #[test]
    fn build_mirror_items_empty_subs_outputs_hosts_as_is() {
        // subs 为空 → 只输出 host 本身（完整在线线路），不拼大学子域
        let items = build_mirror_items(
            vec!["11782.qxeylvrkf.cc".to_string()],
            Vec::new(),
        );
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].get("url").and_then(|u| u.as_str()), Some("https://11782.qxeylvrkf.cc"));
    }

    /// 联网测试：跑完整「获取最新网址 + 自动挑可用线路」自愈链。
    /// `cargo test --lib -- --ignored lines::tests::refresh_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：拉导航源并探测线路，手动用 --ignored 运行"]
    async fn refresh_live() {
        let v = refresh().await;
        println!("{}", serde_json::to_string_pretty(&v).expect("json"));
        // 结构键齐全
        for k in ["picked", "source", "candidates", "ok_count", "probes"] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
    }

    /// 联网测试：请求当前官网页脚频道清单。
    /// `cargo test --lib -- --ignored lines::tests::public_categories_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求官网页脚频道，手动用 --ignored 运行"]
    async fn public_categories_live() {
        match public_categories().await {
            Ok(v) => println!("{}", serde_json::to_string_pretty(&v).expect("json")),
            Err(e) => println!("fallback 触发: {e} => {}", fallback_categories()),
        }
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::mirrors_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：请求上游镜像列表，手动用 --ignored 运行"]
    async fn mirrors_live() {
        match mirrors().await {
            Ok(v) => println!("{}", serde_json::to_string_pretty(&v).expect("json")),
            Err(e) => panic!("mirrors failed: {e}"),
        }
    }

    /// 手动跑：`cargo test --lib -- --ignored lines::tests::probe_live -- --nocapture`
    #[tokio::test]
    #[ignore = "联网测试：探测上游线路连通性，手动用 --ignored 运行"]
    async fn probe_live() {
        let urls = vec![
            "https://huangguoai.com".to_string(),
            "https://huangguoai.ai".to_string(),
            "https://thu.xxbgwypx.cc".to_string(),
        ];
        println!(
            "{}",
            serde_json::to_string_pretty(&probe(urls).await).expect("json")
        );
    }
}
