/**
 * 线路（数据源）与频道解析（移植自 src-tauri/src/lines.rs）。
 *
 * 上游只是域名在变，请求链路一致，所以「切线路」= 换 net.base()。
 * 镜像清单来自地址发布页 / 导航页，失败时回退内置种子域名。
 */
import { base, edge, getDirectFirst } from "./net.mjs";
import { probeHello } from "./edge.mjs";

export const FIXED = [
  { name: "默认线路（国内直连）", url: "https://hgai10.com" },
  { name: "备用线路（需代理）", url: "https://huangguoai.com" },
];

const PUBLISH_PAGE = "https://huang-guo.pages.dev/";
const NAV_PAGES = ["https://hgai10.com/", "https://huangguoai.ai/"];
const SEED_MIRROR_DOMAINS = ["qxeylvrkf.cc", "hvgbwwrxd.cc"];
const DEFAULT_SUBDOMAINS = [
  "thu", "pku", "fdu", "sjtu", "zju", "nju", "xmu", "sysu", "whu", "jlu", "scu", "ruc", "bnu",
  "nku", "tju", "sdu", "hust", "xjtu", "hit",
];
const MIRROR_MAX = 60;
const PROBE_TIMEOUT = 8_000;

export function fixed() {
  return FIXED.map((item) => ({ name: item.name, url: item.url }));
}

const uniqPush = (arr, value) => {
  if (value && !arr.includes(value)) arr.push(value);
};

function buildMirrorItems(domains, subs) {
  const items = [];
  const seen = new Set();
  for (const rawDomain of domains) {
    const domain = String(rawDomain || "").replace(/\/+$/, "");
    if (!domain) continue;
    const hosts = subs.length ? subs.map((s) => `${s}.${domain}`) : [domain];
    for (const host of hosts) {
      if (seen.has(host)) continue;
      seen.add(host);
      items.push({ url: `https://${host}`, host });
      if (items.length >= MIRROR_MAX) return items;
    }
  }
  return items;
}

async function getText(url) {
  const res = await getDirectFirst(url, 10_000);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return res.body.toString("utf8");
}

async function mirrorsFromPublishPage() {
  const html = await getText(PUBLISH_PAGE);
  const jsRel = scriptSrc(html) || "publish.js";
  const jsUrl = absolute(PUBLISH_PAGE, jsRel);
  const js = await getText(jsUrl);

  const domains = jsArray(js, "var urls");
  const subs = jsArray(js, "var subdomains");
  if (!domains.length) throw new Error("地址发布页格式有变化：没找到镜像域名");

  const items = buildMirrorItems(domains, subs);
  if (!items.length) throw new Error("地址发布页里没有可用的镜像地址");
  return { source: PUBLISH_PAGE, script: jsUrl, items };
}

function extractAttrValues(html, attrName) {
  const out = [];
  const needle = `${attrName}="`;
  let rest = String(html);
  for (;;) {
    const idx = rest.indexOf(needle);
    if (idx < 0) break;
    const after = rest.slice(idx + needle.length);
    const end = after.indexOf('"');
    if (end < 0) break;
    const candidate = after.slice(0, end).trim();
    uniqPush(out, candidate);
    rest = after.slice(end);
  }
  return out;
}

const extractNavTails = (html) => extractAttrValues(html, "data-route-prefix-tail");
const extractNavHosts = (html) => extractAttrValues(html, "data-route-share-host");

async function mirrorsFromNavPage() {
  let lastErr = "没有可用的导航源";
  for (const page of NAV_PAGES) {
    let html;
    try {
      html = await getText(page);
    } catch {
      continue;
    }
    const hosts = extractNavHosts(html);
    const items = hosts.length
      ? buildMirrorItems(hosts, [])
      : buildMirrorItems(extractNavTails(html), DEFAULT_SUBDOMAINS);

    if (!hosts.length && !extractNavTails(html).length) {
      lastErr = `${page} 未包含镜像根域名`;
      continue;
    }
    if (!items.length) {
      lastErr = `${page} 没有可用的镜像地址`;
      continue;
    }
    return { source: page, items };
  }
  throw new Error(lastErr);
}

