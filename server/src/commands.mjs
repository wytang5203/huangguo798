/**
 * 业务命令：对应 src-tauri/src/api.rs 的 `#[tauri::command]`。
 * Web 版没有 AppHandle，会话/文件路径由 ctx 与 config 提供。
 */
import fs from "node:fs";
import { join } from "node:path";
import {
  DATA_DIR,
  DEFAULT_BASE,
  ROOT,
} from "./config.mjs";
import * as net from "./net.mjs";
import * as media from "./media.mjs";
import * as lines from "./lines.mjs";
import * as playbackLog from "./playbackLog.mjs";
import * as session from "./session.mjs";
import * as license from "./license.mjs";

const REPO = "wytang5203/huangguo798";
const UPDATE_TIMEOUT = 12_000;

/* ───────────────────────── 基础 ───────────────────────── */

export async function app_boot(_args, ctx) {
  const origin = net.base();
  return {
    user: session.userOf(ctx.sid, origin),
    logged_in: Boolean(session.tokenOf(ctx.sid, origin)),
    base: origin,
    strict_security: net.strictSecurityEnabled(),
    cli_relaxed: false,
  };
}

export async function security_set(args) {
  const strict = Boolean(args?.strict);
  net.setStrictSecurity(strict);
  playbackLog.record("security.mode_changed", { strict });
  return strict;
}

export async function debug_log(args) {
  const msg = String(args?.msg ?? "");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const line = `${new Date().toISOString()} [server:${process.pid}] ${msg}\n`;
    fs.appendFileSync(join(DATA_DIR, "debug.log"), line);
  } catch {
    /* 日志失败不影响主流程 */
  }
  return null;
}

export async function net_diag() {
  return net.diagnose();
}

/* ───────────────────────── 线路 ───────────────────────── */

export async function line_state() {
  return { base: net.base(), default: DEFAULT_BASE, fixed: lines.fixed() };
}

export async function line_set(args, ctx) {
  const previous = net.base();
  const next = net.setBase(String(args?.url ?? ""));
  if (previous !== next) {
    session.clear(ctx.sid);
    net.clearSessions();
  }
  return next;
}

export async function line_mirrors() {
  return lines.mirrors();
}

export async function line_probe(args) {
  const urls = Array.isArray(args?.urls) ? args.urls.map(String) : [];
  return lines.probe(urls);
}

export async function line_refresh(_args, ctx) {
  const r = await lines.refresh();
  const previous = net.base();
  let switched = false;
  let nextBase = previous;
  if (r.picked && r.picked !== previous) {
    net.setBase(r.picked);
    session.clear(ctx.sid);
    net.clearSessions();
    switched = true;
    nextBase = net.base();
  }
  return {
    picked: r.picked ?? null,
    switched,
    source: r.source ?? null,
    candidates: r.candidates ?? 0,
    ok_count: r.ok_count ?? 0,
    probes: r.probes ?? [],
    base: nextBase,
  };
}

/* ───────────────────────── 更新 ───────────────────────── */

