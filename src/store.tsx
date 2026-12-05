import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "./transport";
import { api, platform as envPlatform } from "./api";
import { isStrictSecurity, setStrictSecurity as setHtmlStrictSecurity } from "./html";
import type { User } from "./types";

export type Platform = "android" | "ios" | "windows" | "macos" | "linux";
export type Theme = "dark" | "light";
export type Tab = "home" | "search" | "category" | "profile";

/** 播放页上下文：ids 是来源列表，index 是当前条目。 */
export type FeedContext = {
  kind: "feed";
  key: string;
  videoIds: number[];
  index: number;
  title: string;
  source: string;
  feedKind?: "video" | "post";
  /** 从观看记录续播：起始集数与秒数 */
  startEp?: number;
  startTime?: number;
};

export type Page =
  | FeedContext
  | { kind: "channel"; key: string; cate: string; name: string }
  | { kind: "ranks"; key: string }
  | { kind: "settings"; key: string }
  | { kind: "posts"; key: string }
  | { kind: "post"; key: string; id: number };

export type PageInput =
  | { kind: "feed"; videoIds: number[]; index: number; title: string; source?: string; feedKind?: "video" | "post"; startEp?: number; startTime?: number }
  | { kind: "channel"; cate: string; name: string }
  | { kind: "ranks" }
  | { kind: "settings" }
  | { kind: "posts" }
  | { kind: "post"; id: number };

export type Toast = { id: number; msg: string; icon?: "ok" | "heart" | "star" | "info" };

/** 观看记录：看到第几集、第几秒（`dur` 用来判断是否已看完） */
export type WatchProgress = { id: number; ep: number; t: number; dur: number; at: number };

type Persist = {
  likes: number[];
  favs: number[];
  history: WatchProgress[];
  follows: number[];
  muted: boolean;
  muteOnStartup: boolean;
  volume: number;
  searchHist: string[];
  /** 持久化结构版本（见 PERSIST_V） */
  v?: number;
};

const LS = "hghub_app_v1";
/** v2：默认「有声播放」。老版本默认静音，而且启动时还会被 muteOnStartup 强制静音，
 *  所以升级到 v2 时把静音偏好重置一次；之后完全尊重用户自己的开关。 */
const PERSIST_V = 2;
const DEFAULTS: Persist = {
  likes: [], favs: [], history: [], follows: [],
  muted: false, muteOnStartup: false, volume: 0.7, searchHist: [], v: PERSIST_V,
};

/** 旧版本 history 是 number[]，读出来时升级成带进度的结构 */
function normalizeHistory(raw: unknown): WatchProgress[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchProgress[] = [];
  raw.forEach((item, i) => {
    if (typeof item === "number") {
      out.push({ id: item, ep: 1, t: 0, dur: 0, at: Date.now() - i });
      return;
    }
    const h = item as Partial<WatchProgress> | null;
    if (h && typeof h.id === "number") {
      out.push({ id: h.id, ep: Number(h.ep) || 1, t: Number(h.t) || 0, dur: Number(h.dur) || 0, at: Number(h.at) || Date.now() - i });
    }
  });
  return out;
}

function loadPersist(): Persist {
  try {
    const raw = localStorage.getItem(LS);
    if (!raw) return DEFAULTS;
    const p = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Persist>) };
    // 从 v1（默认静音）升级上来时，强制「有声」一次；之后再尊重用户的选择。
    const migrated = p.v !== PERSIST_V;
    return {
      ...p,
      v: PERSIST_V,
      muteOnStartup: false,
      muted: migrated ? false : p.muted === true,
      history: normalizeHistory(p.history),
    };
  } catch {
    return DEFAULTS;
  }
}

