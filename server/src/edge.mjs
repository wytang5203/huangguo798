/**
 * `dx150-edge-v1` 分域加密网关客户端（移植自 src-tauri/src/edge_crypto.rs）。
 *
 * 协议要点（与 Rust 实现逐字节对齐）：
 *  - 握手：POST hello{client_pub} → hello{kid,sid,site,salt,server_pub,expires_at}
 *  - 密钥：ECDH P-256 → HKDF-SHA256(salt, info+"\nreq"/"\nres") → AES-256-GCM
 *  - info = "dx150-edge-v1\n{scope}\n{site}\n{kid}\n{sid}"
 *  - nonce = 12 字节，最后 4 字节是 seq 大端；AAD = "{info}\nreq\n{seq}\n{ts}"
 *  - 密文串 = ciphertext || 16 字节 tag，Base64URL 无填充
 *  - public 作用域可先试 `X-HG-Public-JSON: 1` 明文快速通道
 */
import crypto from "node:crypto";
import { postJsonRaw } from "./net.mjs";

const PROTOCOL = "dx150-edge-v1";
const MAX_SEQUENCE = 16384;
const HANDSHAKE_TIMEOUT = 12_000;

export const Scope = Object.freeze({
  Public: "public",
  Dynamic: "dynamic",
  Playback: "playback",
  User: "user",
});

const ENDPOINT = {
  public: "/api/public/request",
  dynamic: "/api/dynamic/request",
  playback: "/api/playback/request",
  user: "/api/user/request",
};

