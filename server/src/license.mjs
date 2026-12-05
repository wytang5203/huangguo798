/**
 * 离线激活码校验（移植自 src-tauri/src/license.rs）。
 *
 * 与桌面端的差别只有一处：桌面端是单用户全局 license.json，
 * Web 端必须按浏览器 Cookie(hgsid) 隔离激活状态。
 *
 * 码表格式（一行一个码，`#` 开头是注释）：
 *   AB12CD34        永久（老码没有后缀，天然兼容）
 *   AB12CD34:30d    首次激活后 30 天
 *   AB12CD34:365d   首次激活后 365 天
 *
 * 有效期从**首次激活**那一刻算起，并且按码记录（license.json 的 codes 索引）：
 * 同一个码换浏览器 / 清 Cookie 再激活，到期日不会重新计算，只回显原来的到期日。
 *
 * 码表来源优先级：
 *   1. HGHUB_LICENSE_CODES 环境变量（部署时注入，推荐）
 *   2. HGHUB_CODES_FILE 指定的文件（设置了就只读它）
 *   3. server/data/codes.txt
 *   4. licenses/codes.txt（与桌面端同一份，不入库）
 *
 * 未配置码表时默认视为「全部未激活」，不会开放访问；
 * 只有显式设置 HGHUB_OPEN=1 才跳过校验（仅供本地开发/内网自用）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { DATA_DIR, ROOT } from "./config.mjs";

const STATE_FILE = join(DATA_DIR, "license.json");
const CODE_FILES = [join(DATA_DIR, "codes.txt"), join(ROOT, "licenses", "codes.txt")];
/** 防止恶意刷接口把授权文件撑爆 */
const MAX_ENTRIES = 20_000;
const DAY_MS = 86_400_000;
/** 天数上限（100 年），防止手滑写成天文数字 */
const MAX_DAYS = 36_500;

/** 输入可能带空格/连字符/小写，统一成 8 位大写字母数字 */
export function normalize(raw) {
  return String(raw || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
}

const isCode = (s) => s.length === 8;

/**
 * 码表文本 → Map<码, 有效天数>（0 = 永久）。
 * 后缀写错（如 `:3Od`）时整行作废，绝不能悄悄当成永久。
 */
function parseCodes(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw || raw.startsWith("#")) continue;
    const i = raw.indexOf(":");
    const code = normalize(i >= 0 ? raw.slice(0, i) : raw);
    if (!isCode(code)) continue;
    let days = 0;
    if (i >= 0) {
      const m = /^(\d{1,5})\s*d?$/i.exec(raw.slice(i + 1).trim());
      if (!m) continue;
      days = Math.min(Number(m[1]), MAX_DAYS);
    }
    map.set(code, days);
  }
  return map;
}

/** 激活状态带校验串，防止随手改文件（v2 覆盖 code/first_at/exp） */
function sigFor(code, firstAt, exp) {
  return crypto
    .createHash("sha256")
    .update(`hgg-license-v2:${code}:${firstAt || 0}:${exp || 0}`)
    .digest("hex");
}

/** v1 老记录只有 code + 校验串，等价永久 */
function sigOk(rec) {
  if (rec.sig === sigFor(rec.code, rec.first_at, rec.exp)) return true;
  if (!rec.exp) {
    const v1 = crypto.createHash("sha256").update(`hgg-license-v1:${rec.code}`).digest("hex");
    if (rec.sig === v1) return true;
  }
  return false;
}

let cache = { key: "", codes: null };

/** 返回 { codes: Map|null, source }，Map 的 value 是有效天数（0=永久） */
export function codesInfo() {
  const inline = String(process.env.HGHUB_LICENSE_CODES || "").trim();
  if (inline) {
    const lines = inline.split(/[\s,;]+/).filter(Boolean);
    return { codes: parseCodes(lines.join("\n")), source: "HGHUB_LICENSE_CODES" };
  }
  const explicit = String(process.env.HGHUB_CODES_FILE || "").trim();
  const files = explicit ? [resolve(explicit)] : CODE_FILES;
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      const key = `${file}:${st.mtimeMs}:${st.size}`;
      if (cache.key !== key) {
        cache = { key, codes: parseCodes(fs.readFileSync(file, "utf8")) };
      }
      return { codes: cache.codes, source: file };
    } catch {
      /* 换下一个候选文件 */
    }
  }
  return { codes: null, source: "" };
}

export function isOpen() {
  return /^(1|true|yes|on)$/i.test(String(process.env.HGHUB_OPEN || "").trim());
}

/**
 * 读取授权状态，并把 v1 的扁平结构（{sid:{code,sig}}）就地归一成 v2：
 *   { sessions: { sid: {code, first_at, exp, sig} }, codes: { code: {first_at, exp} } }
 */
