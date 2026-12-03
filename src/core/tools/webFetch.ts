import type { ToolContext, ToolDef } from "../scope/index.js";
import { delay, isAbortError, requestSignal, throwIfAborted } from "../abort.js";

/**
 * web_fetch 内部实现（零依赖，Node 22 自带 fetch / TextDecoder）。
 * 相比旧版：真实浏览器 UA、失败重试、编码嗅探、正文区提取、元数据提取、结构化输出。
 * 工具名与参数保持不变，工具注册与主循环无需改动。
 */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

const MAX_CHARS = 5000;
const TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 3;

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  mdash: "—", ndash: "–", hellip: "…", middot: "·", laquo: "«", raquo: "»",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", copy: "©", reg: "®",
};

/** 解码 HTML 实体：命名 + 十进制 + 十六进制 */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X"
        ? parseInt(code.slice(2), 16)
        : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** 粗略去标签（保留兼容旧调用）：先删脚本样式，再按块级标签换行，最后压空白 */
export function stripHtml(html: string): string {
  return decodeEntities(html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim());
}

/** 删掉脚本/样式/导航/广告等噪声节点 */
function removeNoise(html: string): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|svg|iframe|form)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // 带明显导航/广告/评论特征的元素整体删除
  s = s.replace(
    /<(header|footer|nav|aside|menu|dialog)\b[^>]*>[\s\S]*?<\/\1>/gi,
    " ",
  );
  s = s.replace(
    /<(div|section|ul|ol|span|p)\b(?=[^>]*\b(class|id)="[^"]*\b(ad|ads|advert|banner|nav|menu|sidebar|footer|header|comment|related|share|social|breadcrumb|pagination|cookie|popup|modal)\b[^"]*")[^>]*>[\s\S]*?<\/\1>/gi,
    " ",
  );
  return s;
}

function attr(tag: string, name: string): string {
  const re = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i");
  return tag.match(re)?.[1]?.trim() ?? "";
}

/** 从 HTML 中挑出正文候选区：article/main/常见内容 div，按文本量取最优 */
function pickContent(html: string): string {
  const patterns: RegExp[] = [
    /<article\b[^>]*>([\s\S]*?)<\/article>/gi,
    /<main\b[^>]*>([\s\S]*?)<\/main>/gi,
    /<(?:div|section)\b(?=[^>]*\b(class|id)="[^"]*\b(article|content|post|entry|detail|news|text|main|body)\b[^"]*")[^>]*>([\s\S]*?)<\/(?:div|section)>/gi,
  ];
  let best = "";
  let bestLen = 0;
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const block = m[m.length - 1] ?? "";
      const text = stripHtml(block);
      if (text.length > bestLen) {
        bestLen = text.length;
        best = block;
      }
    }
  }
  if (bestLen >= 120) return best;
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  return body;
}

/** 把候选区转成保留段落结构的正文 */
function textFromBlock(block: string): string {
  const lines = stripHtml(block)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 2);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    const key = line.slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n");
}

function pickTitle(html: string): string {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]*>/i)?.[0];
  if (og) {
    const v = attr(og, "content");
    if (v) return decodeEntities(v);
  }
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (t) {
    const v = decodeEntities(stripHtml(t)).trim();
    if (v) return v;
  }
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  return h1 ? decodeEntities(stripHtml(h1)).trim() : "";
}

