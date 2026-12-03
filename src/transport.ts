/**
 * 调用传输层：同一份前端跑在 Tauri 桌面壳和 Web 服务端上。
 *
 * - 桌面端：走 @tauri-apps/api 的 invoke（IPC）
 * - Web 端：POST /rpc/{cmd}，返回 { ok, data | error }
 *
 * 页面代码只依赖这里的 `invoke`，不再直接 import Tauri。
 */
import {
  addPluginListener as tauriAddPluginListener,
  invoke as tauriInvoke,
} from "@tauri-apps/api/core";

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>);

export const isWeb = !isTauri;

/** Web 版媒体代理前缀（与 server/src/index.mjs 的 /hg/* 路由对应） */
export const WEB_MEDIA_BASE = "/hg";

async function webInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (cmd === "plugin:app|exit") return undefined as T;

  // 浏览器里没有“系统默认浏览器”，直接用新标签页打开
  if (cmd === "open_url") {
    const url = String(args?.url ?? "");
    if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
    return undefined as T;
  }

  const res = await fetch(`/rpc/${encodeURIComponent(cmd)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args ?? {}),
    credentials: "same-origin",
  });

  let payload: { ok?: boolean; data?: unknown; error?: string } | null = null;
  try {
    payload = await res.json();
  } catch {
    throw new Error(`服务端返回异常（HTTP ${res.status}）`);
  }

  if (!res.ok || !payload?.ok) {
    throw new Error(String(payload?.error ?? `请求失败（HTTP ${res.status}）`));
  }
  return payload.data as T;
}

export function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) return tauriInvoke<T>(cmd, args);
  return webInvoke<T>(cmd, args);
}

/** 安卓返回键监听：Web 端没有宿主插件，返回空句柄 */
export function addPluginListener(
  _plugin: string,
  _event: string,
  _handler: (...args: unknown[]) => void,
): Promise<{ unregister: () => Promise<void> }> {
  if (isWeb) return Promise.resolve({ unregister: async () => {} });
  return tauriAddPluginListener(_plugin, _event, _handler);
}