let currentVersion = null;
function appVersion() {
  if (currentVersion) return currentVersion;
  try {
    currentVersion = JSON.parse(fs.readFileSync(join(ROOT, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    currentVersion = "0.0.0";
  }
  return currentVersion;
}

function verParts(v) {
  return String(v)
    .trim()
    .replace(/^[vV]/, "")
    .split(/[.\-+]/)
    .map((s) => {
      const n = Number.parseInt(s, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
}

function isNewer(latest, current) {
  const a = verParts(latest);
  const b = verParts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

export async function check_update() {
  const current = appVersion();
  const url = `https://api.github.com/repos/${REPO}/releases/latest`;
  const res = await net.get(url, UPDATE_TIMEOUT, "application/vnd.github+json");
  if (res.status === 404) {
    return {
      current,
      latest: "",
      has_update: false,
      url: `https://github.com/${REPO}/releases`,
    };
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`GitHub 返回 HTTP ${res.status}`);

  let v;
  try {
    v = JSON.parse(res.body.toString("utf8"));
  } catch (e) {
    throw new Error(`解析更新信息失败: ${e.message}`);
  }
  const tag = v?.tag_name || "";
  return {
    current,
    latest: tag.replace(/^[vV]/, ""),
    tag,
    has_update: Boolean(tag) && isNewer(tag, current),
    url: v?.html_url || `https://github.com/${REPO}/releases`,
    name: v?.name || "",
    published_at: v?.published_at || "",
    notes: String(v?.body || "").slice(0, 800),
  };
}

/* ───────────────────────── 桌面专属（Web 端降级） ───────────────────────── */

export async function open_url(args) {
  const u = new URL(String(args?.url ?? ""));
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("只允许 http/https 地址");
  return null; // 浏览器端由 transport 直接 window.open
}

export async function set_orientation() {
  return null;
}

/* ───────────────────────── 激活（离线码表，按浏览器隔离） ───────────────────────── */

export async function license_status(_args, ctx) {
  return license.status(ctx.sid);
}

export async function license_activate(args, ctx) {
  return license.activate(ctx.sid, args?.code);
}

/* ───────────────────────── 诊断日志 ───────────────────────── */

export async function playback_log_status() {
  return playbackLog.status();
}

export async function playback_log_set(args) {
  return playbackLog.setEnabled(Boolean(args?.enabled));
}

export async function playback_log_read(args) {
  return playbackLog.read(args?.limit);
}

export async function playback_log_write(args) {
  const entries = Array.isArray(args?.entries) ? args.entries : [];
  if (entries.length > 128) throw new Error("日志批次过大");
  if (!playbackLog.isEnabled()) return null;

  for (const entry of entries) {
    const event = String(entry?.event ?? "");
    if (!event || event.length > 80 || !/^[A-Za-z0-9._-]+$/.test(event)) continue;
    let data = entry?.data ?? {};
    if (typeof data === "string") data = { text: data.slice(0, 8192) };
    if (JSON.stringify(data).length > 8192) continue;
    playbackLog.record(event, data);
  }
  return null;
}

/* ───────────────────────── 业务请求 ───────────────────────── */

function token(ctx, origin = net.base()) {
  return session.tokenOf(ctx.sid, origin);
}

async function apiGet(ctx, path) {
  const origin = net.base();
  return net.edge(origin, "GET", path, null, token(ctx, origin));
}

async function apiPost(ctx, path, body) {
  const origin = net.base();
  return net.edge(origin, "POST", path, body ?? null, token(ctx, origin));
}

async function apiAuthed(ctx, method, path, body) {
  const origin = net.base();
  const t = token(ctx, origin);
  if (!t) throw new Error("请先登录");
  return net.edge(origin, method, path, body ?? null, t);
}

export async function api_login(args, ctx) {
  const origin = net.base();
  const data = await net.edge(
    origin,
    "POST",
    "/api/account/loginByPassword",
    { username: String(args?.username ?? ""), password: String(args?.password ?? "") },
    null,
  );
  const t = data?.token;
  if (!t) throw new Error("登录返回缺少 token");
  if (net.base() !== origin) throw new Error("登录期间线路已变化，请重新登录");
  const user = data?.user ?? null;
  session.set(ctx.sid, origin, String(t), user);
  return { user };
}

export async function api_register(args, ctx) {
  const origin = net.base();
  const email = String(args?.email ?? "");
  const password = String(args?.password ?? "");
  const body = {
    username: String(args?.username ?? ""),
    password,
    confirm_password: password,
  };
  if (email.trim()) body.email = email;

  const data = await net.edge(origin, "POST", "/api/account/registerByPassword", body, null);
  const t = data?.token;
  if (!t) throw new Error("注册返回缺少 token");
  if (net.base() !== origin) throw new Error("注册期间线路已变化，请重新登录");
  const user = data?.user ?? null;
  session.set(ctx.sid, origin, String(t), user);
  return { user };
}

export async function api_logout(_args, ctx) {
  const origin = net.base();
  const t = token(ctx, origin);
  try {
    await net.edge(origin, "POST", "/api/account/logout", null, t);
  } catch {
    /* 本地登出不依赖服务端结果 */
  }
  session.clear(ctx.sid);
  return { ok: true };
}

export async function api_me(_args, ctx) {
  const origin = net.base();
  const t = token(ctx, origin);
  const me = await net.edge(origin, "GET", "/api/account/me", null, t);
  if (net.base() !== origin) throw new Error("读取账号期间线路已变化");
  const latest = token(ctx, origin);
  if (latest) session.set(ctx.sid, origin, latest, me);
  return me;
}

/* ───────────────────────── 首页 ───────────────────────── */

const HOME_TTL = 5 * 60 * 1000;
const homeCache = new Map();

/** 页面计数文本 → 数值：3.6w → 36000、1.2万 → 12000 */
function countFromText(text) {
  const m = /([\d.]+)\s*(亿|万|W|w|K|k)?/.exec(String(text || ""));
  if (!m) return 0;
  const n = Number(m[1]) || 0;
  const unit = m[2];
  if (unit === "亿") return Math.round(n * 1e8);
  if (unit === "万" || unit === "W" || unit === "w") return Math.round(n * 1e4);
  if (unit === "K" || unit === "k") return Math.round(n * 1e3);
  return Math.round(n);
}

/**
 * 官网首页的卡片顺序：黄果原创 → 精选推荐 → 最近上新 → 热播短剧，共 42 条。
 *
 * `/api/feed/recommend` 只对得上第四块「热播短剧」，而且个别位次还不一样
 * （7628/323 互换），首屏前两块接口里根本没有对应顺序 —— 首页要保持一致
 * 只能取页面顺序，详情再用列表接口池补齐。
 */
function parseHomeCards(html) {
  // class 有变体（如 hg-home-featured-desktop-only），不能写死
  const marks = [...html.matchAll(/<div class="[^"]*hg-drama-card[^"]*" data-track-item-id="(\d+)"/g)];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < marks.length; i += 1) {
    const id = Number(marks[i][1]);
    if (!id || seen.has(id)) continue;
    const seg = html.slice(marks[i].index, marks[i + 1]?.index ?? marks[i].index + 4000);
    const type = /data-track-item-type="([^"]*)"/.exec(seg)?.[1];
    if (type && type !== "video") continue; // 首页也会混排帖子卡片
    seen.add(id);
    const epText = /hg-drama-card__episode"[^>]*>([^<]*)</.exec(seg)?.[1] || "";
    const scoreText = /hg-drama-card__score"[^>]*>([^<]*)</.exec(seg)?.[1] || "";
    const viewsText = /hg-drama-card__views"[^>]*>([\s\S]{0,200}?)<\/span>/.exec(seg)?.[1]?.replace(/<[^>]+>/g, "") || "";
    const badgeSeg = /hg-drama-card__badges"[^>]*>([\s\S]{0,400}?)<\/span><\/span>/.exec(seg)?.[1] || "";
    const theme = /sr-only">《[^》]*》([^<]*)</.exec(seg)?.[1]?.trim() || "";
    out.push({
      id,
      title: /data-track-title="([^"]*)"/.exec(seg)?.[1] || "",
      cover: /data-src="([^"]+)"/.exec(seg)?.[1] || "",
      tags: theme ? [theme.replace(/题材$/, "")] : [],
      score: Number(/([\d.]+)\s*分/.exec(scoreText)?.[1]) || 0,
      episode_count: Number(/(\d+)\s*集/.exec(epText)?.[1]) || 0,
      total_episodes: 0,
      is_finished: /全\s*\d+\s*集/.test(epText),
      is_original: /原创/.test(badgeSeg) ? 1 : 0,
      hot: countFromText(viewsText),
      like_count: 0,
      collect_count: 0,
      comment_count: 0,
    });
  }
  return out;
}

/** 图床 origin（从任意完整封面里取）：home/latest、home/recommends 的 cover 只有半截路径 */
function imageOrigin(items) {
  for (const v of items || []) {
    const m = /^(https?:\/\/[^/]+)\//.exec(String(v?.cover || ""));
    if (m) return m[1];
  }
  return "";
}

