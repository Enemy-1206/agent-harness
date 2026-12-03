import type { ToolContext, ToolDef } from "../scope/index.js";
import { isAbortError, requestSignal, throwIfAborted } from "../abort.js";

/**
 * 图片搜索：360 图片为主、Bing 图片兜底，返回原图直链 + 来源页。
 * 专门解决"找表情包/梗图/配图链接"这类 web_search（纯网页文字搜索）搜不到的问题。
 * 零 API key、零依赖。
 */

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

interface ImgResult {
  title: string;
  img: string;   // 原图直链
  thumb: string; // 缩略图
  link: string;  // 来源页
}

/** 360 图片：解析内嵌 JSON 条目里的 img / thumb / title / link */
async function soImageSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<ImgResult[]> {
  const url = `https://image.so.com/i?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    signal: requestSignal(signal, 15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const out: ImgResult[] = [];
  // 360 每条结果是一个含 "thumb": 的 JSON 对象，用 thumb 定位后用花括号配平取完整对象
  const re = /\{[^{}]{0,1200}?"thumb"\s*:\s*"[^"]+"[^{}]{0,1200}?\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < limit) {
    try {
      const d = JSON.parse(m[0]);
      const img = String(d.img || "").replace(/\\\//g, "/");
      const thumb = String(d.thumb || "").replace(/\\\//g, "/");
      const link = String(d.link || "").replace(/\\\//g, "/");
      const title = String(d.title || d.litetitle || "").replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      if (!img || !/^https?:\/\//i.test(img)) continue;
      out.push({ title: title || "图片", img, thumb, link });
    } catch {
      // 单条解析失败不影响其他
    }
  }
  return out;
}

/** Bing 图片兜底：解析 iusc 节点的 m 属性（含 murl/t） */
async function bingImageSearch(
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<ImgResult[]> {
  const url = `https://cn.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2&first=1`;
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    redirect: "follow",
    signal: requestSignal(signal, 15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const out: ImgResult[] = [];
  const re = /m="(\{[^"]*?\})"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < limit) {
    try {
      const d = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
      const img = String(d.murl || "");
      if (!img || !/^https?:\/\//i.test(img)) continue;
      out.push({
        title: String(d.t || "图片").slice(0, 80),
        img,
        thumb: String(d.turl || ""),
        link: String(d.purl || ""),
      });
    } catch {
      // 忽略
    }
  }
  return out;
}

/** 查询关键词精简：去掉"给我/链接/图片/表情包图"等口语，保留核心词 */
function tidy(query: string): string[] {
  const base = query
    .replace(/[?？！!。，,、"'"']/g, " ")
    .replace(/(给我|链接|地址|发我|找|搜|搜一下|帮我|图片|图|出处)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const out: string[] = [base || query];
  if (base && base !== query) out.push(query);
  return [...new Set(out)].slice(0, 2);
}

async function imageSearch(args: Record<string, unknown>, ctx?: ToolContext): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "错误：query 不能为空";
  const signal = ctx?.signal;

  const engines = [
    { name: "360", search: soImageSearch },
    { name: "Bing", search: bingImageSearch },
  ];
  const results: ImgResult[] = [];
  const seen = new Set<string>();
  const notes: string[] = [];

  for (const q of tidy(query)) {
    throwIfAborted(signal);
    if (results.length >= 8) break;
    for (const eng of engines) {
      throwIfAborted(signal);
      try {
        const got = await eng.search(q, 6, signal);
        for (const r of got) {
          const key = r.img.slice(0, 80);
          if (seen.has(key)) continue;
          seen.add(key);
          results.push(r);
          if (results.length >= 8) break;
        }
        if (got.length) notes.push(`${eng.name}:${q}(${got.length})`);
      } catch (e) {
        if (isAbortError(e)) throw e;
        notes.push(`${eng.name}失败(${String(e).slice(0, 30)})`);
      }
      if (results.length >= 8) break;
    }
  }

  if (results.length === 0) {
    return `搜索图片「${query}」没有找到结果（${notes.join("；")}）。换个更简短具体的关键词试试。`;
  }
  const lines = results.map((r, i) => {
    let s = `${i + 1}. ${r.title}`;
    s += `\n   原图: ${r.img}`;
    if (r.link) s += `\n   来源: ${r.link}`;
    return s;
  });
  return `图片搜索「${query}」结果（${notes.join("；")}）：\n\n${lines.join("\n\n")}\n\n直接把「原图」链接发给用户即可。`;
}

export const imageSearchTool: ToolDef = {
  name: "image_search",
  description:
    "搜索图片并返回可直接使用的图片直链，专门用来找表情包、梗图、配图。" +
    "当用户要『图/表情包/图片链接/发我一张图』时用这个，而不是 web_search。" +
    "请用简短具体的关键词（如『悲伤蛙 表情包』）。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "图片搜索关键词，简短具体，如『悲伤蛙 表情包』" },
    },
    required: ["query"],
  },
  handler: imageSearch,
};
