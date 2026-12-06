/**
 * 网络层：移植自 src-tauri/src/net.rs。
 *
 * 与桌面端的差别：
 *  - 代理优先读 HGHUB_PROXY / HTTPS_PROXY，未配置时自动读取 Windows 系统代理（同桌面端）；
 *  - 线路配置落在 server/data/line.json；
 *  - reqwest 的 `Response` 换成 { status, headers, body: Buffer }。
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { DEFAULT_BASE, DATA_DIR, USER_AGENT } from "./config.mjs";
import { routeScope, send as edgeSend } from "./edge.mjs";

export { DEFAULT_BASE };

const LINE_FILE = join(DATA_DIR, "line.json");
const SECURITY_FILE = join(DATA_DIR, "security.json");

let currentBase = DEFAULT_BASE;
let strictSecurity = true;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch (e) {
    console.error(`[net] 写入 ${file} 失败: ${e.message}`);
  }
}

/** 启动时恢复上次选择的线路与安全模式（旧导航页 / 旧主站回落为新默认 hgai10.com） */
export function bind() {
  const saved = readJson(LINE_FILE);
  const base = saved?.base ? normalizeBase(saved.base) : null;
  const legacy = base === "https://huangguoai.ai" || base === "https://huangguoai.com";
  if (base && !legacy) currentBase = base;

  const sec = readJson(SECURITY_FILE);
  if (typeof sec?.strict === "boolean") strictSecurity = sec.strict;

  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function base() {
  return currentBase;
}

export function strictSecurityEnabled() {
  return strictSecurity;
}

export function setStrictSecurity(strict) {
  strictSecurity = Boolean(strict);
  writeJson(SECURITY_FILE, { strict: strictSecurity });
  return strictSecurity;
}

/** 线路必须是纯 HTTPS origin：不允许路径、认证、查询串或片段，且禁止内网地址 */
export function normalizeBase(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== "https:") return null;
    if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) return null;
    if (isPrivateHost(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function trustedAuthOrigin(origin) {
  // 默认主站 hgai10.com 与老主站 huangguoai.com 都可信（与 Rust 端 net.rs 保持一致）
  return origin === DEFAULT_BASE || origin === "https://huangguoai.com";
}

export function setBase(url) {
  const next = normalizeBase(url);
  if (!next) throw new Error("线路地址无效（需要纯 HTTPS 站点地址，禁止内网）");
  currentBase = next;
  writeJson(LINE_FILE, { base: next });
  return next;
}

/**
 * 换线后清掉与线路相关的进程内缓存（目前只有代理探测结果）。
 * 连接不复用（Agent keepAlive:false），所以不需要额外的 socket 清理。
 */
export function clearSessions() {
  systemProxyCache = { at: 0, value: null };
}

/* ───────────────────────── 地址策略 ───────────────────────── */

const PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\./,
];

function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0") return true;
  if (PRIVATE_V4.some((re) => re.test(h))) return true;
  if (/^(fc|fd|fe80)/.test(h) && h.includes(":")) return true;
  return false;
}

/** 只允许 http/https 的外网地址（对应 network_policy::parse_target） */
export function parseTarget(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    throw new Error("URL 格式无效");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("只允许 http/https 地址");
  }
  if (isPrivateHost(u.hostname)) {
    throw new Error("禁止访问内网地址");
  }
  return u;
}

/* ───────────────────────── HTTP ───────────────────────── */

/**
 * 代理优先级：HGHUB_PROXY → 环境变量 → Windows 系统代理（与桌面端一致）。
 * Node 的 fetch 不读系统代理，这里从注册表嗅探一次并缓存 5 秒，
 * 这样用户开关代理软件后不必重启服务。
 */
let systemProxyCache = { at: 0, value: null };