function fixCovers(items, origin) {
  if (!origin) return items;
  for (const v of items || []) {
    if (v?.cover && !/^https?:/i.test(v.cover)) v.cover = origin + v.cover;
  }
  return items;
}

async function officialHome(ctx) {
  const key = net.base();
  const hit = homeCache.get(key);
  if (hit && Date.now() - hit.at < HOME_TTL) return hit;

  const [pageHtml, videos, latest] = await Promise.all([
    fetchPageHtml(`${key}/`, "hg-card-grid"),
    apiGet(ctx, "/api/videos?page=1&size=100").catch(() => null),
    apiGet(ctx, "/api/home/latest?page=1&size=100").catch(() => null),
  ]);
  const cards = parseHomeCards(pageHtml);
  if (!cards.length) throw new Error("首页没有可解析的卡片");

  const pooled = [...(videos?.items || []), ...(latest?.items || [])];
  const origin = imageOrigin(pooled) || imageOrigin(cards);
  const byId = new Map();
  for (const v of pooled) byId.set(Number(v?.id), v);
  const items = cards.map((c) => {
    const extra = byId.get(c.id);
    if (!extra) return c;
    const merged = { ...c, ...extra };
    // latest / recommends 的 cover 是半截路径，页面上的完整地址（带 auth_key）更可靠
    if (/^https?:/i.test(String(c.cover || ""))) merged.cover = c.cover;
    return merged;
  });
  fixCovers(items, origin);

  // 首页第 4 块「热播短剧」就是推荐流的开头，翻过首页后用同一序列接着排（去掉已出现的）
  const rec = fixCovers([...(videos?.items || [])], origin);
  const entry = { at: Date.now(), items, rec };
  homeCache.set(key, entry);
  return entry;
}

export async function api_feed(args, ctx) {
  const page = Math.max(1, Number(args?.page) || 1);
  const size = Math.max(1, Math.min(50, Number(args?.size) || 20));

  let home = null;
  try {
    home = await officialHome(ctx);
  } catch {
    /* 官网改版 / 网络失败：走下面的推荐流兜底 */
  }

  const items = home?.items || [];
  if (items.length) {
    const homePages = Math.ceil(items.length / size);
    if (page <= homePages) {
      return {
        items: items.slice((page - 1) * size, page * size),
        pagination: { page, size, total: items.length, pages: homePages },
      };
    }
    // 官网首页就这几十条：翻完接着走推荐流，跳过首页里已经出现过的那批
    const seen = new Set(items.map((v) => v.id));
    const rest = (home.rec || []).filter((v) => !seen.has(v.id));
    const start = (page - homePages - 1) * size;
    const slice = rest.slice(start, start + size);
    return {
      items: slice,
      pagination: {
        page,
        size,
        // 推荐流池子只有前 100 条：到底了就让前端收尾，别一直转圈
        total: items.length + rest.length,
        pages: homePages + Math.max(1, Math.ceil(rest.length / size)),
      },
    };
  }

  // 兜底：原推荐流；异常/空列表再退回 /api/videos 默认排序。
  try {
    const v = await apiGet(ctx, `/api/feed/recommend?page=${page}&size=${size}`);
    if (Array.isArray(v?.items) && v.items.length) return v;
  } catch {
    /* 退回默认排序 */
  }
  return apiGet(ctx, `/api/videos?page=${page}&size=${size}`);
}

/**
 * 频道内子分类（与官网 `hg-channel-tabs` 一一对应）：
 * - 原创：全部原创 /original/、原创短剧 /original/duanju/、原创漫剧 /original/manju/
 * - 新剧：最新上架 /newest（只有一档）
 * - 短剧 / 漫剧：最近更新（sort=new）、当前热播（默认排序）、精选推荐（sort=random）
 */
export const CHANNEL_TABS = {
  original: [
    { sub: "all", name: "全部原创" },
    { sub: "duanju", name: "原创短剧" },
    { sub: "manju", name: "原创漫剧" },
  ],
  new: [{ sub: "new", name: "最新上架" }],
  "ai-duanju": [
    { sub: "new", name: "最近更新" },
    { sub: "hot", name: "当前热播" },
    { sub: "random", name: "精选推荐" },
  ],
  "ai-manju": [
    { sub: "new", name: "最近更新" },
    { sub: "hot", name: "当前热播" },
    { sub: "random", name: "精选推荐" },
  ],
};

/** 原创池缓存：官方没有「原创短剧/漫剧」接口，只能拉全量后按 ai-manju 集合切分 */
const ORIG_TTL = 5 * 60 * 1000;
let origPool = { at: 0, all: [], manju: new Set() };

/**
 * 官网原创页的展示顺序缓存。
 *
 * 官网 `/original/` 的首屏是**运营编排**（人工置顶 39 条），接口不返回这个顺序：
 * `sort=hot/score/views/order` 等参数全部被服务端忽略，都退回同一套默认序，
 * 排序规则也对不上 hot / score / created_at 任何一项。唯一可靠来源就是页面本身，
 * 所以这里直接抓 SSR 的 `data-track-item-id`（列表容器内，正好每页 39 条，
 * 容器外的推荐块不会被算进来）。
 */
const ORIG_ORDER_TTL = 10 * 60 * 1000;
/** 顺序只补到前 4 页（约 156 条 ≈ 8 屏），更靠后的翻页按接口默认序，不值得为它多抓 5 个页面 */
const ORIG_ORDER_FILL_PAGES = 4;
const origOrder = new Map();

/** 解析官网页：返回列表容器内的 id 顺序与总条数（容器从 `hg-card-grid` 到分页器为止） */
function parseOrderPage(html) {
  const start = html.indexOf('class="hg-card-grid');
  if (start < 0) return { ids: [], total: 0 };
  const end = html.indexOf("hg-channel-pager", start);
  const seg = html.slice(start, end > start ? end : start + 200_000);
  const ids = [];
  for (const m of seg.matchAll(/data-track-item-id="(\d+)"/g)) ids.push(Number(m[1]));
  const total = Number(/data-panel-total="(\d+)"/.exec(html)?.[1] || 0);
  return { ids, total };
}

