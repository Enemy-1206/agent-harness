import type { ToolDef } from "../scope/index.js";
import { fetchHtml, stripHtml } from "./webFetch.js";

/**
 * 最小可运行的 web search tool：直接抓 Bing 结果页并解析标题与链接。
 * 零 API key、零依赖，也最贴合「爬虫课」。
 * 周四老师给出正式搜索接口后，只需替换本文件的实现，ToolDef 不用改。
 */
async function webSearch(args: Record<string, unknown>): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "错误：query 不能为空";

  try {
    const html = await fetchHtml(`https://www.bing.com/search?q=${encodeURIComponent(query)}`);
    const results: string[] = [];
    const re = /<h2[^>]*>\s*<a\s[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && results.length < 5) {
      const title = stripHtml(m[2]);
      if (title) results.push(`${results.length + 1}. ${title}\n   ${m[1]}`);
    }

    if (results.length === 0) {
      return `没有解析到结构化结果（可能被反爬或页面结构变化）。页面片段：\n${stripHtml(html).slice(0, 600)}`;
    }
    return `搜索「${query}」的结果：\n\n${results.join("\n\n")}\n\n需要正文时可用 web_fetch 抓取对应链接。`;
  } catch (e) {
    return `搜索失败：${(e as Error).message}`;
  }
}

export const webSearchTool: ToolDef = {
  name: "web_search",
  description: "在互联网上搜索关键词，返回前几条结果的标题和链接。查找最新信息或不知道网址时先用它。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词" },
    },
    required: ["query"],
  },
  handler: webSearch,
};
