import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { CategoryItem, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry, RowCard } from "../components/cards";
import { Empty } from "../components/ui";
import { IBack, IChevR, IGrid, ITrophy } from "../icons";

/**
 * 兜底频道（官方分类接口取不到时用）；与官网 `GET /api/site/categories/video` 一致。
 * 正常情况分类由官方接口动态返回（api.categories()），这里只作回退。
 */
const FALLBACK_CHANNELS: CategoryItem[] = [
  { cate: "original", name: "黄果原创", desc: "官方自制 · 每日上新" },
  { cate: "new", name: "新剧", desc: "最近上新 · 每日上新" },
  { cate: "ai-duanju", name: "短剧", desc: "AI 短剧 · 每周上新" },
  { cate: "ai-manju", name: "漫剧", desc: "AI 漫剧 · 每周上新" },
  // 官方分类接口还会返回 ai-mogai（AI魔改）/ ai-huanlian（AI换脸），
  // 官网已下线，后端直接剔除，不进兜底。
];

/**
 * 频道内子分类（与官网 `hg-channel-tabs` 一致，服务端 `CHANNEL_TABS` 同源）：
 * 原创 → 全部/短剧/漫剧；新剧 → 最新上架；短剧/漫剧 → 最近更新/当前热播/精选推荐。
 */
const CHANNEL_TABS: Record<string, { sub: string; name: string }[]> = {
  original: [
    { sub: "all", name: "全部原创" },
    { sub: "duanju", name: "原创短剧" },
    { sub: "manju", name: "原创漫剧" },
  ],
  new: [{ sub: "new", name: "最新上架" }],
  "ai-duanju": [
    { sub: "new", name: "最近更新" },
    { sub: "hot", name: "当前热播" },
    { sub: "random", name: "精选推荐" },
  ],
  "ai-manju": [
    { sub: "new", name: "最近更新" },
    { sub: "hot", name: "当前热播" },
    { sub: "random", name: "精选推荐" },
  ],
};

/** 默认选中的子分类：官网短剧/漫剧落地时高亮的是「当前热播」，不是第一个 tab */
const DEFAULT_SUB: Record<string, string> = { "ai-duanju": "hot", "ai-manju": "hot" };

/** 从错误串判断该分类是否已「下线」(410/404/已删除) → 前端直接隐藏 */
function isGone(msg: string): boolean {
  return /(410|404|not found|不存在|已下线|已删除|已移除|Gone|Removed)/i.test(msg);
}