function readWindowsSystemProxy() {
  if (process.platform !== "win32") return null;
  if (Date.now() - systemProxyCache.at < 5_000) return systemProxyCache.value;

  let value = null;
  try {
    const out = execFileSync(
      "reg",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 3_000 },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    const server = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out)?.[1] || "";
    if (enabled && server) {
      // 可能形如 "http=127.0.0.1:7890;https=127.0.0.1:7890" 或 "127.0.0.1:7890"
      let candidate = server;
      if (server.includes("=")) {
        const pairs = server.split(";");
        const pick =
          pairs.find((p) => /^https=/i.test(p)) ||
          pairs.find((p) => /^http=/i.test(p)) ||
          pairs[0];
        candidate = (pick || "").split("=")[1] || "";
      }
      candidate = candidate.trim();
      if (candidate && !/^socks/i.test(candidate)) {
        value = candidate.includes("://") ? candidate : `http://${candidate}`;
      }
    }
  } catch {
    value = null;
  }

  systemProxyCache = { at: Date.now(), value };
  return value;
}

function proxyUrl() {
  const raw =
    process.env.HGHUB_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    readWindowsSystemProxy() ||
    "";
  const v = raw.trim();
  if (!v) return null;
  try {
    return new URL(v);
  } catch {
    console.error("[net] 代理地址无法解析，已忽略:", v);
    return null;
  }
}

export function proxySummary() {
  const p = proxyUrl();
  if (!p) return null;
  return `${p.protocol}//${p.hostname}:${p.port || (p.protocol === "https:" ? 443 : 80)}`;
}

function errText(e) {
  const code = e?.cause?.code || e?.code || "";
  const msg = e?.message || String(e);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns error：域名解析失败";
  if (code === "ECONNREFUSED") return "connection refused（连接被拒绝）";
  if (code === "ECONNRESET" || code === "EPIPE") return "connection reset（连接被重置）";
  if (code === "ETIMEDOUT" || e?.name === "TimeoutError" || e?.name === "AbortError") {
    return "请求超时（operation timed out）";
  }
  if (/CERT|SSL|TLS/i.test(code) || /certificate|self.signed/i.test(msg)) {
    return `证书错误：${msg}`;
  }
  return msg;
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve(Buffer.concat(chunks)));
    res.on("error", (e) => reject(e));
  });
}

function baseHeaders(extra = {}) {
  return {
    "User-Agent": USER_AGENT,
    Accept: "*/*",
    "Accept-Encoding": "identity",
    ...extra,
  };
}

/**
 * 代理隧道并发上限。
 *
 * 桌面端用 reqwest，自带连接池，几十个并发请求只会复用少量连接；
 * 这里每个请求都要新建一条 CONNECT 隧道 + TLS 握手，本地代理（Clash 等）
 * 在并发隧道过多时会直接断开握手，报
 * `Client network socket disconnected before secure TLS connection was established`。
 * 页面首屏一次会并发 30+ 个请求（分类 + 吃瓜 + 封面），必须限流。
 */
const PROXY_CONCURRENCY = 8;
let proxyActive = 0;
const proxyQueue = [];

function acquireProxySlot() {
  if (proxyActive < PROXY_CONCURRENCY) {
    proxyActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => proxyQueue.push(resolve));
}

function releaseProxySlot() {
  const next = proxyQueue.shift();
  if (next) next();
  else proxyActive -= 1;
}

/** 走系统/环境变量代理：CONNECT 隧道 + tls（带并发限流） */
function proxyRequestOnce(url, options) {
  return acquireProxySlot()
    .then(() => proxyRequestOnceInner(url, options))
    .finally(() => releaseProxySlot());
}

