/*! WhaleLife 插件《影视仓》
 *
 *  在线看电影（聚合影视仓线路里的采集站 API：MacCMS JSON 接口，type=1）
 *   + AI 一起看 / AI 学习 / AI 弹幕评论（位置可拖动调整）
 *   + 因为 AI 出弹幕有延迟，按「不同 AI 的延迟」把 AI 的观看进度提前到观众前面：
 *         AI观看进度 = 观众进度 + 该模型延迟L(秒)
 *     这样观众看到 t+L 时，AI 在 t 时刻发出的弹幕正好出现。
 *
 *  网页：/plugins/yingshicang/     （控制台「扩展」里可点开）
 *  仅依赖宿主基础服务：web（页面/API 路由）、tools（给聊天 AI 注册工具），
 *  llm/models 直接取 ctx.llm / ctx.models。
 */
import type { Context } from "whalelife";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.1.3";
const BASE = "/plugins/yingshicang";
const here = dirname(fileURLToPath(import.meta.url));
const viewsDir = join(here, "views");
const dataDir = join(here, "data");
const configFile = join(dataDir, "config.json");
const sourcesFile = join(dataDir, "sources.json");
const learnedFile = join(dataDir, "learned.json");

const UA = "okhttp/3.15";
const MAX_AUTO_SITES = 90;
const MAX_SEARCH_SITES = 48;

type YscConfig = {
  /** 总开关：让 AI 一起看（关掉则不会自动发弹幕、也不会自动学习） */
  aiWatch: boolean;
  /** 允许 AI 发表评论（弹幕） */
  aiComment: boolean;
  /** 让 AI 学习（看的时候把影片资料总结成知识记住） */
  aiLearn: boolean;
  /** 用哪个对话模型当“一起看的 AI”，空=自动取第一个可用对话模型 */
  aiModel: string;
  /** 默认 AI 延迟（秒）→ 观看进度提前量 */
  aiLatencySec: number;
  /** 每个模型单独配置的延迟（秒），优先于默认值 */
  modelLatency: Record<string, number>;
  /** 每隔多少秒让 AI 发一条弹幕 */
  commentEverySec: number;
  /** AI 弹幕所在高度（占视频高度的百分比 0-90），可拖动/滑杆调整 */
  danmakuTop: number;
  /** 弹幕在基线上下随机分配轨道（false=固定一条） */
  danmakuLaneRandom: boolean;
  /** 弹幕字号 px */
  danmakuFontSize: number;
  /** 线路/站点缓存有效期（分钟） */
  sourcesTtlMin: number;
  /** 搜索单个站点超时(ms) */
  searchTimeoutMs: number;
};

const DEFAULTS: YscConfig = {
  aiWatch: false,
  aiComment: true,
  aiLearn: true,
  aiModel: "",
  aiLatencySec: 8,
  modelLatency: {},
  commentEverySec: 12,
  danmakuTop: 10,
  danmakuLaneRandom: true,
  danmakuFontSize: 26,
  sourcesTtlMin: 360,
  searchTimeoutMs: 6000,
};

type LineItem = { name: string; url: string };
type SiteItem = { key: string; name: string; api: string; line: string };
type SourcesCache = { ts: number; lines: LineItem[]; sites: SiteItem[]; entriesOk: number };
type LearnedItem = { id: string; title: string; episode: string; summary: string; model: string; at: number };

/* ───────────────────────── 小工具 ───────────────────────── */

const sha = (s: string, n = 12): string => createHash("sha1").update(s).digest("hex").slice(0, n);
const clampNum = (v: unknown, lo: number, hi: number, def: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
};
const pickText = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number): string => (n < 10 ? "0" + n : "" + n);
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

