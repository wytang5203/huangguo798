/**
 * 播放诊断日志（对应 src-tauri/src/playback_log.rs 的非 Tauri 部分）。
 * 只记录固定字段，不写账号、搜索词或完整 URL。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.mjs";

const LOG_FILE = join(DATA_DIR, "playback.log");
const STATE_FILE = join(DATA_DIR, "playback-log.json");
const MAX_BYTES = 512 * 1024;

let enabled = process.env.HGHUB_PLAYBACK_LOG === "1";

export function bind() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (typeof state?.enabled === "boolean") enabled = state.enabled;
  } catch {
    /* 用环境变量/默认值 */
  }
}

export function isEnabled() {
  return enabled;
}

export function setEnabled(next) {
  enabled = Boolean(next);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ enabled }));
  } catch (e) {
    console.error("[playback_log] 保存开关失败:", e.message);
  }
  return enabled;
}

/** 资源指纹：只保留 host+path 的哈希，避免把完整地址写进日志 */
export function resourceId(raw) {
  try {
    const u = new URL(raw);
    return crypto.createHash("sha256").update(`${u.host}${u.pathname}`).digest("hex").slice(0, 12);
  } catch {
    return "";
  }
}

export function errorKind(message) {
  const m = String(message || "");
  if (/dns/i.test(m)) return "dns";
  if (/超时|timeout|timed out/i.test(m)) return "timeout";
  if (/connection refused|连接被拒绝/i.test(m)) return "refused";
  if (/connection reset|重置/i.test(m)) return "reset";
  if (/证书|certificate|tls/i.test(m)) return "tls";
  if (/^401/.test(m)) return "unauthorized";
  if (/^HTTP 4\d\d/.test(m)) return "http_4xx";
  if (/^HTTP 5\d\d/.test(m)) return "http_5xx";
  return "other";
}

export function record(kind, data = {}) {
  if (!enabled) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > MAX_BYTES) fs.truncateSync(LOG_FILE, 0);
    } catch {
      /* 文件不存在 */
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      pid: process.pid,
      kind,
      ...data,
    });
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* 日志不能影响主流程 */
  }
}

export function status() {
  let bytes = 0;
  try {
    bytes = fs.statSync(LOG_FILE).size;
  } catch {
    bytes = 0;
  }
  // 字段名与桌面端一致（前端 Status 类型：enabled / path / error）
  return { enabled, path: LOG_FILE, error: null, bytes };
}

export function read(limit = 200) {
  try {
    const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-Math.max(1, Math.min(2000, Number(limit) || 200))).join("\n");
  } catch {
    return "";
  }
}

export function write(message) {
  if (!enabled) return;
  record("manual", { message: String(message || "").slice(0, 4000) });
}