/**
 * 页面线路缓存：base → { at, host }。
 *
 * `hgai10.com` 是「最新地址入口」导航页：首页 200 但 `/original/`、
 * `/ranks/{kind}/`、`/{cate}/` 全部 404。API 走 edge 信封还能用，页面却抓不到 ——
 * 于是原创按接口原序、榜单退回接口 20 条，表现就是「排序没生效」。
 * 所以页面源不能吊死在 base 上，必须自己在镜像里探一条真能出页面的。
 */
const PAGE_HOST_TTL = 10 * 60 * 1000;
const pageHost = new Map();

function pageHostCached(origin) {
  const hit = pageHost.get(origin);
  return hit && Date.now() - hit.at < PAGE_HOST_TTL ? hit.host : null;
}

function rememberPageHost(origin, host) {
  pageHost.set(origin, { at: Date.now(), host });
}

/** 把站内 URL 的 origin 换成候选线路，保留 path + query */
function withOrigin(url, host) {
  try {
    const u = new URL(url);
    return host.replace(/\/+$/, "") + u.pathname + u.search;
  } catch {
    return url;
  }
}

/** 镜像清单里的业务线路（base 由调用处先试） */
async function pageHosts() {
  const cur = net.base().replace(/\/+$/, "");
  const out = [];
  try {
    const list = await lines.mirrors();
    for (const it of list.items || []) {
      const h = String(it.url || "").replace(/\/+$/, "");
      if (!h || h === cur || out.includes(h)) continue;
      out.push(h);
      if (out.length >= 6) break;
    }
  } catch {
    /* 镜像清单不可用时只试 base */
  }
  return out;
}

async function tryPage(url, expect, timeout = 20_000) {
  const res = await net.get(url, timeout, "text/html");
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const html = res.body.toString("utf8");
  if (!html.includes(expect)) throw new Error("页面结构不符");
  return html;
}

/**
 * 抓官网 SSR 页面。`expect` 是页面**必须包含**的结构标记：只判 200 不够，
 * 导航页/错误页也会 200，解析出来是空的，最后悄悄退回接口序。
 * 顺序：缓存线路 → 当前线路（2 次）→ 镜像线路并发探测。
 */
async function fetchPageHtml(url, expect, tries = 2) {
  const origin = net.base().replace(/\/+$/, "");
  let last = "页面抓取失败";

  const cached = pageHostCached(origin);
  if (cached) {
    for (let i = 0; i < tries; i += 1) {
      if (i > 0) await new Promise((r) => setTimeout(r, 300));
      try {
        return await tryPage(withOrigin(url, cached), expect);
      } catch (e) {
        last = e.message;
      }
    }
  }

  for (let i = 0; i < tries; i += 1) {
    if (i > 0) await new Promise((r) => setTimeout(r, 300));
    try {
      const html = await tryPage(url, expect);
      rememberPageHost(origin, origin);
      return html;
    } catch (e) {
      last = e.message;
    }
  }

  const hosts = await pageHosts();
  // 探测用短超时：只想知道"哪条线路能出页面"，不必陪死线路等满 20 秒
  const results = await Promise.allSettled(
    hosts.map((h) => tryPage(withOrigin(url, h), expect, 8_000)),
  );
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].status === "fulfilled") {
      rememberPageHost(origin, hosts[i]);
      return results[i].value;
    }
  }
  throw new Error(last);
}

async function fetchOrderPage(url) {
  // 首页也有 data-track-item-id，不能拿它当判据；`data-panel-total` 只有原创/频道列表页才有
  return parseOrderPage(await fetchPageHtml(url, 'data-panel-total="'));
}

const origFill = new Map();

/**
 * 官网 `/original/`、`/original/duanju/`、`/original/manju/` 的展示顺序。
 *
 * 首屏只等第 1 页（1 个请求，~1s），剩余页在后台串行补进缓存再把新顺序给出，
 * 否则一次 9 页串行会把首屏拖到 7s 以上。
 */
export async function officialOriginalOrder(sub) {
  const origin = net.base();
  const key = `${origin}|${sub}`;
  const hit = origOrder.get(key);
  if (hit && Date.now() - hit.at < ORIG_ORDER_TTL) return hit.ids;

  const seg = sub === "duanju" ? "duanju/" : sub === "manju" ? "manju/" : "";
  const root = `${origin}/original/${seg}`;
  const url = (n) => (n === 1 ? root : `${root}${n}/`);

  const first = await fetchOrderPage(url(1));
  const ids = [...first.ids];
  const entry = { at: Date.now(), ids };
  origOrder.set(key, entry);

  const per = first.ids.length || 39;
  const pages = Math.min(Math.max(1, Math.ceil((first.total || per) / per)), ORIG_ORDER_FILL_PAGES);
  if (pages > 1 && !origFill.has(key)) {
    const job = (async () => {
      // 让首屏的接口请求先跑完：代理隧道并发有限，抢槽会把首屏从 1s 拖到 5s 以上
      await new Promise((r) => setTimeout(r, 1500));
      const seen = new Set(ids);
      for (let n = 2; n <= pages; n += 1) {
        const more = await fetchOrderPage(url(n)).catch(() => null);
        if (!more) continue;
        for (const id of more.ids) {
          if (seen.has(id)) continue;
          seen.add(id);
          entry.ids.push(id);
        }
      }
      entry.at = Date.now();
    })().finally(() => origFill.delete(key));
    origFill.set(key, job);
  }
  return ids;
}

/** 网络诊断用：把「官网顺序」这条链路的真实结果带出来（与 Rust 侧 `order_diag` 等价） */
export async function diagnoseOrder() {
  const origin = net.base();
  const out = { base: origin, page_hosts: await pageHosts().catch(() => []) };
  try {
    const first = await fetchOrderPage(`${origin}/original/`);
    out.original = { ok: true, ids: first.ids.length, total: first.total, first: first.ids.slice(0, 5) };
  } catch (e) {
    out.original = { ok: false, error: e?.message || String(e) };
  }
  try {
    const html = await fetchPageHtml(`${origin}/ranks/hot/`, "hg-rank-list");
    const items = parseRankPage(html);
    out.rank_hot = { ok: true, items: items.length, first: items.slice(0, 3).map((v) => v.video_id) };
  } catch (e) {
    out.rank_hot = { ok: false, error: e?.message || String(e) };
  }
  return out;
}

