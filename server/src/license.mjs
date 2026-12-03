/**
 * 离线激活码校验（移植自 src-tauri/src/license.rs）。
 *
 * 与桌面端的差别只有一处：桌面端是单用户全局 license.json，
 * Web 端必须按浏览器 Cookie(hgsid) 隔离激活状态。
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

/** 输入可能带空格/连字符/小写，统一成 8 位大写字母数字 */
export function normalize(raw) {
  return String(raw || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
}

const isCode = (s) => s.length === 8;

/** 与桌面端一致：激活状态带校验串，防止随手改文件 */
function sigFor(code) {
  return crypto.createHash("sha256").update(`hgg-license-v1:${code}`).digest("hex");
}

let cache = { key: "", codes: null };

/** 返回 { codes: Set|null, source } */
export function codesInfo() {
  const inline = String(process.env.HGHUB_LICENSE_CODES || "").trim();
  if (inline) {
    return {
      codes: new Set(inline.split(/[\s,;]+/).map(normalize).filter(isCode)),
      source: "HGHUB_LICENSE_CODES",
    };
  }
  const explicit = String(process.env.HGHUB_CODES_FILE || "").trim();
  const files = explicit ? [resolve(explicit)] : CODE_FILES;
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      const key = `${file}:${st.mtimeMs}:${st.size}`;
      if (cache.key !== key) {
        const set = new Set(
          fs
            .readFileSync(file, "utf8")
            .split(/\r?\n/)
            .map(normalize)
            .filter(isCode),
        );
        cache = { key, codes: set };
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

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

export function masked(code) {
  return code.length === 8 ? `${code.slice(0, 2)}****${code.slice(6)}` : "";
}

/** { activated: boolean, code: string }，字段与桌面端 LicenseStatus 一致 */
export function status(sid) {
  if (isOpen()) return { activated: true, code: "" };
  const { codes } = codesInfo();
  if (!codes) return { activated: false, code: "" };

  const rec = loadState()[sid];
  if (!rec || typeof rec.code !== "string" || rec.sig !== sigFor(rec.code)) {
    return { activated: false, code: "" };
  }
  if (!codes.has(rec.code)) return { activated: false, code: "" };
  return { activated: true, code: masked(rec.code) };
}

export function activate(sid, rawCode) {
  if (isOpen()) return { activated: true, code: "" };

  const { codes } = codesInfo();
  if (!codes) {
    throw new Error(
      "服务端未配置激活码表：请设置 HGHUB_LICENSE_CODES，或放置 licenses/codes.txt",
    );
  }

  const code = normalize(rawCode);
  if (code.length !== 8) throw new Error("激活码格式不对：应该是 8 位字母或数字");
  if (!codes.has(code)) throw new Error("激活码无效，请核对后重试");

  const state = loadState();
  if (!(sid in state) && Object.keys(state).length >= MAX_ENTRIES) {
    throw new Error("激活记录过多，请联系管理员清理 server/data/license.json");
  }
  state[sid] = { code, sig: sigFor(code) };
  try {
    saveState(state);
  } catch (e) {
    throw new Error(`保存激活状态失败: ${e.message}`);
  }
  return { activated: true, code: masked(code) };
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
  return `已启用，码表 ${codes.size} 个（来源 ${source}）`;
}