/** 按上游 `encryptedAPIRoutes` 规则把业务请求映射到网关作用域 */
export function routeScope(method, rawPath) {
  const m = (method || "GET").trim().toUpperCase() === "HEAD" ? "GET" : (method || "GET").trim().toUpperCase();
  const [pathname, query = ""] = rawPath.split("?");
  const segs = pathname.replace(/^\/+/, "").split("/");

  const is = (mm, pattern) => {
    if (mm !== m) return false;
    if (pattern.length !== segs.length) return false;
    return pattern.every((p, i) => {
      if (p === "_") return segs[i] !== "";
      if (p.startsWith("|")) return p.slice(1).split("|").includes(segs[i]);
      return p === segs[i];
    });
  };

  // 1. Playback
  if (
    is("POST", ["api", "videos", "_", "episodes", "_", "playback"]) ||
    is("GET", ["api", "videos", "_", "play"]) ||
    is("POST", ["api", "videos", "_", "playback"]) ||
    is("POST", ["api", "posts", "_", "playback"]) ||
    is("POST", ["api", "media", "playback", "previews"]) ||
    is("POST", ["api", "media", "prerolls", "_", "playback"])
  ) {
    return Scope.Playback;
  }

  // 2. User
  if (["api", "account"].every((p, i) => segs[i] === p) && segs.length >= 2) return Scope.User;
  if (segs[0] === "api" && segs[1] === "users" && segs[2] === "me") return Scope.User;

  if (
    is("POST", ["api", "users", "_", "follow"]) ||
    is("DELETE", ["api", "users", "_", "follow"]) ||
    is("POST", ["api", "videos", "_", "like"]) ||
    is("DELETE", ["api", "videos", "_", "like"]) ||
    is("POST", ["api", "videos", "_", "collect"]) ||
    is("DELETE", ["api", "videos", "_", "collect"]) ||
    is("POST", ["api", "videos", "_", "comments"]) ||
    is("POST", ["api", "videos", "_", "comments", "_", "like"]) ||
    is("DELETE", ["api", "videos", "_", "comments", "_", "like"]) ||
    is("POST", ["api", "videos", "_", "comments", "_", "guest-like"]) ||
    is("GET", ["api", "videos", "_", "comments", "liked"]) ||
    is("GET", ["api", "videos", "_", "comments", "state"]) ||
    is("GET", ["api", "videos", "_", "interaction-state"]) ||
    is("GET", ["api", "videos", "_", "guest-liked"]) ||
    is("GET", ["api", "videos", "_", "rating"]) ||
    is("GET", ["api", "videos", "following"]) ||
    is("POST", ["api", "videos", "_", "feedback"]) ||
    is("POST", ["api", "videos", "_", "guest-comments"]) ||
    is("POST", ["api", "videos", "_", "guest-like"]) ||
    is("POST", ["api", "videos", "_", "rating"]) ||
    is("POST", ["api", "videos", "_", "report"]) ||
    is("POST", ["api", "ai-wish"]) ||
    is("POST", ["api", "posts", "_", "like"]) ||
    is("DELETE", ["api", "posts", "_", "like"]) ||
    is("POST", ["api", "posts", "_", "collect"]) ||
    is("DELETE", ["api", "posts", "_", "collect"]) ||
    is("POST", ["api", "posts", "_", "comments"]) ||
    is("POST", ["api", "posts", "_", "comments", "_", "like"]) ||
    is("DELETE", ["api", "posts", "_", "comments", "_", "like"]) ||
    is("POST", ["api", "posts", "_", "comments", "_", "guest-like"]) ||
    is("POST", ["api", "posts", "_", "guest-comments"]) ||
    is("POST", ["api", "posts", "_", "guest-like"]) ||
    is("POST", ["api", "posts", "_", "visit"]) ||
    is("GET", ["api", "posts", "_", "comments", "liked"]) ||
    is("GET", ["api", "posts", "_", "guest-liked"])
  ) {
    return Scope.User;
  }

  // 3. Public（仅 GET/HEAD；sort=random 升级到 dynamic）
  if (m === "GET") {
    const publicPaths = [
      ["api", "videos"],
      ["api", "videos", "category", "_"],
      ["api", "videos", "sort", "_"],
      ["api", "videos", "tag", "_"],
      ["api", "videos", "user", "_"],
      ["api", "videos", "long"],
      ["api", "videos", "report-reasons"],
      ["api", "videos", "_", "related"],
      ["api", "ranks", "_"],
      ["api", "posts"],
      ["api", "posts", "category", "_"],
      ["api", "posts", "tag", "_"],
      ["api", "posts", "user", "_"],
      ["api", "posts", "_", "adjacent"],
      ["api", "posts", "_", "related"],
      ["api", "feed", "post", "today"],
      ["api", "feed", "recommend"],
      ["api", "feed", "today"],
      ["api", "home", "latest"],
      ["api", "home", "recommends"],
      ["api", "search", "hot"],
      ["api", "search", "suggest"],
      ["api", "search", "tags", "hot"],
      ["api", "site", "categories", "_"],
      ["api", "site", "config"],
      ["api", "site", "links"],
      ["api", "site", "menus"],
      ["api", "site", "meta"],
      ["api", "site", "pages"],
      ["api", "site", "transit"],
      ["api", "site", "watermark"],
      ["api", "site", "pages", "_"],
      ["api", "site", "sorts", "video"],
      ["api", "tags"],
      ["api", "topics"],
      ["api", "topics", "_"],
      ["api", "users", "_", "stats"],
    ];
    if (publicPaths.some((pattern) => is("GET", pattern))) {
      let hasRandomSort = false;
      try {
        for (const [k, v] of new URLSearchParams(query)) {
          if (k === "sort" && (v.trim().toLowerCase() === "random" || v.trim().toLowerCase() === "rand")) {
            hasRandomSort = true;
          }
        }
      } catch {
        /* ignore */
      }
      return hasRandomSort ? Scope.Dynamic : Scope.Public;
    }
  }

  return Scope.Dynamic;
}

/* ───────────────────────── 编码工具 ───────────────────────── */

function encodeB64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function decodeB64url(raw) {
  const trimmed = String(raw || "").trim().replace(/=+$/, "");
  if (!trimmed || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new Error("加密响应编码无效");
  }
  try {
    return Buffer.from(trimmed, "base64url");
  } catch {
    throw new Error("加密响应解码失败");
  }
}

function decodeB64std(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return Buffer.alloc(0);
  return Buffer.from(trimmed, "base64");
}

function makeNonce(seq) {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(seq >>> 0, 8);
  return iv;
}

function validId(s, min, max) {
  return typeof s === "string" && s.length >= min && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s);
}