/** 按官网顺序重排：命中的按官网位置前置，官网有但接口没给的（已下线）自然跳过，其余保持接口原序追加 */
function applyOfficialOrder(list, ids) {
  if (!ids.length) return list;
  const pos = new Map();
  ids.forEach((id, i) => {
    if (!pos.has(id)) pos.set(id, i);
  });
  const head = [];
  const tail = [];
  for (const v of list) (pos.has(v.id) ? head : tail).push(v);
  head.sort((a, b) => pos.get(a.id) - pos.get(b.id));
  return [...head, ...tail];
}

/**
 * 短剧 / 漫剧频道页的展示顺序缓存。
 *
 * 官网一个频道页会把三档 tab 的列表**同时渲染**出来，用 hidden 区分：
 *   <div class="hg-card-grid is-active" data-channel-panel="hot" data-panel-total="1966">
 *   <div class="hg-card-grid"           data-channel-panel="latest" data-panel-total="1771" hidden>
 *   <div class="hg-card-grid"           data-channel-panel="random" data-panel-total="0"   hidden>
 * 所以必须按 `data-channel-panel` 取面板，取「第一个 grid」永远只能拿到 latest。
 *
 * 分页 URL 也不是同一个前缀：
 *   hot    → /{cate}/、/{cate}/hot/N/
 *   latest → /{cate}/、/{cate}/N/    （第 1 页藏在默认页的 hidden 面板里）
 *   random → /{cate}/random/、/{cate}/random/N/
 */
const CH_ORDER_TTL = 10 * 60 * 1000;
/** 最多补到第 80 页（官网 hot 51 / latest 46 / 新剧 68 页，够用且防结构变化时无限翻） */
const CH_ORDER_MAX_PAGES = 80;
const chOrder = new Map();

/** 前端子分类 → 官网面板名：最近更新 = latest、当前热播 = hot、精选推荐 = random */
const SUB_PANEL = { new: "latest", hot: "hot", random: "random" };

/** 频道 → 接口池路径（new 是全站 sort=new，不是分类路由） */
const CHANNEL_POOL_PATH = {
  "ai-duanju": "/api/videos/category/ai-duanju",
  "ai-manju": "/api/videos/category/ai-manju",
  new: "/api/videos?sort=new",
};

function channelPageUrl(cate, sub, n) {
  const panel = SUB_PANEL[sub] || "hot";
  if (panel === "random") return n === 1 ? `/${cate}/random/` : `/${cate}/random/${n}/`;
  if (panel === "hot") return n === 1 ? `/${cate}/` : `/${cate}/hot/${n}/`;
  return n === 1 ? `/${cate}/` : `/${cate}/${n}/`;
}

/** 解析指定面板：从该 grid 到分页器之间，容器外的推荐块不会被算进来 */
function parsePanel(html, panel) {
  const m = new RegExp(`data-channel-panel="${panel}" data-panel-total="(\\d+)"`).exec(html);
  if (!m) return { ids: [], total: 0 };
  const start = m.index;
  const nextGrid = html.indexOf('<div class="hg-card-grid', start + 10);
  const pager = html.indexOf("hg-channel-pager", start);
  let end = html.length;
  for (const v of [nextGrid, pager]) if (v > start && v < end) end = v;
  const ids = [];
  for (const x of html.slice(start, end).matchAll(/data-track-item-id="(\d+)"/g)) ids.push(Number(x[1]));
  return { ids, total: Number(m[1]) };
}

/**
 * 官网 `/newest`（新剧）是单档整页列表，容器没有 data-channel-panel，
 * 也没有 tab；直接取第一个 grid 到分页器之间的卡片，页数从分页器的 data-pages 取。
 */
function parseSingleGrid(html) {
  const start = html.indexOf('<div class="hg-card-grid');
  if (start < 0) return { ids: [], pages: 1 };
  const pager = html.indexOf("hg-channel-pager", start);
  const end = pager > start ? pager : html.length;
  const ids = [];
  for (const x of html.slice(start, end).matchAll(/data-track-item-id="(\d+)"/g)) ids.push(Number(x[1]));
  const pages = Number(/data-hg-pager-jump[^>]*data-pages="(\d+)"/.exec(html)?.[1]) || 1;
  return { ids, pages };
}

function channelOrderUrl(cate, sub, n) {
  if (cate === "new") return n === 1 ? "/newest" : `/newest/${n}/`;
  return channelPageUrl(cate, sub, n);
}

/** 抓一页官网顺序；代理隧道偶发 ECONNRESET，重试 + 换线路见 fetchPageHtml */
async function fetchChannelOrderPage(cate, sub, n) {
  // 新剧是单档整页列表（没有 data-channel-panel），用分页跳转标记区分首页
  const expect = cate === "new" ? "data-hg-pager-jump" : "data-channel-panel=";
  const html = await fetchPageHtml(net.base() + channelOrderUrl(cate, sub, n), expect);
  if (cate === "new") return parseSingleGrid(html);
  const p = parsePanel(html, SUB_PANEL[sub] || "hot");
  const per = p.ids.length || 39;
  const pages = Math.ceil((p.total || per) / per);
  return { ids: p.ids, pages: Math.min(Math.max(1, pages), CH_ORDER_MAX_PAGES) };
}

/**
 * 官网短剧 / 漫剧 / 新剧的展示顺序，**按需向后补页**。
 *
 * 官网这些列表各 46~68 页，代理下单页 1.5~3s，后台一次性抓完要一两分钟且经常断；
 * 而前端一次只需要 page*size 条。所以首次只抓第 1 页，翻页时再补，
 * 每次最多补 3 页，超出已覆盖范围才发起请求。
 */
