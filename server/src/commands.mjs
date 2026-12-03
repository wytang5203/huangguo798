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

export async function api_feed(args, ctx) {
  return apiGet(ctx, `/api/videos?page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`);
}

export async function api_category(args, ctx) {
  const cate = String(args?.cate ?? "");
  return apiGet(
    ctx,
    `/api/videos/category/${cate}?page=${Number(args?.page) || 1}&size=${Number(args?.size) || 20}`,
  );
}

export async function api_categories() {
  try {
    return await lines.publicCategories();
  } catch {
    return lines.fallbackCategories();
  }
}

export async function api_rank(args, ctx) {
  const kind = ["recommend", "potential"].includes(String(args?.kind)) ? String(args.kind) : "hot";
  return apiGet(ctx, `/api/ranks/${kind}`);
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
