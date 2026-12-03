// TANGAN KANAN 2026-10-09: the host removed the `SettingsProvider` export with
// the settings refactor; `SettingsConflictError` is the only symbol this bundle
// still uses. The namespace registration below feature-detects the current host
// (both legacy methods are absent) and the host projects the exported Config
// into the settings form itself, so no import replacement is needed.
import { defineTool, SettingsConflictError, z } from "./host-shims.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";

const DDG_HTML_URL = "https://html.duckduckgo.com/html/";
const DDG_LITE_URL = "https://lite.duckduckgo.com/lite/";
const BING_URL = "https://www.bing.com/search";
const TAVILY_URL = "https://api.tavily.com/search";
const KEENABLE_URL = "https://api.keenable.ai/v1/search";
const KEENABLE_MCP_URL = "https://api.keenable.ai/mcp";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ACCEPT_LANG = "zh-CN,zh;q=0.9,en;q=0.8";

// 语言 → Bing 本地化档案：{ market, acceptLang }。
// lang 字段（设置页可切换）驱动 Bing 的 mkt + Accept-Language，让非中文用户
// 也能拿到本地化结果（俄语搜俄文等）。bingMarket 显式设置时优先于映射。
const LANG_PROFILES = {
  zh: { market: "zh-CN", acceptLang: "zh-CN,zh;q=0.9,en;q=0.8" },
  en: { market: "en-US", acceptLang: "en-US,en;q=0.9" },
  ru: { market: "ru-RU", acceptLang: "ru-RU,ru;q=0.9,en;q=0.8" },
  ja: { market: "ja-JP", acceptLang: "ja-JP,ja;q=0.9,en;q=0.8" },
  de: { market: "de-DE", acceptLang: "de-DE,de;q=0.9,en;q=0.8" },
  fr: { market: "fr-FR", acceptLang: "fr-FR,fr;q=0.9,en;q=0.8" },
  es: { market: "es-ES", acceptLang: "es-ES,es;q=0.9,en;q=0.8" },
  ko: { market: "ko-KR", acceptLang: "ko-KR,ko;q=0.9,en;q=0.8" },
};
// market → 语言（bingMarket 显式设置时反推 accept-language，避免中文优先 header 污染）
const MARKET_TO_LANG = {
  "zh-CN": "zh-CN,zh;q=0.9,en;q=0.8",
  "zh-TW": "zh-TW,zh;q=0.9,en;q=0.8",
  "en-US": "en-US,en;q=0.9",
  "en-GB": "en-GB,en;q=0.9",
  "ru-RU": "ru-RU,ru;q=0.9,en;q=0.8",
  "ja-JP": "ja-JP,ja;q=0.9,en;q=0.8",
  "de-DE": "de-DE,de;q=0.9,en;q=0.8",
  "fr-FR": "fr-FR,fr;q=0.9,en;q=0.8",
  "es-ES": "es-ES,es;q=0.9,en;q=0.8",
  "ko-KR": "ko-KR,ko;q=0.9,en;q=0.8",
};

const FREE_SEARCH_NS = "free-search";
const BRIDGE_PREFIX = "/api/dsh-free-search-settings";
const FREE_ENGINES = ["ddg", "ddg-lite", "bing", "searxng", "anysearch"];
const ALL_ENGINES = ["tinyfish", "firecrawl", "monid", "ddg", "ddg-lite", "bing", "searxng", "anysearch", "exa", "tavily", "keenable", "perplexity", "deepseek-official"];

// 当前插件版本（发布时与 package.json 同步）
const PLUGIN_VERSION = "0.4.24";
// 检查更新的 npm registry 元数据地址（dsh-free-search 是 npmjs 上的公开包）
const NPM_REGISTRY_URL = "https://registry.npmjs.org/dsh-free-search/latest";
const PLUGIN_NPM_URL = "https://www.npmjs.com/package/dsh-free-search";
const PLUGIN_REPO_URL = "https://github.com/DDDMUC/dsh-free-search";

// 查询 npm registry 的最新版本；失败时返回 null（网络/代理问题不阻塞设置页）
async function fetchLatestVersion(signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    const response = await fetch(NPM_REGISTRY_URL, {
      headers: { accept: "application/json", "user-agent": "deepseek-harness/free-search" },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data.version === "string" ? data.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// 简单的 semver 比较（仅处理 x.y.z 主/次/补丁，忽略预发布标签）；a>b 返回 1, a<b 返回 -1, 相等返回 0
function compareVersions(a, b) {
  const na = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const nb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((na[i] ?? 0) > (nb[i] ?? 0)) return 1;
    if ((na[i] ?? 0) < (nb[i] ?? 0)) return -1;
  }
  return 0;
}

// 检测插件的安装模式：找到装有 dsh-free-search 的 profile，判断它是 link 本地开发
// 还是 npm 真安装。
// 原来只用 path.join(process.cwd(), "profiles")：`dsh web` 从 harness 源码 checkout
// 启动时 cwd 下没有 profiles/ 目录，真实的 profile 树在 $DSH_HOME/profiles。
// 所以这里一直返回 null —— 设置页一直显示
// installMode:"unknown"，一键升级永远不可用（updatePlugin 直接以 install-not-found 拒绝）。
const PLUGIN_PACKAGE_NAME = "dsh-free-search";

// profile 树的候选根：DSH_PROFILE_DIR 的父目录 > $DSH_HOME/profiles > cwd/profiles
// （最后一项保留原行为，兼容从 profile 目录里启动的场景）
function profileRoots() {
  const env = process.env;
  const roots = [];
  if (env.DSH_PROFILE_DIR) roots.push(path.dirname(env.DSH_PROFILE_DIR));
  if (env.DSH_HOME) roots.push(path.join(env.DSH_HOME, "profiles"));
  roots.push(path.join(process.cwd(), "profiles"));
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

// 本模块所在的插件根目录，用来识别"哪个 profile 正在运行我们"
function pluginRootDir() {
  try {
    return fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]+$/, "");
  } catch {
    return null;
  }
}

function detectInstallMode() {
  const selfRoot = pluginRootDir();
  const candidates = [];
  for (const profilesDir of profileRoots()) {
    let entries;
    try {
      entries = fs.readdirSync(profilesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profileDir = path.join(profilesDir, entry.name);
      const pkgPath = path.join(profileDir, "node_modules", PLUGIN_PACKAGE_NAME);
      let isLink = false;
      try {
        isLink = fs.lstatSync(pkgPath).isSymbolicLink();
      } catch {
        continue; // 该 profile 没装这个包（保留原 existsSync 检查的语义）
      }
      let resolvesToSelf = false;
      try {
        resolvesToSelf = selfRoot !== null && fs.realpathSync(pkgPath) === selfRoot;
      } catch {}
      candidates.push({ profileDir, isLink, resolvesToSelf });
    }
  }
  if (candidates.length === 0) return null;
  // 优先解析到本模块的那个 profile（= 正在运行我们的 profile）；
  // 找不到就退回扫描到的第一个，与原 first-match 行为一致
  return candidates.find((c) => c.resolvesToSelf) ?? candidates[0];
}

// time_range 支持：固定档 day/week/month/year，或自定义（相对 12h/3d/2mo/1y、绝对 YYYY-MM-DD）
const TIME_RANGES = ["day", "week", "month", "year"];
const DAYS_BY_RANGE = { day: 1, week: 7, month: 30, year: 365 };
const KEENABLE_REL = { day: "1d", week: "7d", month: "1mo", year: "1y" };
const SEARXNG_TIME = { day: "day", week: "week", month: "month", year: "year" };

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, ".000Z");
}

// 把用户/agent 给的 timeRange 解析成统一对象：{ days } 相对天数，或 { after } 绝对日期。
// 输入支持：day/week/month/year、12h/3d/2mo/1y、2026-07-01，或已解析的 {days}/{after} 对象。
// 无效返回 undefined。
function parseTimeRange(input) {
  if (input === undefined || input === null) return undefined;
  // 已解析对象：直接透传
  if (typeof input === "object") {
    if (typeof input.after === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.after)) return { after: input.after };
    if (typeof input.days === "number" && Number.isFinite(input.days) && input.days > 0) return { days: input.days };
    return undefined;
  }
  const s = String(input).trim().toLowerCase();
  if (s.length === 0) return undefined;
  if (TIME_RANGES.includes(s)) return { days: DAYS_BY_RANGE[s] };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { after: s };
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(h|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|year|years)$/);
  if (m) {
    const n = parseFloat(m[1]);
    const unit = m[2][0];
    const days =
      unit === "h" ? n / 24 : unit === "d" ? n : unit === "w" ? n * 7 : unit === "m" ? n * 30 : n * 365;
    return { days };
  }
  return undefined;
}

// 把自定义天数映射到只支持固定档的引擎（Tavily / SearXNG / DDG）的最近似档位
function approximateTimeRange(days) {
  if (days <= 2) return "day";
  if (days <= 14) return "week";
  if (days <= 90) return "month";
  return "year";
}

// 已解析的 timeRange 对象 → 天数。绝对日期 {after} 按真实跨度算出来，
// 不再塌成固定的 7 天窗口（"2020-05-05 之后" 原来会被当成"最近一周"发出去）。
function resolveTimeRangeDays(timeRange) {
  if (timeRange === undefined || timeRange === null || typeof timeRange !== "object") return undefined;
  if (typeof timeRange.days === "number" && Number.isFinite(timeRange.days) && timeRange.days > 0) {
    return timeRange.days;
  }
  if (typeof timeRange.after === "string" && /^\d{4}-\d{2}-\d{2}$/.test(timeRange.after)) {
    const at = Date.parse(`${timeRange.after}T00:00:00Z`);
    if (!Number.isFinite(at)) return undefined;
    return Math.max((Date.now() - at) / 86_400_000, 1 / 24);
  }
  return undefined;
}

// 具名 HTML 实体 → 字面量。仅收录搜索引擎输出里真实出现的排版/空白实体。
// 单趟交替解码（`&#x` / `&#` / 具名共用一次 replace）保证 `&amp;ensp;`
// —— 字面文本 "&ensp;" 的正确编码 —— 只解出 `&`，不被二次解码成 en-space。
const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  hellip: "\u2026",
  ndash: "\u2013",
  mdash: "\u2014",
  bull: "\u2022",
  middot: "\u00b7",
  laquo: "\u00ab",
  raquo: "\u00bb",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  trade: "\u2122",
  copy: "\u00a9",
  reg: "\u00ae",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  sect: "\u00a7",
  para: "\u00b6",
  dagger: "\u2020",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
};

const ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]*));/g;

