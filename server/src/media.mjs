/**
 * 媒体层：封面解密 + HLS 代理（移植自 src-tauri/src/media.rs）。
 *
 * 站点封面是 AES-128-CBC 密文；m3u8 的分片/key 需要改写成本服务地址，
 * 否则浏览器会被 CORS / 防盗链拦住。桌面端走 `hg://` 自定义协议，
 * Web 版走同源的 `/hg/*`。
 */
import crypto from "node:crypto";
import { fetchBytes } from "./net.mjs";

const IMG_KEY = Buffer.from("f5d965df75336270", "utf8");
const IMG_IV = Buffer.from("97b60394abc2fbe1", "utf8");

const IMG_CACHE_MAX = 240;
const PL_CACHE_MAX = 60;
const KEY_CACHE_MAX = 120;
const SEG_CACHE_MAX = 36;
const SEG_CACHE_MAX_BYTES = 4 * 1024 * 1024;

class LruCache {
  constructor(max) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  put(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, value);
  }
  clear() {
    this.map.clear();
  }
}

const imgCache = new LruCache(IMG_CACHE_MAX);
const plCache = new LruCache(PL_CACHE_MAX);
const keyCache = new LruCache(KEY_CACHE_MAX);
const segCache = new LruCache(SEG_CACHE_MAX);

export function clearCaches() {
  imgCache.clear();
  plCache.clear();
  keyCache.clear();
  segCache.clear();
}

/* ───────────────────────── 编码 ───────────────────────── */

/** 与 Rust `percent_encoding::NON_ALPHANUMERIC` 一致：除字母数字外全部编码 */
export function enc(s) {
  let out = "";
  for (const byte of Buffer.from(String(s), "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9]/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function dec(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function absolutize(baseUrl, target) {
  if (/^https?:\/\//i.test(target)) return target;
  try {
    return new URL(target, baseUrl).toString();
  } catch {
    return target;
  }
}

/* ───────────────────────── AES ───────────────────────── */

function aesCbcDecrypt(data) {
  if (!data.length || data.length % 16 !== 0) return null;
  const decipher = crypto.createDecipheriv("aes-128-cbc", IMG_KEY, IMG_IV);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function stripPadding(buf) {
  const pad = buf.length ? buf[buf.length - 1] : 0;
  if (pad > 0 && pad <= 16 && buf.length >= pad) {
    const tail = buf.subarray(buf.length - pad);
    if (tail.every((b) => b === pad)) return buf.subarray(0, buf.length - pad);
  }
  return buf;
}

export function imageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export async function loadImage(url) {
  const hit = imgCache.get(url);
  if (hit) return { kind: imageKind(hit) || "image/jpeg", bytes: hit };

  const { bytes } = await fetchBytes(url);
  let plain;
  if (imageKind(bytes)) {
    plain = bytes;
  } else {
    const decrypted = aesCbcDecrypt(bytes);
    if (!decrypted) throw new Error("封面解密失败");
    plain = stripPadding(decrypted);
  }
  imgCache.put(url, plain);
  return { kind: imageKind(plain) || "image/jpeg", bytes: plain };
}

/* ───────────────────────── HLS ───────────────────────── */

/** 属性列表中的引号内可含逗号，不能直接 split(',') */
function hlsAttributes(line) {
  const idx = line.indexOf(":");
  if (idx < 0) return null;
  const tag = line.slice(0, idx);
  const rest = line.slice(idx + 1);
  const attributes = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '"') quoted = !quoted;
    if (ch === "," && !quoted) {
      attributes.push(rest.slice(start, i));
      start = i + 1;
    }
  }
  attributes.push(rest.slice(start));
  return { tag, attributes };
}

function mapUriAttributes(line, rewrite) {
  const parsed = hlsAttributes(line);
  if (!parsed) return line;
  const mapped = parsed.attributes.map((attribute) => {
    const eq = attribute.indexOf("=");
    if (eq < 0) return attribute;
    const key = attribute.slice(0, eq);
    const value = attribute.slice(eq + 1);
    if (key.trim() !== "URI") return attribute;
    const trimmed = value.trim();
    if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return attribute;
    const uri = trimmed.slice(1, -1);
    return `${key}="${rewrite(uri)}"`;
  });
  return `${parsed.tag}:${mapped.join(",")}`;
}

function rewriteUriAttr(line, prefix) {
  return mapUriAttributes(line, (uri) => `${prefix}/seg?u=${enc(uri)}`);
}

function absolutizeUriInAttr(baseUrl, line) {
  return mapUriAttributes(line, (uri) => absolutize(baseUrl, uri));
}

/** 把 m3u8 里的 key / 子列表 / 分片地址改写到本服务 */
export function rewritePlaylist(url, text, prefix) {
  const out = [];
  for (const rawLine of String(text).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line) {
      out.push("");
      continue;
    }
    if (line.startsWith("#")) {
      // 禁用可派生 URL 的内容引导；DATERANGE 保留时间线/SCTE-35 元数据
      if (line.startsWith("#EXT-X-CONTENT-STEERING:")) continue;

      if (line.startsWith("#EXT-X-DATERANGE:")) {
        const parsed = hlsAttributes(line);
        if (parsed) {
          const safe = parsed.attributes.filter((attribute) => {
            const key = (attribute.split("=")[0] || "").trim().toUpperCase();
            return !key.includes("URI") && key !== "X-ASSET-LIST";
          });
          out.push(`${parsed.tag}:${safe.join(",")}`);
        }
        continue;
      }

      if (line.includes('URI="')) {
        // KEY/MAP/MEDIA/SESSION-KEY/PART/PRELOAD-HINT 等 URI 都必须经过目标检查
        const absolute = absolutizeUriInAttr(url, line);
        out.push(rewriteUriAttr(absolute, prefix));
      } else {
        out.push(line);
      }
    } else {
      const absolute = absolutize(url, line);
      out.push(`${prefix}/seg?u=${enc(absolute)}`);
    }
  }
  return out.join("\n") + (out.length ? "\n" : "");
}

export async function loadPlaylist(url, prefix) {
  const cacheKey = `${prefix}|${url}`;
  const hit = plCache.get(cacheKey);
  if (hit) return hit;

  const { bytes } = await fetchBytes(url);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("播放列表不是 UTF-8 文本");
  }
  if (!text.replace(/^\uFEFF/, "").startsWith("#EXTM3U")) {
    throw new Error("响应不是 HLS 播放列表");
  }
  const rewritten = rewritePlaylist(url, text, prefix);
  plCache.put(cacheKey, rewritten);
  return rewritten;
}

