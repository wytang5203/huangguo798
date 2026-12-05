import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Feed from "../components/Feed";
import { api, isLineError } from "../api";
import type { VideoCard } from "../types";
import { useStore } from "../store";
import { ISearch } from "../icons";

/** 首页失败 / 空态统一用深色，跟随播放页的沉浸风格（底栏在首页也是深色渐变）。
 *  之前用主题色的 Empty，浅色主题下会「白底 + 黑色底栏」，切 tab 时闪一下很突兀。 */
function HomeState({ title, sub, action, onAction }: {
  title: string; sub?: string; action?: string; onAction?: () => void;
}) {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-black">
      <div className="flex flex-col items-center px-8 text-center">
        <div className="w-14 h-14 rounded-full flex items-center justify-center mb-4"
          style={{ background: "rgba(255,255,255,.08)" }}>
          <ISearch size={24} className="text-white/70" />
        </div>
        <div className="text-[14.5px] font-semibold text-white/90">{title}</div>
        {sub && <div className="text-[11.5px] text-white/50 mt-1.5 leading-relaxed max-w-[260px] break-all">{sub}</div>}
        {action && (
          <button onClick={onAction}
            className="mt-5 px-5 h-9 rounded-full bg-white text-black text-[12.5px] font-bold pressable">
            {action}
          </button>
        )}
      </div>
    </div>
  );
}

export default function Home({ active, bottomInset }: { active: boolean; bottomInset: number }) {
  const { toast, lineVersion, bumpLineVersion, lineReady } = useStore();
  const [items, setItems] = useState<VideoCard[]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  /** 当前“有效请求”的令牌：只有最后发起的请求能写状态。
   *  线路切换 / 重试会递增它，从而丢弃之前那条仍在途的请求结果。 */
  const seqRef = useRef(0);
  /** 翻页去重（重载不受它限制，否则会被在途的旧请求挡住 → 首页永远转圈）。 */
  const pagingRef = useRef(false);
  const doneRef = useRef(false);
  /** items 的镜像：load 里要判断「当前有没有内容」，但不能把 items.length 写进依赖
   *  （否则 `load` 每次加载后都变身份，lineVersion 的 effect 会反复重跑 → 死循环）。 */
  const itemsRef = useRef<VideoCard[]>([]);
  itemsRef.current = items;
  /** 本组件生命周期内是否已自愈过一次（防死循环：线路失效只自动换一次） */
  const selfHealedRef = useRef(false);

  const load = useCallback(async (p: number, reset = false) => {
    if (!reset && (pagingRef.current || doneRef.current)) return;
    // reset（首次 / 换线路 / 手动重试）永远发新请求，并用新令牌让旧请求作废
    const seq = ++seqRef.current;
    pagingRef.current = true;
    if (reset) {
      doneRef.current = false;
      setDone(false);
    }
    setLoading(true);
    setError("");
    try {
      /* 首屏在推荐流前 4 页里随机取一页作为起点：官方推荐序列是固定顺序
         （连续 4 次请求首 5 条完全一致），固定取第 1 页就会「每次启动一模一样」。
         翻页仍按 page+1 继续，随机只影响起点，不破坏推荐排序。 */
      const target = reset ? 1 + Math.floor(Math.random() * 4) : p;
      /* 不加 UI 侧超时：网络层本身每次请求 20s 超时、失败自动重试 3 次，
         线路通时 1~3s 就返回，线路不通时也会自己抛错走到下面的 catch。 */
      const res = await api.feed(target, 10);
      if (seq !== seqRef.current) return;
      /* 清洗：id 必须是正整数且本页内不重复。
         缺 id / 重复 id 会让 Feed 的 `key={vid}` 冲突，React 会复用同一个 section，
         整页就只剩一张封面，看起来像「只加载出一张图」。 */
      const list: VideoCard[] = [];
      const pageSeen = new Set<number>();
      for (const v of res?.items || []) {
        const id = Number(v?.id);
        if (!Number.isFinite(id) || id <= 0 || pageSeen.has(id)) continue;
        pageSeen.add(id);
        list.push({ ...v, id });
      }
      setItems((prev) => {
        const base = reset ? [] : prev;
        const seen = new Set(base.map((x) => x.id));
        return [...base, ...list.filter((x) => !seen.has(x.id))];
      });
      setPage(target);
      if (!list.length || (res?.pagination && target >= res.pagination.pages)) {
        doneRef.current = true;
        setDone(true);
      }
    } catch (e) {
      if (seq !== seqRef.current) return;
      const message = (e as Error).message || "加载失败";
      // 当前没有内容（首次/重载）且疑似线路失效 → 自动「获取最新网址」换线路重试一次。
      // 已有内容（翻页）失败不自愈，避免死循环。selfHealedRef 保证只自愈一次。
      if (!itemsRef.current.length && !selfHealedRef.current && isLineError(message)) {
        selfHealedRef.current = true;
        try {
          toast("首页加载失败，正在获取最新线路…", "info");
          const r = await api.lineRefresh();
          if (r.switched) {
            bumpLineVersion(); // 触发下方 useEffect 重置并重新 load(1, true)
            return; // lineVersion 变化会重新走 load
          }
        } catch { /* 自愈本身失败，落到下面正常报错 */ }
      }
      setError(message);
      toast(message, "info");
    } finally {
      if (seq === seqRef.current) {
        pagingRef.current = false;
        setLoading(false);
      }
    }
  }, [toast, bumpLineVersion]);

  /* 首次加载必须等线路门闸放开（全平台一致）：默认线路 hgai10.com 国内可直连，
     但可能临时失效，启动会先探当前线路 / 取最新网址拿到可用线路，否则首屏白转十几秒。
     门闸期间若已切过线路（lineVersion > 0），首次加载交给下面的换线路 effect。 */
  useEffect(() => {
    if (!lineReady || lineVersion !== 0 || itemsRef.current.length) return;
    /* 首次加载必须带 reset=true：只有 reset 分支才会在推荐流前 4 页里随机取起点，
       传 load(1) 会永远命中第 1 页 → 每次刷新首页一模一样。 */
    void load(1, true);
  }, [lineReady, lineVersion, load]);
  useEffect(() => {
    if (lineVersion === 0) return;
    /* 换线路：直接作废旧请求并重新拉第一页（不能因为「有请求在途」而放弃，
       否则 items 已被清空、又不会再发请求 → 首页永久转圈）。 */
    doneRef.current = false;
    setDone(false);
    setItems([]);
    setPage(1);
    setError("");
    void load(1, true);
  }, [lineVersion, load]);

  const ids = items.map((v) => v.id);
  /* 封面兜底：把首页卡片列表映射成 id→card，传给 Feed。
     详情/播放接口慢或失败时，Feed 用卡片自带的 cover 渲染，避免只剩一张黑图。 */
  const cardsMap = useMemo(() => {
    const m: Record<number, VideoCard> = {};
    for (const c of items) m[c.id] = c;
    return m;
  }, [items]);

  return (
    <div className="absolute inset-0 bg-black">
      {items.length ? (
        <Feed videoIds={ids} cardsMap={cardsMap} mode="home" active={active} bottomInset={bottomInset}
          onNearEnd={() => { if (!loading && !done) load(page + 1); }} />
      ) : !loading && error ? (
        <HomeState title="首页加载失败" sub={error} action="重试" onAction={() => void load(1, true)} />
      ) : !loading && done ? (
        <HomeState title="暂无视频" />
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
          <div className="w-9 h-9 spinner" />
          {!lineReady && <div className="text-[11.5px] text-white/60">正在获取最新线路…</div>}
        </div>
      )}
    </div>
  );
}
