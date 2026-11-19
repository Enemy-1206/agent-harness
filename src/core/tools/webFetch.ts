import type { ToolDef } from "../scope/index.js";

/** 把 HTML 粗略转成纯文本：去脚本/样式/标签，压缩空白 */
export function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/** 抓取一个网页，返回原始 HTML。Node 22 自带 fetch，零依赖 */
export async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; WebAgent/1.0)" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function webFetch(args: Record<string, unknown>): Promise<string> {
  const url = String(args.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) {
    return "错误：url 必须是 http(s):// 开头的完整地址";
  }
  try {
    const text = stripHtml(await fetchHtml(url));
    // 必须截断，否则一次抓网页就把模型上下文撑爆
    return text ? `【${url}】\n${text.slice(0, 4000)}` : "错误：页面没有可提取的文本";
  } catch (e) {
    return `抓取失败：${(e as Error).message}`;
  }
}

export const webFetchTool: ToolDef = {
  name: "web_fetch",
  description: "抓取指定 URL 的网页，返回去掉标签后的正文文本。需要读取某个网页的详细内容时使用。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整的网页地址，例如 https://example.com" },
    },
    required: ["url"],
  },
  handler: webFetch,
};
