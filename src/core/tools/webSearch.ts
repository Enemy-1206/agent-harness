import type { ToolContext, ToolDef } from "../scope/index.js";
import { isAbortError, requestSignal, throwIfAborted } from "../abort.js";

/**
 * 多引擎联网搜索：Bing + 360 搜索，结果汇总去重。
 * 零 API key、零依赖。百度/搜狗需验证码、DuckDuckGo 在国内连不通，故不接入。
 * 某引擎被过滤光或失败时自动切另一个，解决冷门中文查询返回字典垃圾的问题。
 */

/** 用真实浏览器 UA，避免被 Bing 降级成爬虫专用页 */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 同一进程内的搜索缓存：预搜索 + 模型重复搜同一句时直接命中，避免白跑一轮 */
const CACHE_TTL = 5 * 60 * 1000;
const CACHE = new Map<string, { at: number; text: string }>();

/** 对比/实测类查询：这类问题官网和电商页几乎没用，优先找评测、问答、视频 */
const COMPARE_RE = /对比|比较|实测|评测|哪个好|哪个更强|差异|区别|vs\b|versus|排行|推荐|值得买|性价比/i;

/**
 * 内容平台名：抖音/快手/小红书等站内页是 JS 渲染 + 登录墙，抓不到正文。
 * 命中时把平台名从搜索词里剥掉，改成从知乎/新闻等第三方报道侧面搜。
 */
const PLATFORM_RE = /抖音|快手|小红书|微博|b站|哔哩哔哩|视频号|tiktok|douyin|xiaohongshu/i;
/** 平台空壳页：首页/搜索页/登录页，搜到了也没有任何内容 */
const SHELL_RE = /^https?:\/\/(?:www\.)?(?:douyin\.com(?:\/search\/|\/discover|\/live)?\/?$|doujia\.douyin\.com|kuaishou\.com\/?$|xiaohongshu\.com\/?$|weibo\.com\/?$)/i;
/** 平台类拆词后会冒出「测速网/hao123/新浪网」等无关门户，标题命中就丢 */
const PLATFORM_JUNK = /抖\s*音(直播|网页版|搜索|电脑版|下载|官网)|快\s*手(直播|官网|下载)|^hao123|^新浪\s*网$|^测速\s*网/;

/** 按域名给结果打站点类型标签，方便模型判断可信度 */
function siteKind(url: string): string {
  const h = url.toLowerCase();
  if (/zhihu\.com|stackoverflow|stackexchange/.test(h)) return "问答";
  if (/chiphell|ithome|tomshardware|anandtech|notebookcheck|pconline|zol\.com\.cn\/detail|csdn\.net|smzdm\.com|huya\.com/.test(h)) return "评测";
  if (/bilibili|youtu\.be|youtube\.com/.test(h)) return "视频";
  if (/baike\.baidu|wikipedia|wiki/.test(h)) return "百科";
  if (/jd\.com|taobao|tmall|amazon|suning|detail\.zol\.com\.cn\/vga|mall\./.test(h)) return "电商";
  if (/nvidia\.com|apple\.com|microsoft\.com|huawei\.com|amd\.com|intel\.com|官方/.test(h)) return "官网";
  if (/news|36kr|cnbeta|ithome/.test(h)) return "资讯";
  return "";
}

/** 排序权重：评测/问答/视频优先，官网/电商降权（对对比类问题尤其重要） */
function siteRank(url: string): number {
  const k = siteKind(url);
  if (k === "评测" || k === "问答" || k === "视频") return 3;
  if (k === "资讯") return 2;
  if (k === "百科") return 1;
  if (k === "官网" || k === "电商") return 0;
  return 1;
}

/** 给结果行前面加站点标签，并按权重排序 */
function rankLines(lines: string[]): string[] {
  return lines
    .map((line) => {
      const url = line.match(/https?:\/\/[^\s]+/)?.[0] ?? "";
      const kind = siteKind(url);
      return { line: kind ? line.replace(/^- /, `- [${kind}] `) : line, rank: siteRank(url) };
    })
    .sort((a, b) => b.rank - a.rank)
    .map((x) => x.line);
}