/* ================= 分类总览 ================= */
export default function Category({ wide, active }: { wide: boolean; active: boolean }) {
  const { push, lineVersion, lineReady } = useStore();
  const [channels, setChannels] = useState<CategoryItem[]>(FALLBACK_CHANNELS);
  const [rows, setRows] = useState<Record<string, VideoCard[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  /** 已判定「下线」的分类（410/404）→ 不再渲染，避免死入口 */
  const [gone, setGone] = useState<Record<string, boolean>>({});
  const mounted = useRef(false);
  const started = useRef(false);
  const pending = useRef(new Set<string>());
  const activeRef = useRef(active);
  activeRef.current = active;
  /* channels 的镜像：换线路时要按「当前频道」重拉预览，但 channels 不能进 effect 依赖 ——
     每次 loadChannels 都会 setChannels 一个新数组，把它写进依赖会
     「加载频道 → 数组身份变化 → effect 重跑 → 再加载频道」无限循环（页面一直刷新）。 */
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  /** 已经处理过的 lineVersion（同一次切换只处理一遍） */
  const handledLine = useRef(lineVersion);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** 从官网导航动态拉取频道清单；失败保持内置兜底，不阻断渲染 */
  const loadChannels = useCallback(async () => {
    try {
      const res = await api.categories();
      const items = res?.items;
      if (mounted.current && Array.isArray(items) && items.length) {
        // 官网给了就覆盖；给空/异常才用兜底。
        // 内容没变就不 setState，避免数组身份变化连带触发下游 effect（刷新循环的源头之一）。
        setChannels((prev) => {
          const same = prev.length === items.length
            && prev.every((p, i) => p.cate === items[i]?.cate && p.name === items[i]?.name && p.desc === items[i]?.desc);
          return same ? prev : items;
        });
      }
    } catch {
      /* 用兜底 */
    }
  }, []);

  const loadPreview = useCallback(async (key: string) => {
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setLoading(m => ({ ...m, [key]: true }));
    setErrors(m => ({ ...m, [key]: "" }));
    try {
      // 总览预览跟频道详情页默认选中保持一致（短剧/漫剧 = 当前热播）
      const sub = DEFAULT_SUB[key] ?? CHANNEL_TABS[key]?.[0]?.sub ?? "";
      const result = await api.category(key, 1, 8, sub);
      if (mounted.current) setRows(m => ({ ...m, [key]: result?.items || [] }));
    } catch (error) {
      const msg = (error as Error).message || "加载失败";
      if (mounted.current) {
        setErrors(m => ({ ...m, [key]: msg }));
        // 分类已下线（410/404）→ 隐藏这个入口，不再留死卡片
        if (isGone(msg)) setGone(m => ({ ...m, [key]: true }));
      }
    } finally {
      pending.current.delete(key);
      if (mounted.current) setLoading(m => ({ ...m, [key]: false }));
    }
  }, []);

  // 首次进入：拉频道清单（与官方同步）。
  // 必须等线路门闸放开：默认线路 hgai10.com 国内可直连，但可能临时失效，
  // 否则启动时这条请求会白等到网络层超时（与首页 feed 抢同一条不通的线路）。
  useEffect(() => {
    if (!lineReady) return;
    void loadChannels();
  }, [lineReady, loadChannels]);

  useEffect(() => {
    // 首次打开分类才加载，避免启动时后台频道请求/封面与首页视频竞争网络。
    // 必须等线路门闸放开：lineReady 之前发出去的预览请求会打在还没确定的线路上，
    // 失败的频道会被 isGone 误判成「已下线」而整块消失（短剧/漫剧只加载一半就是这么来的）。
    if (!active || !lineReady || started.current) return;
    started.current = true;
    channels.forEach(c => { void loadPreview(c.cate); });
  }, [active, lineReady, loadPreview, channels]);

  useEffect(() => {
    // 同一次换线路只处理一遍：lineVersion 不变时直接跳过。
    // （之前依赖里带了 channels，而 loadChannels 每次都给新数组，
    //   于是「加载频道 → effect 重跑 → 再加载频道」无限循环，表现为分类页一直在刷新。）
    if (lineVersion === 0 || handledLine.current === lineVersion) return;
    handledLine.current = lineVersion;
    pending.current.clear();
    started.current = false;
    setRows({});
    setErrors({});
    setGone({});
    setLoading({});
    void loadChannels();
    if (activeRef.current) {
      started.current = true;
      channelsRef.current.forEach(c => { void loadPreview(c.cate); });
    }
  }, [lineVersion, loadPreview, loadChannels]);

  const visibleChannels = channels.filter(c => !gone[c.cate]);

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 px-4 pb-1" style={{ paddingTop: "calc(var(--sat, 0px) + 14px)" }}>
        <div className="flex items-end gap-2.5">
          <span className="text-[24px] font-bold text-on leading-none">分类</span>
          <span className="text-[11px] text-mut pb-0.5">{visibleChannels.length} 个频道 · 每周持续上新</span>
        </div>
      </div>

      <div className="flex-1 scroll-y pb-24 pt-2">
        {/* 排行榜入口 */}
        <button onClick={() => push({ kind: "ranks" })}
          className="mx-4 mb-5 w-[calc(100%-2rem)] flex items-center gap-3 rounded-(--r-md) bg-s2 p-3.5 text-left pressable elev-1">
          <span className="w-10 h-10 rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center shrink-0"><ITrophy size={20} /></span>
          <span className="flex-1">
            <span className="block text-[14.5px] font-semibold text-on">排行榜</span>
            <span className="block text-[10.5px] text-mut mt-0.5">热播榜 · 推荐榜 · 飙升榜</span>
          </span>
          <IChevR size={16} className="text-mut" />
        </button>

        {visibleChannels.map((c, ci) => {
          const list = rows[c.cate] || [];
          return (
            <section key={c.cate} aria-label={c.name} className="mb-5 a-rise" style={{ animationDelay: `${Math.min(ci * 50, 300)}ms` }}>
              <button onClick={() => push({ kind: "channel", cate: c.cate, name: c.name })}
                className="w-full flex items-center gap-2.5 px-4 mb-2.5 text-left pressable group">
                <span className="w-[36px] h-[36px] rounded-(--r-sm) tonal flex items-center justify-center shrink-0 text-primary">
                  <IGrid size={19} strokeWidth={1.9} />
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[15.5px] font-semibold text-on leading-tight">{c.name}</span>
                  <span className="block text-[10.5px] text-mut mt-0.5 truncate">{c.desc}</span>
                </span>
                <span className="flex items-center gap-0.5 text-[11.5px] text-mut group-hover:text-primary transition-colors">
                  全部<IChevR size={14} />
                </span>
              </button>
              <div className="scroll-x flex gap-2.5 px-4 snap-x">
                {list.map((v) => (
                  <RowCard key={v.id} v={v} onOpen={() => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: c.name })} />
                ))}
                {!list.length && <PreviewStatus name={c.name} loading={loading[c.cate] !== false} error={errors[c.cate]} onRetry={() => void loadPreview(c.cate)} />}
              </div>
            </section>
          );
        })}

        <div className="px-4 text-center text-[10.5px] text-dim pt-1">— 已展示全部频道 —</div>
      </div>
      {wide && <div />}
    </div>
  );
}