function proxyRequestOnceInner(url, { method, headers, body, timeout }) {
  const proxy = proxyUrl();
  if (!proxy) throw new Error("未配置代理");
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const isHttps = target.protocol === "https:";
    const port = Number(target.port || (isHttps ? 443 : 80));
    const deadline = setTimeout(() => {
      reject(new Error("请求超时（operation timed out）"));
    }, timeout);
    const fail = (e) => {
      clearTimeout(deadline);
      reject(e);
    };

    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)),
      method: "CONNECT",
      path: `${target.hostname}:${port}`,
      headers: {
        Host: `${target.hostname}:${port}`,
        "Proxy-Connection": "keep-alive",
        ...(proxy.username
          ? {
              "Proxy-Authorization": `Basic ${Buffer.from(
                `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
              ).toString("base64")}`,
            }
          : {}),
      },
    });

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`));
        return;
      }

      const requestOptions = {
        host: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: baseHeaders({ Host: target.host, ...headers }),
        timeout,
      };

      const onResponse = (resp) => {
        collect(resp)
          .then((buf) => {
            clearTimeout(deadline);
            resolve({ status: resp.statusCode || 0, headers: resp.headers, body: buf });
          })
          .catch(fail);
      };

      // 把 CONNECT 隧道包装成一次性 Agent：DNS 由代理完成，绝不复用 socket
      const tunneled = isHttps
        ? tls.connect({ socket, servername: target.hostname })
        : socket;
      const agent = isHttps
        ? new https.Agent({ keepAlive: false })
        : new http.Agent({ keepAlive: false });
      agent.createConnection = () => tunneled;

      const req = isHttps
        ? https.request({ ...requestOptions, agent }, onResponse)
        : http.request({ ...requestOptions, agent }, onResponse);
      req.on("error", fail);
      req.on("timeout", () => {
        req.destroy();
        fail(new Error("请求超时（operation timed out）"));
      });
      if (body) req.write(body);
      req.end();
    });

    connectReq.on("error", (e) => fail(new Error(`代理连接失败：${errText(e)}`)));
    connectReq.setTimeout(timeout, () => {
      connectReq.destroy();
      fail(new Error("请求超时（operation timed out）"));
    });
    connectReq.end();
  });
}

/** 单次请求（不跟随重定向），返回 { status, headers, body: Buffer } */
export async function requestOnce(rawUrl, options = {}) {
  const {
    method = "GET",
    headers = {},
    body = null,
    timeout = 20_000,
  } = options;

  const target = parseTarget(rawUrl).toString();
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));

  if (proxyUrl()) {
    return proxyRequestOnce(target, { method, headers, body: payload, timeout });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(target, {
      method,
      headers: baseHeaders({ ...headers, ...(payload ? { "Content-Length": String(payload.length) } : {}) }),
      body: payload,
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: buf,
    };
  } catch (e) {
    throw new Error(errText(e));
  } finally {
    clearTimeout(timer);
  }
}

/** 跟随重定向（最多 5 跳，逐跳校验目标） */
export async function request(rawUrl, options = {}) {
  let next = parseTarget(rawUrl);
  for (let hop = 0; hop <= 5; hop += 1) {
    const res = await requestOnce(next.toString(), options);
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.location;
    if (!location) throw new Error("重定向缺少有效 Location");
    if (hop === 5) throw new Error("重定向次数超过限制");
    next = parseTarget(new URL(location, next).toString());
  }
  throw new Error("重定向次数超过限制");
}

export function textOf(res) {
  return res.body.toString("utf8");
}

export function jsonOf(res) {
  const text = textOf(res);
  return JSON.parse(text);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 3 次重试：仅对网络类瞬时错误重试 */
export async function withRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const msg = e?.message || String(e);
      const terminal = /HTTP 4\d\d|HTTP 5\d\d\b|401|禁止|不支持|格式无效/.test(msg);
      if (terminal || i === attempts - 1) break;
      await sleep(300 * (i + 1));
    }
  }
  throw last;
}

export async function get(rawUrl, timeout = 20_000, accept = null, referer = null) {
  const headers = {};
  if (accept) headers.Accept = accept;
  if (referer) headers.Referer = referer;
  return request(rawUrl, { method: "GET", headers, timeout });
}

export async function getDirectFirst(rawUrl, timeout = 10_000) {
  // 服务端没有“系统代理”概念：配置了代理就直连优先失败后走代理，未配置则只有一次请求。
  try {
    const direct = await get(rawUrl, timeout);
    if (direct.status >= 200 && direct.status < 300) return direct;
    return direct;
  } catch (e) {
    if (!proxyUrl()) throw e;
    return get(rawUrl, timeout);
  }
}

/** 拉原始字节（图片 / m3u8 / 分片），带重试与防盗链 Referer */
export async function fetchBytes(url) {
  const referer = `${base()}/`;
  return withRetry(async () => {
    const res = await get(url, 20_000, null, referer);
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    const ctype = res.headers["content-type"] || null;
    return { contentType: ctype, bytes: res.body };
  });
}