function pushUniqueDomain(out, hostOrUrl) {
  const domain = String(hostOrUrl || "")
    .trim()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .trim();
  if (!domain) return;
  const parts = domain.split(".");
  const first = parts[0];
  const isUniSub = DEFAULT_SUBDOMAINS.includes(first) || (first.length >= 4 && parts.length > 2);
  const root = isUniSub ? parts.slice(1).join(".") : domain;
  if (root && root.includes(".")) uniqPush(out, root);
}

async function mirrorsFromSeedEntries() {
  const domains = [];
  for (const seed of SEED_MIRROR_DOMAINS) {
    try {
      const data = await edge(`https://thu.${seed}`, "GET", "/api/site/entries", null, null);
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      for (const entry of entries) {
        if (entry?.key === "latest" && entry?.url) pushUniqueDomain(domains, entry.url);
      }
      if (domains.length) break;
    } catch {
      /* 试下一个种子 */
    }
  }
  for (const seed of SEED_MIRROR_DOMAINS) pushUniqueDomain(domains, seed);
  return { source: "seed-entries", items: buildMirrorItems(domains, DEFAULT_SUBDOMAINS) };
}

/**
 * 镜像清单缓存。三级来源全是网络请求（发布页 → 种子接口 → 导航页），
 * 没缓存时一次要好几秒；而页面抓取每次失败都要问一遍，首屏就会卡十几秒。
 */
const MIRROR_TTL = 5 * 60 * 1000;
let mirrorCache = null;

async function mirrorsUncached() {
  for (const fn of [mirrorsFromPublishPage, mirrorsFromSeedEntries, mirrorsFromNavPage]) {
    try {
      const value = await fn();
      if (value?.items?.length) return value;
    } catch {
      /* 继续回退 */
    }
  }
  return {
    source: "builtin-seed",
    items: buildMirrorItems(SEED_MIRROR_DOMAINS, DEFAULT_SUBDOMAINS),
  };
}

/** 拉地址发布页 → 解析 publish.js → 拼镜像地址；逐级回退（结果缓存 5 分钟） */
export async function mirrors() {
  if (mirrorCache && Date.now() - mirrorCache.at < MIRROR_TTL) return mirrorCache.value;
  const value = await mirrorsUncached();
  mirrorCache = { at: Date.now(), value };
  return value;
}

/* ───────────────────────── 最新网址 + 自动挑线路 ───────────────────────── */

const REFRESH_MAX_CANDIDATES = 24;
const REFRESH_PROBE_BUDGET_MS = 12_000;

export async function probeApi(origin) {
  return probeHello(origin, PROBE_TIMEOUT);
}

/** 获取最新网址并挑一条当下可用线路（不负责切换） */
export async function refresh() {
  const candidates = [];
  let source = "";

  for (const page of NAV_PAGES) {
    try {
      const html = await getText(page);
      const hosts = extractNavHosts(html);
      if (hosts.length) {
        for (const h of hosts) candidates.push(`https://${h}`);
        source = page;
        break;
      }
    } catch {
      /* 试下一个导航源 */
    }
  }

  if (!candidates.length) {
    const list = await mirrors().catch(() => null);
    if (list) {
      source = list.source || "mirrors";
      for (const item of list.items || []) if (item?.url) candidates.push(item.url);
    }
  }

  // 固定线路始终参评（默认国内直连、备用需代理）：导航源与镜像全失效时仍有路可切
  for (const item of FIXED) uniqPush(candidates, item.url);

  if (!candidates.length) {
    return { picked: null, source, candidates: 0, ok_count: 0, probes: [] };
  }

  const list = candidates.slice(0, REFRESH_MAX_CANDIDATES + FIXED.length);
  const probes = [];
  let picked = null;

  await new Promise((resolve) => {
    let remaining = list.length;
    const finish = () => {
      if (remaining <= 0) resolve();
    };
    const timer = setTimeout(resolve, REFRESH_PROBE_BUDGET_MS);

    for (const url of list) {
      const started = Date.now();
      (async () => {
        try {
          const ms = await probeApi(url);
          probes.push({ url, ok: true, status: 200, ms: ms || Date.now() - started });
          if (!picked) picked = url;
        } catch (e) {
          let homeOk = false;
          try {
            const home = await getDirectFirst(`${url}/api/home`, 10_000);
            homeOk = home.status >= 200 && home.status < 300;
          } catch {
            homeOk = false;
          }
          probes.push({
            url,
            ok: homeOk,
            status: e.status ?? null,
            ms: Date.now() - started,
            home_ok: homeOk,
            error: e.message,
          });
          if (homeOk && !picked) picked = url;
        } finally {
          remaining -= 1;
          if (picked || remaining <= 0) {
            clearTimeout(timer);
            resolve();
          } else {
            finish();
          }
        }
      })();
    }
  });

  const okCount = probes.filter((p) => p.ok).length;
  return {
    picked,
    source,
    candidates: list.length,
    ok_count: okCount,
    probes,
  };
}

