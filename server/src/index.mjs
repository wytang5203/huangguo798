/**
 * HGhub Web 服务端入口。
 *
 *   GET  /hg/img?u= /hg/hls?u= /hg/seg?u=   媒体代理（封面解密、m3u8 改写、分片透传）
 *   POST /rpc/:cmd                          业务命令（对应 Tauri invoke）
 *   GET  /*                                 前端静态资源（dist/，SPA fallback）
 *
 * 启动：node server/src/index.mjs
 * 环境变量：PORT / HOST / HGHUB_PROXY / HGHUB_LICENSE_CODES / HGHUB_DEBUG
 */
import fs from "node:fs";
import http from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { DIST_DIR, HOST, PORT, SESSION_COOKIE, DATA_DIR } from "./config.mjs";
import * as net from "./net.mjs";
import * as lines from "./lines.mjs";
import * as media from "./media.mjs";
import * as session from "./session.mjs";
import * as playbackLog from "./playbackLog.mjs";
import * as license from "./license.mjs";
import { handlers } from "./commands.mjs";

const MAX_BODY = 1024 * 1024;
const COOKIE_MAX_AGE = 7 * 24 * 3600;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function debug(...args) {
  if (process.env.HGHUB_DEBUG) console.log("[web]", ...args);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendMedia(res, result) {
  res.writeHead(result.status, {
    ...result.headers,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(result.body);
}

/* ───────────────────────── RPC ───────────────────────── */

function setSessionCookie(res, ctx) {
  if (!ctx.isNew) return;
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${ctx.sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`,
  );
}

async function handleRpc(req, res, cmd, ctx) {
  let args = {};
  try {
    const raw = await readBody(req);
    if (raw.length) args = JSON.parse(raw.toString("utf8"));
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("参数必须是对象");
  } catch (e) {
    sendJson(res, 400, { ok: false, error: `请求参数无效：${e.message}` });
    return;
  }

  const fn = handlers[cmd];
  if (!fn) {
    sendJson(res, 404, { ok: false, error: `未实现的命令：${cmd}` });
    return;
  }

  // 未激活直接拒绝，避免绕过前端门禁直接打业务 API
  if (!license.allow(cmd, ctx.sid)) {
    setSessionCookie(res, ctx);
    sendJson(res, 403, { ok: false, error: "未激活：请输入激活码" });
    return;
  }

  const started = Date.now();
  try {
    const data = await fn(args, ctx);
    setSessionCookie(res, ctx);
    sendJson(res, 200, { ok: true, data: data === undefined ? null : data });
  } catch (e) {
    const message = e?.message || String(e);
    playbackLog.record("rpc.error", { cmd, error: playbackLog.errorKind(message) });
    if (/^401/.test(message)) {
      session.clear(ctx.sid);
      sendJson(res, 401, { ok: false, error: "401" });
    } else {
      sendJson(res, 200, { ok: false, error: message });
    }
  } finally {
    debug(`rpc ${cmd} ${Date.now() - started}ms`);
  }
}

/* ───────────────────────── 静态资源 ───────────────────────── */

function safeDistPath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const rel = normalize(decoded).replace(/^([/\\])+/, "");
  const full = resolve(join(DIST_DIR, rel));
  if (!full.startsWith(resolve(DIST_DIR))) return null;
  return full;
}

async function serveStatic(req, res, urlPath) {
  if (!fs.existsSync(DIST_DIR)) {
    sendJson(res, 503, {
      ok: false,
      error: "前端尚未构建：请先执行 pnpm build，或使用 pnpm web:dev（Vite 代理模式）",
    });
    return;
  }

  let file = safeDistPath(urlPath);
  if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const body = fs.readFileSync(file);
    res.writeHead(200, {
      "Content-Type": MIME[extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": body.length,
      "Cache-Control": file.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
    });
    res.end(body);
    return;
  }

  // SPA fallback
  const indexFile = join(DIST_DIR, "index.html");
  if (fs.existsSync(indexFile)) {
    const body = fs.readFileSync(indexFile);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
    });
    res.end(body);
    return;
  }

  sendJson(res, 404, { ok: false, error: "not found" });
}

/* ───────────────────────── 服务 ───────────────────────── */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  // 统一固定浏览器身份：页面加载时就下发 sid。
  // 否则首屏并发的多个 RPC 会各自生成不同 sid，激活状态可能写到另一个身份上。
  const cookies = parseCookies(req.headers.cookie);
  let sid = cookies[SESSION_COOKIE];
  let isNew = false;
  if (!session.validSid(sid)) {
    sid = session.newSid();
    isNew = true;
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`,
    );
  }
  const ctx = { sid, isNew };

  try {
    if (url.pathname.startsWith("/hg/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "method not allowed" });
        return;
      }
      const result = await media.handle(url.pathname.slice(3), url.search.slice(1), "/hg");
      if (req.method === "HEAD") {
        res.writeHead(result.status, { ...result.headers, "Content-Length": result.headers["Content-Length"] });
        res.end();
        return;
      }
      sendMedia(res, result);
      return;
    }

    if (url.pathname.startsWith("/rpc/") && req.method === "POST") {
      const cmd = decodeURIComponent(url.pathname.slice("/rpc/".length));
      await handleRpc(req, res, cmd, ctx);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res, url.pathname);
      return;
    }

    sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    console.error("[web] 未捕获异常:", e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: e?.message || "服务端异常" });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;

/**
 * 启动时的线路自愈：line.json 缺失或线路失效时，`net.base()` 会退回地址发布页
 * （`hgai10.com`，没有 /api），所有业务请求都会 404。这里探一次，不通就从发布页
 * 重新解析可用镜像并落盘，避免新装 / 清数据后「分类空、首页空」。
 */
async function healBase() {
  const origin = net.base();
  try {
    await lines.probeApi(origin);
    return;
  } catch {
    /* 当前线路不可用，去发布页找一条 */
  }
  try {
    const r = await lines.refresh();
    // 优先国内镜像；固定线路里的「备用线路」需要代理，只在没有镜像可用时才选它
    const ok = (Array.isArray(r?.probes) ? r.probes : []).filter((p) => p.ok);
    const mirror = ok.find((p) => !/huangguoai\.com|hgai10\.com/.test(p.url));
    const picked = mirror?.url || r?.picked;
    if (picked && picked !== origin) {
      net.setBase(picked);
      console.log(`线路自愈: ${origin} -> ${picked}`);
    } else if (!picked) {
      console.warn("线路自愈失败：发布页与镜像都没探到可用线路");
    }
  } catch (e) {
    console.warn(`线路自愈失败: ${e?.message || e}`);
  }
}

function start() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  net.bind();
  session.bind();
  playbackLog.bind();

  server.listen(PORT, HOST, () => {
    console.log(`HGhub Web 已启动: http://${HOST}:${PORT}`);
    console.log(`上游线路: ${net.base()}`);
    console.log(`前端目录: ${DIST_DIR}`);
    console.log(`激活码: ${license.describe()}`);
    if (net.proxySummary()) console.log(`代理: ${net.proxySummary()}`);
    if (!fs.existsSync(DIST_DIR)) {
      console.log("提示：dist/ 不存在，开发模式请让 Vite 代理 /rpc 与 /hg，或先执行 pnpm build。");
    }
    void healBase();
  });
}

start();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    console.log(`\n收到 ${signal}，正在关闭…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}