function readTheme(): Theme {
  try {
    return localStorage.getItem("hghub_theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("theme-light", theme === "light");
  document.documentElement.style.colorScheme = theme;
}

type Store = {
  platform: Platform;
  theme: Theme; setTheme: (t: Theme) => void;
  tab: Tab; setTab: (t: Tab) => void;
  stack: Page[]; push: (p: PageInput) => void; pop: () => void;
  user: User | null; setUser: (u: User | null) => void;
  loginOpen: boolean; setLoginOpen: (b: boolean) => void;
  logout: () => Promise<void>;
  likes: number[]; favs: number[]; history: WatchProgress[]; follows: number[];
  isLiked: (id: number) => boolean; isFav: (id: number) => boolean;
  toggleLikeLocal: (id: number) => boolean;
  toggleFavLocal: (id: number) => boolean;
  /** 记一条观看记录；`ep/t/dur` 省略时保留原进度，`ep` 变了就把进度归零 */
  addHistory: (id: number, ep?: number, t?: number, dur?: number) => void;
  clearHistory: () => void;
  toggleFollowLocal: (uid: number) => boolean;
  theater: boolean; setTheater: (v: boolean | ((p: boolean) => boolean)) => void;
  fs: boolean; setFs: (v: boolean | ((p: boolean) => boolean)) => void;
  /** 清屏模式（单击屏幕消除所有控件，只保留纯视频内容） */
  clean: boolean; setClean: (v: boolean | ((p: boolean) => boolean)) => void;
  muted: boolean; setMuted: (v: boolean | ((p: boolean) => boolean)) => void;
  muteOnStartup: boolean; setMuteOnStartup: (on: boolean) => void;
  volume: number; setVolume: (v: number) => void;
  searchHist: string[]; addSearch: (q: string) => void; clearSearchHist: () => void;
  strictSecurity: boolean; strictSecurityReady: boolean; securityPending: boolean; cliRelaxed: boolean; setStrictSecurity: (on: boolean) => Promise<void>;
  lineVersion: number; bumpLineVersion: () => void;
  /** 线路门闸是否已放开（全平台）：启动要先确认当前线路可用 / 「获取最新网址」
   *  拿到国内可直连线路，首页等业务请求应等它为 true 再发，
   *  否则会对着需代理的默认主站白等到超时。 */
  lineReady: boolean;
  toasts: Toast[]; toast: (msg: string, icon?: Toast["icon"]) => void;
};

const Ctx = createContext<Store>(null as unknown as Store);
export const useStore = () => useContext(Ctx);
let seq = 0;

/** 启动时最多等多久「获取最新网址」，超时就先放行首页（避免永久转圈）。
 *  统一值：桌面端也走这条链路（无代理时同样打不开默认主站），保持一致。 */
const LINE_GATE_MS = 15000;

/** 首次（或缓存过期）启动时，门闸最多等多久探测结果就先放行首屏；
 *  超时后探测继续在后台跑，探到坏线路再切线路并由首页自动重载。 */
const LINE_GATE_FAST_MS = 1200;

/** 线路可用性缓存：同一条线路在 TTL 内不再重复探测，首屏可立刻发请求。
 *  缓存按 base 存储，切线路后 base 变了自然失效，不需要额外清理。 */
const LINE_OK_KEY = "hghub_line_ok";
const LINE_OK_TTL_MS = 5 * 60_000;

function readLineOk(): { base: string; at: number } | null {
  try {
    const raw = localStorage.getItem(LINE_OK_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { base?: unknown; at?: unknown };
    if (typeof v?.base !== "string" || !v.base || typeof v.at !== "number") return null;
    return { base: v.base, at: v.at };
  } catch { return null; }
}

function writeLineOk(base: string) {
  try { localStorage.setItem(LINE_OK_KEY, JSON.stringify({ base, at: Date.now() })); } catch { /* ignore */ }
}

function clearLineOk() {
  try { localStorage.removeItem(LINE_OK_KEY); } catch { /* ignore */ }
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [p, setP] = useState<Persist>(loadPersist);
  const [theme, setThemeState] = useState<Theme>(readTheme);
  const [tab, setTabRaw] = useState<Tab>("home");
  const [stack, setStack] = useState<Page[]>([]);
  const [user, setUser] = useState<User | null>(null);
  /* 登录入口已整体下线：本地播放/收藏/历史都不需要账号。
     字段保留只为兼容既有调用点 —— 永远 false，setLoginOpen 是空操作，
     任何地方点「登录」都不会再弹面板。 */
  const [loginOpen] = useState(false);
  const setLoginOpen = useCallback((_open: boolean) => { /* 登录已移除 */ }, []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [theater, setTheaterState] = useState(false);
  const [fs, setFsState] = useState(false);
  const [clean, setCleanState] = useState(false);
  const [strictSecurity, setStrictSecurityState] = useState<boolean>(isStrictSecurity);
  const [cliRelaxed, setCliRelaxed] = useState(false);
  const [strictSecurityReady, setStrictSecurityReady] = useState(false);
  const [securityPending, setSecurityPending] = useState(false);
  const [lineVersion, setLineVersion] = useState(0);
  /** 全平台统一：先「获取最新网址」拿到可直连线路，再放行首页等业务请求。
   *  默认线路 `hgai10.com` 国内可直连，但线路会轮换失效，失效时直连请求会白等到超时。 */
  const [lineReady, setLineReady] = useState(false);
  const toastSeq = useRef(0);

  useEffect(() => {
    applyTheme(theme);
    try { localStorage.setItem("hghub_theme", theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    try { localStorage.setItem(LS, JSON.stringify(p)); } catch { /* ignore */ }
  }, [p]);

  useEffect(() => {
    api.boot()
      .then((r) => {
        if (r.user && (r.user as User).id) setUser(r.user as User);
        if (typeof r.strict_security === "boolean") {
          setStrictSecurityState(r.strict_security);
          setHtmlStrictSecurity(r.strict_security);
          setStrictSecurityReady(true);
        }
        setCliRelaxed(!!r.cli_relaxed);
      })
      .catch(() => { /* 离线也能用 */ });
  }, []);

  const setStrictSecurity = useCallback(async (on: boolean) => {
    if (!strictSecurityReady) throw new Error("安全设置尚未读取，请重新启动应用");
    setSecurityPending(true);
    try {
      const saved = await api.securitySet(on);
      setHtmlStrictSecurity(saved);
      setStrictSecurityState(saved);
    } finally {
      setSecurityPending(false);
    }
  }, [strictSecurityReady]);

  const bumpLineVersion = useCallback(() => setLineVersion((v) => v + 1), []);

  /* 启动门闸（全平台一致）：默认线路 `hgai10.com` 国内可直连，但线路可能临时失效。
     首屏若直接对它发请求，会一直等到网络层超时（20s × 重试），表现为「转圈十几秒甚至更久」。
     流程：
     1) 先探当前线路（lineState → lineProbe）：通 → 直接放行并记下「这条线路 5 分钟内可用」。
        这一步很关键：线路本来就能通时，不该为了"取最新网址"
        把线路切走再清 session（会无谓地把已登录用户踢下线）。
     2) 当前线路不通 → 「获取最新网址」（hgai10.com → 国内可直连线路）并自动切换。

     与首屏并行（A+B）：
     - 缓存命中（同一线路 TTL 内探测过且可用）→ 立刻放行，探测改到后台跑，
       首屏请求与探测同时进行；万一缓存的线路刚失效，后台探到后照样换线并重载首页。
     - 无缓存 → 门闸最多等 LINE_GATE_FAST_MS 就先放行首屏，探测继续在后台完成，
       不做「探测完才发首页请求」的串行等待。
     兜底：无论探测成败，最多等 LINE_GATE_MS 就放行，绝不把首屏永久卡住。 */
  useEffect(() => {
    let alive = true;
    const release = () => { if (alive) setLineReady(true); };
    const hardTimer = window.setTimeout(release, LINE_GATE_MS);

    /** 探测一条线路并写/清缓存 */
    const probeBase = async (base: string) => {
      if (!base) return false;
      try {
        const probes = await api.lineProbe([base]);
        const ok = !!(probes && probes[0] && probes[0].ok);
        if (ok) writeLineOk(base); else clearLineOk();
        return ok;
      } catch {
        clearLineOk();
        return false;
      }
    };

    /** 「获取最新网址」自愈：切到可用线路后让首页/列表按新线路重载 */
    const heal = async () => {
      try {
        const res = await api.lineRefresh();
        if (alive && res.switched) {
          setUser(null);       // 跨站点需重新登录
          bumpLineVersion();   // 触发首页/列表按新线路重载
        }
      } catch { /* 切不到就保持原线路，交给首页失败自愈兜底 */ }
    };

    void (async () => {
      let base = "";
      try {
        const st = await api.lineState();
        base = (st && st.base) || "";
      } catch { /* 读不到当前线路就按「无缓存」处理 */ }

      const cached = readLineOk();
      const fresh = !!cached && base !== "" && cached.base === base
        && Date.now() - cached.at < LINE_OK_TTL_MS;

      if (fresh) {
        /* A：这条线路 5 分钟内已验证可用 → 首屏立刻放行，探测转到后台与首页请求并行 */
        window.clearTimeout(hardTimer);
        release();
        if (!(await probeBase(base))) await heal();
        return;
      }

      /* B：无可用缓存 → 只等一小会儿就让首屏先动起来，探测不阻塞首屏 */
      const grace = window.setTimeout(release, LINE_GATE_FAST_MS);
      const ok = await probeBase(base);
      window.clearTimeout(grace);
      if (!ok) await heal();
      window.clearTimeout(hardTimer);
      release();
    })();

    return () => {
      alive = false;
      window.clearTimeout(hardTimer);
    };
  }, [bumpLineVersion]);

  const toast = useCallback((msg: string, icon?: Toast["icon"]) => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t.slice(-2), { id, msg, icon }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2200);
  }, []);

  const setTab = useCallback((t: Tab) => { setTabRaw(t); setStack([]); setCleanState(false); }, []);
  const push = useCallback((pg: PageInput) => {
    setCleanState(false);
    setStack((s) => [...s, { ...pg, key: `p${++seq}` } as Page]);
  }, []);
  const pop = useCallback(() => {
    setCleanState(false);
    setStack((s) => s.slice(0, -1));
  }, []);

  const toggleLikeLocal = useCallback((id: number) => {
    let on = false;
    setP((s) => {
      on = !s.likes.includes(id);
      return { ...s, likes: on ? [id, ...s.likes] : s.likes.filter((x) => x !== id) };
    });
    return on;
  }, []);
  const toggleFavLocal = useCallback((id: number) => {
    let on = false;
    setP((s) => {
      on = !s.favs.includes(id);
      return { ...s, favs: on ? [id, ...s.favs] : s.favs.filter((x) => x !== id) };
    });
    return on;
  }, []);
  const toggleFollowLocal = useCallback((uid: number) => {
    let on = false;
    setP((s) => {
      on = !s.follows.includes(uid);
      return { ...s, follows: on ? [uid, ...s.follows] : s.follows.filter((x) => x !== uid) };
    });
    return on;
  }, []);
  const addHistory = useCallback((id: number, ep?: number, t?: number, dur?: number) => {
    if (!id) return;
    setP((s) => {
      const prev = s.history.find((x) => x.id === id);
      const epChanged = ep !== undefined && prev !== undefined && prev.ep !== ep;
      const entry: WatchProgress = {
        id,
        ep: ep ?? prev?.ep ?? 1,
        t: epChanged ? 0 : (t ?? prev?.t ?? 0),
        dur: dur ?? prev?.dur ?? 0,
        at: Date.now(),
      };
      return { ...s, history: [entry, ...s.history.filter((x) => x.id !== id)].slice(0, 80) };
    });
  }, []);
  const clearHistory = useCallback(() => setP((s) => ({ ...s, history: [] })), []);
  const addSearch = useCallback((q: string) => {
    const t = q.trim();
    if (!t) return;
    setP((s) => ({ ...s, searchHist: [t, ...s.searchHist.filter((x) => x !== t)].slice(0, 12) }));
  }, []);
  const clearSearchHist = useCallback(() => setP((s) => ({ ...s, searchHist: [] })), []);

  const logout = useCallback(async () => {
    try { await api.logout(); } catch { /* ignore */ }
    setUser(null);
    toast("已退出登录", "info");
  }, [toast]);

  const setTheater = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setTheaterState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setFs = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setFsState((prev) => {
      const next = typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v;
      if (!next) {
        invoke("set_orientation", { landscape: false }).catch(() => {});
        try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
      }
      return next;
    });
  }, []);

  const setClean = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setCleanState((prev) => (typeof v === "function" ? (v as (p: boolean) => boolean)(prev) : v));
  }, []);

  const setMuted = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setP((s) => ({ ...s, muted: typeof v === "function" ? v(s.muted) : v }));
  }, []);
  const setMuteOnStartup = useCallback((on: boolean) => {
    setP((s) => ({ ...s, muteOnStartup: on }));
  }, []);
  const setVolume = useCallback((v: number) => {
    const volume = Math.max(0, Math.min(1, v));
    setP((s) => ({ ...s, volume, muted: volume === 0 }));
  }, []);

  const value = useMemo<Store>(() => ({
    platform: envPlatform,
    theme, setTheme: setThemeState,
    tab, setTab, stack, push, pop,
    user, setUser, loginOpen, setLoginOpen, logout,
    likes: p.likes, favs: p.favs, history: p.history, follows: p.follows,
    isLiked: (id) => p.likes.includes(id),
    isFav: (id) => p.favs.includes(id),
    toggleLikeLocal, toggleFavLocal, toggleFollowLocal, addHistory, clearHistory,
    muted: p.muted, setMuted, volume: p.volume, setVolume,
    theater, setTheater, fs, setFs, clean, setClean,
    muteOnStartup: p.muteOnStartup, setMuteOnStartup,
    searchHist: p.searchHist, addSearch, clearSearchHist,
    strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
    lineVersion, bumpLineVersion, lineReady,
    toasts, toast,
  }), [theme, tab, setTab, stack, push, pop, user, loginOpen, logout,
    p, toggleLikeLocal, toggleFavLocal, toggleFollowLocal, addHistory, clearHistory,
    setMuted, setMuteOnStartup, setVolume, addSearch, clearSearchHist, strictSecurity, strictSecurityReady, securityPending, cliRelaxed, setStrictSecurity,
    lineVersion, bumpLineVersion, lineReady, toasts, toast, theater, setTheater, fs, setFs, clean, setClean]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