function pickMeta(html: string): { author: string; time: string; desc: string } {
  const metaContent = (names: string[]): string => {
    for (const n of names) {
      const tag = html.match(
        new RegExp(`<meta[^>]+(?:name|property)=["']${n}["'][^>]*>`, "i"),
      )?.[0];
      if (tag) {
        const v = attr(tag, "content");
        if (v) return decodeEntities(v).trim();
      }
    }
    return "";
  };
  const author =
    metaContent(["author", "article:author"]) ||
    decodeEntities(stripHtml(
      html.match(/<[^>]+\bclass=["'][^"']*\bauthor\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1] ?? "",
    )).trim();
  let time =
    metaContent(["article:published_time", "og:updated_time", "date", "publishdate"]) ||
    attr(html.match(/<time\b[^>]*>/i)?.[0] ?? "", "datetime") ||
    decodeEntities(stripHtml(
      html.match(/<[^>]+\bclass=["'][^"']*\b(date|time|publish)\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i)?.[1] ?? "",
    )).trim();
  // 过滤占位字面量（如 meta name=date content="date"）与过长文本
  if (!/\d{4}[-/年.]|^\d{1,4}$|前|昨天|today/i.test(time) || time.length > 40) time = "";
  const desc = metaContent(["description", "og:description"]);
  return { author, time, desc };
}

/** 编码嗅探：content-type → meta charset → UTF-8 失败回退 GB18030 */
function decodeBody(buf: ArrayBuffer, contentType: string): string {
  let enc = contentType.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]?.toLowerCase() ?? "";
  if (!enc) {
    const head = new TextDecoder("latin1").decode(buf.slice(0, 4096));
    enc = (head.match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1] ??
      head.match(/charset\s*=\s*([\w-]+)/i)?.[1] ?? "").toLowerCase();
  }
  const normalize = (e: string): string => {
    if (!e) return "utf-8";
    if (/^(utf-?8|unicode-1-1-utf-8)$/.test(e)) return "utf-8";
    if (/^(gb2312|gbk|gb-2312|gb_2312|chinese|csiso58gb231280)$/.test(e)) return "gb18030";
    return e;
  };
  const tryDecode = (e: string): string => {
    try {
      return new TextDecoder(e).decode(buf);
    } catch {
      return "";
    }
  };
  let text = tryDecode(normalize(enc));
  const bad = (text.match(/\uFFFD/g) ?? []).length;
  if (!text || (bad > 3 && normalize(enc) === "utf-8")) {
    const fallback = tryDecode("gb18030");
    if (fallback && (fallback.match(/\uFFFD/g) ?? []).length < bad) text = fallback;
  }
  return text || new TextDecoder("utf-8").decode(buf);
}

/** 带重试与超时的请求；429/5xx 与网络错误重试，指数退避 */
async function fetchWithRetry(
  url: string,
  signal?: AbortSignal,
): Promise<{ html: string; finalUrl: string; contentType: string }> {
  let lastErr = "";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    throwIfAborted(signal);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        redirect: "follow",
        signal: requestSignal(signal, TIMEOUT_MS),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS - 1) {
        lastErr = `HTTP ${res.status}`;
        await delay(400 * 2 ** attempt, signal);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = res.headers.get("content-type") ?? "";
      const buf = await res.arrayBuffer();
      return { html: decodeBody(buf, contentType), finalUrl: res.url || url, contentType };
    } catch (e) {
      if (isAbortError(e)) throw e;
      lastErr = (e as Error).message;
      if (attempt < MAX_ATTEMPTS - 1) {
        await delay(300 * 2 ** attempt, signal);
      }
    }
  }
  throw new Error(lastErr || "请求失败");
}

/** 保留旧签名，方便其他代码/测试直接拿 HTML */
export async function fetchHtml(url: string, signal?: AbortSignal): Promise<string> {
  const { html } = await fetchWithRetry(url, signal);
  return html;
}

/** 搜索引擎结果页特征：只有导航/链接列表，没有正文，抓了也是浪费工具 */
const SEARCH_PAGE_PATTERNS: RegExp[] = [
  /[?&]q=/i,
  /(^|\.)sogou\.com\/web/i,
  /(^|\.)baidu\.com\/s\b/i,
  /(^|\.)bing\.com\/search/i,
  /(^|\.)google\.[a-z.]+\/search/i,
  /(^|\.)so\.com\/s\b/i,
  /(^|\.)duckduckgo\.com\//i,
  /search\.bilibili\.com/i,
  /\/search\?/i,
];