function seal(key, iv, aad, plain) {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function open(key, iv, aad, sealed) {
  if (sealed.length < 16) throw new Error("AES-GCM 解密响应失败");
  const tag = sealed.subarray(sealed.length - 16);
  const ct = sealed.subarray(0, sealed.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

/* ───────────────────────── 会话 ───────────────────────── */

/** key = `${origin}|${scope}` */
const sessions = new Map();
let sessionEpoch = 0;

export function clearSessions() {
  sessionEpoch += 1;
  sessions.clear();
}

function usable(session) {
  return (
    session &&
    Date.now() + 5_000 < session.expiresAt &&
    session.seq < MAX_SEQUENCE
  );
}

function deriveKeys(shared, salt, info) {
  const reqRaw = crypto.hkdfSync("sha256", shared, salt, Buffer.from(`${info}\nreq`, "utf8"), 32);
  const resRaw = crypto.hkdfSync("sha256", shared, salt, Buffer.from(`${info}\nres`, "utf8"), 32);
  return { reqKey: Buffer.from(reqRaw), resKey: Buffer.from(resRaw) };
}

function buildSession(scope, ecdh, hello) {
  const v = hello?.v;
  const typ = hello?.type;
  const kid = hello?.kid || "";
  const sid = hello?.sid || "";
  const site = hello?.site || "";
  const serverTime = Number(hello?.server_time || 0);
  const expiresAt = Number(hello?.expires_at || 0);
  const serverPubB64 = hello?.server_pub || "";
  const saltB64 = hello?.salt || "";

  if (
    v !== 1 ||
    typ !== "hello" ||
    !validId(kid, 1, 64) ||
    !validId(sid, 16, 128) ||
    !site ||
    site.length > 256 ||
    expiresAt <= serverTime ||
    expiresAt - serverTime > 600
  ) {
    throw new Error("加密握手响应无效");
  }

  const salt = decodeB64url(saltB64);
  if (salt.length !== 32) throw new Error("加密握手 salt 长度无效");
  const serverPub = decodeB64url(serverPubB64);
  const shared = ecdh.computeSecret(serverPub);

  const info = `${PROTOCOL}\n${scope}\n${site}\n${kid}\n${sid}`;
  const { reqKey, resKey } = deriveKeys(shared, salt, info);

  return {
    info,
    kid,
    sid,
    clockOffset: serverTime - unixNow(),
    expiresAt: Date.now() + (expiresAt - serverTime) * 1000,
    seq: 0,
    reqKey,
    resKey,
  };
}

async function openSession(origin, scope, timeout) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const clientPub = encodeB64url(ecdh.getPublicKey());

  const url = `${origin}${ENDPOINT[scope]}`;
  const referer = `${origin}/`;
  const hello = { v: 1, type: "hello", client_pub: clientPub };

  const raw = await postJsonRaw(url, timeout, hello, [], referer);
  if (raw.status === 401 || raw.status === 403) throw new Error("401");
  if (raw.status < 200 || raw.status >= 300) {
    throw new Error(`HTTP ${raw.status}: ${String(raw.text || "").slice(0, 160)}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.text);
  } catch (e) {
    throw new Error(`加密握手解析失败: ${e.message}`);
  }
  const session = buildSession(scope, ecdh, parsed);
  return { session, meta: raw.meta };
}

async function getSession(origin, scope) {
  const key = `${origin}|${scope}`;
  const cached = sessions.get(key);
  if (cached?.session && usable(cached.session)) return cached.session;
  if (cached?.pending) return cached.pending;

  const epoch = sessionEpoch;
  const pending = openSession(origin, scope, HANDSHAKE_TIMEOUT)
    .then(({ session }) => {
      if (epoch === sessionEpoch) sessions.set(key, { session, pending: null });
      return session;
    })
    .catch((e) => {
      if (epoch === sessionEpoch) sessions.delete(key);
      throw e;
    });

  sessions.set(key, { session: null, pending });
  return pending;
}

function evictSession(origin, scope, target) {
  const key = `${origin}|${scope}`;
  const cached = sessions.get(key);
  if (cached?.session === target) sessions.delete(key);
}

/* ───────────────────────── 调用 ───────────────────────── */

function sortPublicPath(rawPath) {
  const idx = rawPath.indexOf("?");
  if (idx < 0) return rawPath;
  const pathname = rawPath.slice(0, idx);
  const pairs = [...new URLSearchParams(rawPath.slice(idx + 1)).entries()];
  // 稳定排序（保留同名参数原相对顺序）
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (!pairs.length) return pathname;
  return `${pathname}?${new URLSearchParams(pairs).toString()}`;
}

async function tryPublicJson(origin, method, path, encodedBody, ctype) {
  const sortedPath = sortPublicPath(path);
  const url = `${origin}${ENDPOINT.public}`;
  const referer = `${origin}/`;
  const packet = { method, path: sortedPath, body: encodedBody, content_type: ctype };

  let raw;
  try {
    raw = await postJsonRaw(url, 20_000, packet, [["X-HG-Public-JSON", "1"]], referer);
  } catch {
    // 快速通道失败（断网/超时/被禁用）时回退加密通道，不影响主流程
    return null;
  }

  if (raw.status >= 200 && raw.status < 300) {
    if (!raw.text.trim()) return { status: raw.status, body: raw.text, meta: raw.meta };
    try {
      const parsed = JSON.parse(raw.text);
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, "status")) {
        return { status: raw.status, body: raw.text, meta: raw.meta };
      }
    } catch {
      /* fallthrough：非业务 JSON，回退加密通道 */
    }
  }
  return null;
}

async function callEncryptedOnce(origin, scope, session, method, path, encodedBody, ctype, token) {
  const seq = (session.seq += 1);
  if (seq > MAX_SEQUENCE) throw new Error("加密会话序号已耗尽");
  const ts = unixNow() + session.clockOffset;
  const iv = makeNonce(seq);

  const packet = { request: { method, path, body: encodedBody, content_type: ctype } };
  if (scope !== Scope.Public && token) packet.authorization = `Bearer ${token}`;

  const aadReq = `${session.info}\nreq\n${seq}\n${ts}`;
  const sealed = seal(session.reqKey, iv, aadReq, Buffer.from(JSON.stringify(packet), "utf8"));

  const envelope = {
    v: 1,
    type: "call",
    kid: session.kid,
    sid: session.sid,
    seq,
    ts,
    ciphertext: encodeB64url(sealed),
  };

  const url = `${origin}${ENDPOINT[scope]}`;
  const referer = `${origin}/`;
  const raw = await postJsonRaw(url, 20_000, envelope, [], referer);

  if (raw.status < 200 || raw.status >= 300) {
    try {
      const errJson = JSON.parse(raw.text);
      if (errJson?.error === "session_expired") {
        return { response: { status: raw.status, body: raw.text, meta: raw.meta }, expired: true };
      }
    } catch {
      /* ignore */
    }
    if (raw.status === 401 || raw.status === 403) throw new Error("401");
    throw new Error(`HTTP ${raw.status}: ${String(raw.text || "").slice(0, 160)}`);
  }

  let result;
  try {
    result = JSON.parse(raw.text);
  } catch (e) {
    throw new Error(`加密外层响应解析失败: ${e.message}`);
  }

  if (
    result?.v !== 1 ||
    result?.type !== "result" ||
    result?.sid !== session.sid ||
    result?.kid !== session.kid ||
    result?.seq !== seq ||
    result?.ts !== ts
  ) {
    throw new Error("加密接口响应不匹配");
  }

  const sealedRes = decodeB64url(result.ciphertext);
  const aadRes = `${session.info}\nres\n${seq}\n${ts}`;
  const plain = open(session.resKey, iv, aadRes, sealedRes);

  let inner;
  try {
    inner = JSON.parse(plain.toString("utf8"));
  } catch (e) {
    throw new Error(`加密内层 JSON 解析失败: ${e.message}`);
  }

  const status = Number(inner?.status);
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new Error("加密内层状态码无效");
  }

  const noBody = method.toUpperCase() === "HEAD" || [204, 205, 304].includes(status);
  const body = noBody ? "" : decodeB64std(inner?.body || "").toString("utf8");

  return { response: { status, body, meta: { ...raw.meta, status } }, expired: false };
}

async function sendOnce(origin, scope, method, path, encodedBody, ctype, token) {
  for (let retry = 0; retry < 2; retry += 1) {
    const session = await getSession(origin, scope);
    const { response, expired } = await callEncryptedOnce(
      origin, scope, session, method, path, encodedBody, ctype, token,
    );
    if (!expired) return response;
    evictSession(origin, scope, session);
    if (retry === 1) throw new Error("加密会话已过期，请重试");
  }
  throw new Error("加密会话已过期，请重试");
}

/**
 * 通过加密网关发送业务请求。
 * @returns {{status:number, body:string, meta:object}}
 */
export async function send(origin, scope, method, path, encodedBody = "", ctype = "", token = null) {
  if (scope === Scope.Public && !token) {
    const fast = await tryPublicJson(origin, method, path, encodedBody, ctype);
    if (fast) return fast;
  }
  return sendOnce(origin, scope, method, path, encodedBody, ctype, token);
}

/** 实测握手可用性（线路探测用） */
export async function probeHello(origin, timeout = 8_000) {
  const started = Date.now();
  try {
    await openSession(origin, Scope.Public, timeout);
    return Date.now() - started;
  } catch (e) {
    const m = /^HTTP (\d{3})/.exec(e.message);
    const error = new Error(e.message);
    error.status = m ? Number(m[1]) : e.message === "401" ? 401 : null;
    throw error;
  }
}
