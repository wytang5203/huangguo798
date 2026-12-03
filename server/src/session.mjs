/**
 * 会话：桌面端是「单用户 + app_data_dir/session.json」，
 * Web 版必须按浏览器区分，所以用 Cookie(hgsid) → { origin, token, user }。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.mjs";

const SESSION_FILE = join(DATA_DIR, "sessions.json");
const TTL_MS = 7 * 24 * 3600 * 1000;

const sessions = new Map();

export function bind() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    for (const [sid, value] of Object.entries(raw)) {
      if (value && value.updatedAt && Date.now() - value.updatedAt < TTL_MS) {
        sessions.set(sid, value);
      }
    }
  } catch {
    /* 没有历史会话 */
  }
}

function persist() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(Object.fromEntries(sessions)));
  } catch (e) {
    console.error("[session] 保存失败:", e.message);
  }
}

export function newSid() {
  return crypto.randomUUID().replace(/-/g, "");
}

export function validSid(sid) {
  return typeof sid === "string" && /^[a-f0-9]{16,64}$/i.test(sid);
}

function entry(sid) {
  if (!validSid(sid)) return null;
  const value = sessions.get(sid);
  if (!value) return null;
  if (Date.now() - (value.updatedAt || 0) > TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  return value;
}

/** 当前线路下的登录态（切换线路后自动失效） */
export function tokenOf(sid, origin) {
  const e = entry(sid);
  return e && e.origin === origin ? e.token : null;
}

export function userOf(sid, origin) {
  const e = entry(sid);
  return e && e.origin === origin ? e.user ?? null : null;
}

export function set(sid, origin, token, user) {
  sessions.set(sid, { origin, token, user, updatedAt: Date.now() });
  persist();
}

export function clear(sid) {
  sessions.delete(sid);
  persist();
}

export function clearAll() {
  sessions.clear();
  persist();
}