export async function officialChannelOrder(cate, sub, need = 0) {
  const key = `${net.base()}|${cate}|${cate === "new" ? "newest" : SUB_PANEL[sub] || "hot"}`;
  let entry = chOrder.get(key);
  if (entry && Date.now() - entry.at >= CH_ORDER_TTL) entry = null;

  if (!entry) {
    const first = await fetchChannelOrderPage(cate, sub, 1);
    entry = {
      at: Date.now(),
      ids: [...first.ids],
      loaded: 1,
      pages: Math.min(Math.max(1, first.pages || 1), CH_ORDER_MAX_PAGES),
    };
    chOrder.set(key, entry);
  }

  while (entry.loaded < entry.pages && entry.ids.length < need) {
    const from = entry.loaded + 1;
    const batch = Math.min(3, entry.pages - entry.loaded);
    const results = await Promise.all(
      Array.from({ length: batch }, (_, i) =>
        fetchChannelOrderPage(cate, sub, from + i).catch(() => null),
      ),
    );
    // 并发返回不代表页序，按数组顺序合并；中途某页失败就停在这个页号，下次再试
    const seen = new Set(entry.ids);
    let ok = 0;
    while (ok < results.length && results[ok]?.ids.length) {
      for (const id of results[ok].ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        entry.ids.push(id);
      }
      ok += 1;
    }
    entry.loaded = from + ok - 1;
    entry.at = Date.now();
    if (!ok) break;
  }
  return entry.ids;
}

/**
 * 拉全量：接口单页最多给 200 条（传更大也只回 200），按 total 算页数后并发拉。
 * 原创池 317 条 = 2 页；短剧池 1966 条 = 10 页。
 */
/** 单个接口页；失败重试一次（代理隧道偶发 ECONNRESET，整批并发时更容易断） */
async function apiPage(ctx, url, tries = 2) {
  for (let i = 0; i < tries; i += 1) {
    try {
      return await apiGet(ctx, url);
    } catch {
      if (i === tries - 1) return null;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return null;
}

async function fetchAllPages(ctx, path, size = 200) {
  const url = (page) => `${path}${path.includes("?") ? "&" : "?"}page=${page}&size=${size}`;
  const first = await apiGet(ctx, url(1));
  const byId = new Map();
  for (const v of Array.isArray(first?.items) ? first.items : []) byId.set(v.id, v);
  const total = Number(first?.pagination?.total) || byId.size;
  // 加密网关固定单页 100 条（传 200 也只回 100），页数必须按它回传的 size 算
  const per = Number(first?.pagination?.size) || size;
  const pages = Math.min(Math.max(1, Math.ceil(total / per)), 20);
  const BATCH = 5;
  for (let start = 2; start <= pages; start += BATCH) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(BATCH, pages - start + 1) }, (_, i) => apiPage(ctx, url(start + i))),
    );
    for (const v of batch) for (const item of Array.isArray(v?.items) ? v.items : []) byId.set(item.id, item);
  }
  return [...byId.values()];
}

async function originalPoolData(ctx) {
  if (origPool.all.length && Date.now() - origPool.at < ORIG_TTL) return origPool;
  const [all, manju] = await Promise.all([
    fetchAllPages(ctx, "/api/videos?is_original=1"),
    fetchAllPages(ctx, "/api/videos/category/ai-manju"),
  ]);
  origPool = { at: Date.now(), all, manju: new Set(manju.map((v) => v.id)) };
  return origPool;
}

/**
 * 原创列表：先用 is_original + ai-manju 集合切出总池（与官网页面命中率 100%），
 * 再按官网 SSR 的展示顺序重排 —— 官网首屏是运营编排，只有页面本身能给出这个顺序。
 */
async function originalPage(ctx, sub, page, size) {
  // 池与页面顺序并行拉：两者互不依赖，串行会白等一个网络往返
  const [pool, order] = await Promise.all([
    originalPoolData(ctx),
    officialOriginalOrder(sub).catch(() => []),
  ]);
  const baseList =
    sub === "manju"
      ? pool.all.filter((v) => pool.manju.has(v.id))
      : sub === "duanju"
        ? pool.all.filter((v) => !pool.manju.has(v.id))
        : pool.all;

  const list = applyOfficialOrder(baseList, order);

  const start = (page - 1) * size;
  return {
    items: list.slice(start, start + size),
    pagination: { page, size, total: list.length, pages: Math.max(1, Math.ceil(list.length / size)) },
  };
}

/**
 * 短剧 / 漫剧 / 新剧的接口池（顺序无用，只用来补详情字段）。
 *
 * 网关固定单页 100 条，1966 条要 20 页。首屏只等前 2 页（实测前 200 条已覆盖
 * 官网第 1 页），之后**按需**继续补：官网顺序里前 need 条只要还有 id
 * 不在池里，才再拉 3 页 —— 避免一进频道就把 20 页全拉一遍。
 */
const CH_POOL_TTL = 5 * 60 * 1000;
const chPool = new Map();

function channelPoolQuery(cate) {
  const path = CHANNEL_POOL_PATH[cate] || `/api/videos/category/${cate}`;
  return (p) => `${path}${path.includes("?") ? "&" : "?"}page=${p}&size=100`;
}

async function channelPoolData(ctx, cate) {
  const key = `${net.base()}|${cate}`;
  const hit = chPool.get(key);
  if (hit && Date.now() - hit.at < CH_POOL_TTL) return hit;

  const url = channelPoolQuery(cate);
  const [first, second] = await Promise.all([apiPage(ctx, url(1)), apiPage(ctx, url(2))]);
  if (!first) throw new Error("接口不可用");

  const items = new Map();
  for (const v of [...(first.items || []), ...(second?.items || [])]) items.set(v.id, v);
  const total = Number(first.pagination?.total) || items.size;
  const per = Number(first.pagination?.size) || 100;
  const pages = Math.min(Math.max(1, Math.ceil(total / per)), 20);

  const entry = {
    at: Date.now(),
    items,
    total,
    pages,
    loaded: second?.items?.length ? 2 : 1,
    full: pages <= 2,
    pending: Promise.resolve(),
  };
  chPool.set(key, entry);
  return entry;
}

