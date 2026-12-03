/**
 * llm：对 OpenAI 兼容 Chat API 的最薄封装。
 * harness 的其他部分不直接碰 HTTP，只依赖这里给出的类型和函数。
 */

import { requestSignal } from "../abort.js";

/** 一次工具调用（模型发起） */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON 字符串形式的参数 */
    arguments: string;
  };
}

/** OpenAI 兼容格式的聊天消息 */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  /** DeepSeek 思考模式：接口强制要求下一轮原样带回，缺失会 400 */
  reasoning_content?: string;
}

/** 调用 LLM 所需的配置 */
export interface LlmConfig {
  apiKey: string;
  /** 默认 DeepSeek 官方地址 */
  baseUrl?: string;
  /** 默认 deepseek-chat */
  model?: string;
}

/** 模型返回的一条消息（可能带 tool_calls） */
export type AssistantMessage = ChatMessage;

/** 从 XML 片段提取参数，支持 <k>v</k> 与 <parameter name="k">v</parameter> */
function extractXmlArgs(inner: string): Record<string, string> {
  const args: Record<string, string> = {};
  const named = /<parameter\b[^>]*\bname=["']([\w-]+)["'][^>]*>([\s\S]*?)<\/parameter>/gi;
  let m: RegExpExecArray | null;
  while ((m = named.exec(inner))) args[m[1]] = m[2].trim();
  const generic = /<(?!parameter\b)([\w-]+)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  while ((m = generic.exec(inner))) {
    if (!(m[1] in args) && m[2] && !/<[\w-]+>/.test(m[2])) args[m[1]] = m[2].trim();
  }
  return args;
}

/** 归一化参数别名：q→query 等 */
function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (args.q !== undefined && args.query === undefined) {
    args.query = args.q;
    delete args.q;
  }
  return args;
}

/**
 * 从文本里找出第一个完整 JSON 对象及其位置（跳过字符串中的括号）。
 * 返回 { value, start, end }，找不到返回 null。
 */
function firstJson(
  s: string,
): { value: Record<string, unknown>; start: number; end: number } | null {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1));
          if (v && typeof v === "object" && !Array.isArray(v)) {
            return { value: v as Record<string, unknown>, start, end: i + 1 };
          }
        } catch {
          /* 不是合法 JSON，继续找下一个 { */
        }
      }
    }
  }
  return null;
}

/**
 * 兼容层：New API 中转（背后 Claude 系）不用标准 tool_calls，
 * 而是把工具调用以多种 XML 变体塞进 content，且每次格式不稳定。已知变体：
 *   A. <web_search><query>清远天气</query></web_search>
 *   B. <invoke name="web_fetch"><parameter name="url">https://...</parameter></invoke>
 *   C. <tool_call>web_search<arg_key>query</arg_key><arg_value>清远天气</arg_value></tool_call>
 *   D. <tool_call>{"name":"web_search","arguments":{"query":"清远天气"}}</tool_call>
 *   E. <tool_call>web_search</tool_call>{"query":"清远天气"}   （名字在块内，JSON 在块后）
 *   F. <tool_use>{"name":"web_search","arguments":{"query":"..."}}</tool_use>  （标签名不固定）
 *   G. 裸文本：web_search 湛江明天天气  /  web_search {"query":"..."}  （无标签兜底）
 * 统一转成标准 tool_calls，并把这些片段从正文剔除。
 */