function decodeEntities(text) {
  return String(text).replace(ENTITY_PATTERN, (whole, hex, dec, name) => {
    if (hex !== undefined) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (dec !== undefined) {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

//#region 结果缓存（防限流/省额度，LRU 50 条，TTL 可配置 0-5 分钟）
const CACHE_MAX_ENTRIES = 50;
// fallback 条目（实际引擎 ≠ 首选引擎时）TTL = 配置 TTL 的 1/5（默认 5 分钟 → 60s）：
// 首选引擎恢复后最多 1 分钟即可拿到新结果，避免回退结果被完整 TTL 钉死；首选成功条目仍用完整 TTL。

// 缓存 key：query / maxResults / timeRange / 首选引擎，再加上所有会改变结果的
// 本地化与安全设置。原来漏掉 lang/bingMarket/safeSearch/region/searxngInstances，
// 用户在设置页把市场从 zh-CN 换成 ru-RU 后，同一个 query 会直接命中旧市场的缓存
// （最多一个 TTL 内都拿不到新市场的结果），而系统提示词明明告诉用户可以改这些。
function buildCacheKey(query, maxResults, timeRangeLabel, preferred, cfg) {
  const localisation = [
    cfg?.lang ?? "",
    cfg?.bingMarket ?? "",
    cfg?.safeSearch ?? "",
    cfg?.region ?? "",
    (cfg?.searxngInstances ?? []).join(","),
  ];
  return [query ?? "", maxResults ?? 5, timeRangeLabel ?? "", preferred, ...localisation].join("\u0000");
}
//#endregion

// 统一的 snippet 清洗：剔除登录/付费墙/订阅等噪音短语，折叠空白，限制长度。
// 只在回退链出口统一应用，各引擎内部不做，避免重复处理。
const SNIPPET_NOISE =
  /\b(sign up|sign in|log in|login|subscribe( to| for)?|member[- ]?only|become a member|create (a )?free account|read more|continue reading|story continues|get started|install (the )?app|view on|medium membership|join \w+ for free|get updates from this writer|stories in your inbox|remember me for|unlock this|free to read|become a patron)\b/gi;

function cleanSnippet(text) {
  if (!text) return text;
  return String(text)
    .replace(SNIPPET_NOISE, " ")
    .replace(/^\s*(#{1,6}\s*|\[\s*x?\s*\]\s*|-\s*\[\s*x?\s*\]\s*|>\s*)/gm, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

// Precompiled patterns for searchBing (declared here so the function body
// stays short; same shapes as the old inline literals).
const BING_BLOCK = /<li class="b_algo"[\s\S]*?<\/li>/g;
const BING_HREF = /<a[^>]*href="(https?:\/\/[^"]+)"/;
const BING_TITLE = /<h2[^>]*>[\s\S]*?<a[^>]*>(.*?)<\/a>[\s\S]*?<\/h2>/;
const BING_SNIPPET = /<p[^>]*>([\s\S]*?)<\/p>/;

function extractDdgUrl(rel) {
  if (!rel) return null;
  const m = rel.match(/uddg=([^&]+)/);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  if (rel.startsWith("//")) return `https:${rel}`;
  return rel;
}

// 统一 limit 归一化：非法/缺失值回落到 10（与各调用点 `maxResults ?? 10` 一致），
// <=0 表示"不要结果"。修掉原实现的两个缺陷：
//   1. `out.length >= limit` 在 push 之后判断，limit<=0 仍会先放行 1 条；
//   2. limit 为 undefined 时比较恒为 false，等于完全不做上限。
const DEFAULT_RESULT_LIMIT = 10;
function normalizeResultLimit(limit) {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_RESULT_LIMIT;
  return Math.max(Math.floor(limit), 0);
}

function uniqueSources(sources, limit) {
  const cap = normalizeResultLimit(limit);
  if (cap <= 0) return [];
  const seen = new Set();
  const out = [];
  for (const s of sources) {
    if (!s || typeof s !== "object") continue;
    if (s.url && !seen.has(s.url)) {
      seen.add(s.url);
      out.push(s);
    }
    if (out.length >= cap) break;
  }
  return out;
}

// engineLabel 只用于生成准确的反爬提示：这个 helper 被 ddg / ddg-lite / bing 共用，
// 原来无论哪个引擎撞上验证页都固定报 "DuckDuckGo ... - Bing works"，
// 真被墙的是 Bing 时这句话正好反了，会让回退链挑错下一个引擎。
const MAX_HTML_CHARS = 2_000_000;

// 从 response body 最多读 limit 字符，超限即取消其余流（undici 会回收连接）。
async function readBoundedBody(response, limit) {
  const stream = response.body;
  if (!stream || typeof stream.getReader !== "function") {
    return (await response.text()).slice(0, limit);
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    text += decoder.decode(part.value, { stream: true });
    if (text.length > limit) {
      await reader.cancel().catch(() => {});
      return text.slice(0, limit);
    }
  }
  return text + decoder.decode();
}

async function fetchHtml(url, signal, acceptLang, engineLabel = "the search engine") {
  // 单次请求超时 12s，避免挂起被当成 Connection error
  let response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    response = await fetch(url, {
      headers: { "user-agent": USER_AGENT, "accept-language": acceptLang ?? ACCEPT_LANG },
      signal: controller.signal,
      redirect: "follow",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`connection error: ${error?.message ?? String(error)}`);
  } finally {
    // 原来只在成功路径清理：fetch 抛错时 12s 定时器和 caller signal 上的
    // abort 监听都会残留，串行回退链跑一轮就能堆出一片（>10 触发 MaxListenersExceededWarning）
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url.split("?")[0]}`);
  }
  // 引擎页面被当成"结果"前必须给一个体积上限：一个被劫持/异常的引擎端点
  // 不能把无界字节流灌进进程内存。搜索结果页实测 < 1MB，2MB 足够宽。
  const html = await readBoundedBody(response, MAX_HTML_CHARS);
  // 反爬验证页检测（HTTP 202 或验证关键字）。202 是 2xx，过得了 response.ok，只能靠正文识别
  if (response.status === 202 || /anomaly|captcha|unusual traffic|robot check/i.test(html.slice(0, 4000))) {
    const error = new Error(`${engineLabel} is rate-limited right now (anti-bot challenge, usually temporary) - another engine will be tried`);
    // 确定性拒绝：同一出口 IP 重试只会烧预算/加深封锁。标记给调度器做长冷却。
    error.code = "MULQI_BLOCKED";
    error.blocked = true;
    throw error;
  }
  return html;
}

// 带重试的抓取：网络错误/空结果时重试，间隔 1.5s，最多 3 次
// 4xx（401/403/404…）是确定性失败，重试只是白等；429 与网络错误才值得重试。
async function fetchHtmlWithRetry(url, signal, acceptLang, engineLabel) {
  let lastError;
  const isRetryable = (error) => {
    // A blocked egress never recovers inside one call: retrying is pure waste.
    if (error?.blocked === true || error?.code === "MULQI_BLOCKED") return false;
    const message = error instanceof Error ? error.message : String(error);
    return !/^HTTP 4\d\d(?:\s|$)/.test(message);
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const html = await fetchHtml(url, signal, acceptLang, engineLabel);
      // 原来判据是 `html.length > 500`：一个合法但很短的结果页（<500 字节）会被
      // 当成"空响应"重试 3 次再整体丢弃。现在只有真正 0 字节才算空；
      // 非空但无结果的页面交给各引擎解析器自然产出 0 条，回退链照常换下一个引擎，
      // 行为不变但不再白烧两次请求。
      if (html.length > 0) return html;
      lastError = new Error("empty response (0 bytes)");
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) throw error;
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw lastError ?? new Error("fetch failed");
}

// Precompiled patterns: the page scan (global block regex) dominates parse CPU.
// exec + early exit stops the scan once the result cap is filled, instead of
// re-matching every block of a ~1MB page. Fused url+title keeps one pass.
const DDG_BLOCK = /<div class="result results_links[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/g;
const DDG_URL_TITLE = /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/;
const DDG_SNIPPET = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/;
const DDG_DATE = /<span[^>]*>\s*([\dT:.+-]+)\s*<\/span>/;

async function searchDdgHtml(query, maxResults, options, signal) {
  const params = new URLSearchParams({ q: query });
  if (options?.region) params.set("kl", options.region);
  // DDG 安全搜索：off(adlt=-1) / moderate(adlt=0) / strict(adlt=1)
  const adlt = options?.safeSearch ?? "off";
  params.set("adlt", adlt === "strict" ? "1" : adlt === "moderate" ? "0" : "-1");
  // DDG 时间过滤：df=d/w/m/y（只支持固定档，自定义取近似档）
  if (options?.timeRange) {
    const df = { day: "d", week: "w", month: "m", year: "y" }[approximateTimeRange(resolveTimeRangeDays(options.timeRange) ?? 7)];
    if (df) params.set("df", df);
  }
  const html = await fetchHtmlWithRetry(`${DDG_HTML_URL}?${params}`, signal, undefined, "DuckDuckGo");
  const cap = normalizeResultLimit(maxResults);
  if (cap === 0) return { sources: [], truncated: false };
  const sources = [];
  const seen = new Set();
  let match;
  DDG_BLOCK.lastIndex = 0;
  while ((match = DDG_BLOCK.exec(html)) !== null && sources.length < cap) {
    const block = match[0];
    const urlMatch = block.match(DDG_URL_TITLE);
    if (!urlMatch) continue;
    const url = extractDdgUrl(urlMatch[1]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const snippetMatch = block.match(DDG_SNIPPET);
    const dateMatch = block.match(DDG_DATE);
    sources.push({
      url,
      // urlMatch[2] is always defined when the fused regex matched (possibly ""),
      // mirroring the old separate titleMatch so the field presence stays identical.
      ...(urlMatch[2] !== undefined ? { title: stripTags(urlMatch[2]) } : {}),
      ...(snippetMatch ? { snippet: stripTags(snippetMatch[1]) } : {}),
      ...(dateMatch ? { publishedAt: dateMatch[1] } : {}),
    });
  }
  return { sources, truncated: false };
}

async function searchDdgLite(query, maxResults, options, signal) {
  const params = new URLSearchParams({ q: query });
  const adlt = options?.safeSearch ?? "off";
  params.set("adlt", adlt === "strict" ? "1" : adlt === "moderate" ? "0" : "-1");
  // DDG Lite 同样支持 df 时间过滤
  if (options?.timeRange) {
    const df = { day: "d", week: "w", month: "m", year: "y" }[approximateTimeRange(resolveTimeRangeDays(options.timeRange) ?? 7)];
    if (df) params.set("df", df);
  }
  const html = await fetchHtmlWithRetry(`${DDG_LITE_URL}?${params}`, signal, undefined, "DuckDuckGo Lite");
  const cap = normalizeResultLimit(maxResults);
  if (cap === 0) return { sources: [], truncated: false };
  // Snippets stay paired by position with the link sequence (snippet i belongs
  // to link i), so the snippet list is still matched up front; only the link
  // scan becomes lazy with early exit at the cap.
  const DDG_LITE_LINK = /<a[^>]*class=['"]result-link['"][^>]*>[\s\S]*?<\/a>/g;
  const snippetMatches = html.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g) ?? [];
  const sources = [];
  const seen = new Set();
  let index = 0;
  let match;
  DDG_LITE_LINK.lastIndex = 0;
  while ((match = DDG_LITE_LINK.exec(html)) !== null) {
    const tag = match[0];
    const snippet = snippetMatches[index]?.match(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/)?.[1];
    index += 1;
    const hrefMatch = tag.match(/href="([^"]*)"/);
    if (!hrefMatch) continue;
    const url = extractDdgUrl(hrefMatch[1]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const titleMatch = tag.match(/class=['"]result-link['"][^>]*>(.*?)<\/a>/);
    sources.push({
      url,
      ...(titleMatch ? { title: stripTags(titleMatch[1]) } : {}),
      ...(snippet ? { snippet: stripTags(snippet) } : {}),
    });
    if (sources.length >= cap) break;
  }
  return { sources, truncated: false };
}

async function searchBing(query, maxResults, options, signal) {
  // mkt：显式 bingMarket 优先；否则按 lang 映射（zh→zh-CN, ru→ru-RU ...）
  const profile = LANG_PROFILES[options?.lang] ?? LANG_PROFILES.zh;
  const market = options?.bingMarket ?? profile.market;
  const params = new URLSearchParams({ q: query, mkt: market });
  // Accept-Language：显式 bingMarket 时按 market 反推（避免中文 header 污染），否则用 lang 档案
  const acceptLang = options?.bingMarket
    ? (MARKET_TO_LANG[market] ?? ACCEPT_LANG)
    : (profile.acceptLang ?? ACCEPT_LANG);
  const adlt = options?.safeSearch ?? "off";
  if (adlt === "off") params.set("adlt", "off");
  else if (adlt === "moderate") params.set("adlt", "moderate");
  else if (adlt === "strict") params.set("adlt", "strict");
  const html = await fetchHtmlWithRetry(`${BING_URL}?${params}`, signal, acceptLang, "Bing");
  const cap = normalizeResultLimit(maxResults);
  if (cap === 0) return { sources: [], truncated: false };
  const sources = [];
  const seen = new Set();
  let match;
  BING_BLOCK.lastIndex = 0;
  while ((match = BING_BLOCK.exec(html)) !== null && sources.length < cap) {
    const block = match[0];
    const hrefMatch = block.match(BING_HREF);
    if (!hrefMatch || seen.has(hrefMatch[1])) continue;
    seen.add(hrefMatch[1]);
    const titleMatch = block.match(BING_TITLE);
    const snippetMatch = block.match(BING_SNIPPET);
    sources.push({
      url: hrefMatch[1],
      ...(titleMatch ? { title: stripTags(titleMatch[1]) } : {}),
      ...(snippetMatch ? { snippet: stripTags(snippetMatch[1]) } : {}),
    });
  }
  return { sources, truncated: false };
}

//#region searxng (meta-search, free instances, auto-failover)
const SEARXNG_INSTANCES = [
  "https://opnxng.com",
  "https://priv.au",
  "https://searx.be",
  "https://searx.tiekoetter.com",
  "https://search.inetol.net",
  "https://paulgo.io",
];

async function searchSearxng(query, maxResults, options, signal) {
  const instances = options?.searxngInstances?.length
    ? options.searxngInstances
    : SEARXNG_INSTANCES;
  // 聚合所有实例的失败原因，避免只显示最后一个实例的错误
  const errors = [];
  for (const base of instances) {
    // 每个实例独立的 controller + 8s 超时；统一在 finally 里清理，
    // 避免 !response.ok 的 continue 路径漏掉定时器和 abort 监听
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const params = new URLSearchParams({ q: query, format: "json" });
      // SearXNG 原生支持 time_range 过滤（只支持固定档，自定义取近似档）
      if (options?.timeRange) {
        const tr = SEARXNG_TIME[approximateTimeRange(resolveTimeRangeDays(options.timeRange) ?? 7)];
        if (tr) params.set("time_range", tr);
      }
      const response = await fetch(`${base}/search?${params}`, {
        headers: { "user-agent": USER_AGENT, accept: "application/json" },
        signal: ctrl.signal,
      });
      if (!response.ok) {
        errors.push(`${base}: HTTP ${response.status}`);
        continue;
      }
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.results)) {
        errors.push(`${base}: invalid JSON`);
        continue;
      }
      const sources = data.results
        .filter((r) => r.url)
        .map((r) => ({
          url: r.url,
          ...(r.title ? { title: String(r.title) } : {}),
          ...(r.content ? { snippet: String(r.content) } : {}),
        }));
      if (sources.length > 0) {
        return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
      }
      errors.push(`${base}: 0 results`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${base}: ${message}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  // 空实例列表兜底：避免 "all SearXNG instances failed: " 尾巴悬空
  const detail = errors.length > 0 ? errors.join(", ") : "no instances configured";
  // Note 会引用这个错误消息，截断避免 6 实例全挂时刷屏
  throw new Error(`all SearXNG instances failed: ${detail.slice(0, 300)}`);
}
//#endregion

//#region keyless engines (AnySearch / Exa MCP - free, no API key)
const ANYSEARCH_URL = "https://api.anysearch.com/v1/search";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

// AnySearch: 免费匿名额度（无 key），结构化 JSON 结果
async function searchAnysearch(query, maxResults, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    response = await fetch(ANYSEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, max_results: maxResults ?? 5 }),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`AnySearch request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) throw new Error(`AnySearch API error (HTTP ${response.status})`);
  const data = await response.json();
  if (data.code !== 0) throw new Error(`AnySearch API error: ${data.message ?? data.code}`);
  const results = data.data?.results ?? [];
  return {
    sources: results
      .filter((r) => r.url)
      .map((r) => ({
        url: r.url,
        ...(r.title ? { title: String(r.title) } : {}),
        ...(r.snippet ? { snippet: String(r.snippet).slice(0, 300) } : {}),
      })),
    truncated: false,
  };
}

// Custom paid engines (user chain: TinyFish -> Firecrawl -> MONID) — patched locally
// TinyFish Search API: GET https://api.search.tinyfish.ai?query=... (X-API-Key).
// Kontrak identik dengan @deepseek-ai/dsh-web-search-tinyfish di checkout harness.
async function searchTinyFish(query, maxResults, apiKey, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    response = await fetch(`https://api.search.tinyfish.ai?query=${encodeURIComponent(query)}`, {
      method: "GET",
      headers: { accept: "application/json", "x-api-key": apiKey, "user-agent": "deepseek-harness/free-search-chain" },
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`TinyFish request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    let detail = "";
    try {
      const errBody = await response.json();
      detail = errBody?.error?.message ?? errBody?.message ?? "";
    } catch {}
    throw new Error(`TinyFish API error (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const data = await response.json();
  return {
    sources: (data.results ?? [])
      .filter((r) => r.url)
      .map((r) => ({
        url: String(r.url),
        ...(r.title ? { title: String(r.title) } : {}),
        ...(r.snippet ? { snippet: String(r.snippet).slice(0, 300) } : {}),
        ...(r.date ? { publishedAt: String(r.date) } : {}),
      })),
    truncated: false,
  };
}

// Firecrawl Search API: POST https://api.firecrawl.dev/v1/search (Bearer key).
async function searchFirecrawl(query, maxResults, apiKey, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    response = await fetch("https://api.firecrawl.dev/v1/search", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, limit: Math.min(Math.max(maxResults ?? 5, 1), 10) }),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Firecrawl request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    let detail = "";
    try {
      const errBody = await response.json();
      detail = errBody?.error ?? errBody?.message ?? "";
    } catch {}
    throw new Error(`Firecrawl API error (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const data = await response.json();
  if (data.success === false) throw new Error(`Firecrawl API error: ${data.error ?? "unknown"}`);
  const results = Array.isArray(data.data) ? data.data : (data.data?.web ?? []);
  return {
    sources: results
      .filter((r) => r.url)
      .map((r) => ({
        url: String(r.url),
        ...(r.title ? { title: String(r.title) } : {}),
        ...(r.description ? { snippet: String(r.description).slice(0, 300) } : {}),
      })),
    truncated: false,
  };
}

// MONID gateway: POST https://api.monid.ai/v1/run -> Octen /search (pay-per-call ~$0.001).
async function searchMonid(query, maxResults, apiKey, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    response = await fetch("https://api.monid.ai/v1/run", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        provider: "octen",
        endpoint: "/search",
        input: { body: { query, count: Math.min(Math.max(maxResults ?? 5, 1), 10) } },
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Monid request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    let detail = "";
    try {
      const errBody = await response.json();
      detail = errBody?.error?.message ?? errBody?.message ?? "";
    } catch {}
    throw new Error(`Monid API error (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const data = await response.json();
  if (data.status && data.status !== "COMPLETED") {
    throw new Error(`Monid run status ${data.status}${data.error?.message ? `: ${data.error.message}` : ""}`);
  }
  const results = data.output?.data?.results ?? [];
  return {
    sources: results
      .filter((r) => r.url)
      .map((r) => ({
        url: String(r.url),
        ...(r.title ? { title: String(r.title) } : {}),
        ...(r.highlight ? { snippet: String(r.highlight).slice(0, 300) } : {}),
      })),
    truncated: false,
  };
}

// Exa MCP: 匿名公开 MCP（无 key），web_search_exa 工具
async function searchExaMCP(query, maxResults, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    response = await fetch(EXA_MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: "web_search_exa", arguments: { query, numResults: maxResults ?? 5 } },
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Exa MCP request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) throw new Error(`Exa MCP error (HTTP ${response.status})`);
  const text = await response.text();
  // 解析 SSE：一个响应里可能先出现 notifications/progress 之类的通知帧，
  // 之后才是带 result 的响应帧。原来只吃第一个可解析的 data: 行，
  // 遇到"通知在最前"就 json.result 为空 → 静默返回 0 条（无任何错误）。
  // 现在逐帧判定：只认带 result / error 的 JSON-RPC 响应帧，通知帧跳过。
  let json = null;
  for (const line of text.split("\n")) {
    // SSE 规范里 `data:` 后的单个空格是可选的
    const match = /^data:\s?(.*)$/.exec(line);
    if (!match) continue;
    const payload = match[1].trim();
    if (!payload) continue;
    let frame;
    try {
      frame = JSON.parse(payload);
    } catch {
      continue;
    }
    if (frame && typeof frame === "object" && ("result" in frame || "error" in frame)) {
      json = frame;
      break;
    }
  }
  if (!json || json.error) {
    throw new Error(`Exa MCP error: ${json?.error?.message ?? "no data"}`);
  }
  const content = json.result?.content ?? [];
  const sources = [];
  const textBlocks = content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  // 解析 "Title: X\nURL: Y\nPublished: Z\nHighlights:\n..."
  const blocks = textBlocks.split(/\n(?=Title:)/);
  for (const block of blocks) {
    const title = block.match(/^Title: (.+)$/m)?.[1];
    const url = block.match(/^URL: (\S+)$/m)?.[1];
    const published = block.match(/^Published: (.+)$/m)?.[1];
    const highlights = block.split(/^Highlights:$/m)[1]?.split("\n").filter((l) => l.trim() && !l.trim().startsWith("...")).slice(0, 3).join(" ");
    if (!url) continue;
    sources.push({
      url,
      ...(title ? { title } : {}),
      ...(highlights ? { snippet: highlights.slice(0, 300) } : {}),
      // 只保留日期形态（ISO 或 YYYY-MM-DD），过滤 "N/A" 等占位符
      ...(published && /^\d{4}-\d{2}-\d{2}/.test(published) ? { publishedAt: published } : {}),
    });
  }
  // 原来漏了 uniqueSources 上限：MCP 端返回多少就透多少，maxResults 被忽略
  return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
}
//#endregion

//#region platform search (GitHub / V2EX / Bilibili / Reddit / HN / StackOverflow / Wikipedia / npm)
// 平台 API 引擎（GitHub/V2EX/Bilibili/Reddit/HN/StackOverflow/Wikipedia/npm）原来
// 只在调用方显式传 signal 时才带超时，而 platform_search 工具传的是 undefined ——
// 上游一挂整个工具调用就永久挂起。这里统一补一个 15s 自超时，并与外部 signal 组合。
const PLATFORM_TIMEOUT_MS = 15000;
function withPlatformTimeout(signal) {
  const timeout = AbortSignal.timeout(PLATFORM_TIMEOUT_MS);
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;
}

const PLATFORMS = {
  github: { name: "GitHub" },
  v2ex: { name: "V2EX" },
  bilibili: { name: "Bilibili" },
  reddit: { name: "Reddit" },
  hn: { name: "Hacker News" },
  stackoverflow: { name: "Stack Overflow" },
  wikipedia: { name: "Wikipedia" },
  npm: { name: "npm" },
};

async function searchGithub(query, maxResults, signal) {
  const response = await fetch(
    `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${maxResults ?? 5}`,
    {
      headers: { "user-agent": USER_AGENT, accept: "application/vnd.github+json" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`GitHub API error (HTTP ${response.status})`);
  const data = await response.json();
  return {
    sources: (data.items ?? []).map((item) => ({
      url: item.html_url,
      title: item.full_name ?? item.name,
      snippet: `${item.description ?? ""}${item.stargazers_count ? ` ⭐${item.stargazers_count}` : ""}`.trim(),
    })),
    truncated: false,
  };
}

async function searchV2ex(query, maxResults, signal) {
  const response = await fetch("https://www.v2ex.com/api/topics/hot.json", {
    headers: { "user-agent": USER_AGENT },
    signal: withPlatformTimeout(signal),
  });
  if (!response.ok) throw new Error(`V2EX API error (HTTP ${response.status})`);
  const topics = await response.json();
  const q = query.toLowerCase().trim();
  const matched = Array.isArray(topics)
    ? topics.filter((t) => (t.title ?? "").toLowerCase().includes(q) || (t.content ?? "").toLowerCase().includes(q))
    : [];
  const sources = uniqueSources(
    matched.map((t) => ({
      url: `https://www.v2ex.com/t/${t.id}`,
      title: t.title,
      ...(t.content ? { snippet: String(t.content).slice(0, 200) } : {}),
    })),
    maxResults ?? 5
  );
  // V2EX 没有免 key 的搜索 API，这里只能扫 /api/topics/hot.json（约 8 条当日热帖）。
  // 之前 0 命中会静默走成 "No results found."，让模型/用户以为 V2EX 上真的没有相关内容。
  // 现在把"只能看到热帖"这个限制明确抛出来，调用方拿得到真实原因而不是假阴性。
  if (sources.length === 0) {
    throw new Error(
      `V2EX has no public search API - only the current hot-topics feed could be scanned, and "${query}" matched none of its ${Array.isArray(topics) ? topics.length : 0} entries. Ask the user to search V2EX directly.`
    );
  }
  return { sources, truncated: false };
}

async function searchBilibili(query, maxResults, signal) {
  const response = await fetch(
    `https://api.bilibili.com/x/web-interface/search/all/v2?keyword=${encodeURIComponent(query)}`,
    {
      headers: { "user-agent": USER_AGENT, referer: "https://www.bilibili.com" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`Bilibili API error (HTTP ${response.status})`);
  const data = await response.json();
  if (data.code !== 0) throw new Error(`Bilibili API error: ${data.message ?? data.code}`);
  const sources = [];
  for (const section of data.data?.result ?? []) {
    for (const item of section.data ?? []) {
      if (!item.arcurl) continue;
      sources.push({
        url: item.arcurl,
        title: item.title ? String(item.title).replace(/<[^>]+>/g, "") : item.bvid,
        ...(item.desc ? { snippet: String(item.desc).slice(0, 200) } : {}),
      });
      if (sources.length >= (maxResults ?? 5)) break;
    }
    if (sources.length >= (maxResults ?? 5)) break;
  }
  return { sources, truncated: false };
}

// Reddit 的 .json 搜索端点现在需要 OAuth（old.reddit.com 302 到 /login 后 404，
// www/api.reddit.com 直接 403），本机直连全部不可用。Atom feed 是同一站点、
// 同一搜索语义下仍然免 key 可用的官方端点，所以改走 RSS 并做最小解析。
async function searchReddit(query, maxResults, signal) {
  const limit = Math.max(Math.min(maxResults ?? 5, 100), 1);
  const response = await fetch(
    `https://www.reddit.com/search.rss?q=${encodeURIComponent(query)}&limit=${limit}&sort=relevance`,
    {
      headers: {
        "user-agent": `${USER_AGENT} (dsh-free-search; contact: github.com/DDDMUC)`,
        accept: "application/atom+xml, application/rss+xml, application/xml;q=0.9, */*;q=0.8",
      },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`Reddit API error (HTTP ${response.status})`);
  const xml = await response.text();
  // Atom 转义有两层：<content type="html"> 的正文是"HTML 再转义进 XML"，
  // 必须解两次实体才落到真正的 HTML。只解一次会在 snippet 里残留 &#32; 和 &lt;a&gt;
  // （live e2e 实测复现过）。<title> 的 type 默认是 text，解一次就够。
  const decodeXml = (s) => decodeEntities(String(s));
  const decodeXmlThenHtml = (s) =>
    decodeEntities(decodeEntities(String(s)))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const sources = [];
  for (const entry of xml.match(/<entry[\s\S]*?<\/entry>/g) ?? []) {
    const url = /<link[^>]*href="([^"]+)"/.exec(entry)?.[1];
    if (!url) continue;
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/.exec(entry);
    const contentMatch = /<content[^>]*>([\s\S]*?)<\/content>/.exec(entry);
    const updated = /<updated>([^<]+)<\/updated>/.exec(entry)?.[1];
    sources.push({
      url,
      ...(titleMatch ? { title: decodeXml(titleMatch[1]).replace(/\s+/g, " ").trim() } : {}),
      ...(contentMatch ? { snippet: cleanSnippet(decodeXmlThenHtml(contentMatch[1])) } : {}),
      ...(updated && /^\d{4}-\d{2}-\d{2}/.test(updated) ? { publishedAt: updated } : {}),
    });
  }
  return { sources: uniqueSources(sources, limit), truncated: false };
}

async function searchHackerNews(query, maxResults, signal) {
  const response = await fetch(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${maxResults ?? 5}`,
    {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`Hacker News API error (HTTP ${response.status})`);
  const data = await response.json();
  return {
    sources: (data.hits ?? [])
      .filter((h) => h.title || h.story_title)
      .map((h) => ({
        // 有外链用外链，纯讨论帖用 HN 讨论页
        url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
        title: h.title ?? h.story_title,
        ...((h.points !== undefined && h.points !== null) || (h.num_comments !== undefined && h.num_comments !== null)
          ? { snippet: `HN discussion · ${h.points ?? 0} points · ${h.num_comments ?? 0} comments` }
          : {}),
      })),
    truncated: false,
  };
}

async function searchStackOverflow(query, maxResults, signal) {
  const response = await fetch(
    `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(query)}&site=stackoverflow&pagesize=${maxResults ?? 5}&filter=!nNPvSNVZJS`,
    {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`Stack Exchange API error (HTTP ${response.status})`);
  const data = await response.json();
  if (data.error_message) throw new Error(`Stack Exchange API error: ${data.error_message}`);
  return {
    sources: (data.items ?? []).map((it) => ({
      url: it.link,
      title: it.title,
      ...(it.score !== undefined || it.answer_count !== undefined
        ? { snippet: `${it.is_answered ? "✓ answered" : "unanswered"} · score ${it.score ?? 0} · ${it.answer_count ?? 0} answers` }
        : {}),
    })),
    truncated: false,
  };
}

async function searchWikipedia(query, maxResults, signal, lang) {
  // 原来只认 lang==="en" 走英文站，其余（ru/ja/de/fr/es/ko/undefined）一律落 zh 站：
  // lang=ru 的查询会静默拿到中文结果。这里按 lang 子域直连，未知/空值回落英文站。
  const langCode = typeof lang === "string" && /^[a-z]{2,3}$/.test(lang) ? lang : "en";
  const host = `${langCode}.wikipedia.org`;
  const response = await fetch(
    `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=${maxResults ?? 5}`,
    {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`Wikipedia API error (HTTP ${response.status})`);
  const data = await response.json();
  return {
    sources: (data.query?.search ?? []).map((s) => ({
      url: `https://${host}/wiki/${encodeURIComponent(String(s.title).replace(/ /g, "_"))}`,
      title: s.title,
      // snippet 含 <span class="searchmatch"> 高亮标签，剥掉
      ...(s.snippet ? { snippet: stripTags(s.snippet).slice(0, 200) } : {}),
    })),
    truncated: false,
  };
}

async function searchNpm(query, maxResults, signal) {
  const response = await fetch(
    `https://registry.npmjs.com/-/v1/search?text=${encodeURIComponent(query)}&size=${maxResults ?? 5}`,
    {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: withPlatformTimeout(signal),
    }
  );
  if (!response.ok) throw new Error(`npm registry API error (HTTP ${response.status})`);
  const data = await response.json();
  return {
    sources: (data.objects ?? [])
      .map((o) => o.package)
      .filter((p) => p && p.name)
      .map((p) => ({
        url: p.links?.npm ?? `https://www.npmjs.com/package/${p.name}`,
        title: p.name,
        ...((p.description || p.version)
          ? { snippet: `v${p.version ?? "?"}${p.description ? ` — ${String(p.description).slice(0, 160)}` : ""}` }
          : {}),
      })),
    truncated: false,
  };
}

async function searchPlatform(platform, query, maxResults, signal, lang) {
  switch (platform) {
    case "github":
      return searchGithub(query, maxResults, signal);
    case "v2ex":
      return searchV2ex(query, maxResults, signal);
    case "bilibili":
      return searchBilibili(query, maxResults, signal);
    case "reddit":
      return searchReddit(query, maxResults, signal);
    case "hn":
      return searchHackerNews(query, maxResults, signal);
    case "stackoverflow":
      return searchStackOverflow(query, maxResults, signal);
    case "wikipedia":
      return searchWikipedia(query, maxResults, signal, lang);
    case "npm":
      return searchNpm(query, maxResults, signal);
    default:
      throw new Error(`unknown platform: ${platform}`);
  }
}
//#endregion

//#region paid engines (exa / tavily / perplexity / deepseek-official)
async function searchExa(query, maxResults, apiKey, timeRange, signal) {
  if (!apiKey) throw new Error("Exa search requires EXA_API_KEY");
  const body = {
    query,
    type: "auto",
    contents: { highlights: { highlightsPerUrl: 1 } },
    ...(maxResults !== undefined ? { numResults: maxResults } : {}),
  };
  // Exa 时间过滤：startPublishedDate（ISO 日期；支持任意天数和绝对日期）
  if (timeRange) {
    if (timeRange.after) body.startPublishedDate = timeRange.after;
    else if (timeRange.days !== undefined) body.startPublishedDate = isoDaysAgo(timeRange.days);
  }
  const response = await fetch("https://api.exa.ai/search", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "deepseek-harness/free-search",
    },
    body: JSON.stringify(body),
    signal: signal !== undefined ? AbortSignal.any([signal, AbortSignal.timeout(PLATFORM_TIMEOUT_MS)]) : AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new Error("Exa API key is invalid (HTTP 401) - update it in Settings > Plugins > Free Search");
    }
    throw new Error(`Exa API error (HTTP ${response.status}): ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  // 原来 `if (!snippet) return null` 会把没有 highlight 的结果整条丢掉（含 URL/title），
  // 调用方看到的是数量变少、truncated=false、且没有任何被丢弃的提示。
  // 现在保留结果，只是不设 snippet 字段。
  const sources = (data.results ?? [])
    .map((result) => ({
      url: result.url,
      ...(result.title ? { title: result.title } : {}),
      ...(result.highlights?.find((h) => typeof h === "string" && h.trim().length > 0)
        ? { snippet: result.highlights.find((h) => typeof h === "string" && h.trim().length > 0) }
        : {}),
      ...(result.publishedDate ? { publishedAt: result.publishedDate } : {}),
    }))
    .filter((result) => result.url);
  return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
}

// Tavily: 无 key 走 keyless（免费匿名额度），有 key 走账号档（Bearer）
async function searchTavily(query, maxResults, apiKey, timeRange, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    const body = {
      query,
      // 下限也要夹：maxResults=0 会让 Tavily 直接 400 "Invalid max results."
      max_results: Math.max(Math.min(maxResults ?? 5, 20), 1),
      search_depth: "basic",
    };
    // Tavily 时间过滤：time_range 只支持固定档，自定义天数取最近似档位
    if (timeRange) {
      const tr = approximateTimeRange(resolveTimeRangeDays(timeRange) ?? 7);
      if (tr) body.time_range = tr;
    }
    response = await fetch(TAVILY_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : { "x-tavily-access-mode": "keyless" }),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "error",
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Tavily request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new Error("Tavily API key is invalid (HTTP 401) - update it in Settings > Plugins > Free Search");
    }
    throw new Error(`Tavily API error (HTTP ${response.status}): ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  const sources = (data.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      url: r.url,
      ...(r.title ? { title: String(r.title) } : {}),
      ...(r.content ? { snippet: String(r.content).slice(0, 300) } : {}),
    }));
  return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
}

// 把任意天数转成 Keenable 的相对时间格式（12h / Nd / Nmo / Ny）
function formatKeenableRelative(days) {
  if (days <= 0.5) return "12h";
  if (days < 1) return `${Math.round(days * 24)}h`;
  if (days < 30) return `${Math.round(days)}d`;
  if (days < 365) return `${Math.round(days / 30)}mo`;
  return `${Math.round(days / 365)}y`;
}

// Keenable: 有 key 走 REST API（X-API-Key），无 key 走 keyless MCP（免费匿名额度）
function extractKeenableSources(text, maxResults) {
  const sources = [];
  const blocks = String(text).split(/\n(?=Title:)/);
  for (const block of blocks) {
    const title = block.match(/^Title: (.+)$/m)?.[1];
    const url = block.match(/^URL: (\S+)$/m)?.[1];
    const published = block.match(/^Published: (.+)$/m)?.[1] ?? block.match(/^Acquired: (.+)$/m)?.[1];
    const snippets = block.split(/^Snippets:$/m)[1]?.split("\n").filter((l) => l.trim()).slice(0, 3).join(" ");
    if (!url) continue;
    sources.push({
      url,
      ...(title ? { title } : {}),
      ...(snippets ? { snippet: snippets.slice(0, 300) } : {}),
      // 与 Exa MCP 一致：只保留日期形态，过滤 "N/A" 等占位符
      ...(published && /^\d{4}-\d{2}-\d{2}/.test(published) ? { publishedAt: published } : {}),
    });
  }
  return uniqueSources(sources, maxResults ?? 10);
}

async function searchKeenableREST(query, maxResults, apiKey, timeRange, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    const body = { query, mode: "realtime" };
    // Keenable 时间过滤：published_after（相对 12h/7d/1mo/1y 或绝对 YYYY-MM-DD）
    if (timeRange) {
      if (timeRange.after) body.published_after = timeRange.after;
      else if (timeRange.days !== undefined) body.published_after = formatKeenableRelative(timeRange.days);
    }
    response = await fetch(KEENABLE_URL, {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Keenable request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new Error("Keenable API key is invalid (HTTP 401) - update it in Settings > Plugins > Free Search");
    }
    throw new Error(`Keenable API error (HTTP ${response.status}): ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  const sources = (data.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      url: r.url,
      ...(r.title ? { title: String(r.title) } : {}),
      ...(r.snippet ?? r.description ? { snippet: String(r.snippet ?? r.description).slice(0, 300) } : {}),
      ...(r.published_at ? { publishedAt: String(r.published_at) } : {}),
    }));
  return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
}

async function searchKeenableMCP(query, maxResults, timeRange, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  let response;
  try {
    const arguments_ = { query };
    // Keenable MCP 支持 published_after（相对或绝对日期）
    if (timeRange) {
      if (timeRange.after) arguments_.published_after = timeRange.after;
      else if (timeRange.days !== undefined) arguments_.published_after = formatKeenableRelative(timeRange.days);
    }
    response = await fetch(KEENABLE_MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: "search_web_pages", arguments: arguments_ },
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(`Keenable MCP request failed: ${error?.message ?? String(error)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) throw new Error(`Keenable MCP error (HTTP ${response.status})`);
  const data = await response.json();
  if (data.error) throw new Error(`Keenable MCP error: ${data.error?.message ?? "unknown"}`);
  const content = data.result?.content ?? [];
  // isError=true 时 content 里是错误文本
  const text = content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  if (data.result?.isError) throw new Error(`Keenable MCP error: ${text.slice(0, 200)}`);
  return { sources: extractKeenableSources(text, maxResults ?? 10), truncated: false };
}

async function searchKeenable(query, maxResults, apiKey, timeRange, signal) {
  if (apiKey) return searchKeenableREST(query, maxResults, apiKey, timeRange, signal);
  return searchKeenableMCP(query, maxResults, timeRange, signal);
}

async function searchPerplexity(query, maxResults, apiKey, signal) {
  if (!apiKey) throw new Error("Perplexity search requires PERPLEXITY_API_KEY");
  // 内置 20s 超时（与外部 signal 组合）：调用方不传 signal 时也不会永久卡住
  const response = await fetch("https://api.perplexity.ai/chat/completions", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      model: "sonar",
      max_tokens: 1024,
      messages: [{ role: "user", content: query }],
    }),
    signal: AbortSignal.any([...(signal !== undefined ? [signal] : []), AbortSignal.timeout(20000)]),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new Error("Perplexity API key is invalid (HTTP 401) - update it in Settings > Plugins > Free Search");
    }
    throw new Error(`Perplexity API error (HTTP ${response.status}): ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  const answer = data.choices?.[0]?.message?.content ?? "";
  const citations = data.citations ?? [];
  const sources = citations.map((url) => ({ url, ...(answer ? { snippet: answer.slice(0, 200) } : {}) }));
  return {
    content: answer,
    sources: uniqueSources(sources, maxResults ?? 10),
    truncated: false,
  };
}

async function searchDeepSeekOfficial(query, maxResults, apiKey, signal) {
  if (!apiKey) throw new Error("DeepSeek search requires DEEPSEEK_API_KEY");
  // 内置 20s 超时（与外部 signal 组合）：调用方不传 signal 时也不会永久卡住
  const response = await fetch("https://api.deepseek.com/anthropic/v1/messages", {
    method: "POST",
    redirect: "error",
    headers: {
      "x-api-key": apiKey,
      authorization: `Bearer ${apiKey}`,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "deepseek-harness/free-search",
    },
    body: JSON.stringify({
      model: "deepseek-v4-flash",
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `Perform a web search for the query: ${query}` }],
        },
      ],
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
    }),
    signal: AbortSignal.any([...(signal !== undefined ? [signal] : []), AbortSignal.timeout(20000)]),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new Error("DeepSeek API key is invalid (HTTP 401) - update it in Settings > Plugins > Free Search");
    }
    throw new Error(`DeepSeek API error (HTTP ${response.status}): ${detail.slice(0, 200)}`);
  }
  const data = await response.json();
  const blocks = data.content ?? [];
  const resultBlocks = blocks.filter((block) => block.type === "web_search_tool_result");
  const snippets = new Map();
  for (const block of blocks) {
    if (block.type !== "text") continue;
    for (const cite of block.citations ?? []) {
      if (cite.url && cite.cited_text && !snippets.has(cite.url)) snippets.set(cite.url, cite.cited_text);
    }
  }
  const sources = [];
  for (const block of resultBlocks) {
    for (const item of block.content ?? []) {
      if (item.type !== "web_search_result" || !item.url) continue;
      if (sources.some((s) => s.url === item.url)) continue;
      sources.push({
        url: item.url,
        ...(item.title ? { title: item.title } : {}),
        ...(snippets.get(item.url) ? { snippet: snippets.get(item.url) } : {}),
        ...(item.page_age ? { publishedAt: item.page_age } : {}),
      });
    }
  }
  return { sources: uniqueSources(sources, maxResults ?? 10), truncated: false };
}
//#endregion

//#region bridge
const MAX_JSON_BODY_BYTES = 64 * 1024;

function isLoopbackRequest(request) {
  const address = request.socket.remoteAddress;
  if (address !== "127.0.0.1" && address !== "::1" && address !== "::ffff:127.0.0.1") return false;
  const host = request.headers.host;
  if (typeof host !== "string") return false;
  let hostUrl;
  try {
    hostUrl = new URL("http://" + host);
  } catch {
    return false;
  }
  if (hostUrl.hostname !== "127.0.0.1" && hostUrl.hostname !== "localhost" && hostUrl.hostname !== "[::1]") return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "referrer-policy": "no-referrer" });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk;
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) return undefined;
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

function toView(descriptor) {
  return {
    ns: String(descriptor.ns),
    schema: descriptor.schema,
    value: descriptor.value,
    ...(descriptor.base === undefined ? {} : { base: descriptor.base }),
    ...(descriptor.user === undefined ? {} : { user: descriptor.user }),
    ...(descriptor.secrets === undefined
      ? {}
      : { secrets: descriptor.secrets.map((secret) => ({ path: [...secret.path], set: secret.set })) }),
    revision: descriptor.revision,
  };
}

function makeBridgeRoutes(settings, search, testEngine, getCredentials) {
  const allowlisted = () =>
    settings
      .describe({ redactSecrets: true })
      .filter((descriptor) => String(descriptor.ns) === FREE_SEARCH_NS)
      .map((descriptor) => String(descriptor.ns));

  const handlers = {
    async checkUpdate() {
      const latest = await fetchLatestVersion();
      if (latest === null) {
        return {
          ok: false,
          code: "update-check-failed",
          message: "could not reach the npm registry (network/proxy) - check your connection",
        };
      }
      const cmp = compareVersions(latest, PLUGIN_VERSION);
      const mode = detectInstallMode();
      return {
        ok: true,
        value: {
          current: PLUGIN_VERSION,
          latest,
          hasUpdate: cmp > 0,
          updateUrl: PLUGIN_NPM_URL,
          repoUrl: PLUGIN_REPO_URL,
          // 可一键升级：npm 真安装时 true；本地 link 开发模式 false（升级请 git pull 源码）
          installable: mode !== null && !mode.isLink,
          installMode: mode?.isLink ? "link" : mode !== null ? "registry" : "unknown",
        },
      };
    },
    // 一键升级：仅在 npm 真安装模式下执行 pnpm 升级；link 模式拒绝（避免破坏本地开发链路）
    async updatePlugin() {
      const mode = detectInstallMode();
      if (mode === null) {
        return { ok: false, code: "install-not-found", message: "could not locate dsh-free-search in any profile" };
      }
      if (mode.isLink) {
        return {
          ok: false,
          code: "local-link-mode",
          message: "local development install (symlink) - update the source repo instead (git pull), then restart dsh",
        };
      }
      try {
        const result = await new Promise((resolve, reject) => {
          exec("pnpm add dsh-free-search@latest", { cwd: mode.profileDir, timeout: 120000 }, (error, stdout, stderr) => {
            if (error) reject(new Error(`upgrade failed: ${(stderr || stdout || error.message).trim().slice(0, 300)}`));
            else resolve(stdout);
          });
        });
        const latest = await fetchLatestVersion();
        return {
          ok: true,
          value: {
            updated: true,
            latest: latest ?? "unknown",
            message: `upgraded to latest - restart dsh to apply`,
            output: String(result).trim().slice(0, 200),
          },
        };
      } catch (error) {
        return { ok: false, code: "upgrade-failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
    async rawSearch(request) {
      if (request === null || typeof request !== "object" || typeof request.query !== "string" || request.query.length === 0) {
        return { ok: false, code: "search-rejected", message: "malformed bridge search request (query is required)" };
      }
      const maxResults = Math.min(Math.max(Number(request.maxResults) || 5, 1), 10);
      const timeRange = parseTimeRange(request.timeRange);
      // 指定 engine：直测该引擎本身（不走回退链），报告它自己的可用性
      if (typeof request.engine === "string" && request.engine.length > 0) {
        if (typeof testEngine !== "function") {
          return { ok: false, code: "search-unavailable", message: "engine test is not wired" };
        }
        try {
          const result = await testEngine(request.engine, request.query, timeRange);
          if (result.ok === false) {
            return { ok: false, code: "engine-failed", message: result.error ?? `${request.engine} failed` };
          }
          return {
            ok: true,
            value: {
              provider: request.engine,
              sources: result.sources ?? [],
              content: result.content ?? "",
            },
          };
        } catch (error) {
          return { ok: false, code: "engine-failed", message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (typeof search !== "function") {
        return { ok: false, code: "search-unavailable", message: "search provider is not wired" };
      }
      try {
        const result = await search({ ...request, maxResults, timeRange });
        return {
          ok: true,
          value: {
            // 实际使用的引擎：provider.search 在成功时返回 provider 字段
            provider: result.provider ?? request.engine ?? request.provider ?? "bing",
            sources: result.sources ?? [],
            content: result.content ?? "",
            // 缓存命中标记：provider.search 成功路径标记 _cache（hit=命中缓存，miss=真实搜索）
            cache: result._cache === "hit" ? "hit" : "miss",
          },
        };
      } catch (error) {
        return { ok: false, code: "search-failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
    async describe() {
      const descriptors = settings.describe({ redactSecrets: true });
      return {
        ok: true,
        value: {
          namespaces: allowlisted()
            .map((ns) => descriptors.find((descriptor) => String(descriptor.ns) === ns))
            .filter((descriptor) => descriptor !== undefined)
            .map(toView),
          writable: settings.writable !== false,
        },
      };
    },
    async mutate(request) {
      const body = request;
      if (body === null || typeof body !== "object" || typeof body.ns !== "string" || !Array.isArray(body.ops)) {
        return { ok: false, code: "settings-rejected", message: "malformed bridge settings request" };
      }
      const { ns } = body;
      if (!allowlisted().includes(ns)) {
        return { ok: false, code: "settings-not-exposed", message: `settings namespace "${ns}" is not exposed` };
      }
      const expectedRevision = typeof body.expectedRevision === "number" ? body.expectedRevision : undefined;
      try {
        await settings.mutate(ns, body.ops, expectedRevision);
      } catch (error) {
        if (error instanceof SettingsConflictError) {
          return { ok: false, code: "settings-conflict", message: error.message };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, code: "internal", message };
      }
      const descriptor = settings.describe({ redactSecrets: true }).find((candidate) => String(candidate.ns) === ns);
      if (descriptor === undefined) {
        return { ok: false, code: "internal", message: `settings namespace "${ns}" was disposed after the mutate` };
      }
      return { ok: true, value: toView(descriptor) };
    },
    // 凭据中心：查询各引擎 key 的配置状态（value 不返回，只返回是否已配置）
    async credentialsStatus() {
      const credentials = getCredentials();
      if (!credentials) return { ok: false, code: "credentials-unavailable", message: "credentials service is not available" };
      const configured = {};
      for (const [settingsKey, ref] of Object.entries(KEY_REF_MAP)) {
        try {
          const info = await credentials.describe(ref);
          configured[settingsKey] = info !== undefined && info.configured === true;
        } catch {
          configured[settingsKey] = false;
        }
      }
      return { ok: true, value: { configured, available: true } };
    },
    // 凭据中心：写入一个引擎 key（ref 白名单限定）
    async credentialsSet(request) {
      const credentials = getCredentials();
      if (!credentials) return { ok: false, code: "credentials-unavailable", message: "credentials service is not available" };
      const { key, value } = request ?? {};
      const ref = KEY_REF_MAP[key];
      if (!ref) return { ok: false, code: "credentials-rejected", message: `unknown credential key "${key}"` };
      if (typeof value !== "string" || value.trim().length === 0) {
        return { ok: false, code: "credentials-rejected", message: "value is required" };
      }
      try {
        await credentials.set(ref, value.trim());
        return { ok: true, value: { ref, set: true } };
      } catch (error) {
        return { ok: false, code: "credentials-write-failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
    // 凭据中心：删除一个引擎 key
    async credentialsUnset(request) {
      const credentials = getCredentials();
      if (!credentials) return { ok: false, code: "credentials-unavailable", message: "credentials service is not available" };
      const { key } = request ?? {};
      const ref = KEY_REF_MAP[key];
      if (!ref) return { ok: false, code: "credentials-rejected", message: `unknown credential key "${key}"` };
      try {
        await credentials.unset(ref);
        return { ok: true, value: { ref, set: false } };
      } catch (error) {
        return { ok: false, code: "credentials-write-failed", message: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  const guard = (req, res) => {
    if (!isLoopbackRequest(req)) {
      writeJson(res, 403, { error: "loopback requests only" });
      return false;
    }
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "method not allowed: " + (req.method ?? "") });
      return false;
    }
    return true;
  };

  return [
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/describe`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await handlers.describe());
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/mutate`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "settings-rejected", message: "malformed JSON body" });
          return;
        }
        writeJson(res, 200, await handlers.mutate(body));
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/credentials-status`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await handlers.credentialsStatus());
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/credentials-set`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "credentials-rejected", message: "malformed JSON body" });
          return;
        }
        writeJson(res, 200, await handlers.credentialsSet(body));
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/credentials-unset`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "credentials-rejected", message: "malformed JSON body" });
          return;
        }
        writeJson(res, 200, await handlers.credentialsUnset(body));
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/check-update`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await handlers.checkUpdate());
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/update`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        writeJson(res, 200, await handlers.updatePlugin());
      },
    },
    {
      kind: "exact",
      path: `${BRIDGE_PREFIX}/raw-search`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, code: "search-rejected", message: "malformed JSON body" });
          return;
        }
        writeJson(res, 200, await handlers.rawSearch(body));
      },
    },
  ];
}
//#endregion