/** 池里补到「官网前 need 条都有详情」为止；并发请求排队，避免重复拉同一批页 */
async function channelPoolEnsure(ctx, cate, ids) {
  const entry = await channelPoolData(ctx, cate);
  const run = async () => {
    const url = channelPoolQuery(cate);
    while (!entry.full && entry.loaded < entry.pages) {
      if (!ids.some((id) => !entry.items.has(id))) break;
      const from = entry.loaded + 1;
      const batch = Math.min(3, entry.pages - entry.loaded);
      const results = await Promise.all(
        Array.from({ length: batch }, (_, i) => apiPage(ctx, url(from + i))),
      );
      let ok = 0;
      while (ok < results.length && Array.isArray(results[ok]?.items)) {
        for (const v of results[ok].items) if (!entry.items.has(v.id)) entry.items.set(v.id, v);
        ok += 1;
      }
      entry.loaded = Math.min(entry.pages, from + ok - 1);
      if (!ok) break;
      if (entry.loaded >= entry.pages) entry.full = true;
      entry.at = Date.now();
    }
    return entry;
  };
  const job = entry.pending.then(run, run);
  entry.pending = job.catch(() => {});
  return job;
}

/**
 * 短剧 / 漫剧列表：接口拿详情池，官网页面拿顺序。
 * 官网这三档的 SSR 顺序与接口 sort=new / 默认 / sort=random 都对不上（首屏是运营编排），
 * 只有页面本身是准确来源。
 */
async function channelPage(ctx, cate, sub, page, size) {
  const need = page * size;
  const [order] = await Promise.all([officialChannelOrder(cate, sub, need).catch(() => [])]);
  const pool = await channelPoolEnsure(ctx, cate, order.slice(0, need));
  const list = applyOfficialOrder([...pool.items.values()], order);
  const start = (page - 1) * size;
  // total 用接口总数：池还在按需补页时也不会让前端分页条忽大忽小
  const total = Math.max(list.length, pool.total);
  return {
    items: list.slice(start, start + size),
    pagination: { page, size, total, pages: Math.max(1, Math.ceil(total / size)) },
  };
}

/**
 * 频道 → 上游列表路由（声明式）：官网新增频道不用改代码，自动落到默认的
 * `/api/videos/category/{cate}`；只有接口形态特殊的频道才需要加一行。
 */
const CATEGORY_ROUTES = {
  // 官网 /original/ 独立页：官方 is_original 过滤器（子分类在本地按漫剧集合切分）
  original: { path: "/api/videos?is_original=1", splitOriginal: true },
  // 官网 /newest 独立页：单档整页列表，顺序也来自页面本身
  new: { path: "/api/videos?sort=new", channelPool: true },
  // 官网短剧/漫剧：一个页面同时渲染 latest/hot/random 三个面板
  "ai-duanju": { path: "/api/videos/category/ai-duanju", channelPool: true },
  "ai-manju": { path: "/api/videos/category/ai-manju", channelPool: true },
  // 官网老版「长视频」频道：独立列表接口，结构同 items + pagination
  long: { path: "/api/videos/long" },
};

/** 频道内子分类 → 排序参数（仅作官网抓取失败时的兜底）：最近更新 = new，精选推荐 = random */
const SUB_SORT = { new: "&sort=new", random: "&sort=random" };

export async function api_category(args, ctx) {
  const cate = String(args?.cate ?? "");
  const sub = String(args?.sub ?? "");
  const page = Number(args?.page) || 1;
  const size = Number(args?.size) || 20;

  const spec = CATEGORY_ROUTES[cate];
  if (!spec) {
    // 官网新增的未知频道：默认按分类列表接口透传，零代码跟随
    return apiGet(ctx, `/api/videos/category/${cate}?page=${page}&size=${size}`);
  }
  // 原创频道三档（全部/短剧/漫剧）都要按官网页面顺序排，所以统一走本地池
  if (spec.splitOriginal) {
    return originalPage(ctx, sub || "all", page, size);
  }
  // 短剧/漫剧三档 + 新剧：顺序只能从官网页面抓
  if (spec.channelPool) {
    try {
      return await channelPage(ctx, cate, sub || (cate === "new" ? "new" : "hot"), page, size);
    } catch {
      /* 官网改版 / 网络失败：退回接口排序，至少保证有内容 */
    }
  }
  const extra = SUB_SORT[sub] || "";
  const joiner = spec.path.includes("?") ? "&" : "?";
  return apiGet(ctx, `${spec.path}${joiner}page=${page}&size=${size}${extra}`);
}

export async function api_categories() {
  try {
    return await lines.publicCategories();
  } catch {
    return lines.fallbackCategories();
  }
}

/* ───────────────────────── 排行榜 ───────────────────────── */

const RANK_TTL = 5 * 60 * 1000;
const rankCache = new Map();

function textOfClass(block, cls) {
  const m = new RegExp(`class="${cls}"[^>]*>([^<]*)<`).exec(block);
  return m ? m[1].trim() : "";
}

/**
 * 官网 `/ranks/{hot|recommend|potential}/` 的 SSR 榜单。
 *
 * 热播榜是两套数据：接口 `/api/ranks/hot` 只按「热力指数」给 20 条，
 * 页面按「实时热度」排且集合都不同 —— 要跟官网一致只能以页面为准。
 * 页面里每条自带标题/封面/标签/评分/指数，不需要再逐条查详情。
 */
function parseRankPage(html) {
  const start = html.indexOf('<div class="hg-rank-list"');
  if (start < 0) return [];
  const items = [];
  for (const block of html.slice(start).split('<div class="hg-rank-item"').slice(1)) {
    const id = Number(/data-track-id="(\d+)"/.exec(block)?.[1]);
    if (!id) continue;
    const epText = textOfClass(block, "hg-rank-item__ep");
    const tagsSeg = /class="hg-rank-item__tags"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1] || "";
    const scoreSeg = /class="hg-rank-item__score"[^>]*>([\s\S]*?)<\/span>/.exec(block)?.[1] || "";
    items.push({
      rank: items.length + 1,
      video_id: id,
      title: /data-track-title="([^"]*)"/.exec(block)?.[1] || "",
      cover: /data-src="([^"]+)"/.exec(block)?.[1] || "",
      cate_name: /data-track-type-name="([^"]*)"/.exec(block)?.[1] || "",
      tags: [...tagsSeg.matchAll(/<a href="\/tag\/[^"]*">([^<]+)<\/a>/g)].map((m) => m[1].trim()).filter(Boolean),
      score: Number(/([\d.]+)\s*分/.exec(scoreSeg)?.[1]) || 0,
      metric_label: textOfClass(block, "hg-rank-item__heat-label"),
      metric_value: countFromText(textOfClass(block, "hg-rank-item__heat-value")),
      episode_count: Number(/(\d+)\s*集/.exec(epText)?.[1]) || 0,
      is_finished: /全\s*\d+\s*集/.test(epText),
    });
  }
  return items;
}

