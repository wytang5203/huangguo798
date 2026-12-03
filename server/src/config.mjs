import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** server/ 目录 */
export const SERVER_DIR = resolve(here, "..");
/** 项目根目录 */
export const ROOT = resolve(SERVER_DIR, "..");
/** 前端构建产物目录 */
export const DIST_DIR = process.env.HGHUB_DIST || join(ROOT, "dist");
/** 运行时数据（线路、会话、日志） */
export const DATA_DIR = process.env.HGHUB_DATA_DIR || join(SERVER_DIR, "data");

export const PORT = Number(process.env.PORT || 8787);
export const HOST = process.env.HOST || "127.0.0.1";

/** 上游默认线路：国内可直连 */
export const DEFAULT_BASE = "https://hgai10.com";

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** 可选：部署在网关后时，用于生成绝对地址（目前媒体地址全部用相对路径，无需配置） */
export const PUBLIC_ORIGIN = (process.env.HGHUB_PUBLIC_ORIGIN || "").replace(/\/$/, "");

/** 会话 Cookie 名 */
export const SESSION_COOKIE = "hgsid";