/** 可达性探测（并发 6 条一组） */
export async function probe(urls) {
  const out = [];
  for (let i = 0; i < urls.length; i += 6) {
    const chunk = urls.slice(i, i + 6);
    const results = await Promise.all(
      chunk.map(async (url) => {
        const normalized = String(url).replace(/\/+$/, "");
        const started = Date.now();
        try {
          await probeApi(normalized);
          return { url, ok: true, status: 200, ms: Date.now() - started };
        } catch (e) {
          return {
            url,
            ok: false,
            status: e.status ?? null,
            ms: Date.now() - started,
            error: e.message,
          };
        }
      }),
    );
    out.push(...results);
  }
  return out;
}

/* ───────────────────────── 频道（分类） ───────────────────────── */

/** 频道顺序以官网导航为准：原创 → 新剧 → 短剧 → 漫剧。
 *  ai-mogai / ai-huanlian 官网已下线，不再展示；原创 / 新剧 是官网独立页面
 *  （`/original/`、`/newest`），官方分类接口不返回，需要单独补齐。 */
export const FALLBACK_CATEGORIES = [
  ["original", "黄果原创", "官方自制 · 每日上新"],
  ["new", "新剧", "最近上新 · 每日上新"],
  ["ai-duanju", "短剧", "AI 短剧 · 每周上新"],
  ["ai-manju", "漫剧", "AI 漫剧 · 每周上新"],
];

/** 官网已下线（接口仍返回、列表为空）→ 不再展示 */
const HIDDEN_CATES = new Set(["ai-huanlian", "ai-mogai"]);

/** 按 FALLBACK_CATEGORIES 的顺序排；未知频道排在最后 */
function cateRank(cate) {
  const i = FALLBACK_CATEGORIES.findIndex(([c]) => c === cate);
  return i < 0 ? FALLBACK_CATEGORIES.length : i;
}

export function fallbackCategories() {
  return {
    source: "builtin",
    items: FALLBACK_CATEGORIES.map(([cate, name, desc]) => ({ cate, name, desc })),
  };
}

/** 官网独立页面频道：不在分类接口里，靠页面是否存在判定（官网删了就自动消失）。 */
const STANDALONE = ["original", "new"];

/** 频道名称/描述的远端覆盖：改文案不必重新发版；拿不到就回退内置文案。 */
const CATE_META_URL =
  process.env.HGHUB_CATE_META_URL ||
  "https://raw.githubusercontent.com/wytang5203/huangguo798/main/server/categories.json";
const CATE_META_TTL = 6 * 60 * 60 * 1000;
let cateMeta = { at: 0, map: {} };
let cateMetaInflight = null;

/** 后台刷新远端文案（不阻塞分类接口，首次仍用本地文案）。 */
function refreshCateMeta() {
  if (cateMetaInflight) return;
  if (cateMeta.at && Date.now() - cateMeta.at < CATE_META_TTL) return;
  cateMetaInflight = (async () => {
    const map = {};
    try {
      const v = JSON.parse(await getText(CATE_META_URL));
      for (const it of Array.isArray(v?.items) ? v.items : []) {
        const cate = String(it?.cate ?? "").trim();
        if (!cate) continue;
        map[cate] = { name: String(it?.name ?? "").trim(), desc: String(it?.desc ?? "").trim() };
      }
      cateMeta = { at: Date.now(), map };
    } catch {
      // 远端不可用：本地文案继续兜底，隔 10 分钟再试
      cateMeta = { at: Date.now() - CATE_META_TTL + 10 * 60 * 1000, map: cateMeta.map };
    } finally {
      cateMetaInflight = null;
    }
  })();
}