export async function api_rank(args, ctx) {
  const kind = ["recommend", "potential"].includes(String(args?.kind)) ? String(args.kind) : "hot";
  const key = `${net.base()}|${kind}`;
  const hit = rankCache.get(key);
  if (hit && Date.now() - hit.at < RANK_TTL) return hit.data;

  try {
    const html = await fetchPageHtml(`${net.base()}/ranks/${kind}/`, "hg-rank-list");
    const items = parseRankPage(html);
    if (!items.length) throw new Error("榜单页没有可解析的条目");
    const data = { type: kind, items };
    rankCache.set(key, { at: Date.now(), data });
    return data;
  } catch {
    // 官网改版 / 网络失败：退回接口原始榜单，至少不是空的
    return apiGet(ctx, `/api/ranks/${kind}`);
  }
}

export async function api_search(args, ctx) {
  const q = new URLSearchParams({ q: String(args?.q ?? "") }).toString();
  return apiGet(ctx, `/api/search?${q}&page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`);
}

export async function api_posts(args, ctx) {
  return apiGet(ctx, `/api/posts?page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`);
}

export async function api_post(args, ctx) {
  return apiGet(ctx, `/api/posts/${Number(args?.id)}`);
}

export async function api_video(args, ctx) {
  return apiGet(ctx, `/api/videos/${Number(args?.id)}`);
}

function nonEmpty(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** `streams.{main,hevc}` 回填到旧字段，保持前端取流逻辑不变 */
export function normalizePlayInfo(info) {
  if (!info || typeof info !== "object") return info;
  const main = nonEmpty(info?.streams?.main);
  const hevc = nonEmpty(info?.streams?.hevc);
  for (const [field, stream] of [
    ["video_url", main],
    ["video_url_hevc", hevc],
  ]) {
    if (stream && !nonEmpty(info[field])) info[field] = stream;
  }
  return info;
}

function hasPlayUrl(info) {
  return Boolean(info && nonEmpty(info.video_url));
}

export async function api_play(args, ctx) {
  const id = Number(args?.id);
  const ep = Number(args?.ep) || 1;

  let primary;
  let primaryError;
  try {
    primary = normalizePlayInfo(
      await apiPost(ctx, `/api/videos/${id}/episodes/${ep}/playback`, {}),
    );
    if (hasPlayUrl(primary)) return primary;
  } catch (e) {
    primaryError = e;
  }

  try {
    const legacy = normalizePlayInfo(
      await apiGet(ctx, `/api/videos/${id}/play?ep=${ep}&page_texts=0`),
    );
    if (hasPlayUrl(legacy) || primaryError) return legacy;
    return primary ?? legacy;
  } catch {
    if (primary !== undefined) return primary;
    throw primaryError ?? new Error("播放接口不可用");
  }
}

export async function api_comments(args, ctx) {
  return apiGet(
    ctx,
    `/api/videos/${Number(args?.id)}/comments?ep=${Number(args?.ep) || 1}&page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`,
  );
}

export async function api_comment_send(args, ctx) {
  const id = Number(args?.id);
  const ep = Number(args?.ep) || 1;
  const body = { text: String(args?.text ?? "") };
  const replyId = args?.replyId == null ? null : Number(args.replyId);
  if (replyId != null && replyId > 0) {
    body.reply_id = replyId;
    return apiAuthed(ctx, "POST", `/api/videos/${id}/comments`, body);
  }
  return apiAuthed(ctx, "POST", `/api/videos/${id}/comments?ep=${ep}`, body);
}

export async function api_like(args, ctx) {
  const method = args?.on ? "POST" : "DELETE";
  return apiAuthed(ctx, method, `/api/videos/${Number(args?.id)}/like?ep=${Number(args?.ep) || 1}`);
}

export async function api_collect(args, ctx) {
  const method = args?.on ? "POST" : "DELETE";
  return apiAuthed(ctx, method, `/api/videos/${Number(args?.id)}/collect`);
}

export async function api_follow(args, ctx) {
  const method = args?.on ? "POST" : "DELETE";
  return apiAuthed(ctx, method, `/api/users/${Number(args?.uid)}/follow`);
}

export async function cache_clear() {
  media.clearCaches();
  return null;
}

export async function api_post_like(args, ctx) {
  const method = args?.on ? "POST" : "DELETE";
  return apiAuthed(ctx, method, `/api/posts/${Number(args?.id)}/like`);
}

export async function api_post_collect(args, ctx) {
  const method = args?.on ? "POST" : "DELETE";
  return apiAuthed(ctx, method, `/api/posts/${Number(args?.id)}/collect`);
}

export async function api_post_comments(args, ctx) {
  return apiGet(
    ctx,
    `/api/posts/${Number(args?.id)}/comments?page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`,
  );
}

export const handlers = {
  app_boot,
  security_set,
  debug_log,
  net_diag,
  line_state,
  line_set,
  line_mirrors,
  line_probe,
  line_refresh,
  check_update,
  open_url,
  set_orientation,
  license_status,
  license_activate,
  playback_log_status,
  playback_log_set,
  playback_log_read,
  playback_log_write,
  api_login,
  api_register,
  api_logout,
  api_me,
  api_feed,
  api_category,
  api_categories,
  api_rank,
  api_search,
  api_posts,
  api_post,
  api_video,
  api_play,
  api_comments,
  api_comment_send,
  api_like,
  api_collect,
  api_follow,
  cache_clear,
  api_post_like,
  api_post_collect,
  api_post_comments,
};