/* ───────────────────────── 加密网关请求 ───────────────────────── */

/** 发送 JSON POST 到边缘网关，返回 { status, text, headers } */
export async function postJsonRaw(url, timeout, jsonBody, extraHeaders = [], referer = "") {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...(referer ? { Referer: referer } : {}),
  };
  for (const [k, v] of extraHeaders) headers[k] = v;

  return withRetry(async () => {
    const res = await request(url, {
      method: "POST",
      headers,
      body: JSON.stringify(jsonBody),
      timeout,
    });
    if (res.status >= 300 && res.status < 400) throw new Error("业务接口重定向已拒绝");
    const text = textOf(res);
    return {
      status: res.status,
      text,
      headers: res.headers,
      meta: {
        status: res.status,
        headersMs: 0,
        targetHost: new URL(url).host,
        responseKind: (res.headers["content-type"] || "").includes("json")
          ? "json"
          : (res.headers["content-type"] || "").includes("html")
            ? "html"
            : "other",
        gateway: res.headers["x-amz-cf-id"]
          ? "cloudfront"
          : res.headers["cf-ray"]
            ? "cloudflare"
            : "other",
      },
    };
  });
}

/* ───────────────────────── 业务请求 ───────────────────────── */

/**
 * 业务请求入口（对应 net.rs::edge）。
 * 返回业务 JSON 的 data 字段；status!==1 时抛 msg。
 */
export async function edge(origin, method, path, body = null, token = null) {
  const cur = normalizeBase(origin);
  if (!cur) throw new Error("业务请求必须使用安全 HTTPS 线路");

  if (
    strictSecurity &&
    (token || path === "/api/account/loginByPassword" || path === "/api/account/registerByPassword") &&
    !trustedAuthOrigin(cur)
  ) {
    throw new Error(
      "镜像线路仅供游客浏览；登录/注册请切换到固定线路（固定线路在大陆网络需使用代理）",
    );
  }

  const encoded = body == null ? "" : Buffer.from(JSON.stringify(body), "utf8").toString("base64");
  const ctype = body == null ? "" : "application/json";
  const scope = routeScope(method, path);

  const canRetry = (method.toUpperCase() === "GET" && body == null) || path.includes("/playback") || path.includes("/play?");

  const resp = await withRetry(
    () => edgeSend(cur, scope, method, path, encoded, ctype, token),
    canRetry ? 2 : 1,
  );

  if (resp.status === 401 || resp.status === 403) throw new Error("401");
  if (resp.status === 410) {
    try {
      const msg = JSON.parse(resp.body)?.msg;
      if (typeof msg === "string" && msg.trim()) throw new Error(msg);
    } catch (e) {
      if (e instanceof Error && e.message !== "Unexpected end of JSON input") throw e;
    }
  }
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`HTTP ${resp.status}: ${resp.body.slice(0, 160)}`);
  }
  if (!resp.body.trim()) return null;

  let value;
  try {
    value = JSON.parse(resp.body);
  } catch {
    throw new Error(`JSON 解析失败: ${resp.body.slice(0, 160)}`);
  }
  if (value?.status === 1) return value.data ?? null;
  throw new Error(value?.msg || "接口返回失败");
}

/* ───────────────────────── 诊断 ───────────────────────── */

export async function diagnose() {
  const out = {
    base: base(),
    proxy: proxySummary() || "未配置（直连）",
    strict_security: strictSecurity,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    line_file: LINE_FILE,
  };
  try {
    const res = await get(`${base()}/`, 8_000);
    out.site_status = res.status;
    out.site_ok = res.status >= 200 && res.status < 400;
  } catch (e) {
    out.site_status = 0;
    out.site_ok = false;
    out.site_error = e.message;
  }
  // 官网顺序链路（原创/榜单是否真的抓到 SSR 页面）；动态 import 避开与 commands.mjs 的循环引用
  try {
    const mod = await import("./commands.mjs");
    out.order = await mod.diagnoseOrder();
  } catch (e) {
    out.order = { error: e?.message || String(e) };
  }
  return out;
}