function PreviewStatus({ name, loading, error, onRetry }: { name: string; loading: boolean; error?: string; onRetry: () => void }) {
  return <div className="h-[150px] flex flex-col justify-center items-start gap-2 text-[11.5px] text-dim px-1">
    <span>{loading ? "加载中…" : error || "暂无内容"}</span>
    {!loading && error && <button aria-label={`重试${name}`} onClick={onRetry} className="text-primary pressable">重试</button>}
  </div>;
}

/* ================= 频道详情页 ================= */
export function ChannelPage({ cate, name, onBack, wide }: { cate: string; name: string; onBack: () => void; wide: boolean }) {
  const { push } = useStore();
  const tabs = CHANNEL_TABS[cate] || [];
  const [sub, setSub] = useState(DEFAULT_SUB[cate] ?? tabs[0]?.sub ?? "");
  const [items, setItems] = useState<VideoCard[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const subRef = useRef(sub);
  subRef.current = sub;
  /** 请求序号：切换子分类时旧请求的响应直接丢弃，避免「切了 tab 但列表还是上一个」 */
  const reqId = useRef(0);

  const load = async (target: number) => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      const res = await api.category(cate, target, 20, subRef.current);
      if (id !== reqId.current) return;
      const list = res?.items || [];
      setItems((prev) => (target === 1 ? list : [...prev, ...list.filter((x) => !prev.some((p) => p.id === x.id))]));
      setPage(target);
      setPages(res?.pagination?.pages || target);
      setErr(null);
    } catch (e) {
      if (id !== reqId.current) return;
      setErr((e as Error).message || "加载失败");
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  };

  // 切换子分类：清空列表并从第 1 页重拉
  useEffect(() => {
    setItems([]);
    setPage(0);
    setPages(1);
    setErr(null);
    void load(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sub, cate]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver((es) => {
      if (es[0].isIntersecting && page < pages) void load(page + 1);
    }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pages]);

  const activeTab = tabs.find((t) => t.sub === sub);

  return (
    <div className="absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <button onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></button>
          <span className="w-[40px] h-[40px] rounded-(--r-sm) bg-pc text-on-pc flex items-center justify-center"><IGrid size={21} strokeWidth={1.9} /></span>
          <div className="flex-1 min-w-0">
            <div className="text-[17px] font-bold text-on leading-tight">{name}</div>
            <div className="text-[10.5px] text-mut">
              {activeTab ? `${activeTab.name} · ` : ""}共 {items.length} 部 · 已加载 {page}/{Math.max(pages, 1)} 页
            </div>
          </div>
        </div>
        {tabs.length > 1 && (
          <div className="scroll-x flex gap-2 px-4 pb-3">
            {tabs.map((t) => (
              <button key={t.sub} onClick={() => setSub(t.sub)}
                className={`shrink-0 px-4 h-8 rounded-(--r-ctl) text-[12px] font-semibold pressable ${sub === t.sub ? "tonal text-on-sec" : "bg-s3 text-mut"}`}
                style={sub === t.sub ? { background: "var(--p-sec)", color: "var(--p-primary)" } : undefined}>{t.name}</button>
            ))}
          </div>
        )}
      </div>
      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {items.length ? (
          <Masonry videos={items} wide={wide} onOpen={(v) => push({ kind: "feed", videoIds: items.map((x) => x.id), index: items.findIndex((x) => x.id === v.id), title: name })} />
        ) : err ? (
          <Empty icon={<IGrid size={26} />} title="加载失败" sub={err} action="重试" onAction={() => void load(1)} />
        ) : (
          <div className="flex justify-center py-10"><div className="w-8 h-8 spinner" /></div>
        )}
        <div ref={sentinel} className="h-10" />
        {loading && <div className="flex justify-center py-3"><div className="w-6 h-6 spinner" /></div>}
        {!loading && page >= pages && items.length > 0 && (
          <div className="text-center text-[10.5px] text-dim py-3">— 已经到底啦 —</div>
        )}
      </div>
    </div>
  );
}