const name = "web-search-free";
const inject = ["web"];

// 引擎 key 与凭据中心 ref 的映射（白名单：只允许这些 ref 被 UI 读写凭据中心）
const KEY_REF_MAP = {
  tinyfishApiKey: "TINYFISH_API_KEY",
  firecrawlApiKey: "FIRECRAWL_API_KEY",
  monidApiKey: "MONID_API_KEY",
  exaApiKey: "EXA_API_KEY",
  tavilyApiKey: "TAVILY_API_KEY",
  keenableApiKey: "KEENABLE_API_KEY",
  perplexityApiKey: "PERPLEXITY_API_KEY",
  deepseekApiKey: "DEEPSEEK_API_KEY",
};

const Config = z.object({
  provider: z.string().default("tinyfish"),
  cache: z.boolean().default(true), // 单 query 结果缓存开关（防限流/省额度）
  cacheTtl: z.number().default(5), // 缓存时长（分钟），0-5 可配置（使用处再 clamp）
  keyStorage: z.string().default("credentials"), // key 存储位置：credentials（凭据中心）| settings（设置页）
  lang: z.string().default("zh"),
  region: z.string(),
  bingMarket: z.string().default("zh-CN"),
  safeSearch: z.string().default("off"),
  searxngInstances: z.array(z.string()),
  platforms: z.array(z.string()).default(["github", "v2ex", "bilibili", "reddit", "hn", "stackoverflow", "wikipedia", "npm"]),
  tinyfishApiKey: z.string().role("secret"),
  firecrawlApiKey: z.string().role("secret"),
  monidApiKey: z.string().role("secret"),
  exaApiKey: z.string().role("secret"),
  tavilyApiKey: z.string().role("secret"),
  keenableApiKey: z.string().role("secret"),
  perplexityApiKey: z.string().role("secret"),
  deepseekApiKey: z.string().role("secret"),
});