function clean(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&ensp;|&emsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

/** 单次 Bing 搜索：返回结果行数组 + 过滤数 */
const JUNK = /（汉语文字）|汉语字典|汉典|_百度百科.*\/\d+|词典|字典|[àáǎā]n - 汉典|英语.*词典|姓氏|蔡姓|起源|历史名人/;
async function bingSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ lines: string[]; filtered: number }> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&count=10`;
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    signal: requestSignal(signal, 15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const lines: string[] = [];
  let filtered = 0;
  const blocks = html.split(/class="b_algo"/).slice(1);
  for (const block of blocks) {
    if (lines.length >= limit) break;
    const titleHtml = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "";
    const href = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i)?.[1] ?? "";
    const title = clean(titleHtml);
    if (!title || !href) continue;
    if (JUNK.test(title) || PLATFORM_JUNK.test(title) || SHELL_RE.test(href) || /zdic\.net|baike\.baidu\.com\/item\/[^\/]*\/\d+$/.test(href)) {
      filtered++;
      continue;
    }
    const snippet = clean(block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "").slice(0, 160);
    lines.push(`- ${title}\n  ${href}${snippet ? `\n  ${snippet}` : ""}`);
  }
  return { lines, filtered };
}

/** 单次 360 搜索：解析 res-title / data-mdurl / res-desc */
async function soSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ lines: string[]; filtered: number }> {
  const url = `https://www.so.com/s?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    signal: requestSignal(signal, 15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const lines: string[] = [];
  let filtered = 0;
  // 以每个 <li class="res-list"> 为一个结果块，避免跨条目误配
  const blocks = html.split(/class="res-list"/).slice(1);
  for (const block of blocks) {
    if (lines.length >= limit) break;
    const h3 = block.match(/<h3[^>]*class="res-title"[^>]*>([\s\S]*?)<\/h3>/i)?.[1] ?? "";
    if (!h3) continue;
    const title = clean(h3);
    // 优先 data-mdurl（真实落地页），否则退回 so.com 跳转链接
    const href =
      h3.match(/data-mdurl="([^"]+)"/i)?.[1] ||
      (h3.match(/href="(https?:\/\/[^"]+)"/i)?.[1] ?? "");
    if (!title || !href) continue;
    if (JUNK.test(title) || PLATFORM_JUNK.test(title) || SHELL_RE.test(href) || /^https:\/\/ai\.so\.com\//.test(href)) {
      filtered++;
      continue;
    }
    const descRaw = block.match(/class="res-desc[^"]*"[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "";
    const snippet = clean(descRaw).slice(0, 160);
    lines.push(`- ${title}\n  ${href}${snippet ? `\n  ${snippet}` : ""}`);
  }
  return { lines, filtered };
}

/** 引擎适配器：按优先级尝试，单个失败不影响其他引擎 */
const ENGINES: {
  name: string;
  search: (q: string, limit: number, signal?: AbortSignal) => Promise<{ lines: string[]; filtered: number }>;
}[] = [
  { name: "Bing", search: bingSearch },
  { name: "360", search: soSearch },
];