function looksLikeSearchPage(url: string): boolean {
  return SEARCH_PAGE_PATTERNS.some((re) => re.test(url));
}

/** 常见中文网站名 → 官网域名（用户只给站名而非网址时兜底） */
const SITE_ALIASES: Record<string, string> = {
  "bt世界网": "https://www.btsj6.com/",
  "bt世界": "https://www.btsj6.com/",
  "btsj": "https://www.btsj6.com/",
  "百度新闻": "https://news.baidu.com/",
  "微博": "https://weibo.com/",
  "知乎": "https://www.zhihu.com/",
  "豆瓣": "https://www.douban.com/",
  "哔哩哔哩": "https://www.bilibili.com/",
  "b站": "https://www.bilibili.com/",
};

/** 把用户输入解析成可抓取 URL：完整 URL 原样返回；站名走别名表；域名补 https */
function resolveUrl(raw: string): string {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) return s;
  const lower = s.toLowerCase().replace(/\s+/g, "");
  if (SITE_ALIASES[lower]) return SITE_ALIASES[lower];
  for (const [name, url] of Object.entries(SITE_ALIASES)) {
    if (lower.includes(name)) return url;
  }
  if (/^[\w-]+(\.[\w-]+)+/.test(s)) return `https://${s}`;
  return "";
}

async function webFetch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  const signal = ctx?.signal;
  throwIfAborted(signal);
  const raw = String(args.url ?? "").trim();
  const url = resolveUrl(raw);
  if (!url) {
    return `错误：无法识别「${raw}」。请提供 http(s):// 开头的完整网址，或已知网站名（BT世界网、知乎、豆瓣、B站等）。`;
  }
  if (looksLikeSearchPage(url)) {
    return "抓取失败：这是搜索引擎结果页，没有正文内容。请改用 web_search 搜索关键词，或提供具体的文章/条目网址。";
  }
  try {
    const { html, finalUrl, contentType } = await fetchWithRetry(url, signal);
    if (!/html|xml|text\//i.test(contentType) && !/<html[\s>]/i.test(html.slice(0, 2000))) {
      return `抓取失败：该地址不是网页（Content-Type: ${contentType || "未知"}），无法提取正文。`;
    }

    const title = pickTitle(html);
    const meta = pickMeta(html);
    const clean = removeNoise(html);
    const content = pickContent(clean);
    const text = textFromBlock(content);

    if (text.length < 40) {
      const raw = stripHtml(clean).slice(0, 600);
      return (
        `抓取到页面（${finalUrl}）但提取不到正文：` +
        `可能是 JS 动态渲染页或需要登录。` +
        (raw ? `\n页面可见文字片段：\n${raw}` : "")
      );
    }

    const header: string[] = [];
    if (title) header.push(`【标题】${title}`);
    if (meta.author) header.push(`【作者】${meta.author}`);
    if (meta.time) header.push(`【时间】${meta.time}`);
    header.push(`【来源】${finalUrl}`);
    if (meta.desc) header.push(`【摘要】${meta.desc}`);

    const body = text.length > MAX_CHARS
      ? `${text.slice(0, MAX_CHARS)}\n…（正文已截断，原文约 ${text.length} 字）`
      : text;
    return `${header.join("\n")}\n【正文】\n${body}`;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return `抓取失败：${(e as Error).message}`;
  }
}

export const webFetchTool: ToolDef = {
  name: "web_fetch",
  description:
    "抓取指定 URL 的网页，提取标题、作者、时间和正文并去除导航/广告。" +
    "需要读取某个网页的详细内容时使用。适合具体文章、帖子、文档页面；" +
    "搜索引擎结果页请用 web_search。" +
    "url 也接受常见中文网站名（如 BT世界网、知乎、豆瓣、B站），会自动解析到官网首页。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整网址，或常见中文网站名（如 BT世界网）" },
    },
    required: ["url"],
  },
  handler: webFetch,
};