/** 加载分片或 AES Key（小文件进 key 缓存，分片进 seg 缓存） */
export async function loadSegment(url) {
  const keyHit = keyCache.get(url);
  if (keyHit) return keyHit;
  const segHit = segCache.get(url);
  if (segHit) return segHit;

  const { contentType, bytes } = await fetchBytes(url);
  const guessed = (() => {
    const p = url.split("?")[0].toLowerCase();
    if (p.endsWith(".ts")) return "video/mp2t";
    if (p.endsWith(".m4s") || p.endsWith(".mp4")) return "video/mp4";
    return "application/octet-stream";
  })();
  const mime = contentType || guessed;

  if (bytes.length <= 65_536) {
    keyCache.put(url, { mime, bytes });
  } else if (bytes.length <= SEG_CACHE_MAX_BYTES) {
    segCache.put(url, { mime, bytes });
  }
  return { mime, bytes };
}

/* ───────────────────────── 响应 ───────────────────────── */

function respond(status, ctype, body, cache) {
  return {
    status,
    headers: {
      "Content-Type": ctype,
      "Content-Length": String(body.length),
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": cache,
    },
    body,
  };
}

function segmentResponse(target, ctype, bytes, origin) {
  const lower = (ctype || "").toLowerCase();
  const isPlaylist =
    lower.includes("mpegurl") ||
    bytes.subarray(0, 7).toString("latin1") === "#EXTM3U" ||
    bytes.subarray(0, 10).toString("latin1") === "\uFEFF#EXTM3U";

  if (isPlaylist) {
    try {
      const text = bytes.toString("utf8");
      return respond(
        200,
        "application/vnd.apple.mpegurl",
        Buffer.from(rewritePlaylist(target, text, origin), "utf8"),
        "public, max-age=3600",
      );
    } catch {
      return respond(502, "text/plain", Buffer.from("invalid playlist encoding"), "no-store");
    }
  }
  return respond(200, ctype || "application/octet-stream", bytes, "public, max-age=3600");
}

/**
 * 统一入口：`/hg/img?u=` / `/hg/hls?u=` / `/hg/seg?u=`
 * @param {string} path 形如 "/img" "/hls" "/seg"
 * @param {string} query 原始查询串
 * @param {string} origin 改写前缀（Web 版为 "/hg"）
 */
export async function handle(path, query, origin) {
  let target = "";
  for (const kv of String(query || "").split("&")) {
    if (kv.startsWith("u=")) {
      target = dec(kv.slice(2));
      break;
    }
  }

  if (!target) return respond(400, "text/plain", Buffer.from("missing u"), "no-store");

  const started = Date.now();
  try {
    let res;
    if (path === "/img") {
      const { kind, bytes } = await loadImage(target);
      res = respond(200, kind, bytes, "public, max-age=86400");
    } else if (path === "/hls") {
      const text = await loadPlaylist(target, origin);
      res = respond(200, "application/vnd.apple.mpegurl", Buffer.from(text, "utf8"), "no-store");
    } else if (path === "/seg") {
      const { mime, bytes } = await loadSegment(target);
      res = segmentResponse(target, mime, bytes, origin);
    } else {
      res = respond(404, "text/plain", Buffer.from("not found"), "no-store");
    }
    return res;
  } catch (e) {
    const msg = e?.message || String(e);
    return respond(502, "text/plain", Buffer.from(msg, "utf8"), "no-store");
  } finally {
    if (process.env.HGHUB_DEBUG) {
      console.log(`[media] ${path} ${Date.now() - started}ms`);
    }
  }
}