/**
 * 该频道当下是否还能用：一律看同源列表首条（独立页也走查询接口）。
 * 与客户端 lines.rs 的 `cate_alive` 完全一致：官网删了栏目、或栏目空了，都自动隐藏。
 */
async function cateAlive(cate) {
  try {
    const path =
      cate === "original"
        ? "/api/videos?is_original=1&page=1&size=1"
        : cate === "new"
          ? "/api/videos?sort=new&page=1&size=1"
          : `/api/videos/category/${cate}?page=1&size=1`;
    const v = await edge(base(), "GET", path, null, null);
    return Array.isArray(v?.items) && v.items.length > 0;
  } catch {
    return false;
  }
}

/**
 * 视频分类清单（官网动态驱动，不依赖本地写死的频道表）：
 * 1) 首页导航 `hg-home-nav-list` 的 `data-nav-route`：官网实际展示的频道（含原创）；
 * 2) 官方分类接口 `/api/site/categories/video`：补名称/排序，也能发现导航未列的频道；
 * 3) 独立页白名单（`/original/`、`/newest`）：接口与导航都不列，但有页面；
 * 4) 合并后逐条探活，只保留真能打开列表的频道。
 * 全部失败才由调用方回退 FALLBACK_CATEGORIES。
 */
async function categoriesDynamic() {
  const [htmlRes, apiRes] = await Promise.allSettled([
    getText(base()),
    edge(base(), "GET", "/api/site/categories/video", null, null),
  ]);

  const found = new Map();
  if (htmlRes.status === "fulfilled") {
    for (const it of parseNavChannels(htmlRes.value)) {
      if (!HIDDEN_CATES.has(it.cate) && !found.has(it.cate)) {
        found.set(it.cate, { cate: it.cate, name: it.name, sort: 0 });
      }
    }
  }
  if (apiRes.status === "fulfilled") {
    const raw = Array.isArray(apiRes.value?.items) ? apiRes.value.items : [];
    for (const it of raw) {
      const cate = String(it?.route ?? "").trim();
      const name = String(it?.name ?? "").trim();
      if (!cate || !name || HIDDEN_CATES.has(cate)) continue;
      const prev = found.get(cate);
      // 导航里的名字才是官网展示名，优先保留；接口只补排序权重
      found.set(cate, { cate, name: prev?.name || name, sort: Number(it?.sort) || prev?.sort || 0 });
    }
  }
  for (const cate of STANDALONE) {
    if (found.has(cate)) continue;
    const local = FALLBACK_CATEGORIES.find(([c]) => c === cate);
    if (local) found.set(cate, { cate, name: local[1], sort: 0 });
  }
  if (!found.size) throw new Error("官网导航与分类接口都没有返回频道");

  const candidates = [...found.values()];
  const checks = await Promise.all(candidates.map((c) => cateAlive(c.cate)));
  refreshCateMeta();
  const meta = cateMeta.map;
  // 探活只用来剔掉「官网已删的栏目」；已知频道（FALLBACK_CATEGORIES，即产品固定四档）
  // 探活失败时仍然保留 —— 手机端并发探活（12 条加密握手）更容易超时，
  // 一旦按失败剔除，「短剧/漫剧」会整块从分类页消失（用户实报过）。
  const known = new Set(FALLBACK_CATEGORIES.map(([c]) => c));
  const items = candidates
    .filter((c, i) => checks[i] || known.has(c.cate))
    .map(({ cate, name, sort }) => {
      const local = FALLBACK_CATEGORIES.find(([c]) => c === cate);
      return {
        cate,
        // 名称翻译按「远端覆盖 → 本地定稿 → 官网展示名」：已知频道的文案不被官网措辞改掉，
        // 官网新增的未知频道则直接沿用官网名，零配置也能显示。
        name: meta[cate]?.name || local?.[1] || name,
        desc: meta[cate]?.desc || local?.[2] || "",
        sort,
      };
    })
    // 排序只影响展示顺序；未知频道排最后，按官网 sort 降序
    .sort((a, b) => cateRank(a.cate) - cateRank(b.cate) || b.sort - a.sort);
  if (!items.length) throw new Error("官网频道全部探活失败");

  return {
    source: htmlRes.status === "fulfilled" ? "site-nav+api" : "site-api",
    items: items.map(({ cate, name, desc }) => ({ cate, name, desc })),
  };
}

