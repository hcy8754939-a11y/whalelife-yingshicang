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
import { copyFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "0.2.3";
const BASE = "/plugins/yingshicang";
const here = dirname(fileURLToPath(import.meta.url));
const viewsDir = join(here, "views");
/** 配置文件固定放在插件目录 data/ 下（设置本身不能跟着缓存目录跑） */
const defaultDataDir = join(here, "data");
const configFile = join(defaultDataDir, "config.json");
/** 可随设置迁移的缓存文件（相对缓存目录） */
const CACHE_FILES = ["sources.json", "learned.json", "speedcache.json"] as const;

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
  /** 画质筛选：只显示勾选了画质的资源（low=1080P 以下/未标注，hd1080=1080P，k2=2K，k4=4K） */
  qualities: Record<QualityKey, boolean>;
  /** 搜索结果按「缓存速度」排序（对前若干条候选实际测速，越快越靠前） */
  speedProbe: boolean;
  /** 每次搜索测速的候选数量（0=不测速） */
  speedProbeCount: number;
  /** 单个候选的测速超时(ms) */
  speedTimeoutMs: number;
  /** 播放时自动跳过广告片段（按 m3u8 片段地址识别） */
  adSkip: boolean;
  /** 闲置多少分钟没使用就休眠（0=不休眠）；休眠只释放内存缓存，有请求立即唤醒 */
  idleSleepMin: number;
  /** 数据缓存目录（空=插件目录 data）。sources/learned/speedcache 放在这里 */
  storageDir: string;
  /** 自己的网盘 cookies（百度 / 阿里云盘 / 夸克） */
  drives: DrivesConfig;
};