/** 从中文查询里拆出关键词候选：原查询 → 去掉疑问词 → 拆成的短词组合 */
function queryVariants(query: string): string[] {
  const base = query
    .replace(/[?？！!。，,、"'"']/g, " ")
    .replace(/(是什么|是什么意思|是什么梗|什么意思|为什么|怎么样|有哪些|怎么查|是什么|吗|呢|啊)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = base.split(" ").filter(Boolean);
  // 平台类查询：原查询只会搜出一堆平台首页/下载页垃圾，放到最后当兜底
  const isPlatform = PLATFORM_RE.test(query);
  const out: string[] = isPlatform ? [] : [query];
  if (base !== query && !isPlatform) out.push(base);
  // 中文长词（如"二阶功法"）拆成单字/双字组合 + 梗/意思
  if (base.length > 4 && !base.includes(" ")) {
    out.push(`${base.slice(0, 2)} ${base.slice(2)} 梗`);
    out.push(`${base.slice(0, 3)} ${base.slice(3)} 意思`);
  }
  // 平台类（抖音/快手/小红书）：剥掉平台名，改搜第三方报道，绕开登录墙
  if (isPlatform) {
    const core = base.replace(PLATFORM_RE, " ").replace(/\s+/g, " ").trim();
    if (core && core !== base) {
      out.unshift(`${core} 梗 意思 知乎`);
      out.push(`${core} 是什么梗 新闻`);
    }
    // 原查询兜底：即使第三方没结果，也不至于空手
    out.push(query);
  }
  // 对比/实测类：长查询在 Bing 上只回官网，改用「精简核心词 + 实测对比」引导评测内容
  // 注意：site: 语法在 Bing/360 上会被忽略，实测无效，故不用
  if (COMPARE_RE.test(query)) {
    // 过滤「和/与/跑/的」等停用词，保留型号数字，生成精准的精简查询
    const STOP = new Set(["和", "与", "跟", "跑", "的", "了", "用", "在", "有", "下"]);
    const useful = tokens.filter((t) => !STOP.has(t) && !/^(对比|实测|评测|比较|区别|差异)$/.test(t));
    const core = (useful.length ? useful : tokens).slice(0, 4).join(" ");
    out.unshift(`${core} 实测 对比`);
    out.push(`${core} 怎么样`);
  } else if (tokens.length >= 2 && !/梗|意思|为什么/.test(base)) {
    // 有空格的多词查询：加"梗/意思"后缀重试
    out.push(`${base} 梗`);
  }
  // 去重，最多 5 种
  return [...new Set(out)].slice(0, 5);
}

async function webSearch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "错误：query 不能为空";
  const signal = ctx?.signal;

  // 缓存命中：同一会话内重复查询直接返回，省下一整轮网络请求
  const cached = CACHE.get(query);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    return `${cached.text}\n（本会话缓存命中，未重新请求搜索引擎）`;
  }

  const variants = queryVariants(query);
  const all: string[] = [];
  const tried: string[] = [];
  const engineNotes: string[] = [];
  const pushUnique = (lines: string[]): void => {
    for (const line of lines) {
      if (!all.some((x) => x.slice(0, 80) === line.slice(0, 80))) all.push(line); // 按前80字去重
    }
  };

  // 每个关键词写法都依次跑 Bing / 360 两个引擎，任一引擎给出结果即可补位
  for (const q of variants) {
    throwIfAborted(signal);
    if (all.length >= 6) break;
    for (const engine of ENGINES) {
      throwIfAborted(signal);
      try {
        const { lines } = await engine.search(q, 3, signal);
        pushUnique(lines);
        if (lines.length > 0) {
          const tag = `${engine.name}:${q}`;
          if (!tried.includes(tag)) tried.push(tag);
        }
      } catch (e) {
        if (isAbortError(e)) throw e;
        engineNotes.push(`${engine.name} 失败(${String(e).slice(0, 40)})`);
      }
      if (all.length >= 6) break;
    }
  }

  if (all.length === 0) {
    const detail = tried.length ? `（尝试过：${tried.join(" / ")}）` : "";
    const fail = engineNotes.length ? ` 引擎状态：${engineNotes.join("；")}。` : "";
    return `搜索「${query}」在 Bing 和 360 上都没有找到有效结果${detail}。${fail}可能过于冷门，请提供更具体的关键词或来源链接。`;
  }
  const enginesUsed = [...new Set(tried.map((t) => t.split(":")[0]))].join("+");
  const note = `\n（引擎：${enginesUsed}，共 ${tried.length} 次查询）`;
  const ranked = rankLines(all.slice(0, 8));
  const result = `搜索「${query}」的结果：\n\n${ranked.join("\n\n")}${note}\n\n需要正文时可用 web_fetch 抓取对应链接。`;
  CACHE.set(query, { at: Date.now(), text: result });
  return result;
}

export const webSearchTool: ToolDef = {
  name: "web_search",
  description:
    "在互联网上搜索关键词，返回前几条结果的标题、链接和摘要。" +
    "查找最新信息或不知道网址时先用它。" +
    "注意：请用简短、具体的关键词（2-4个词），过长或生僻的中文查询容易被搜索引擎拆成单字而失效；" +
    "游戏/网络用语可补充英文名。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词，简短具体，2-4个词为佳" },
    },
    required: ["query"],
  },
  handler: webSearch,
};