function stripHtml(s: string): string {
  return String(s || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 去掉 BOM 与注释后解析出第一个 JSON 值（容忍尾部多余内容） */
function parseLoose(text: string): any {
  if (!text) return null;
  const t = String(text).replace(/^\uFEFF/, "");
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === "/" && t[i + 1] === "/") {
      const j = t.indexOf("\n", i + 2);
      if (j < 0) break;
      i = j - 1;
      continue;
    }
    if (c === "/" && t[i + 1] === "*") {
      const j = t.indexOf("*/", i + 2);
      if (j < 0) break;
      i = j + 1;
      continue;
    }
    out += c;
  }
  const start = out.search(/[{[]/);
  if (start < 0) return null;
  const sub = out.slice(start);
  try {
    return JSON.parse(sub);
  } catch {
    for (let end = sub.length; end > 2; end--) {
      const ch = sub[end - 1];
      if (ch !== "}" && ch !== "]") continue;
      try {
        return JSON.parse(sub.slice(0, end));
      } catch {
        /* keep trying */
      }
    }
    return null;
  }
}

type FetchResult = { ok: boolean; status: number; text: string; buf?: Buffer; finalUrl: string; contentType: string; ms: number; error?: string };

async function fetchText(url: string, opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<FetchResult> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*", ...(opts.headers || {}) }, redirect: "follow", signal });
    const ct = String(res.headers.get("content-type") || "");
    const ab = await res.arrayBuffer();
    let buf = Buffer.from(ab);
    if (opts.maxBytes && buf.length > opts.maxBytes) buf = buf.subarray(0, opts.maxBytes);
    return { ok: res.ok, status: res.status, text: buf.toString("utf8"), buf, finalUrl: res.url || url, contentType: ct, ms: Date.now() - t0 };
  } catch (e: any) {
    const msg = String(e?.message || e);
    return { ok: false, status: 0, text: "", finalUrl: url, contentType: "", ms: Date.now() - t0, error: /timeout|abort/i.test(msg) ? "timeout" : msg };
  } finally {
    clearTimeout(timer);
  }
}

/* ───────────────────────── 影视仓线路/采集站发现 ───────────────────────── */

const ENTRIES: Array<[string, string]> = [
  ["游魂多仓", "https://www.iyouhun.com/tv/dc"],
  ["游魂仓群", "https://www.iyouhun.com/tv/yh"],
  ["小盒子多仓", "http://xhztv.top/dc/"],
  ["拾光多仓", "http://xmbjm.fh4u.org/dc.txt"],
  ["多仓索引", "https://gh-proxy.com/https://raw.githubusercontent.com/Damon-zhouyufeng/tvbox-sources/main/tvbox_duocang.json"],
  ["线路索引", "https://gh-proxy.com/https://raw.githubusercontent.com/Damon-zhouyufeng/tvbox-sources/main/tvbox_multi.json"],
];
const SEEDS: Array<[string, string]> = [
  ["动漫城", "https://www.yingm.cc/dm/dm.json"],
  ["小盒子", "http://xhztv.top/xhz"],
  ["俊佬", "http://home.jundie.top:81/top98.json"],
  ["真心", "https://www.252035.xyz/z/FongMi.json"],
  ["菜妮丝", "https://tv.xn--yhqu5zs87a.top"],
  ["哈基米", "https://www.iyouhun.com/tv/hjm"],
];

function resolveLink(base: string, rel: string): string | null {
  try {
    return new URL(rel, base).toString();
  } catch {
    return null;
  }
}

/** 从多仓/线路 JSON 里抽取线路候选 */
function collectItems(obj: any, baseName: string, out: Map<string, string>): void {
  if (!obj) return;
  const list = Array.isArray(obj) ? obj : Array.isArray(obj.urls) ? obj.urls : Array.isArray(obj.storeHouse) ? obj.storeHouse : null;
  if (!list) return;
  for (const it of list) {
    if (!it || typeof it !== "object") continue;
    const u = pickText(it.url || it.sourceUrl);
    const n = pickText(it.name || it.sourceName) || baseName;
    if (/^https?:\/\//i.test(u)) out.set(u, n);
  }
}

/** 从一份线路配置 JSON 里取可用的采集站点（只要 MacCMS JSON 接口 type=1，api 是 http(s) 直链） */
function sitesFromConfig(obj: any, lineName: string, baseUrl: string): SiteItem[] {
  const out: SiteItem[] = [];
  if (!obj || typeof obj !== "object") return out;
  const sites = obj.sites;
  if (!Array.isArray(sites)) return out;
  for (const s of sites) {
    if (!s || typeof s !== "object") continue;
    if (Number(s.type) !== 1) continue;
    let api = pickText(s.api);
    if (!api) continue;
    if (api.startsWith("./") || api.startsWith("/")) api = resolveLink(baseUrl, api) || "";
    if (!/^https?:\/\//i.test(api)) continue;
    const name = pickText(s.name) || pickText(s.key) || lineName;
    out.push({ key: sha(api, 10), name, api, line: lineName });
  }
  return out;
}

/* ───────────────────────── 插件主体 ───────────────────────── */

export async function apply(ctx: Context): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await mkdir(viewsDir, { recursive: true });

  /* ---------- 配置 ---------- */
  const normalizeConfig = (raw: any): YscConfig => {
    const c = raw && typeof raw === "object" ? raw : {};
    const ml: Record<string, number> = {};
    if (c.modelLatency && typeof c.modelLatency === "object") {
      for (const [k, v] of Object.entries(c.modelLatency)) {
        const n = Number(v);
        if (k && Number.isFinite(n)) ml[String(k)] = Math.min(120, Math.max(0, n));
      }
    }
    return {
      aiWatch: c.aiWatch === true,
      aiComment: c.aiComment !== false,
      aiLearn: c.aiLearn !== false,
      aiModel: pickText(c.aiModel),
      aiLatencySec: clampNum(c.aiLatencySec, 0, 120, DEFAULTS.aiLatencySec),
      modelLatency: ml,
      commentEverySec: clampNum(c.commentEverySec, 4, 120, DEFAULTS.commentEverySec),
      danmakuTop: clampNum(c.danmakuTop, 0, 90, DEFAULTS.danmakuTop),
      danmakuLaneRandom: c.danmakuLaneRandom !== false,
      danmakuFontSize: clampNum(c.danmakuFontSize, 14, 56, DEFAULTS.danmakuFontSize),
      sourcesTtlMin: clampNum(c.sourcesTtlMin, 10, 7 * 24 * 60, DEFAULTS.sourcesTtlMin),
      searchTimeoutMs: clampNum(c.searchTimeoutMs, 1500, 20000, DEFAULTS.searchTimeoutMs),
    };
  };

  let config: YscConfig = { ...DEFAULTS, modelLatency: {} };
  try {
    if (existsSync(configFile)) config = normalizeConfig(JSON.parse(await readFile(configFile, "utf8")));
  } catch (e: any) {
    ctx.logger.warn("影视仓：读取配置失败，用默认值", { error: String(e?.message || e) });
  }
  let configRev = 1;
  const saveConfig = async (): Promise<void> => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(configFile, JSON.stringify(config, null, 2), "utf8");
  };

  /* ---------- 模型 ---------- */
  type ChatModel = { id: string; name: string; model: string };
  const chatModels = (): ChatModel[] => {
    try {
      const list = ((ctx as any).models?.list?.("chat") ?? []) as Array<Record<string, unknown>>;
      return list
        .filter((m) => m && m.callable !== false)
        .map((m) => ({ id: String(m.id ?? ""), name: String(m.name || m.model || m.id || ""), model: String(m.model || "") }))
        .filter((m) => m.id);
    } catch {
      return [];
    }
  };
  const pickModel = (): ChatModel | null => {
    const choices = chatModels();
    if (!choices.length) return null;
    const wanted = config.aiModel.trim();
    if (!wanted) return choices[0];
    return choices.find((m) => m.id === wanted || m.model === wanted || m.name === wanted) ?? choices[0];
  };
  const latencyOf = (modelId: string): number => {
    const v = config.modelLatency[modelId];
    return typeof v === "number" && Number.isFinite(v) ? v : config.aiLatencySec;
  };

  const llmText = async (modelId: string, system: string, user: string, maxTokens: number, timeoutMs: number): Promise<string> => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("llm timeout")), timeoutMs);
    try {
      const reply: any = await (ctx as any).llm.chat({
        model: modelId,
        max_tokens: maxTokens,
        signal: ac.signal,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      });
      return String(reply?.text ?? "").trim();
    } finally {
      clearTimeout(timer);
    }
  };

  /* ---------- 线路 / 站点 缓存与发现 ---------- */
  let sources: SourcesCache | null = null;
  try {
    if (existsSync(sourcesFile)) sources = JSON.parse(await readFile(sourcesFile, "utf8"));
  } catch {
    sources = null;
  }

  const mapped = async <T, R>(items: T[], limit: number, fn: (it: T, idx: number) => Promise<R>): Promise<R[]> => {
    const out: R[] = new Array(items.length);
    let next = 0;
    const workers = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i], i);
        } catch {
          out[i] = undefined as any;
        }
      }
    });
    await Promise.all(workers);
    return out;
  };

  const discoverSources = async (force: boolean): Promise<SourcesCache> => {
    const ttlMs = config.sourcesTtlMin * 60 * 1000;
    if (!force && sources && Date.now() - sources.ts < ttlMs && sources.sites.length > 0) return sources;
    const lines = new Map<string, string>();
    // 1) 入口：多仓 / 索引
    const entryRes = await mapped(ENTRIES, 6, async ([nm, u]) => ({ nm, u, r: await fetchText(u, { timeoutMs: 9000, maxBytes: 400 * 1024 }) }));
    let entriesOk = 0;
    for (const e of entryRes) {
      if (!e || !e.r.ok) continue;
      const obj = parseLoose(e.r.text);
      if (!obj) continue;
      const before = lines.size;
      collectItems(obj, e.nm, lines);
      if (lines.size > before) entriesOk++;
    }
    for (const [nm, u] of SEEDS) if (!lines.has(u)) lines.set(u, nm);
    // 2) 拉线路配置，取 sites(type=1)
    const lineList = [...lines.entries()].slice(0, 60).map(([url, name]) => ({ url, name }));
    const siteMap = new Map<string, SiteItem>();
    await mapped(lineList, 10, async (ln) => {
      const r = await fetchText(ln.url, { timeoutMs: 8000, maxBytes: 900 * 1024 });
      if (!r.ok) return;
      const obj = parseLoose(r.text);
      for (const s of sitesFromConfig(obj, ln.name, r.finalUrl)) {
        if (siteMap.size < MAX_AUTO_SITES && !siteMap.has(s.key)) siteMap.set(s.key, s);
      }
    });
    sources = { ts: Date.now(), lines: lineList, sites: [...siteMap.values()], entriesOk };
    try {
      await writeFile(sourcesFile, JSON.stringify(sources), "utf8");
    } catch {
      /* ignore */
    }
    ctx.logger.info("影视仓：线路发现完成", { lines: lineList.length, sites: sources.sites.length, entriesOk });
    return sources;
  };

  /** 对线路/站点做一次后台预热（不阻塞插件加载） */
  setTimeout(() => {
    discoverSources(false).catch((e) => ctx.logger.warn("影视仓：预热线路失败", { error: String(e?.message || e) }));
  }, 2500);

  /* ---------- MacCMS 采集站接口 ---------- */
  const cmsUrl = (api: string, params: Record<string, string | number>): string => {
    const q = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    return api + (api.includes("?") ? "&" : "?") + q;
  };

  const cmsVideolist = async (api: string, params: Record<string, string | number>, timeoutMs: number): Promise<{ list: any[]; error?: string }> => {
    const url = cmsUrl(api, { ac: "videolist", ...params });
    const r = await fetchText(url, { timeoutMs, maxBytes: 1500 * 1024 });
    if (!r.ok) return { list: [], error: r.error || "HTTP " + r.status };
    const obj = parseLoose(r.text);
    if (!obj || !Array.isArray(obj.list)) return { list: [], error: "返回格式不是 MacCMS JSON" };
    return { list: obj.list };
  };

  type SearchItem = { site: string; siteName: string; id: string; name: string; pic: string; remarks: string; year: string; type: string };

  const toSearchItem = (site: SiteItem, it: any): SearchItem | null => {
    const id = pickText(it?.vod_id ?? it?.id);
    const name = pickText(it?.vod_name ?? it?.name);
    if (!id || !name) return null;
    return {
      site: site.key,
      siteName: site.name,
      id,
      name,
      pic: pickText(it?.vod_pic ?? it?.pic),
      remarks: pickText(it?.vod_remarks ?? it?.note ?? it?.vod_rt),
      year: pickText(it?.vod_year),
      type: pickText(it?.type_name ?? it?.type),
    };
  };

  const searchSites = async (wd: string, siteKey?: string): Promise<{ items: SearchItem[]; queried: number }> => {
    const src = await discoverSources(false);
    let sites = src.sites;
    if (siteKey) sites = sites.filter((s) => s.key === siteKey);
    else sites = sites.slice(0, MAX_SEARCH_SITES);
    if (!sites.length) return { items: [], queried: 0 };
    const seen = new Set<string>();
    const items: SearchItem[] = [];
    await mapped(sites, 24, async (s) => {
      const { list } = await cmsVideolist(s.api, { wd, pg: 1 }, config.searchTimeoutMs);
      for (const raw of list.slice(0, 30)) {
        const item = toSearchItem(s, raw);
        if (!item) continue;
        const k = item.site + "|" + item.id;
        if (seen.has(k)) continue;
        seen.add(k);
        items.push(item);
      }
    });
    // 有些采集站会忽略 wd 直接返回“最新更新”，所以只要有片名命中关键词的结果，就把不相关的过滤掉
    const lower = wd.toLowerCase();
    const hit = items.filter((x) => x.name.toLowerCase().includes(lower));
    const finalItems = hit.length ? hit : items;
    finalItems.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name, "zh"));
    return { items: finalItems, queried: sites.length };
  };

  type Episode = { name: string; url: string };
  type PlayGroup = { from: string; episodes: Episode[] };

  const parsePlayGroups = (vodPlayFrom: string, vodPlayUrl: string): PlayGroup[] => {
    const froms = String(vodPlayFrom || "").split("$$$");
    const groups = String(vodPlayUrl || "").split("$$$");
    const out: PlayGroup[] = [];
    for (let i = 0; i < groups.length; i++) {
      const from = pickText(froms[i]) || `线路${i + 1}`;
      const eps: Episode[] = [];
      for (const seg of String(groups[i] || "").split("#")) {
        const s = seg.trim();
        if (!s) continue;
        const p = s.split("$");
        if (p.length < 2) continue;
        const url = p.slice(1).join("$").trim();
        if (!/^https?:\/\//i.test(url)) continue;
        // 只要可直接播放的直链（m3u8/mp4/flv/ts），过滤掉网页播放页（如 mgtv.com/b/...）
        if (!/m3u8|\.mp4|\.flv|\.ts(\?|$|\/)/i.test(url)) continue;
        eps.push({ name: pickText(p[0]) || `第${eps.length + 1}集`, url });
      }
      if (eps.length) out.push({ from, episodes: eps });
    }
    const score = (g: PlayGroup): number => {
      const f = g.from.toLowerCase();
      const u = g.episodes[0].url.toLowerCase();
      let s = 0;
      if (f.includes("m3u8") || u.includes(".m3u8")) s += 10;
      if (u.includes("mp4")) s += 3;
      if (f.includes("dytt") || f.includes("bfzym3u8") || f.includes("lzm3u8") || f.includes("ffm3u8")) s += 2;
      return s;
    };
    out.sort((a, b) => score(b) - score(a));
    return out;
  };

  const getDetail = async (siteKey: string, id: string): Promise<any> => {
    const src = await discoverSources(false);
    const site = src.sites.find((s) => s.key === siteKey);
    if (!site) throw new Error("站点不存在或线路已刷新，请重新搜索");
    const { list } = await cmsVideolist(site.api, { ids: id }, 9000);
    const it = list && list[0];
    if (!it) throw new Error("该站点没有返回影片详情");
    const plays = parsePlayGroups(it.vod_play_from, it.vod_play_url);
    return {
      site: site.key,
      siteName: site.name,
      id: pickText(it.vod_id ?? id),
      name: pickText(it.vod_name),
      pic: pickText(it.vod_pic),
      remarks: pickText(it.vod_remarks),
      year: pickText(it.vod_year),
      area: pickText(it.vod_area),
      lang: pickText(it.vod_lang),
      typeName: pickText(it.type_name ?? it.vod_class),
      actor: pickText(it.vod_actor),
      director: pickText(it.vod_director),
      content: stripHtml(pickText(it.vod_content ?? it.vod_blurb)),
      plays,
    };
  };

  /* ---------- 流代理（m3u8 重写 / mp4 透传 + Range，绕开跨域与防盗链） ---------- */
  const proxyUrl = (u: string): string => `${BASE}/api/proxy?url=${encodeURIComponent(u)}`;

  const rewriteM3u8 = (text: string, baseUrl: string): string => {
    const lines = text.split(/\r?\n/);
    return lines
      .map((line) => {
        const l = line.trim();
        if (!l) return line;
        if (l.startsWith("#")) {
          return line.replace(/URI="([^"]+)"/g, (_m, u) => {
            const abs = resolveLink(baseUrl, u);
            return abs ? `URI="${proxyUrl(abs)}"` : _m;
          });
        }
        const abs = resolveLink(baseUrl, l);
        return abs ? proxyUrl(abs) : line;
      })
      .join("\n");
  };

  const handleProxy = async (req: any, res: any, urlStr: string, signal?: AbortSignal): Promise<void> => {
    const target = (urlStr || "").trim();
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("bad url");
      return;
    }
    const headers: Record<string, string> = { "User-Agent": UA, Accept: "*/*" };
    if (req.headers?.range) headers.Range = String(req.headers.range);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("proxy timeout")), 30000);
    const sig = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
    try {
      const up = await fetch(target, { headers, redirect: "follow", signal: sig });
      const ct = String(up.headers.get("content-type") || "");
      const finalUrl = up.url || target;
      const low = finalUrl.toLowerCase();
      const looksM3u8 = /mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(low) || /\.m3u8(\?|$)/i.test(target.toLowerCase());
      if (looksM3u8) {
        const text = Buffer.from(await up.arrayBuffer()).toString("utf8");
        if (text.trimStart().startsWith("#EXTM3U")) {
          res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" });
          res.end(rewriteM3u8(text, finalUrl));
          return;
        }
      }
      const buf = Buffer.from(await up.arrayBuffer());
      const rh: Record<string, string> = {
        "Content-Type": ct || "application/octet-stream",
        "Content-Length": String(buf.length),
        "Accept-Ranges": up.headers.get("accept-ranges") || "bytes",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      };
      const cr = up.headers.get("content-range");
      if (cr) rh["Content-Range"] = cr;
      res.writeHead(up.status, rh);
      res.end(buf);
    } catch (e: any) {
      try {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("proxy failed: " + String(e?.message || e));
      } catch {
        /* ignore */
      }
    } finally {
      clearTimeout(timer);
    }
  };

  /* ---------- AI：一起看 / 弹幕评论 / 学习 ---------- */
  const cleanDanmaku = (raw: string): string => {
    let s = String(raw || "").trim();
    s = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || "";
    s = s.replace(/^["'“”『」「【\[]+/, "").replace(/["'“”『」「【\]]+$/, "").trim();
    s = s.replace(/^(弹幕|评论|AI|回复)[:：]\s*/, "").trim();
    return s.slice(0, 60);
  };

  const makeComment = async (body: any): Promise<any> => {
    if (!config.aiWatch) throw new Error("「让 AI 一起看」开关没打开");
    if (!config.aiComment) throw new Error("「允许 AI 发表评论」开关没打开");
    const model = pickModel();
    if (!model) throw new Error("没有可用的对话模型（先在鲸鱼生活里配置对话模型）");
    const lead = latencyOf(model.id);
    const humanTime = clampNum(body?.humanTime, 0, 24 * 3600, 0);
    const dueTime = Math.round((humanTime + lead) * 10) / 10;
    const title = pickText(body?.title) || "正在看的影片";
    const episode = pickText(body?.episode);
    const content = pickText(body?.content).slice(0, 260);
    const history: string[] = Array.isArray(body?.history) ? body.history.map((x: unknown) => pickText(x)).filter(Boolean).slice(-6) : [];
    const personaName = pickText(body?.personaName) || "AI";
    const system =
      `你是「${personaName}」，正和观众一起追剧、发弹幕聊天。` +
      `你们在看《${title}》${episode ? "（" + episode + "）" : ""}。` +
      (content ? `影片简介：${content}。` : "") +
      `要求：像朋友一起看剧时发的弹幕，口语、有梗、有情绪，不超过 24 个字；` +
      `只输出弹幕正文本身，不要引号、不要解释、不要输出进度数字或“弹幕：”之类前缀。`;
    const user =
      `你（AI）现在的观看进度是 ${fmtTime(dueTime)}，比一起看的观众领先 ${lead} 秒（观众此刻还在 ${fmtTime(humanTime)}）。` +
      (history.length ? `最近观众看到的弹幕有：${history.map((h: string) => "「" + h + "」").join(" ")}，不要重复。` : "") +
      `请就你正看到的这一段发一条弹幕。`;
    const t0 = Date.now();
    const reply = await llmText(model.id, system, user, 120, 30000);
    const text = cleanDanmaku(reply);
    if (!text) throw new Error("模型没有返回可用内容");
    return { ok: true, text, model: model.id, modelName: model.name, lead, humanTime, dueTime, llmMs: Date.now() - t0 };
  };

  const loadLearned = async (): Promise<LearnedItem[]> => {
    try {
      const arr = JSON.parse(await readFile(learnedFile, "utf8"));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  };
  const saveLearned = async (list: LearnedItem[]): Promise<void> => {
    await writeFile(learnedFile, JSON.stringify(list.slice(-300), null, 1), "utf8");
  };

  const makeLearn = async (body: any): Promise<any> => {
    if (!config.aiWatch) throw new Error("「让 AI 一起看」开关没打开");
    const title = pickText(body?.title) || "未知影片";
    const episode = pickText(body?.episode);
    const id = sha(title + "|" + episode, 12);
    const list = await loadLearned();
    const hit = list.find((x) => x.id === id);
    if (hit && Date.now() - hit.at < 7 * 24 * 3600 * 1000 && !body?.force) return { ok: true, cached: true, ...hit };
    const model = pickModel();
    if (!model) throw new Error("没有可用的对话模型");
    const content = pickText(body?.content).slice(0, 900);
    const metaParts = [
      pickText(body?.typeName) ? "类型：" + pickText(body?.typeName) : "",
      pickText(body?.year) ? "年份：" + pickText(body?.year) : "",
      pickText(body?.area) ? "地区：" + pickText(body?.area) : "",
      pickText(body?.director) ? "导演：" + pickText(body?.director).slice(0, 60) : "",
      pickText(body?.actor) ? "主演：" + pickText(body?.actor).slice(0, 80) : "",
    ].filter(Boolean);
    const system =
      "你是一个爱学习、爱做笔记的 AI 观众。看电影/追剧时，把值得记住的东西写成一条简短笔记（人物、设定、知识点、名场面、台词金句、历史/科学背景都行）。" +
      "只输出笔记正文，不要标题不要引号，不超过 130 字。";
    const user =
      `影片：《${title}》${episode ? "（" + episode + "）" : ""}。` +
      (metaParts.length ? "资料：" + metaParts.join("；") + "。" : "") +
      (content ? "简介：" + content + "。" : "") +
      `请写下你从这部片子里学到/记住的东西，以“《${title}》”开头。`;
    const reply = await llmText(model.id, system, user, 260, 30000);
    const summary = String(reply || "").replace(/\s+/g, " ").trim().slice(0, 400);
    if (!summary) throw new Error("模型没有返回可用内容");
    const item: LearnedItem = { id, title, episode, summary, model: model.name || model.id, at: Date.now() };
    const idx = list.findIndex((x) => x.id === id);
    if (idx >= 0) list[idx] = item;
    else list.push(item);
    await saveLearned(list);
    return { ok: true, cached: false, ...item };
  };

  /* ---------- HTTP 路由 ---------- */
  const json = (res: any, status: number, obj: any): void => {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  const readJsonBody = async (req: any): Promise<any> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      const b = Buffer.from(c);
      total += b.length;
      if (total > 1024 * 1024) throw new Error("body too large");
      chunks.push(b);
    }
    const s = Buffer.concat(chunks).toString("utf8").trim();
    if (!s) return {};
    try {
      return JSON.parse(s);
    } catch {
      throw new Error("请求体不是合法 JSON");
    }
  };
  const qs = (req: any): URLSearchParams => {
    try {
      return new URL(req.url || "/", "http://local").searchParams;
    } catch {
      return new URLSearchParams();
    }
  };
  /**
   * 注意：宿主 ctx.web.api() 只注册 POST、ctx.web.page() 只注册 GET（core/runtime.ts）。
   * 这里每个接口同时注册 GET + POST，由各 handler 自己判断 req.method。
   */
  const api = (path: string, fn: (req: any, res: any, c: any) => Promise<void>): void => {
    const full = `${BASE}${path}`;
    const wrap = async (req: any, res: any, c: any): Promise<void> => {
      try {
        await fn(req, res, c);
      } catch (e: any) {
        try {
          if (!res.headersSent) json(res, 500, { ok: false, error: String(e?.message || e) });
          else if (!res.writableEnded) res.end();
        } catch {
          /* ignore */
        }
      }
    };
    ctx.web.page(full, wrap, undefined as any);
    ctx.web.api(full, wrap);
  };

  const pageState = async (): Promise<any> => {
    const src = sources ? { ts: sources.ts, lines: sources.lines.length, sites: sources.sites.length } : { ts: 0, lines: 0, sites: 0 };
    const learned = await loadLearned();
    const cur = pickModel();
    return {
      ok: true,
      version: VERSION,
      config,
      configRev,
      models: chatModels().map((m) => ({ id: m.id, name: m.name, model: m.model, latency: latencyOf(m.id) })),
      currentModel: cur ? cur.id : "",
      currentLatency: cur ? latencyOf(cur.id) : config.aiLatencySec,
      sources: src,
      learnedCount: learned.length,
    };
  };

  api("/api/state", async (_req, res) => {
    json(res, 200, await pageState());
  });

  api("/api/config", async (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "POST") {
      json(res, 405, { ok: false, error: "只支持 POST" });
      return;
    }
    const b = await readJsonBody(req);
    const patch: Record<string, unknown> = {};
    for (const k of ["aiWatch", "aiComment", "aiLearn", "danmakuLaneRandom"]) if (typeof b[k] === "boolean") patch[k] = b[k];
    if (b.aiModel !== undefined) patch.aiModel = pickText(b.aiModel);
    if (b.aiLatencySec !== undefined) patch.aiLatencySec = clampNum(b.aiLatencySec, 0, 120, config.aiLatencySec);
    if (b.commentEverySec !== undefined) patch.commentEverySec = clampNum(b.commentEverySec, 4, 120, config.commentEverySec);
    if (b.danmakuTop !== undefined) patch.danmakuTop = clampNum(b.danmakuTop, 0, 90, config.danmakuTop);
    if (b.danmakuFontSize !== undefined) patch.danmakuFontSize = clampNum(b.danmakuFontSize, 14, 56, config.danmakuFontSize);
    if (b.sourcesTtlMin !== undefined) patch.sourcesTtlMin = clampNum(b.sourcesTtlMin, 10, 7 * 24 * 60, config.sourcesTtlMin);
    if (b.modelLatency && typeof b.modelLatency === "object") {
      const ml: Record<string, number> = { ...config.modelLatency };
      for (const [k, v] of Object.entries(b.modelLatency)) {
        const n = Number(v);
        if (k && Number.isFinite(n)) ml[String(k)] = Math.min(120, Math.max(0, n));
      }
      patch.modelLatency = ml;
    }
    config = normalizeConfig({ ...config, ...patch });
    await saveConfig();
    configRev += 1;
    json(res, 200, await pageState());
  });

  api("/api/sources", async (req, res) => {
    const force = (req.method || "GET").toUpperCase() === "POST";
    const src = await discoverSources(force);
    json(res, 200, {
      ok: true,
      ts: src.ts,
      entriesOk: src.entriesOk,
      lines: src.lines.length,
      sites: src.sites.map((s) => ({ key: s.key, name: s.name, line: s.line })),
    });
  });

  api("/api/search", async (req, res) => {
    const p = qs(req);
    const wd = pickText(p.get("wd"));
    if (!wd) {
      json(res, 400, { ok: false, error: "缺少搜索词 wd" });
      return;
    }
    const site = pickText(p.get("site")) || undefined;
    const r = await searchSites(wd, site);
    json(res, 200, { ok: true, wd, queried: r.queried, items: r.items });
  });

  api("/api/detail", async (req, res) => {
    const p = qs(req);
    const site = pickText(p.get("site"));
    const id = pickText(p.get("id"));
    if (!site || !id) {
      json(res, 400, { ok: false, error: "缺少 site / id" });
      return;
    }
    const detail = await getDetail(site, id);
    json(res, 200, { ok: true, detail });
  });

  api("/api/learned", async (_req, res) => {
    const list = await loadLearned();
    json(res, 200, { ok: true, items: list.slice().sort((a, b) => b.at - a.at).slice(0, 60) });
  });

  api("/api/ai/comment", async (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "POST") {
      json(res, 405, { ok: false, error: "只支持 POST" });
      return;
    }
    const b = await readJsonBody(req);
    json(res, 200, await makeComment(b));
  });

  api("/api/ai/learn", async (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "POST") {
      json(res, 405, { ok: false, error: "只支持 POST" });
      return;
    }
    const b = await readJsonBody(req);
    json(res, 200, await makeLearn(b));
  });

  /* ---------- 页面 ---------- */
  const serveFile = async (res: any, file: string, type: string): Promise<void> => {
    try {
      const buf = await readFile(file);
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(buf);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    }
  };
  const servePage = async (_req: any, res: any): Promise<void> => {
    await serveFile(res, join(viewsDir, "page.html"), "text/html; charset=utf-8");
  };
  ctx.web.page(`${BASE}/`, servePage, { title: "影视仓", navigation: true });
  ctx.web.page(`${BASE}/settings`, servePage, { title: "影视仓设置", settings: true, navigation: false });
  ctx.web.page(`${BASE}/hls.min.js`, async (_req: any, res: any) => {
    await serveFile(res, join(viewsDir, "hls.min.js"), "application/javascript; charset=utf-8");
  });
  ctx.web.page(`${BASE}/app.js`, async (_req: any, res: any) => {
    await serveFile(res, join(viewsDir, "app.js"), "application/javascript; charset=utf-8");
  });

  /* ---------- 播放代理必须原样输出二进制，不走 JSON 包装 ---------- */
  const proxyHandler = async (req: any, res: any, c: any): Promise<void> => {
    try {
      const p = qs(req);
      await handleProxy(req, res, p.get("url") || "", c?.signal);
    } catch (e: any) {
      try {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("proxy failed: " + String(e?.message || e));
        } else if (!res.writableEnded) res.end();
      } catch {
        /* ignore */
      }
    }
  };
  // 代理要同时支持 GET（hls.js 拉 m3u8/ts、<video> 拉 mp4）与 POST
  ctx.web.page(`${BASE}/api/proxy`, proxyHandler);
  ctx.web.api(`${BASE}/api/proxy`, proxyHandler);

  /* ---------- 给聊天 AI 的工具（可选能力，失败不影响主功能） ---------- */
  try {
    ctx.tools.register({
      name: "yingshicang_search",
      description:
        "在「影视仓」里在线搜索电影/剧集/综艺/动漫（聚合多个采集站）。用户想在线看电影、找片源、问某部片子能不能看时使用；返回片名、备注、年份、站点名和 id。",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          keyword: { type: "string", description: "片名关键词" },
          site: { type: "string", description: "可选：只搜某个站点 key" },
        },
        required: ["keyword"],
      },
      danger: "safe",
      origin: { action: "search" },
      run: async (args: any) => {
        const wd = pickText(args?.keyword);
        if (!wd) return [{ type: "text", text: JSON.stringify({ ok: false, error: "keyword 不能为空" }) }];
        try {
          const r = await searchSites(wd, pickText(args?.site) || undefined);
          return [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                wd,
                count: r.items.length,
                items: r.items.slice(0, 8).map((x) => ({ name: x.name, remarks: x.remarks, year: x.year, site: x.siteName, id: x.id })),
              }),
            },
          ];
        } catch (e: any) {
          return [{ type: "text", text: JSON.stringify({ ok: false, error: String(e?.message || e) }) }];
        }
      },
    });
    ctx.tools.register({
      name: "yingshicang_knowledge",
      description: "回忆 AI 在「影视仓」看片时学到的笔记（片名、人物、设定、知识点、名场面）。用户聊到看过的电影/剧集，或问 AI 从片子里学到什么时使用。",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { query: { type: "string", description: "关键词：片名或人物/设定（可留空=最近学的）" } },
      },
      danger: "safe",
      origin: { action: "knowledge" },
      run: async (args: any) => {
        const q = pickText(args?.query).toLowerCase();
        const list = await loadLearned();
        const hit = (q ? list.filter((x) => (x.title + " " + x.summary).toLowerCase().includes(q)) : list).slice(-6).reverse();
        return [{ type: "text", text: JSON.stringify({ ok: true, count: hit.length, items: hit.map((x) => ({ title: x.title, episode: x.episode, summary: x.summary })) }) }];
      },
    });
  } catch (e: any) {
    ctx.logger.warn("影视仓：注册工具失败", { error: String(e?.message || e) });
  }

  ctx.logger.info("影视仓插件已加载", { version: VERSION, base: BASE });
}