type QualityKey = "low" | "hd1080" | "k2" | "k4";
type DriveAuth = { enabled: boolean; cookie: string };
type DrivesConfig = { baidu: DriveAuth; aliyun: DriveAuth; quark: DriveAuth };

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
  qualities: { low: true, hd1080: true, k2: true, k4: true },
  speedProbe: true,
  speedProbeCount: 8,
  speedTimeoutMs: 1800,
  adSkip: true,
  idleSleepMin: 30,
  storageDir: "",
  drives: { baidu: { enabled: false, cookie: "" }, aliyun: { enabled: false, cookie: "" }, quark: { enabled: false, cookie: "" } },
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
  await mkdir(defaultDataDir, { recursive: true });
  await mkdir(viewsDir, { recursive: true });

  /* ---------- 配置 ---------- */
  const normalizeConfig = (raw: any): YscConfig => {
    const c = raw && typeof raw === "object" ? raw : {};
    const qraw = c.qualities && typeof c.qualities === "object" ? c.qualities : {};
    const draw = c.drives && typeof c.drives === "object" ? c.drives : {};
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
      qualities: {
        low: qraw.low !== false,
        hd1080: qraw.hd1080 !== false,
        k2: qraw.k2 !== false,
        k4: qraw.k4 !== false,
      },
      speedProbe: c.speedProbe !== false,
      speedProbeCount: Math.round(clampNum(c.speedProbeCount, 0, 24, DEFAULTS.speedProbeCount)),
      speedTimeoutMs: clampNum(c.speedTimeoutMs, 600, 8000, DEFAULTS.speedTimeoutMs),
      adSkip: c.adSkip !== false,
      idleSleepMin: clampNum(c.idleSleepMin, 0, 24 * 60, DEFAULTS.idleSleepMin),
      storageDir: pickText(c.storageDir).slice(0, 500),
      drives: {
        baidu: { enabled: draw.baidu?.enabled === true, cookie: pickText(draw.baidu?.cookie).slice(0, 6000) },
        aliyun: { enabled: draw.aliyun?.enabled === true, cookie: pickText(draw.aliyun?.cookie).slice(0, 6000) },
        quark: { enabled: draw.quark?.enabled === true, cookie: pickText(draw.quark?.cookie).slice(0, 6000) },
      },
    };
  };

  let config: YscConfig = { ...DEFAULTS, modelLatency: {} };
  try {
    if (existsSync(configFile)) config = normalizeConfig(JSON.parse(await readFile(configFile, "utf8")));
  } catch (e: any) {
    ctx.logger.warn("影视仓：读取配置失败，用默认值", { error: String(e?.message || e) });
  }
  let configRev = 1;
  /** 当前生效的缓存目录（用户在设置里改 storageDir 后生效；空 = 插件目录 data） */
  const cacheDir = (dir: string = config.storageDir): string => {
    const d = pickText(dir);
    return d ? resolve(d) : defaultDataDir;
  };
  const cachePath = (name: string): string => join(cacheDir(), name);
  const saveConfig = async (): Promise<void> => {
    await mkdir(defaultDataDir, { recursive: true });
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

  /* ---------- 闲置休眠：一段时间没任何请求就释放内存缓存，下次请求自动唤醒 ---------- */
  let lastActivity = Date.now();
  let sleeping = false;
  const wake = (): void => {
    lastActivity = Date.now();
    if (!sleeping) return;
    sleeping = false;
    ctx.logger.info("影视仓：收到请求，从休眠中唤醒");
  };
  const goSleep = (): void => {
    if (sleeping) return;
    sleeping = true;
    sources = null; // 内存中的线路表释放（磁盘缓存还在，下次按需重新读取）
    speedCache.clear();
    detailCache.clear();
    ctx.logger.info("影视仓：闲置超过设定时间，已休眠（释放内存缓存）");
  };
  setInterval(() => {
    if (sleeping || !config.idleSleepMin) return;
    if (Date.now() - lastActivity >= config.idleSleepMin * 60 * 1000) goSleep();
  }, 20000).unref?.();

  /* ---------- 线路 / 站点 缓存与发现 ---------- */
  let sources: SourcesCache | null = null;
  try {
    if (existsSync(cachePath("sources.json"))) sources = JSON.parse(await readFile(cachePath("sources.json"), "utf8"));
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
      await mkdir(cacheDir(), { recursive: true });
      await writeFile(cachePath("sources.json"), JSON.stringify(sources), "utf8");
    } catch {
      /* ignore */
    }
    ctx.logger.info("影视仓：线路发现完成", { lines: lineList.length, sites: sources.sites.length, entriesOk });
    return sources;
  };

  /**
   * 对线路/站点做一次后台预热（不阻塞响应）。
   * 宿主「插件休眠」要求 apply 无副作用、可重复执行：不能在这里用定时器启动任务。
   * 改为第一次打开页面（GET /api/state）时触发一次；每次休眠唤醒都会重新执行 apply，
   * 下次打开页面时会再次按缓存有效期（ttl 内直接命中磁盘缓存，不发请求）预热。
   */
  let warmStarted = false;
  const warmUp = (): void => {
    if (warmStarted) return;
    warmStarted = true;
    void discoverSources(false).catch((e) => ctx.logger.warn("影视仓：预热线路失败", { error: String(e?.message || e) }));
  };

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

  type SearchItem = {
    site: string;
    siteName: string;
    id: string;
    name: string;
    pic: string;
    remarks: string;
    year: string;
    type: string;
    /** 画质标签（4K / 2K / 1080P / 720P及以下） */
    quality?: string;
    qkey?: QualityKey;
    /** 站点搜索响应耗时 ms（越小越快） */
    siteLat?: number;
    /** 缓存测速结果 KB/s（undefined=未测速） */
    kbps?: number;
  };

  /* ---------- 画质识别 / 缓存测速 / 详情缓存 ---------- */
  const qualityOf = (item: { name: string; remarks: string }): { key: QualityKey; label: string } => {
    const s = (item.name + " " + item.remarks).toLowerCase();
    if (/4k|2160p?|uhd/.test(s)) return { key: "k4", label: "4K" };
    if (/2k|1440p?/.test(s)) return { key: "k2", label: "2K" };
    if (/1080|fhd|蓝光|bd|超清|高清|hd/.test(s)) return { key: "hd1080", label: "1080P" };
    return { key: "low", label: "720P及以下" };
  };

  type SpeedRec = { kbps: number; at: number; ok: boolean };
  const speedCache = new Map<string, SpeedRec>();
  const detailCache = new Map<string, { at: number; detail: any }>();
  try {
    if (existsSync(cachePath("speedcache.json"))) {
      const obj = JSON.parse(await readFile(cachePath("speedcache.json"), "utf8"));
      for (const [k, v] of Object.entries<any>(obj || {})) {
        const kbps = Number(v?.kbps);
        const at = Number(v?.at);
        if (Number.isFinite(kbps) && Number.isFinite(at)) speedCache.set(k, { kbps, at, ok: v?.ok === true });
      }
    }
  } catch {
    /* ignore */
  }
  let speedSaveTimer: any = null;
  const flushSpeedCache = (): void => {
    if (speedSaveTimer) return;
    speedSaveTimer = setTimeout(async () => {
      speedSaveTimer = null;
      try {
        const obj: Record<string, SpeedRec> = {};
        const now = Date.now();
        for (const [k, v] of speedCache) if (now - v.at < 12 * 3600 * 1000) obj[k] = v;
        await mkdir(cacheDir(), { recursive: true });
        await writeFile(cachePath("speedcache.json"), JSON.stringify(obj), "utf8");
      } catch {
        /* ignore */
      }
    }, 1500);
    speedSaveTimer.unref?.();
  };

  /** 读取 url 的数据流，在 ms 时间内尽量多读，返回估算速度 KB/s（失败返回 0） */
  const measureUrl = async (url: string, ms: number): Promise<number> => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    const t0 = Date.now();
    let firstAt = 0;
    let bytes = 0;
    const speed = (): number => {
      const dt = Math.max(1, Date.now() - (firstAt || t0));
      return Math.round(bytes / 1024 / (dt / 1000));
    };
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*", Range: "bytes=0-" }, signal: ac.signal });
      if (!r.ok || !r.body) return 0;
      const reader = (r.body as any).getReader();
      while (Date.now() - t0 < ms) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstAt) firstAt = Date.now(); // 首个字节到达后才开始计时，测得的是吞吐而不是延迟
        bytes += value?.length || 0;
        if (Date.now() - firstAt >= Math.max(350, ms * 0.45)) break; // 已拿到足够样本，不必下完整段
      }
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      return bytes > 0 ? speed() : 0;
    } catch {
      return bytes > 0 ? speed() : 0;
    } finally {
      clearTimeout(timer);
    }
  };

  /** 取 m3u8 文本里第一条非注释 URI（绝对化） */
  const pickFirstUri = (text: string, baseUrl: string): string => {
    for (const line of String(text || "").split(/\r?\n/)) {
      const l = line.trim();
      if (!l || l.startsWith("#")) continue;
      const abs = resolveLink(baseUrl, l);
      if (abs) return abs;
    }
    return "";
  };

  /** 对一个搜索结果实际测缓存速度：详情 → 第一条线路第一集 → (m3u8 取首个分段) → 限时下载估算 KB/s */
  const probeSpeed = async (item: SearchItem, timeoutMs: number): Promise<number> => {
    try {
      const key = item.site + "|" + item.id;
      let hit = detailCache.get(key);
      if (!hit || Date.now() - hit.at > 10 * 60 * 1000) {
        const dd = await getDetail(item.site, item.id, Math.min(4000, Math.max(1200, timeoutMs * 1.8)));
        hit = { at: Date.now(), detail: dd };
        detailCache.set(key, hit);
        if (detailCache.size > 120) detailCache.delete(detailCache.keys().next().value as string);
      }
      const plays: PlayGroup[] = hit.detail?.plays || [];
      const first = plays.find((g) => g.episodes && g.episodes[0]);
      if (!first) return 0;
      const url = first.episodes[0].url;
      const budget = Math.min(2500, Math.max(900, timeoutMs));
      if (/m3u8/i.test(url)) {
        const r1 = await fetchText(url, { timeoutMs: budget, maxBytes: 600 * 1024 });
        if (!r1.ok) return 0;
        let text = r1.text;
        let seg = pickFirstUri(text, r1.finalUrl || url);
        if (!seg) return 0;
        if (!text.includes("#EXTINF") && !text.includes("#EXT-X-TARGETDURATION")) {
          // master 列表：seg 是变体播放列表，继续取其第一个分段
          const r2 = await fetchText(seg, { timeoutMs: budget, maxBytes: 600 * 1024 });
          if (!r2.ok) return 0;
          seg = pickFirstUri(r2.text, r2.finalUrl || seg);
        }
        if (!seg) return 0;
        return await measureUrl(seg, timeoutMs);
      }
      return await measureUrl(url, timeoutMs);
    } catch {
      return 0;
    }
  };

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

  const searchSites = async (wd: string, siteKey?: string): Promise<{ items: SearchItem[]; queried: number; total: number; probed: number }> => {
    const src = await discoverSources(false);
    let sites = src.sites;
    if (siteKey) sites = sites.filter((s) => s.key === siteKey);
    else sites = sites.slice(0, MAX_SEARCH_SITES);
    if (!sites.length) return { items: [], queried: 0, total: 0, probed: 0 };
    const seen = new Set<string>();
    const items: SearchItem[] = [];
    const siteLat = new Map<string, number>();
    await mapped(sites, 24, async (s) => {
      const t0 = Date.now();
      const { list, error } = await cmsVideolist(s.api, { wd, pg: 1 }, config.searchTimeoutMs);
      if (!error) siteLat.set(s.key, Date.now() - t0);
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
    let finalItems = hit.length ? hit : items;
    const total = finalItems.length;
    // 画质标注 + 只保留勾选了的画质
    for (const it of finalItems) {
      const q = qualityOf(it);
      it.quality = q.label;
      it.qkey = q.key;
    }
    finalItems = finalItems.filter((it) => config.qualities[it.qkey as QualityKey] !== false);
    for (const it of finalItems) it.siteLat = siteLat.get(it.site) ?? 9999;
    // 缓存测速排序：已有测速结果的直接复用（6 小时内有效），其余对前 N 条候选实际测速
    const SPEED_TTL = 6 * 3600 * 1000;
    const now = Date.now();
    for (const it of finalItems) {
      const rec = speedCache.get(it.site + "|" + it.id);
      if (rec && now - rec.at < SPEED_TTL) it.kbps = rec.ok ? rec.kbps : 0;
    }
    let probed = 0;
    const wantProbe = config.speedProbe ? Math.max(0, Math.min(config.speedProbeCount, finalItems.length)) : 0;
    if (wantProbe > 0) {
      const need = finalItems
        .filter((it) => it.kbps === undefined)
        .sort((a, b) => (a.siteLat || 9999) - (b.siteLat || 9999) || a.name.length - b.name.length)
        .slice(0, wantProbe);
      await mapped(need, 6, async (it) => {
        const kbps = await probeSpeed(it, config.speedTimeoutMs);
        it.kbps = kbps;
        speedCache.set(it.site + "|" + it.id, { kbps, at: Date.now(), ok: kbps > 0 });
        probed++;
      });
      if (probed > 0) flushSpeedCache();
    }
    // 排得越前：测到速度的按速度从快到慢；没测速/失败的按站点响应耗时从快到慢
    finalItems.sort(
      (a, b) =>
        (a.kbps && a.kbps > 0 ? 0 : 1) - (b.kbps && b.kbps > 0 ? 0 : 1) ||
        (b.kbps || 0) - (a.kbps || 0) ||
        (a.siteLat || 9999) - (b.siteLat || 9999) ||
        a.name.length - b.name.length ||
        a.name.localeCompare(b.name, "zh"),
    );
    return { items: finalItems, queried: sites.length, total, probed };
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

  const getDetail = async (siteKey: string, id: string, timeoutMs = 9000): Promise<any> => {
    const src = await discoverSources(false);
    const site = src.sites.find((s) => s.key === siteKey);
    if (!site) throw new Error("站点不存在或线路已刷新，请重新搜索");
    const { list } = await cmsVideolist(site.api, { ids: id }, timeoutMs);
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
      const arr = JSON.parse(await readFile(cachePath("learned.json"), "utf8"));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  };
  const saveLearned = async (list: LearnedItem[]): Promise<void> => {
    await mkdir(cacheDir(), { recursive: true });
    await writeFile(cachePath("learned.json"), JSON.stringify(list.slice(-300), null, 1), "utf8");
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
        wake();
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
    if (!sources) {
      try {
        if (existsSync(cachePath("sources.json"))) sources = JSON.parse(await readFile(cachePath("sources.json"), "utf8"));
      } catch {
        /* ignore */
      }
    }
    const src = sources ? { ts: sources.ts, lines: sources.lines.length, sites: sources.sites.length } : { ts: 0, lines: 0, sites: 0 };
    const learned = await loadLearned();
    const cur = pickModel();
    let personaName = "";
    try {
      const list: any[] = ((ctx as any).personas?.list?.() ?? []) as any[];
      personaName = pickText(list?.[0]?.name);
    } catch {
      personaName = "";
    }
    return {
      ok: true,
      version: VERSION,
      config,
      configRev,
      models: chatModels().map((m) => ({ id: m.id, name: m.name, model: m.model, latency: latencyOf(m.id) })),
      currentModel: cur ? cur.id : "",
      currentLatency: cur ? latencyOf(cur.id) : config.aiLatencySec,
      personaName: personaName || "AI",
      sources: src,
      learnedCount: learned.length,
      cacheDir: cacheDir(),
      defaultCacheDir: defaultDataDir,
      sleeping,
    };
  };

  /** 把缓存文件从旧目录搬到新目录（目标已存在的跳过；源文件拷贝成功后删除），返回搬了哪些文件 */
  const migrateCache = async (fromDir: string, toDir: string): Promise<string[]> => {
    await mkdir(toDir, { recursive: true });
    const moved: string[] = [];
    for (const name of CACHE_FILES) {
      const a = join(fromDir, name);
      const b = join(toDir, name);
      if (!existsSync(a) || existsSync(b)) continue;
      await copyFile(a, b);
      await unlink(a).catch(() => {});
      moved.push(name);
    }
    return moved;
  };

  /** 试一下自己的网盘 cookie 是否还处于登录状态（尽力而为，接口可能变动） */
  const checkDrive = async (provider: "baidu" | "aliyun" | "quark", cookie: string): Promise<{ ok: boolean; login: boolean; message: string; ms: number }> => {
    const t0 = Date.now();
    const UA_PC = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
    try {
      if (provider === "baidu") {
        const r = await fetch("https://pan.baidu.com/api/loginInfo?channel=chunlei&web=1&app_id=250528&clienttype=0", {
          headers: { "User-Agent": UA_PC, Cookie: cookie, Referer: "https://pan.baidu.com/" },
          signal: AbortSignal.timeout(9000),
        });
        const j: any = await r.json().catch(() => null);
        const d = j?.data;
        const login = !!j && (j.errno === 0 || j.code === 0) && !!d && (!!d.username || !!d.bdstoken || !!d.uk || !!d.loginstate);
        return { ok: true, login, message: login ? "已登录" + (d?.username ? "：" + d.username : "") : "cookie 可能已失效（未检测到登录态）", ms: Date.now() - t0 };
      }
      if (provider === "aliyun") {
        const r = await fetch("https://user.aliyundrive.com/v2/user/get", {
          method: "POST",
          headers: { "User-Agent": UA_PC, Cookie: cookie, Referer: "https://www.aliyundrive.com/", Origin: "https://www.aliyundrive.com", "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(9000),
        });
        const j: any = await r.json().catch(() => null);
        const login = !!j && !!j.userId;
        return { ok: true, login, message: login ? "已登录：" + (j.nickName || j.userName || j.userId) : "cookie 可能已失效（未检测到登录态）", ms: Date.now() - t0 };
      }
      const r = await fetch("https://pan.quark.cn/account/info?fr=pc&platform=pc", {
        headers: { "User-Agent": UA_PC, Cookie: cookie, Referer: "https://pan.quark.cn/" },
        signal: AbortSignal.timeout(9000),
      });
      const j: any = await r.json().catch(() => null);
      const d = j?.data;
      const login = !!d && (j?.status === 200 || j?.code === 0 || j?.success === true) && !!(d.nickname || d.id);
      return { ok: true, login, message: login ? "已登录：" + (d.nickname || d.id) : "cookie 可能已失效（未检测到登录态）", ms: Date.now() - t0 };
    } catch (e: any) {
      return { ok: false, login: false, message: "检测失败：" + String(e?.message || e), ms: Date.now() - t0 };
    }
  };

  api("/api/state", async (_req, res) => {
    warmUp();
    json(res, 200, await pageState());
  });

  api("/api/config", async (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "POST") {
      json(res, 405, { ok: false, error: "只支持 POST" });
      return;
    }
    const b = await readJsonBody(req);
    const patch: Record<string, unknown> = {};
    for (const k of ["aiWatch", "aiComment", "aiLearn", "danmakuLaneRandom", "speedProbe", "adSkip"]) if (typeof b[k] === "boolean") patch[k] = b[k];
    if (b.aiModel !== undefined) patch.aiModel = pickText(b.aiModel);
    if (b.aiLatencySec !== undefined) patch.aiLatencySec = clampNum(b.aiLatencySec, 0, 120, config.aiLatencySec);
    if (b.commentEverySec !== undefined) patch.commentEverySec = clampNum(b.commentEverySec, 4, 120, config.commentEverySec);
    if (b.danmakuTop !== undefined) patch.danmakuTop = clampNum(b.danmakuTop, 0, 90, config.danmakuTop);
    if (b.danmakuFontSize !== undefined) patch.danmakuFontSize = clampNum(b.danmakuFontSize, 14, 56, config.danmakuFontSize);
    if (b.sourcesTtlMin !== undefined) patch.sourcesTtlMin = clampNum(b.sourcesTtlMin, 10, 7 * 24 * 60, config.sourcesTtlMin);
    if (b.speedProbeCount !== undefined) patch.speedProbeCount = Math.round(clampNum(b.speedProbeCount, 0, 24, config.speedProbeCount));
    if (b.speedTimeoutMs !== undefined) patch.speedTimeoutMs = clampNum(b.speedTimeoutMs, 600, 8000, config.speedTimeoutMs);
    if (b.idleSleepMin !== undefined) patch.idleSleepMin = clampNum(b.idleSleepMin, 0, 24 * 60, config.idleSleepMin);
    if (b.qualities && typeof b.qualities === "object") {
      const q: Record<string, boolean> = { ...config.qualities };
      for (const k of ["low", "hd1080", "k2", "k4"]) if (typeof b.qualities[k] === "boolean") q[k] = b.qualities[k];
      patch.qualities = q;
    }
    if (b.drives && typeof b.drives === "object") {
      const d: any = { ...config.drives };
      for (const k of ["baidu", "aliyun", "quark"]) {
        const v = b.drives[k];
        if (!v || typeof v !== "object") continue;
        d[k] = { enabled: v.enabled === undefined ? d[k].enabled : v.enabled === true, cookie: v.cookie === undefined ? d[k].cookie : pickText(v.cookie).slice(0, 6000) };
      }
      patch.drives = d;
    }
    if (b.modelLatency && typeof b.modelLatency === "object") {
      const ml: Record<string, number> = { ...config.modelLatency };
      for (const [k, v] of Object.entries(b.modelLatency)) {
        const n = Number(v);
        if (k && Number.isFinite(n)) ml[String(k)] = Math.min(120, Math.max(0, n));
      }
      patch.modelLatency = ml;
    }
    // 缓存目录：改了就把 sources/learned/speedcache 迁过去（先确认新目录可写）
    let migrated: string[] = [];
    if (b.storageDir !== undefined) {
      const want = pickText(b.storageDir).slice(0, 500);
      const oldDir = cacheDir();
      const newDir = cacheDir(want);
      if (newDir !== oldDir) {
        try {
          await mkdir(newDir, { recursive: true });
          await writeFile(join(newDir, ".ysc-write-test"), "ok");
          await unlink(join(newDir, ".ysc-write-test")).catch(() => {});
          migrated = await migrateCache(oldDir, newDir);
        } catch (e: any) {
          json(res, 400, { ok: false, error: "缓存目录无法写入：" + String(e?.message || e) });
          return;
        }
      }
      patch.storageDir = want;
    }
    config = normalizeConfig({ ...config, ...patch });
    await saveConfig();
    configRev += 1;
    if (patch.storageDir !== undefined) {
      // 目录变了：内存里的线路/测速缓存按新目录重新来
      sources = null;
      speedCache.clear();
      detailCache.clear();
      try {
        if (existsSync(cachePath("sources.json"))) sources = JSON.parse(await readFile(cachePath("sources.json"), "utf8"));
      } catch {
        sources = null;
      }
    }
    json(res, 200, { ...(await pageState()), migrated });
  });

  api("/api/drives/check", async (req, res) => {
    if ((req.method || "GET").toUpperCase() !== "POST") {
      json(res, 405, { ok: false, error: "只支持 POST" });
      return;
    }
    const b = await readJsonBody(req);
    const provider = pickText(b.provider) as "baidu" | "aliyun" | "quark";
    if (!["baidu", "aliyun", "quark"].includes(provider)) {
      json(res, 400, { ok: false, error: "未知网盘" });
      return;
    }
    const cookie = pickText(b.cookie) || config.drives[provider].cookie;
    if (!cookie) {
      json(res, 200, { ok: true, login: false, message: "未填写 cookie", ms: 0 });
      return;
    }
    json(res, 200, await checkDrive(provider, cookie));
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
    json(res, 200, { ok: true, wd, queried: r.queried, total: r.total, probed: r.probed, items: r.items });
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
      wake();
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