function apply(ctx, config) {
  let current = () => config ?? {};
  const logger = ctx.logger;
  // credentials 服务可能晚于本插件挂载（跨 bundle 顺序），运行期动态获取而不是 apply 时缓存
  const getCredentials = () => ctx.get("credentials");

  // 系统提示词动态刷新：设置变更时重新生成，避免显示旧引擎
  let refreshPrompt = null;

  // 单 query 结果缓存（provider.search 内闭包持有）：LRU 50 条 / TTL 可配置
  const searchCache = new Map(); // key -> { value, expiresAt }

  // key 优先级：credentials（.credentials.yaml 凭据中心，官方推荐）> settings 的 free-search.<x>ApiKey（遗留兼容）> 环境变量
  const resolveApiKey = async (envName, settingsKey) => {
    const credentials = getCredentials();
    if (credentials) {
      try {
        const resolved = await credentials.resolve(envName);
        if (resolved?.value) return resolved.value;
      } catch {}
    }
    const cfg = current();
    if (settingsKey && cfg[settingsKey]) return cfg[settingsKey];
    return process.env[envName] ?? "";
  };

  // 总控 provider：按 settings 的 provider 字段路由到任意引擎。
  // 任何引擎失败（缺 key / 401 / 限流 / 网络）都会自动轮流尝试下一个引擎，
  // 直到成功或全部失败。并在结果里附带回退提示，避免 agent 搜索直接失败。
  const provider = {
    id: "ddg",
    available() {
      return true;
    },
    // 单 query 结果缓存：key=query+maxResults+timeRangeLabel+preferred，Map 天然 LRU
    async search(request, signal) {
      // 公共咽喉校验：web_search / advanced_search / raw-search 三条路径都经过这里
      if (request === null || typeof request !== "object" || typeof request.query !== "string" || request.query.trim().length === 0) {
        throw new Error("query is required");
      }
      const cfg = current();
      // 首选引擎：free_search 工具显式指定（request.engine）优先于设置（cfg.provider）
      const preferred =
        typeof request.engine === "string" && ALL_ENGINES.includes(request.engine)
          ? request.engine
          : cfg.provider ?? "bing";
      // time_range 过滤（仅 advanced_search 工具透传；标准 web_search 无此参数）
      // 保留原始字符串用于 Note 展示；raw-search 桥可能已把 timeRange 解析成对象
      const timeRange = parseTimeRange(request.timeRange);
      const timeRangeLabel = typeof request.timeRange === "string" ? request.timeRange : String(timeRange?.days ?? timeRange?.after ?? "");

      // 缓存 TTL（分钟，0-5 可配置）；cache=false 或 ttl<=0 时完全禁用
      // 注意：Number(undefined) 是 NaN，`?? 5` 拦不住 NaN，原来会让 cacheTtlMs 变 NaN、
      // cacheEnabled 恒为 false —— 设置层没把 schema 默认值投影进来时缓存被静默关掉。
      const ttlMinutes = Number(cfg.cacheTtl);
      const cacheTtlMs = Math.min(Math.max(Number.isFinite(ttlMinutes) ? ttlMinutes : 5, 0), 5) * 60 * 1000;
      const cacheEnabled = cfg.cache !== false && cacheTtlMs > 0;
      const cacheKey = cacheEnabled
        ? buildCacheKey(request.query, request.maxResults, timeRangeLabel, preferred, cfg)
        : null;
      if (cacheKey !== null) {
        const hit = searchCache.get(cacheKey);
        if (hit && hit.expiresAt > Date.now()) {
          if (signal?.aborted) throw new Error("search aborted");
          searchCache.delete(cacheKey);
          searchCache.set(cacheKey, hit);
          // 深拷贝 + 私有标记：数组和元素都复制，调用方 push 或改 sources[i].title
          // 都不会污染缓存里的条目（原注释声称"彻底隔离"，实际只隔离了数组）
          return {
            ...hit.value,
            sources: (hit.value.sources ?? []).map((s) => ({ ...s })),
            _cache: "hit",
          };
        }
        if (hit) searchCache.delete(cacheKey);
      }

      // 统一引擎链：首选优先，然后其他付费引擎（有 key 的优先尝试），最后免费引擎
      // Chain kustom (permintaan user): TinyFish -> Firecrawl -> MONID di depan.
      // perplexity / deepseek-official sengaja dikeluarkan dari chain.
      const paidEngines = ["tinyfish", "firecrawl", "monid"];
      // Ekor gratis: murni-free dulu, keyless-quota (exa/tavily/keenable) paling akhir.
      const freeEngines = ["bing", "anysearch", "searxng", "ddg", "ddg-lite", "exa", "tavily", "keenable"];
      // 支持 time_range 过滤的引擎：tavily / exa / keenable / searxng / ddg / ddg-lite
      const timeEngines = ["tavily", "exa", "keenable", "searxng", "ddg", "ddg-lite"];
      let chain;
      // 首选引擎被跳过的原因（用于生成准确的 Note，避免误导 agent/用户）：
      //  - "time-filter"：带 timeRange 且首选引擎不支持时间过滤（根本没尝试）
      //  - "failed"：首选引擎确实被尝试但失败（缺 key / 401 / 限流 / 0 结果 / 网络）
      //  - null：首选引擎成功或无回退
      let preferredSkippedReason = null;
      if (timeRange) {
        // 有时间过滤需求时，把支持过滤的引擎排前面（首选引擎若支持仍优先）
        const preferredFirst = [preferred].filter((e) => timeEngines.includes(e));
        const otherTime = timeEngines.filter((e) => e !== preferred);
        const noTime = [...paidEngines, ...freeEngines].filter((e) => !timeEngines.includes(e) && e !== preferred);
        chain = [...preferredFirst, ...otherTime, ...noTime];
        if (!timeEngines.includes(preferred)) {
          // 首选引擎不支持时间过滤 → 它不在链里，不会被尝试（这不等于失败）
          preferredSkippedReason = "time-filter";
        }
      } else {
        const othersPaid = paidEngines.filter((e) => e !== preferred);
        const othersFree = freeEngines.filter((e) => e !== preferred);
        chain = [preferred, ...othersPaid, ...othersFree];
      }

      let lastError = null;
      let usedEngine = null;
      // 首选引擎若被尝试后失败，记录失败详情（用于 Note）
      let preferredFailure = null;
      // 总超时预算：串行回退时限制整条引擎链的总时长，防止各引擎超时累加达分钟级
      const BUDGET_MS = 30000;
      const deadline = Date.now() + BUDGET_MS;
      for (const engine of chain) {
        // 预算检查放进 try 内：原来它在 try 外，一个挂死的引擎吃光 30s 后会直接
        // throw 跳出整个循环，剩下的引擎一次都不试，且 lastError（各引擎的真实失败原因）
        // 被一句泛泛的 timeout 顶掉。现在预算耗尽只是"这个引擎不试了"，
        // 循环自然走完，最后抛出的仍是累计的真实错误。
        try {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            lastError = new Error(`search timed out after ${BUDGET_MS / 1000}s before "${engine}" could be tried`);
            continue;
          }
          // 组合外部取消 signal + 剩余预算超时：官方 web_search 取消、引擎超时、总预算都能触发
          const effSignal = AbortSignal.any([...(signal !== undefined ? [signal] : []), AbortSignal.timeout(remaining)]);
          let result;
          if (engine === "ddg") {
            result = await searchDdgHtml(request.query, request.maxResults, { ...cfg, timeRange }, effSignal);
          } else if (engine === "ddg-lite") {
            result = await searchDdgLite(request.query, request.maxResults, { ...cfg, timeRange }, effSignal);
          } else if (engine === "bing") {
            result = await searchBing(request.query, request.maxResults, cfg, effSignal);
          } else if (engine === "searxng") {
            result = await searchSearxng(request.query, request.maxResults, { ...cfg, timeRange }, effSignal);
          } else if (engine === "anysearch") {
            result = await searchAnysearch(request.query, request.maxResults, effSignal);
          } else if (engine === "tinyfish") {
            const key = await resolveApiKey("TINYFISH_API_KEY", "tinyfishApiKey");
            if (!key) {
              lastError = new Error("TinyFish requires TINYFISH_API_KEY");
              if (engine === preferred) preferredFailure = "TINYFISH_API_KEY is not configured";
              logger.warn(`free-search: engine "${engine}" skipped (no key), trying next engine`);
              continue;
            }
            result = await searchTinyFish(request.query, request.maxResults, key, effSignal);
          } else if (engine === "firecrawl") {
            const key = await resolveApiKey("FIRECRAWL_API_KEY", "firecrawlApiKey");
            if (!key) {
              lastError = new Error("Firecrawl requires FIRECRAWL_API_KEY");
              if (engine === preferred) preferredFailure = "FIRECRAWL_API_KEY is not configured";
              logger.warn(`free-search: engine "${engine}" skipped (no key), trying next engine`);
              continue;
            }
            result = await searchFirecrawl(request.query, request.maxResults, key, effSignal);
          } else if (engine === "monid") {
            const key = await resolveApiKey("MONID_API_KEY", "monidApiKey");
            if (!key) {
              lastError = new Error("Monid requires MONID_API_KEY");
              if (engine === preferred) preferredFailure = "MONID_API_KEY is not configured";
              logger.warn(`free-search: engine "${engine}" skipped (no key), trying next engine`);
              continue;
            }
            result = await searchMonid(request.query, request.maxResults, key, effSignal);
          } else if (engine === "exa") {
            // exa：有 key 走 REST，无 key 走 keyless MCP（免费）
            const key = await resolveApiKey("EXA_API_KEY", "exaApiKey");
            if (key) {
              result = await searchExa(request.query, request.maxResults, key, timeRange, effSignal);
            } else {
              result = await searchExaMCP(request.query, request.maxResults, effSignal);
            }
          } else if (engine === "tavily") {
            // tavily：有 key 走账号档，无 key 走 keyless（免费匿名额度）
            const key = await resolveApiKey("TAVILY_API_KEY", "tavilyApiKey");
            result = await searchTavily(request.query, request.maxResults, key, timeRange, effSignal);
          } else if (engine === "keenable") {
            // keenable：有 key 走 REST，无 key 走 keyless MCP（免费）
            const key = await resolveApiKey("KEENABLE_API_KEY", "keenableApiKey");
            result = await searchKeenable(request.query, request.maxResults, key, timeRange, effSignal);
          } else if (engine === "perplexity") {
            const key = await resolveApiKey("PERPLEXITY_API_KEY", "perplexityApiKey");
            if (!key) {
              lastError = new Error("Perplexity requires PERPLEXITY_API_KEY");
              if (engine === preferred) preferredFailure = "PERPLEXITY_API_KEY is not configured";
              logger.warn(`free-search: engine "${engine}" skipped (no key), trying next engine`);
              continue; // 无 key 跳过
            }
            result = await searchPerplexity(request.query, request.maxResults, key, effSignal);
          } else if (engine === "deepseek-official") {
            const key = await resolveApiKey("DEEPSEEK_API_KEY", "deepseekApiKey");
            if (!key) {
              lastError = new Error("DeepSeek requires DEEPSEEK_API_KEY");
              if (engine === preferred) preferredFailure = "DEEPSEEK_API_KEY is not configured";
              logger.warn(`free-search: engine "${engine}" skipped (no key), trying next engine`);
              continue; // 无 key 跳过
            }
            result = await searchDeepSeekOfficial(request.query, request.maxResults, key, effSignal);
          } else {
            continue;
          }

          if (result.sources.length > 0) {
            usedEngine = engine;
            // 统一清洗 snippet：去登录/付费墙/订阅噪音，折叠空白（有值的才处理，保持 lossless JSON）
            result.sources = result.sources.map((s) =>
              s.snippet ? { ...s, snippet: cleanSnippet(s.snippet) } : s
            );
            // 用了非首选引擎时，在结果里附上准确提示（区分"不支持时间过滤被跳过"与"真实失败"）
            if (engine !== preferred) {
              if (preferredSkippedReason === "time-filter") {
                result.content = `Note: ${preferred} does not support time filtering (timeRange=${timeRangeLabel}), using ${engine}.`;
              } else if (preferredFailure) {
                result.content = `Note: ${preferred} unavailable or failed (${preferredFailure}), using ${engine}.`;
              } else {
                result.content = `Note: ${preferred} unavailable or failed, using ${engine}.`;
              }
            }
            // 写入缓存（只缓存成功结果，失败走 throw 天然不缓存）
            const cached = { ...result, provider: engine, engine: engine };
            // 缓存的 sources 也复制一层：HIT 路径本来就 slice（现在连元素一起复制），
            // MISS 路径原来直接把存进 Map 的同一个数组交出去，调用方 push/改元素会污染缓存里的条目
            cached.sources = (cached.sources ?? []).map((s) => ({ ...s }));
            if (cacheKey !== null) {
              // fallback 条目（实际引擎≠首选）用配置 TTL 的 1/5，首选成功保持完整 TTL
              const entryTtlMs = engine !== preferred ? Math.max(cacheTtlMs / 5, 1000) : cacheTtlMs;
              searchCache.set(cacheKey, {
                value: cached,
                expiresAt: Date.now() + entryTtlMs,
              });
              if (searchCache.size > CACHE_MAX_ENTRIES) {
                const oldest = searchCache.keys().next().value;
                if (oldest !== undefined) searchCache.delete(oldest);
              }
            }
            // 返回给调用方的也必须是独立副本：`{...cached}` 只复制顶层字段，
            // sources 仍指向刚存进 Map 的那个数组，调用方一个 push 就污染了缓存
            return { ...cached, sources: (cached.sources ?? []).map((s) => ({ ...s })), _cache: "miss" };
          }
          lastError = new Error(`engine "${engine}" returned 0 results`);
          if (engine === preferred) preferredFailure = "returned 0 results";
          logger.warn(`free-search: ${engine} returned 0 results, trying next engine`);
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          if (engine === preferred) preferredFailure = message;
          logger.warn(`free-search: engine "${engine}" failed (${message}), trying next engine`);
        }
      }
      throw lastError ?? new Error("all search engines failed");
    },
  };

  ctx.inject(["settings"], (sctx) => {
    // alpha.2+（SettingsProvider 有 installSection 方法）与 rc.2（模块级 installSettingsSection）双兼容：
    // 特性检测优先用 alpha 方法；缺失时动态 import 旧 API 注册（rc.2 环境，不会触发 alpha 的缺失导出报错）。
    if (typeof sctx.settings.installSection === "function") {
      sctx.settings.installSection(ctx, FREE_SEARCH_NS, Config, config ?? {}, {
        setSource: (source) => {
          current = source;
        },
        onChange: () => {
          // settings 变更时刷新系统提示词（显示最新引擎）
          if (typeof refreshPrompt === "function") refreshPrompt();
        },
      });
    } else {
      void (async () => {
        const legacy = await import("@deepseek-ai/dsh-settings");
        if (typeof legacy.installSettingsSection === "function" && legacy.settingsNamespace) {
          const legacyNs = legacy.settingsNamespace(FREE_SEARCH_NS);
          legacy.installSettingsSection(ctx, legacyNs, Config, config ?? {}, {
            setSource: (source) => {
              current = source;
            },
            onChange: () => {
              if (typeof refreshPrompt === "function") refreshPrompt();
            },
          });
        } else {
          sctx.logger?.warn?.("free-search: dsh-settings 无可用注册 API（installSection/installSettingsSection 均缺失）");
          return;
        }
      })();
    }
  });

  ctx.inject(["webServer", "settings"], (sctx) => {
    sctx.effect(() => {
      const disposers = makeBridgeRoutes(
        sctx.settings,
        (request) => provider.search(request, undefined),
        (engine, query, timeRange) => runEngineTest(engine, query, timeRange),
        getCredentials
      ).map((route) => sctx.webServer.register(route));
      return () => {
        for (const dispose of disposers) dispose();
      };
    }, "free-search: settings bridge");
  });

  ctx.web.registerSearchProvider(provider);

  // 运行时兜底：DSH 0.1.1+ 中 profile patch 的 config 会整体覆盖 bundle patch 的 config，
  // 用户的 `- id: web` patch（如只设 fetchProvider）会静默抹掉 searchProvider，导致回退 DeepSeek 官方搜索。
  // 这里在 provider 注册后检查：未指向任何 provider（undefined）时自动接管为本插件；
  // 用户显式配置了其他 provider 则不动。
  if (!ctx.web.searchProviderId) {
    ctx.web.searchProviderId = provider.id;
    logger.info(`free-search: web.searchProvider was unset (patch override or missing config), taking over as "${provider.id}"`);
  }

  // 测试工具：让 agent 逐个测试所有搜索引擎，报告可用性
  const runEngineTest = async (engine, query, timeRange) => {
    const cfg = current();
    const q = query || "DeepSeek Harness";
    const tr = parseTimeRange(timeRange);
    const attempt = async () => {
      switch (engine) {
        case "ddg":
          return await searchDdgHtml(q, 2, { ...cfg, timeRange: tr });
        case "ddg-lite":
          return await searchDdgLite(q, 2, { ...cfg, timeRange: tr });
        case "bing":
          return await searchBing(q, 2, cfg);
        case "searxng":
          return await searchSearxng(q, 2, { ...cfg, timeRange: tr });
        case "anysearch":
          return await searchAnysearch(q, 2);
        case "tinyfish": {
          const key = await resolveApiKey("TINYFISH_API_KEY", "tinyfishApiKey");
          if (!key) return { ok: false, error: "TINYFISH_API_KEY not configured" };
          return await searchTinyFish(q, 2, key);
        }
        case "firecrawl": {
          const key = await resolveApiKey("FIRECRAWL_API_KEY", "firecrawlApiKey");
          if (!key) return { ok: false, error: "FIRECRAWL_API_KEY not configured" };
          return await searchFirecrawl(q, 2, key);
        }
        case "monid": {
          const key = await resolveApiKey("MONID_API_KEY", "monidApiKey");
          if (!key) return { ok: false, error: "MONID_API_KEY not configured" };
          return await searchMonid(q, 2, key);
        }
        case "exa": {
          const key = await resolveApiKey("EXA_API_KEY", "exaApiKey");
          if (key) return await searchExa(q, 2, key, tr);
          return await searchExaMCP(q, 2);
        }
        case "tavily": {
          const key = await resolveApiKey("TAVILY_API_KEY", "tavilyApiKey");
          return await searchTavily(q, 2, key, tr);
        }
        case "keenable": {
          const key = await resolveApiKey("KEENABLE_API_KEY", "keenableApiKey");
          return await searchKeenable(q, 2, key, tr);
        }
        case "perplexity": {
          const key = await resolveApiKey("PERPLEXITY_API_KEY", "perplexityApiKey");
          if (!key) return { ok: false, error: "PERPLEXITY_API_KEY not configured" };
          return await searchPerplexity(q, 2, key);
        }
        case "deepseek-official": {
          const key = await resolveApiKey("DEEPSEEK_API_KEY", "deepseekApiKey");
          if (!key) return { ok: false, error: "DEEPSEEK_API_KEY not configured" };
          return await searchDeepSeekOfficial(q, 2, key);
        }
        default:
          return { ok: false, error: `unknown engine: ${engine}` };
      }
    };
    try {
      const result = await attempt();
      // 付费引擎无 key：直接透传失败结果
      if (result.ok === false) return result;
      // 免费引擎偶发反爬/空结果时重试一次
      if (result.sources && result.sources.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return await attempt();
      }
      return {
        ok: true,
        sources: (result.sources ?? []).map((s) =>
          s.snippet ? { ...s, snippet: cleanSnippet(s.snippet) } : s
        ),
        truncated: result.truncated ?? false,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  ctx.inject(["tools"], (sctx) => {
    sctx.effect(() => {
      const dispose = sctx.tools.register(
        defineTool({
          name: "free_search_test",
          description:
            "Test every configured web search engine and report which ones work. Use this to verify engine availability, diagnose search failures, or check whether an API key is configured.",
          parameters: {
            engines: {
              type: "array",
              description: "Which engines to test (default: all). Options: tinyfish, firecrawl, monid, ddg, ddg-lite, bing, searxng, anysearch, exa, tavily, keenable, perplexity, deepseek-official.",
              items: { type: "string" },
            },
            query: {
              type: "string",
              description: "Optional search query to use for the test (default: 'DeepSeek Harness').",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      engine: { type: "string" },
                      status: { type: "string" },
                      results: { type: "number" },
                      error: { type: "string" },
                      sampleTitle: { type: "string" },
                      sampleUrl: { type: "string" },
                    },
                  },
                },
              },
            },
            render(args, value) {
              const lines = value.results.map((r) => {
                if (r.status === "ok") {
                  return `- ${r.engine}: OK (${r.results} results${r.sampleTitle ? `, e.g. "${r.sampleTitle.slice(0, 40)}"` : ""})`;
                }
                return `- ${r.engine}: FAIL - ${r.error}`;
              });
              // render returns ContentBlock[] (dsh-tools contract): the registry
              // snapshots this array straight into the result's `content`.
              return [{ type: "text", text: `Search engine test:\n${lines.join("\n")}` }];
            },
          },
          async execute(args) {
            const engines = args.engines && args.engines.length > 0 ? args.engines : ALL_ENGINES;
            const results = [];
            for (const engine of engines) {
              const r = await runEngineTest(engine, args.query);
              if (r.ok) {
                const item = {
                  engine,
                  status: "ok",
                  results: r.sources.length,
                };
                if (r.sources[0]?.title) item.sampleTitle = String(r.sources[0].title);
                if (r.sources[0]?.url) item.sampleUrl = String(r.sources[0].url);
                results.push(item);
              } else {
                results.push({ engine, status: "fail", error: r.error ?? "unknown error" });
              }
            }
            return { results };
          },
          finalizeContent(exec, result) {
            // 把 render 输出包装成合法的 text block（content 必须是 block 数组）
            const text = result.content;
            if (typeof text === "string" && text.length > 0) {
              return [{ type: "text", text }];
            }
            return undefined;
          },
        })
      );
      return () => {
        dispose();
      };
    }, "free-search: test engines tool");
  });

  // 平台搜索工具：GitHub / V2EX / Bilibili / Reddit（公开 API，零依赖）
  ctx.inject(["tools"], (sctx) => {
    sctx.effect(() => {
      const dispose = sctx.tools.register(
        defineTool({
          name: "platform_search",
          description:
            "Search a specific platform (GitHub / V2EX / Bilibili / Reddit / Hacker News / Stack Overflow / Wikipedia / npm) for a query. Returns source URLs with titles and snippets. Use this when the user asks about repos, code, forum threads, videos, discussions, Q&A, encyclopedia entries, or packages.",
          parameters: {
            platform: {
              type: "string",
              description: "Platform to search: github, v2ex, bilibili, reddit, hn, stackoverflow, wikipedia, npm",
            },
            query: {
              type: "string",
              description: "The search query.",
            },
            maxResults: {
              type: "number",
              description: "Optional result count (default 5, max 10).",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                platform: { type: "string" },
                sources: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      url: { type: "string" },
                      title: { type: "string" },
                      snippet: { type: "string" },
                    },
                  },
                },
              },
            },
            render(args, value) {
              const lines = value.sources.map((s, i) => `- [${s.title ?? s.url}](${s.url})${s.snippet ? ` - ${s.snippet.slice(0, 120)}` : ""}`);
              // render returns ContentBlock[] (dsh-tools contract): the registry
              // snapshots this array straight into the result's `content`.
              return [{ type: "text", text: `Platform search (${value.platform}):\n${lines.join("\n") || "No results found."}` }];
            },
          },
          async execute(args) {
            const platform = args.platform;
            if (!PLATFORMS[platform]) {
              throw new Error(`unknown platform "${platform}" - use one of: ${Object.keys(PLATFORMS).join(", ")}`);
            }
            // 平台开关：settings 里禁用某平台时，工具明确告知
            const enabled = current().platforms ?? ["github", "v2ex", "bilibili", "reddit", "hn", "stackoverflow", "wikipedia", "npm"];
            if (!enabled.includes(platform)) {
              throw new Error(
                `platform "${platform}" is disabled in Free Search settings - enable it in Settings > Plugins > Free Search to use it`
              );
            }
            const limit = Math.min(args.maxResults ?? 5, 10);
            const result = await searchPlatform(platform, args.query, limit, undefined, current().lang);
            // lossless JSON 不允许 undefined 字段：剔除缺失字段
            const sources = (result.sources ?? []).map((s) => {
              const source = {};
              if (s.url !== undefined && s.url !== null && s.url !== "") source.url = s.url;
              if (s.title !== undefined && s.title !== null && s.title !== "") source.title = String(s.title);
              if (s.snippet !== undefined && s.snippet !== null && s.snippet !== "") source.snippet = String(s.snippet);
              return source;
            });
            return { platform, sources };
          },
          finalizeContent(exec, result) {
            // Tool-result content must be an array of content blocks, not a raw string.
            const text = result.content;
            return typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : undefined;
          },
        })
      );
      return () => {
        dispose();
      };
    }, "free-search: platform search tool");
  });

  // 高级搜索工具：支持时间过滤（time_range）和指定引擎（engine）。
  // 走与 web_search 相同的统一回退链，但允许 agent 显式请求"最近 N 天"的结果。
  ctx.inject(["tools"], (sctx) => {
    sctx.effect(() => {
      const dispose = sctx.tools.register(
        defineTool({
          name: "advanced_search",
          description:
            "Search the web with optional time filtering. Use when the user wants results from a specific time window (e.g. 'last week', 'this month') or when you need to force a specific engine. Falls back across engines automatically just like web_search.",
          parameters: {
            query: {
              type: "string",
              description: "The search query.",
            },
            maxResults: {
              type: "number",
              description: "Optional result count (default 5, max 10).",
            },
            timeRange: {
              type: "string",
              description: "Optional time filter. Fixed tiers: day, week, month, year. Custom: relative like 12h, 3d, 2mo, 1y, or an absolute date like 2026-07-01 (published after that date). Exa/Keenable apply it precisely; Tavily/SearXNG/DDG map to the nearest tier.",
            },
            engine: {
              type: "string",
              description: "Optional specific engine to try first: ddg, ddg-lite, bing, searxng, anysearch, exa, tavily, keenable, perplexity, deepseek-official.",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                provider: { type: "string" },
                content: { type: "string" },
                sources: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      url: { type: "string" },
                      title: { type: "string" },
                      snippet: { type: "string" },
                      publishedAt: { type: "string" },
                    },
                  },
                },
              },
            },
            render(args, value) {
              const lines = value.sources.map((s, i) => `- [${s.title ?? s.url}](${s.url})${s.snippet ? ` - ${s.snippet.slice(0, 120)}` : ""}${s.publishedAt ? ` (${s.publishedAt})` : ""}`);
              // render returns ContentBlock[] (dsh-tools contract): the registry
              // snapshots this array straight into the result's `content`.
              return [{ type: "text", text: `Search (${value.provider}${args.timeRange ? `, timeRange=${args.timeRange}` : ""}):\n${lines.join("\n") || "No results found."}${value.content ? `\n\n${value.content}` : ""}` }];
            },
          },
          async execute(args) {
            if (!args.query || !String(args.query).trim()) throw new Error("query is required");
            const request = {
              query: args.query,
              maxResults: Math.min(args.maxResults ?? 5, 10),
            };
            if (parseTimeRange(args.timeRange) !== undefined) request.timeRange = args.timeRange;
            // engine 指定时：仅当该引擎可用才优先（仍走回退链，失败自动换引擎）
            if (args.engine && ALL_ENGINES.includes(args.engine)) request.engine = args.engine;
            const result = await provider.search(request);
            // lossless JSON 不允许 undefined 字段：按存在的值构造对象，缺字段直接省略
            return {
              provider: result.provider ?? result._provider ?? "bing",
              content: typeof result.content === "string" ? result.content : "",
              sources: (result.sources ?? []).map((s) => {
                const source = {};
                if (s.url !== undefined && s.url !== null && s.url !== "") source.url = s.url;
                if (s.title !== undefined && s.title !== null && s.title !== "") source.title = String(s.title);
                if (s.snippet !== undefined && s.snippet !== null && s.snippet !== "") source.snippet = String(s.snippet);
                if (s.publishedAt !== undefined && s.publishedAt !== null && s.publishedAt !== "") {
                  source.publishedAt = String(s.publishedAt);
                }
                return source;
              }),
            };
          },
          finalizeContent(exec, result) {
            // Tool-result content must be an array of content blocks, not a raw string.
            const text = result.content;
            return typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : undefined;
          },
        })
      );
      return () => {
        dispose();
      };
    }, "free-search: advanced search tool");
  });

  // 让 agent 知道可用搜索引擎（动态生成，随 key/设置变化）
  ctx.inject(["systemPrompt"], (sctx) => {
    let disposeSection = null;
    refreshPrompt = () => {
      if (disposeSection) {
        disposeSection();
        disposeSection = null;
      }
      disposeSection = sctx.systemPrompt.section({
        name: "free-search:engines",
        order: 500,
        text: [
          "## Available web search engines (free-search plugin)",
          "",
          "You have the web_search tool. Its backend engine is chosen in Settings > Plugins > Free Search.",
          "Current engine: " + (current().provider ?? "bing"),
          "Safe search filter (Settings > Plugins > Free Search): " + (current().safeSearch ?? "off") + " (off|moderate|strict). Engine default off; applies to bing/ddg/ddg-lite.",
          "Bing market: " + (current().bingMarket ?? "zh-CN") + " (mkt + Accept-Language; e.g. ru-RU returns Russian results for Cyrillic queries).",
          "",
          "Available engines and their requirements:",
          "- tinyfish - PAID (user quota), requires TINYFISH_API_KEY - first in the chain",
          "- firecrawl - PAID (user quota), requires FIRECRAWL_API_KEY - second in the chain",
          "- monid - PAID per call (~$0.001 via Monid wallet), requires MONID_API_KEY - third in the chain",
          "- ddg (DuckDuckGo HTML) - FREE, no key (may be rate-limited)",
          "- ddg-lite (DuckDuckGo Lite) - FREE, no key (may be rate-limited)",
          "- bing (Bing) - FREE, no key (most stable)",
          "- searxng (meta-search, multi-instance) - FREE, no key",
          "- anysearch (AI search) - FREE, no key",
          "- exa - FREE keyless (MCP) or EXA_API_KEY for higher limits",
          "- tavily - FREE keyless or TAVILY_API_KEY for higher limits",
          "- keenable - FREE keyless (MCP) or KEENABLE_API_KEY for higher limits",
          "- perplexity - requires PERPLEXITY_API_KEY",
          "- deepseek-official - requires DEEPSEEK_API_KEY",
          "",
          "IMPORTANT: If the configured engine fails (missing key, invalid key, 401, rate limit, or network error), web_search automatically tries other engines in this order: (1) the configured engine first (default tinyfish), (2) then the other paid engines with keys (firecrawl, monid), (3) then the free engines (Bing, AnySearch, SearXNG, DuckDuckGo), (4) finally the keyless-quota engines (exa/tavily/keenable). This applies to ALL engines - paid or free. The results include a note showing which engine was actually used and why the preferred one was skipped. Understand the two note forms: (a) 'Note: X does not support time filtering (timeRange=...), using Y.' means X cannot filter by time so it was skipped BEFORE any attempt (X did NOT fail); (b) 'Note: X unavailable or failed (reason), using Y.' means X was actually tried but failed (missing key / invalid key / 401 / rate limit / network / 0 results). Never tell the user search is unavailable - it always falls back.",
          "",
          "Use the free_search_test tool to test which engines actually work right now.",
          "",
          "When the user wants results from a specific time window (e.g. 'last week', 'this month', 'last 3 days'), use the advanced_search tool with timeRange. Fixed tiers: day|week|month|year. Custom: 12h, 3d, 2mo, 1y, or an absolute date like 2026-07-01.",
          "",
          "For platform-specific searches (GitHub repos, V2EX threads, Bilibili videos, Reddit posts, Hacker News discussions, Stack Overflow questions, Wikipedia articles, npm packages), use the platform_search tool with platform: github|v2ex|bilibili|reddit|hn|stackoverflow|wikipedia|npm.",
          "",
          "The user can switch the search engine themselves by typing /free-search-engine in the chat — it opens a picker to choose an engine, just like the settings page. This changes the preferred engine; search still falls back to other engines automatically if it fails. You should not switch engines on your own; let the user decide.",
        ].join("\n"),
      });
    };
    sctx.effect(() => {
      refreshPrompt();
      return () => {
        if (disposeSection) disposeSection();
        disposeSection = null;
      };
    }, "free-search: engine list prompt section");
  });
}

