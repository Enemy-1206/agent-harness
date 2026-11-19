import type { ToolDef } from "../scope/index.js";

/**
 * 最小可运行的 web search tool：抓 Bing 结果页解析标题/链接/摘要。
 * 零 API key、零依赖，也最贴合「爬虫课」。
 * 周四老师给出正式搜索接口后，只需替换本文件的实现，ToolDef 不用改。
 */

/** 用真实浏览器 UA，避免被 Bing 降级成爬虫专用页 */
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function clean(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

async function webSearch(args: Record<string, unknown>): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "错误：query 不能为空";

  try {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&count=10`;
    const res = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return `搜索失败：HTTP ${res.status}`;
    const html = await res.text();

    // 按 b_algo 结果块解析：标题 + 链接 + 摘要，比裸 <h2><a> 正则稳定
    const results: string[] = [];
    const blocks = html.split(/class="b_algo"/).slice(1);
    // Bing 常把中文长词拆成单字，返回字典/词典页。这些对回答毫无价值，直接过滤。
    const JUNK = /（汉语文字）|汉语字典|汉典|_百度百科.*\/\d+|词典|字典|[àáǎā]n - 汉典|英语.*词典/i;
    let filtered = 0;
    for (const block of blocks) {
      if (results.length >= 6) break;
      const titleHtml = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "";
      const href = block.match(/<a[^>]+href="(https?:\/\/[^"]+)"/i)?.[1] ?? "";
      const title = clean(titleHtml);
      if (!title || !href) continue;
      if (JUNK.test(title) || /zdic\.net|baike\.baidu\.com\/item\/[^\/]*\/\d+$/.test(href)) {
        filtered++;
        continue;
      }
      const snippet = clean(block.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "").slice(0, 160);
      results.push(`${results.length + 1}. ${title}\n   ${href}${snippet ? `\n   ${snippet}` : ""}`);
    }

    if (results.length === 0) {
      const hint = filtered
        ? `搜索「${query}」只返回了字典/百科类无关结果（已过滤 ${filtered} 条）。` +
          `这个词可能过于冷门或被搜索引擎拆字，建议换更具体的关键词、加英文名，或请用户提供来源链接。`
        : `没有解析到结构化结果（可能被反爬或页面结构变化）。页面片段：\n${clean(html).slice(0, 400)}`;
      return hint;
    }
    const foot = filtered ? `\n\n（已过滤 ${filtered} 条字典/百科类无关结果）` : "";
    return `搜索「${query}」的结果：\n\n${results.join("\n\n")}${foot}\n\n需要正文时可用 web_fetch 抓取对应链接。`;
  } catch (e) {
    return `搜索失败：${(e as Error).message}`;
  }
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