function loadState() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    raw = null;
  }
  const out = { sessions: {}, codes: {} };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  if (raw.sessions && typeof raw.sessions === "object") {
    out.sessions = raw.sessions;
    out.codes = raw.codes && typeof raw.codes === "object" ? raw.codes : {};
    return out;
  }
  for (const [sid, rec] of Object.entries(raw)) {
    if (rec && typeof rec.code === "string" && typeof rec.sig === "string") {
      out.sessions[sid] = { code: rec.code, sig: rec.sig, first_at: 0, exp: 0 };
    }
  }
  return out;
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

export function masked(code) {
  return code.length === 8 ? `${code.slice(0, 2)}****${code.slice(6)}` : "";
}

const empty = (code = "") => ({ activated: false, code, expires_at: 0, expired: false });

/** { activated, code, expires_at(ms, 0=永久), expired }，字段与桌面端 LicenseStatus 一致 */
export function status(sid) {
  if (isOpen()) return { activated: true, code: "", expires_at: 0, expired: false };
  const { codes } = codesInfo();
  if (!codes) return empty();

  const rec = loadState().sessions[sid];
  if (!rec || typeof rec.code !== "string" || !sigOk(rec)) return empty();
  if (!codes.has(rec.code)) return empty(); // 码被删掉 = 吊销

  const exp = Number(rec.exp) || 0;
  if (exp && Date.now() > exp) {
    return { activated: false, code: masked(rec.code), expires_at: exp, expired: true };
  }
  return { activated: true, code: masked(rec.code), expires_at: exp, expired: false };
}

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

export function activate(sid, rawCode) {
  if (isOpen()) return { activated: true, code: "", expires_at: 0, expired: false };

  const { codes } = codesInfo();
  if (!codes) {
    throw new Error(
      "服务端未配置激活码表：请设置 HGHUB_LICENSE_CODES，或放置 licenses/codes.txt",
    );
  }

  const code = normalize(rawCode);
  if (code.length !== 8) throw new Error("激活码格式不对：应该是 8 位字母或数字");
  const days = codes.get(code);
  if (days === undefined) throw new Error("激活码无效，请核对后重试");

  const state = loadState();
  const now = Date.now();

  // 同一个码全局只计一次有效期：换浏览器、清 Cookie 都不会重新计时
  let idx = state.codes[code];
  if (!idx || typeof idx.first_at !== "number") {
    idx = { first_at: now, exp: days > 0 ? now + days * DAY_MS : 0 };
    state.codes[code] = idx;
  }
  const exp = Number(idx.exp) || 0;
  if (exp && now > exp) {
    throw new Error(`这个激活码已于 ${ymd(exp)} 过期，请使用新的激活码`);
  }

  if (!(sid in state.sessions) && Object.keys(state.sessions).length >= MAX_ENTRIES) {
    throw new Error("激活记录过多，请联系管理员清理 server/data/license.json");
  }
  if (Object.keys(state.codes).length > MAX_ENTRIES) {
    throw new Error("激活记录过多，请联系管理员清理 server/data/license.json");
  }

  state.sessions[sid] = { code, first_at: idx.first_at, exp, sig: sigFor(code, idx.first_at, exp) };
  try {
    saveState(state);
  } catch (e) {
    throw new Error(`保存激活状态失败: ${e.message}`);
  }
  return { activated: true, code: masked(code), expires_at: exp, expired: false };
}

/* ───────────────────────── 服务端门禁 ───────────────────────── */

/**
 * 不需要激活就能调用的命令：
 * 激活接口本身、启动信息、更新检查、外链跳转。
 * 其余业务命令未激活一律 403，避免绕过前端直接打 API。
 */
const OPEN_COMMANDS = new Set([
  "license_status",
  "license_activate",
  "app_boot",
  "check_update",
  "open_url",
]);

export function allow(cmd, sid) {
  if (OPEN_COMMANDS.has(cmd)) return true;
  return status(sid).activated;
}

/** 启动日志用的一句话说明 */
export function describe() {
  if (isOpen()) return "开放（HGHUB_OPEN=1，仅供开发/内网，不要对外）";
  const { codes, source } = codesInfo();
  if (!codes) {
    return "未配置码表 —— 所有访问都会停在激活页；请设置 HGHUB_LICENSE_CODES 或放置 licenses/codes.txt";
  }
  let timed = 0;
  for (const d of codes.values()) if (d > 0) timed++;
  return `已启用，码表 ${codes.size} 个（限时 ${timed} / 永久 ${codes.size - timed}，来源 ${source}）`;
}