export {
  ALL_ENGINES,
  ANYSEARCH_URL,
  BING_URL,
  buildCacheKey,
  Config,
  DDG_HTML_URL,
  DDG_LITE_URL,
  EXA_MCP_URL,
  FREE_ENGINES,
  FREE_SEARCH_NS,
  KEENABLE_MCP_URL,
  KEENABLE_URL,
  PLATFORMS,
  SEARXNG_INSTANCES,
  TAVILY_URL,
  TIME_RANGES,
  apply,
  approximateTimeRange,
  // 以下导出仅供离线 proof test 使用（本 package 没有 tests/ 目录）
  decodeEntities,
  stripTags,
  uniqueSources,
  normalizeResultLimit,
  resolveTimeRangeDays,
  detectInstallMode,
  formatKeenableRelative,
  inject,
  name,
  parseTimeRange,
  searchAnysearch,
  searchBing,
  searchBilibili,
  searchDeepSeekOfficial,
  searchDdgHtml,
  searchDdgLite,
  searchExa,
  searchExaMCP,
  searchGithub,
  searchHackerNews,
  searchKeenable,
  searchKeenableMCP,
  searchKeenableREST,
  searchNpm,
  searchPerplexity,
  searchPlatform,
  searchReddit,
  searchSearxng,
  searchStackOverflow,
  searchTavily,
  searchV2ex,
  searchWikipedia,
};