/** 分类清单缓存 5 分钟：探活要发多个请求，别每次进分类页都打一遍官网。缓存按线路隔离。 */
const CATEGORIES_TTL = 5 * 60 * 1000;
let categoriesCache = { at: 0, base: "", value: null };

/** 分类清单入口；失败抛错，由调用方回退内置兜底。 */
export async function publicCategories() {
  const origin = base();
  if (
    categoriesCache.value &&
    categoriesCache.base === origin &&
    Date.now() - categoriesCache.at < CATEGORIES_TTL
  ) {
    return categoriesCache.value;
  }
  const value = await categoriesDynamic();
  categoriesCache = { at: Date.now(), base: origin, value };
  return value;
}

function parseNavChannels(html) {
  const start = html.indexOf("hg-home-nav-list");
  if (start < 0) return [];
  const regionEnd = Math.min(start + 8000, html.length);
  const out = [];
  const seen = new Set();
  let cursor = start;

  while (cursor < regionEnd) {
    const rel = html.slice(cursor, regionEnd);
    const aRel = rel.indexOf("<a ");
    if (aRel < 0) break;
    const aAbs = cursor + aRel;
    const gtRel = html.slice(aAbs, regionEnd).indexOf(">");
    if (gtRel < 0) break;
    const tagEnd = aAbs + gtRel + 1;
    const tag = html.slice(aAbs, tagEnd);
    const closeRel = html.slice(tagEnd, regionEnd).indexOf("</a>");
    const labelEnd = closeRel >= 0 ? tagEnd + closeRel : regionEnd;
    const label = stripTags(html.slice(tagEnd, labelEnd)).trim();

    const key = attr(tag, "data-nav-key");
    const route = attr(tag, "data-nav-route");
    const href = attr(tag, "href");

    if (key.startsWith("video_") && label) {
      const cate = route || href.replace(/^\/+|\/+$/g, "").split("/").find((s) => s) || "";
      if (cate && !seen.has(cate)) {
        seen.add(cate);
        out.push({ cate, name: label, desc: "" });
      }
    }

    cursor = closeRel >= 0 ? tagEnd + closeRel + 4 : tagEnd;
  }
  return out;
}

function attr(tag, name) {
  const prefix = `${name}="`;
  const start = tag.indexOf(prefix);
  if (start < 0) return "";
  const vstart = start + prefix.length;
  const end = tag.slice(vstart).indexOf('"');
  if (end < 0) return "";
  return tag.slice(vstart, vstart + end);
}

function stripTags(s) {
  let out = "";
  let inTag = false;
  for (const ch of s) {
    if (ch === "<") inTag = true;
    else if (ch === ">") inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

/* ───────────────────────── publish.js 解析 ───────────────────────── */

function scriptSrc(html) {
  let rest = String(html);
  for (;;) {
    const idx = rest.indexOf('src="');
    if (idx < 0) return null;
    const after = rest.slice(idx + 5);
    const end = after.indexOf('"');
    if (end < 0) return null;
    const candidate = after.slice(0, end);
    if (candidate.includes(".js")) return candidate;
    rest = after.slice(end);
  }
}

function absolute(baseUrl, rel) {
  if (/^https?:\/\//i.test(rel)) return rel;
  try {
    const u = new URL(baseUrl);
    return rel.startsWith("/") ? `${u.origin}${rel}` : `${u.origin}/${rel}`;
  } catch {
    return rel;
  }
}

function jsArray(src, decl) {
  const at = String(src).indexOf(decl);
  if (at < 0) return [];
  const rest = src.slice(at);
  const open = rest.indexOf("[");
  if (open < 0) return [];
  const close = rest.slice(open).indexOf("]");
  if (close < 0) return [];
  return stripLineComments(rest.slice(open + 1, open + close))
    .split(",")
    .map((raw) => raw.trim().replace(/^['"]|['"]$/g, "").trim())
    .filter(Boolean);
}

function stripLineComments(body) {
  let out = "";
  let quote = null;
  const chars = [...body];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "/" && chars[i + 1] === "/") {
      for (i += 1; i < chars.length; i += 1) {
        if (chars[i] === "\n") {
          out += "\n";
          break;
        }
      }
    } else {
      out += ch;
    }
  }
  return out;
}