function xmlContentToToolCalls(
  content: string,
  tools: unknown[],
): { content: string; tool_calls?: ToolCall[] } {
  if (!content || typeof content !== "string") return { content };

  const names: string[] = [];
  for (const t of tools as Array<{ function?: { name?: string } }>) {
    const n = t?.function?.name;
    if (n) names.push(n);
  }
  if (!names.length) return { content };

  const calls: ToolCall[] = [];
  // 记录要从正文里剔除的区间 [start,end)
  const cuts: Array<[number, number]> = [];
  const mkId = (): string => `xml_${Date.now()}_${calls.length}`;
  // 返回是否真的登记成工具调用：未知工具名不能剔除正文，否则会出现「空回答」
  const push = (name: string, args: Record<string, unknown>): boolean => {
    if (!names.includes(name)) return false;
    calls.push({
      id: mkId(),
      type: "function",
      function: { name, arguments: JSON.stringify(normalizeArgs(args)) },
    });
    return true;
  };

  // ---------- 1) 任意成对标签块（覆盖 C / D / E / F）----------
  // 中转模型标签名不稳定：<tool_call> / <tool_use> / <function_call> … 都认。
  // 排除常见正文/结构标签，避免误伤。
  const SKIP_TAGS = new Set([
    "p", "div", "span", "br", "b", "i", "em", "strong", "ul", "ol", "li",
    "h1", "h2", "h3", "h4", "table", "tr", "td", "th", "pre", "code",
    "think", "thinking", "reasoning", "response", "answer", "script", "style",
    "html", "body", "head", "a", "img", "tool_calls", "function_calls",
    "tool_name", "tool_query", "arg_key", "arg_value", "parameter",
  ]);
  const blockRe = /<([A-Za-z][\w-]*)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(content))) {
    if (SKIP_TAGS.has(m[1].toLowerCase())) continue;
    const whole = m[0];
    const blockStart = m.index;
    const blockEnd = blockStart + whole.length;
    const body = m[2].trim();

    // D/F: 块内就是 JSON {"name":..,"arguments":{..}}（标签名任意）
    const innerJson = firstJson(body);
    if (innerJson && typeof innerJson.value.name === "string") {
      const jv = innerJson.value;
      const rawArgs = (jv.arguments && typeof jv.arguments === "object")
        ? jv.arguments
        : (jv.parameters && typeof jv.parameters === "object")
          ? jv.parameters
          : {};
      if (push(jv.name as string, rawArgs as Record<string, unknown>)) cuts.push([blockStart, blockEnd]);
      continue;
    }

    // C: 工具名 + <arg_key>..<arg_value>.. 对
    const nm = body.match(/^([\w-]+)/);
    const pairRe = /<arg_key>([\w-]+)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;
    const pairArgs: Record<string, string> = {};
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(body))) pairArgs[pm[1]] = pm[2].trim();
    if (nm && Object.keys(pairArgs).length) {
      if (push(nm[1], pairArgs)) cuts.push([blockStart, blockEnd]);
      continue;
    }

    // E: 块内只是工具名，参数 JSON 紧跟在块后
    if (nm && names.includes(nm[1])) {
      const tail = firstJson(content.slice(blockEnd));
      if (tail) {
        push(nm[1], tail.value);
        cuts.push([blockStart, blockEnd]);
        cuts.push([blockEnd + tail.start, blockEnd + tail.end]);
      } else {
        push(nm[1], {});
        cuts.push([blockStart, blockEnd]);
      }
      continue;
    }
  }

  // ---------- 2) 包裹式 <工具名> <query>..</query> </工具名>（A） ----------
  for (const name of names) {
    const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "gi");
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(content))) {
      const inner = mm[1];
      const j = firstJson(inner);
      const args: Record<string, unknown> = j
        ? j.value
        : (extractXmlArgs(inner) as Record<string, unknown>);
      push(name, args);
      cuts.push([mm.index, mm.index + mm[0].length]);
    }
  }

  // ---------- 3) invoke 式（B） ----------
  const invRe = /<invoke\b[^>]*\bname=["']([\w-]+)["'][^>]*>([\s\S]*?)<\/invoke>/gi;
  while ((m = invRe.exec(content))) {
    if (!names.includes(m[1])) continue;
    push(m[1], extractXmlArgs(m[2]) as Record<string, unknown>);
    cuts.push([m.index, m.index + m[0].length]);
  }

  // ---------- 3.2) 裸 <query> 标签 ----------
  // 模型有时只输出 <query>关键词</query>，默认当作 web_search。
  const qRe = /<query>\s*([\s\S]*?)\s*<\/query>/gi;
  while ((m = qRe.exec(content))) {
    const q = m[1].trim();
    if (!q) continue;
    const target = names.includes("web_search") ? "web_search" : names[0];
    push(target, target === "web_fetch" ? { url: q } : { query: q });
    cuts.push([m.index, m.index + m[0].length]);
  }

  // ---------- 3.5) tool_search 拆分格式 ----------
  // 模型有时写成 <tool_search><tool_name>web_search</tool_query><tool_query>关键词</tool_query></tool_search>
  // （闭合标签都可能写错），这里宽松提取名字和查询词。
  const tsRe = /<tool_search\b[^>]*>([\s\S]*?)<\/tool_search>/gi;
  while ((m = tsRe.exec(content))) {
    const blockStart = m.index;
    const blockEnd = blockStart + m[0].length;
    const nameMatch = m[1].match(/<tool_name>\s*([\w-]+)/i);
    const queryMatch = m[1].match(/<tool_query>\s*([\s\S]*?)\s*<\/tool_query>/i);
    if (!nameMatch || !names.includes(nameMatch[1])) continue;
    const q = (queryMatch?.[1] ?? "").trim();
    if (q) push(nameMatch[1], nameMatch[1] === "web_fetch" ? { url: q } : { query: q });
    else push(nameMatch[1], {});
    cuts.push([blockStart, blockEnd]);
  }

  // ---------- 3.5) 属性式工具调用：name=web_search parameters={...} ----------
  // 新模型（如 deepseek-v4-pro）偶发把工具调用写成 "name=xxx parameters={json}"，
  // 有时整段被 ``` 代码块包住。必须识别并从正文剔除，否则会当回答原样显示。
  const attrRe = /name\s*=\s*["']?([\w-]+)["']?\s+parameters\s*=\s*(\{[\s\S]*?\})/gi;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(content))) {
    if (!names.includes(am[1])) continue;
    const j = firstJson(am[2]);
    const args = j ? j.value : {};
    push(am[1], args);
    // 若整段被 ``` 包裹，把代码块一并剔除；否则只剔属性片段
    let s = am.index, e = am.index + am[0].length;
    const before = content.slice(0, s);
    const fenceStart = before.lastIndexOf("```");
    if (fenceStart >= 0 && /\n\s*$/.test(before.slice(fenceStart + 3))) {
      const fenceEnd = content.indexOf("```", e);
      if (fenceEnd >= 0) { s = fenceStart; e = fenceEnd + 3; }
    }
    cuts.push([s, e]);
  }

  // ---------- 4) 裸文本兜底（G）----------
  // 模型有时完全不写标签，直接一行 "web_search 湛江明天天气" 或 "web_search {"query":".."}"。
  // 只在前面几种都没识别到任何调用时才启用，避免误伤正文里提到工具名的句子。
  if (!calls.length) {
    let offset = 0;
    for (const line of content.split(/\r?\n/)) {
      const lineStart = offset;
      offset += line.length + 1; // +1 为被 split 吃掉的换行符
      // 行首就是工具名（允许前面有空白/列表符号），后跟空格 + 参数
      const nm = line.match(/^\s*(?:[-*•]\s*)?([\w-]+)\s+([\s\S]+)$/);
      if (!nm || !names.includes(nm[1])) continue;
      const rest = nm[2].trim();
      const j = firstJson(rest);
      const args: Record<string, unknown> = j
        ? j.value
        : (() => {
            const cut = rest.replace(/^["'「]?|["'」]?$/g, "").trim();
            // 约定：web_search 的裸参数当 query，web_fetch 的当 url
            return nm[1] === "web_fetch" ? { url: cut } : { query: cut };
          })();
      push(nm[1], args);
      cuts.push([lineStart, lineStart + line.length]);
    }
  }

  if (!calls.length) return { content };

  // 按位置从后往前剔除，避免区间错位
  cuts.sort((a, b) => b[0] - a[0]);
  let cleaned = content;
  let lastStart = content.length + 1;
  for (const [s, e] of cuts) {
    const end = Math.min(e, lastStart);
    if (s < end) cleaned = cleaned.slice(0, s) + cleaned.slice(end);
    lastStart = s;
  }

  // 保留换行：只压缩行内多余空格与 3+ 空行，否则 markdown 标题/列表全被压成一坨
  const tidy = (s: string): string =>
    s.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { content: tidy(cleaned), tool_calls: calls };
}

/**
 * 发起一次对话补全请求。
 * tools 传 OpenAI function-calling 格式的工具描述数组，不需要工具时传 []。
 */
export async function chatCompletion(
  messages: ChatMessage[],
  tools: unknown[],
  cfg: LlmConfig,
  signal?: AbortSignal,
): Promise<AssistantMessage> {
  const baseUrl = cfg.baseUrl ?? "https://api.deepseek.com";
  const model = cfg.model ?? "deepseek-chat";

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({ model, messages, tools }),
    // Ctrl+C 时立刻取消 HTTP 请求；5 分钟超时只防挂死，不会误报成用户中断
    signal: requestSignal(signal, 300_000),
  });

  if (!res.ok) {
    throw new Error(`LLM 请求失败: HTTP ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  const msg = data.choices[0].message as AssistantMessage;

  // 中转模型可能把工具调用写在 content 的 XML 里，这里归一化成标准 tool_calls
  if (typeof msg.content === "string") {
    const fixed = xmlContentToToolCalls(msg.content, tools);
    if (fixed.tool_calls?.length) {
      msg.tool_calls = fixed.tool_calls;
      msg.content = fixed.content || null;
    }
    // 清理常见的残留空/包装标签（标签名不固定：tool_use / tool_call / function_call …）
    if (msg.content) {
      msg.content = msg.content
        .replace(/<\/?[A-Za-z][\w-]*\b[^>]*>/gi, "") // 兜底：剥掉任何残留 XML 标签
        .split("\n").map((l: string) => l.replace(/[ \t]+/g, " ").trim()).join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (!msg.content) msg.content = null;
    }
  }

  return msg;
}
