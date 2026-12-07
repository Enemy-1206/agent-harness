import { chatCompletion } from "../llm/index.js";
import type { ChatMessage, LlmConfig, ToolCall } from "../llm/index.js";
import type { Scope, ToolDef } from "../scope/index.js";
import { isAbortError, throwIfAborted } from "../abort.js";

/** 防止模型无限调用工具 */
const MAX_ITERATIONS = 10;
/** 连续多少轮"工具全部失败"就熔断，提前收束 */
const FAIL_STREAK_LIMIT = 3;
/** 到第几轮还没结束就强制总结（留足缓冲，避免刷屏式乱试） */
const NUDGE_ROUND = 6;
/** 累计工具调用次数硬上限：无论成败，到达就收束（专治"每轮都抓垃圾但算成功"） */
const TOOL_CALL_LIMIT = 14;

/**
 * 主循环事件：供 TUI 实时渲染工具调用时间线。
 * onEvent 是可选参数——旧调用方（不传）行为完全不变。
 */
export type LoopEvent =
  | { type: "round"; n: number }
  | { type: "llm-start" }
  | { type: "llm-end"; toolCalls: number }
  | { type: "tool-start"; name: string; args: string }
  | { type: "tool-end"; name: string; ok: boolean; result: string }
  | { type: "notice"; text: string }
  | { type: "done" };

export type LoopEventHandler = (event: LoopEvent) => void;

/** 工具结果是否算成功：覆盖错误、抓取失败、HTTP 错误码等模式 */
function isToolOk(result: string): boolean {
  return !/^(错误|工具执行出错|抓取失败)|^HTTP [45]\d\d/.test(result.trim());
}

/**
 * 强制模型基于已收集的信息收束回答：不再给工具（tools=[]），
 * 并注入一条明确的催促消息，避免模型继续反复调用工具。
 */
async function forceSummary(
  messages: ChatMessage[],
  cfg: LlmConfig,
  onEvent: LoopEventHandler,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  onEvent({ type: "notice", text: "正在基于已收集的信息生成回答…" });
  messages.push({
    role: "user",
    content:
      "请立即基于以上所有信息给出最终回答，不要再调用任何工具。" +
      "如果信息不足，请如实说明目前能确认的内容和不确定之处，不要编造。",
  });
  const final = await chatCompletion(messages, [], cfg, signal);
  throwIfAborted(signal);
  // 模型万一仍返回 tool_calls，忽略，只取正文
  const answer = (final.content ?? "").trim() ||
    "（这轮模型没有给出有效回答，请再问一次；如果是联网查询，可以换个说法试试）";
  messages.push({
    role: "assistant",
    content: answer,
    reasoning_content: final.reasoning_content ?? "",
  });
  return answer;
}

/** 程序级预搜索：用户刚提问时先自动搜一次，不靠模型自觉（模型常以"这不是事实"为由拒答） */
function shouldPreSearch(text: string): boolean {
  const q = text.trim();
  if (!q) return false;
  // 打招呼 / 斜杠命令 / 纯算式 / 写代码翻译 → 不必搜
  if (/^(\/|你好|hi|hello|嗨|在吗|谢谢|再见|bye)/i.test(q)) return false;
  if (/^[\d\s+\-*/^()=.\%]+$/.test(q)) return false;
  // 中文算式：1+1等于几 / 2乘3等于多少 / 1+1=?
  if (/^\d[\d\s+\-*/×÷^()=.\%]*\s*(等于|是|得)?\s*(几|多少|什么)?\s*[?？]?$/.test(q)) return false;
  if (/(帮我|请|写|改|生成).*(代码|函数|脚本|程序|正则|翻译)/.test(q)) return false;
  return true;
}

/** 把用户口语化提问清理成搜索关键词 */
function buildSearchQuery(text: string): string {
  return text
    .replace(/[?？！!。，,、~～"'"']/g, " ")
    .replace(/^(帮我|请问一下|请问|查一下|查查|搜一下|搜索一下|搜索|告诉我|我想知道|问一下)/g, "")
    .replace(/(是什么梗|是什么意思|是什么|为什么|怎么样|有哪些|多少钱|怎么办|一下|吗|呢|啊)$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/**
 * 用一次轻量 LLM 把口语问题拆成搜索关键词。
 * 中文网络梗连写（如「奶蛙闪身步」）靠规则切词会切碎，只有模型能理解「奶蛙 + 闪身步」。
 * 失败/超时一律回退到 buildSearchQuery，不影响主流程。
 */
async function planQueries(question: string, cfg: LlmConfig, signal?: AbortSignal): Promise<string[]> {
  const prompt =
    `把下面的用户问题拆成用于联网搜索的关键词。要求：\n` +
    `1. 输出 JSON 数组，2-3 个字符串，不要解释。\n` +
    `2. 每个关键词 2-6 个字，是能独立搜到内容的词或短语。\n` +
    `3. 中文网络梗/专有名词要整体保留，不要按字切开。例如「奶蛙闪身步」→ ["奶蛙","闪身步"]；` +
    `「二阶功法是什么梗」→ ["二阶功法","梗"]。\n` +
    `4. 把最能搜到出处的核心词放第一个。\n\n` +
    `用户问题：${question}`;
  try {
    const reply = await chatCompletion(
      [
        { role: "system", content: "你是搜索关键词规划器，只输出 JSON 数组。" },
        { role: "user", content: prompt },
      ],
      [], cfg, signal,
    );
    throwIfAborted(signal);
    const text = (reply.content ?? "").trim().replace(/^```[a-z]*\s*|\s*```$/gi, "");
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) return [];
    const cleaned = arr
      .filter((x): x is string => typeof x === "string" && x.trim().length >= 2 && x.trim().length <= 12)
      .map((x) => x.trim())
      .slice(0, 3);
    return cleaned;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return []; // 规划失败 → 调用方回退到规则分词
  }
}

/** 是否为梗类问题：命中则走「多搜索词 + 知识交叉验证」专用通道 */
function isMemeQuestion(question: string): boolean {
  return /(什么梗|网络梗|是梗|个梗|梗|出自|出处|什么意思|什么说法|哪来的|来源|流行语|网络用语)/.test(question);
}

/**
 * 梗类知识交叉验证：先让模型给自身理解，再用搜索结果校正，输出可靠结论。
 * 目的：主流梗用知识直接答，小众梗靠搜索纠偏（避免把「二阶功法」编成「二阶段谐音」）。
 * 失败时返回空串，不影响主流程。
 */
async function memeVerify(
  question: string,
  searchResults: string[],
  cfg: LlmConfig,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const evidence = searchResults
    .map((r) => r.replace(/^搜索「[^」]*」的结果：\s*/, "").replace(/\s+/g, " ").slice(0, 500))
    .join("\n---\n")
    .slice(0, 3000);
  const prompt =
    `用户问：${question}\n\n` +
    `联网检索到的线索（可能全是无关内容）：\n${evidence || "（无）"}\n\n` +
    `请做交叉验证，输出 JSON：{"known": true/false, "answer": "结论", "source": "搜索|知识|两者"}。\n` +
    `规则：\n` +
    `1. 先想你是否知道这个词的含义。注意：即使它不是严格意义的「网络梗」，只要是某个圈子的通用说法/设定/用语（如仙侠里的「二阶功法」、游戏里的术语），也算你知道，known=true。\n` +
    `2. 检索线索里有明确相关内容的，以此为准校正你的理解；若线索只是字典、单字释义、无关页面，视为无效，改用你自己的知识。\n` +
    `3. 只有你完全不知道、或纯属生造词时 known=false。不要因为「没有权威出处」就判 false——用户想知道的是含义，不是出处证明。\n` +
    `4. answer 用 2-3 句话直接说清「是什么 + 常见用法/来由」，不要长篇，不要写「检索结果无权威解释」这类话。`;
  try {
    const reply = await chatCompletion(
      [
        { role: "system", content: "你是梗知识校验器，只输出 JSON，不编造。" },
        { role: "user", content: prompt },
      ],
      [], cfg, signal,
    );
    throwIfAborted(signal);
    const text = (reply.content ?? "").trim().replace(/^```[a-z]*\s*|\s*```$/gi, "");
    const obj = JSON.parse(text) as { known?: boolean; answer?: string; source?: string };
    if (obj.known !== true || !obj.answer?.trim()) return "";
    return `【梗知识交叉验证结论 · 来源：${obj.source ?? "知识"}】\n${obj.answer.trim()}`;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return ""; // 校验失败不影响主流程
  }
}

/** 搜索词归一化：去掉标点/疑问词/空白，用于判断两次搜索是否等价 */
function searchKey(q: string): string {
  return (q ?? "")
    .toLowerCase()
    .replace(/[\s?？!！。，,、~～"'《》<>:：；;·\-]/g, "")
    .replace(/(是什么梗|是什么意思|是什么|为什么|怎么样|有哪些|吗|呢|啊|对比|实测|搜索|搜索一下|查一下|查查)/g, "")
    .slice(0, 24);
}

/**
 * 简化版主循环：直接维护 OpenAI 兼容的 messages 数组，
 * 不再经过 Session 事件流。messages 由调用方持有，可跨轮复用。
 */
/**
 * 估算兜底：当回答属于「量化问题 + 拒答型结论」时，再补一段带假设的估算。
 * 只在最后一步追加，不改动前面的联网/工具流程；估算失败不影响原回答。
 */
const REFUSAL_RE =
  /无法(精确|准确|直接)?换算|不能(精确|准确|直接)?换算|没法换算|不存在官方|没有公开|未公开|不公开|没有(官方|固定|统一|对应)|查不到|找不到|无法(给出|计算|确认)|不建议直接|不是同一|无(固定|统一|官方).{0,6}(比例|汇率|换算|定价)|约合|大约|约为|粗略|假设|取决于|不确定|倍率未|只能估|只能推算|量级/;
const QUANT_RE = /多少|几|换算|对应|等于|折算|token|积分|价格|单价|汇率|比例|值多少|多少钱/i;

function needsEstimate(question: string, answer: string): boolean {
  if (!answer.trim() || !question.trim()) return false;
  if (!QUANT_RE.test(question)) return false;
  if (!REFUSAL_RE.test(answer)) return false;
  // 已经给过估算就别重复补
  if (/估算[（(]仅供参考|##\s*估算|估算结果[:：]/.test(answer)) return false;
  return true;
}

async function appendEstimate(
  question: string,
  answer: string,
  messages: ChatMessage[],
  cfg: LlmConfig,
  onEvent: LoopEventHandler,
  signal?: AbortSignal,
): Promise<string> {
  if (!needsEstimate(question, answer)) return answer;
  throwIfAborted(signal);
  onEvent({ type: "notice", text: "正在生成参考估算（仅供参考，非官方数据）…" });

  // 只带必要上下文：原始问题 + 本轮已收集的工具结果摘要 + 原回答，避免整段历史重复发送
  const toolNotes = messages
    .filter((m) => m.role === "tool")
    .map((m) => (m.content ?? "").replace(/\s+/g, " ").slice(0, 400))
    .slice(-8)
    .join("\n");
  const prompt =
    `原始问题：${question}\n\n` +
    `上一轮回答的结论（无法给出精确值）：\n${answer.slice(0, 1600)}\n\n` +
    (toolNotes ? `联网检索到的线索（可能不完整）：\n${toolNotes}\n\n` : "") +
    "请基于公开可查的信息与合理假设，补一段估算。要求：\n" +
    "1. 开头用二级标题 `## 估算（仅供参考）`；\n" +
    "2. 明确列出 2-4 条假设（含来源/量级，如官方公开的单价、常见积分购买价），不要编造官方换算比例；\n" +
    "3. 给出计算式和一个区间结果（保守 / 中性 / 乐观），带单位；\n" +
    "4. 结尾注明「以上为估算，非官方数据，实际以官方定价为准」；\n" +
    "5. 不要重复上一轮的长篇解释，控制在 400 字以内。";
  const estMessages: ChatMessage[] = [
    { role: "system", content: "你是一个严谨的估算助手。只基于公开信息与明示假设做量级估算，不冒充官方数据。" },
    { role: "user", content: prompt },
  ];

  try {
    const reply = await chatCompletion(estMessages, [], cfg, signal);
    throwIfAborted(signal);
    const est = (reply.content ?? "").trim();
    if (!est) return answer;
    const merged = `${answer}\n\n---\n\n${est}`;
    // 同步最后一条 assistant 消息，保证下一轮上下文里也能看到估算内容
    const last = messages[messages.length - 1];
    if (last?.role === "assistant") last.content = merged;
    return merged;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return answer; // 估算失败静默降级，不影响主回答
  }
}

/** 精确答案缓存：只缓存完全相同的问题文本（不做近似匹配，避免答非所问） */
const answerCache = new Map<string, string>();

export async function runAgentLoop(
  messages: ChatMessage[],
  scope: Scope,
  cfg: LlmConfig,
  onEvent: LoopEventHandler = () => {},
  signal?: AbortSignal,
): Promise<string> {
  // 取本轮真实提问（跳过 forceSummary 注入的催促 user 消息）
  const question = [...messages]
    .reverse()
    .find((m) => m.role === "user" && !m.content?.startsWith("请立即基于以上所有信息给出最终回答"))
    ?.content ?? "";
  // 精确命中：同一会话、同一模型下完全相同的提问才用缓存（换模型后重新生成）
  const cacheKey = `${cfg.model ?? ""}|${question}`;
  if (question && answerCache.has(cacheKey)) {
    onEvent({ type: "notice", text: "命中完全相同问题的缓存，跳过联网与模型调用" });
    return answerCache.get(cacheKey)!;
  }
  const answer = await runAgentLoopCore(messages, scope, cfg, onEvent, signal);
  const final = await appendEstimate(question, answer, messages, cfg, onEvent, signal);
  if (question) answerCache.set(cacheKey, final);
  return final;
}

async function runAgentLoopCore(
  messages: ChatMessage[],
  scope: Scope,
  cfg: LlmConfig,
  onEvent: LoopEventHandler,
  signal?: AbortSignal,
): Promise<string> {
  let failStreak = 0;
  let nudged = false;
  let toolCalls = 0;
  /** 本轮所有已搜过的关键词 → 结果。模型/预搜索再搜同词时直接复用，不拦新词 */
  const searchPool = new Map<string, string>();

  // 程序级预搜索：新一轮提问（messages 末尾是 user）先自动搜一次，结果作为工具消息回灌。
  // 这样即使模型想直接凭记忆答/拒答，也至少有一次真实联网调用，且它必须基于结果回答。
  const lastMsg = messages[messages.length - 1];
  if (lastMsg?.role === "user" && shouldPreSearch(lastMsg.content ?? "")) {
    const searchTool = scope.getTool("web_search");
    if (searchTool) {
      throwIfAborted(signal);
      const memeMode = isMemeQuestion(lastMsg.content ?? "");
      // LLM 规划关键词：把「奶蛙闪身步」正确拆成「奶蛙」+「闪身步」，规则分词做不到
      onEvent({ type: "notice", text: memeMode ? "梗类问题：正在规划多组搜索词…" : "正在规划搜索关键词…" });
      let queries = await planQueries(lastMsg.content ?? "", cfg, signal);
      if (memeMode) {
        // 梗类专用组合：原词 + 原词梗 + 原词出自，一次覆盖含义/出处两种查法
        const raw = (lastMsg.content ?? "")
          .replace(/[?？！!。，,、"'"']/g, " ")
          .replace(/(是什么梗|是什么意思|什么梗|什么说法|出自哪里|出自|出处|哪来的|梗|吗|呢|啊)/g, " ")
          .replace(/\s+/g, " ").trim();
        if (raw) queries = [...new Set([raw, `${raw} 梗`, `${raw} 出自`, ...queries])].slice(0, 4);
      }
      if (!queries.length) {
        const fallback = buildSearchQuery(lastMsg.content ?? "") || (lastMsg.content ?? "").slice(0, 40);
        queries = [fallback];
      }
      const callId = `pre_${Date.now()}`;
      onEvent({ type: "tool-start", name: "web_search", args: JSON.stringify({ queries }) });
      const results: string[] = [];
      for (const q of queries) {
        throwIfAborted(signal);
        try {
          results.push(await searchTool.handler({ query: q }, { signal }));
        } catch (e) {
          if (isAbortError(e)) throw e;
          results.push(`工具执行出错：${(e as Error).message}`);
        }
      }
      // 合并多关键词搜索结果，去掉重复的「搜索「...」的结果：」头
      const result = results.length === 1
        ? results[0]
        : `多关键词搜索结果：\n\n${results.map((r) => r.replace(/^搜索「[^」]*」的结果：\s*/, "")).join("\n\n")}`;
      throwIfAborted(signal);
      const ok = isToolOk(result);
      onEvent({ type: "tool-end", name: "web_search", ok, result });
      // 按 OpenAI 协议回灌：先 assistant 发起调用的占位消息，再 tool 结果
      messages.push({
        role: "assistant",
        content: "",
        reasoning_content: "",
        tool_calls: [{ id: callId, type: "function", function: { name: "web_search", arguments: JSON.stringify({ queries }) } }],
      });
      messages.push({ role: "tool", tool_call_id: callId, content: result });
      for (const q of queries) searchPool.set(searchKey(q), result);
      toolCalls++;
      if (!ok) failStreak++;

      // 梗类：知识交叉验证——先给自身理解再用搜索结果校正，把可靠结论注入上下文
      if (memeMode) {
        onEvent({ type: "notice", text: "正在交叉验证梗知识…" });
        const verified = await memeVerify(lastMsg.content ?? "", results, cfg, signal);
        if (verified) {
          messages.push({ role: "user", content: `请用下面的校验结论作为答梗的核心依据（结合你自己的知识组织语言）：\n${verified}` });
          onEvent({ type: "notice", text: "梗知识校验完成" });
        }
      }
    }
  }

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    throwIfAborted(signal);
    const round = i + 1;
    onEvent({ type: "round", n: round });
    onEvent({ type: "llm-start" });
    const assistant = await chatCompletion(messages, scope.toOpenAITools(), cfg, signal);
    throwIfAborted(signal);

    // 情况一：模型直接回答，循环结束
    if (!assistant.tool_calls?.length) {
      let answer = (assistant.content ?? "").trim();
      // 推理模型偶尔只给思考不给正文（content 为空），此时再催一次，避免界面显示「（空回答）」
      if (!answer) {
        onEvent({ type: "notice", text: "模型这轮没给出正文，正在重试…" });
        answer = await forceSummary(messages, cfg, onEvent, signal); // 内部已写入 messages，勿重复 push
      } else {
        messages.push({
          role: "assistant",
          content: answer,
          reasoning_content: assistant.reasoning_content ?? "",
        });
      }
      onEvent({ type: "llm-end", toolCalls: 0 });
      onEvent({ type: "done" });
      return answer;
    }

    // 情况二：模型要求调用工具，把结果按 tool_call_id 逐条回写
    onEvent({ type: "llm-end", toolCalls: assistant.tool_calls.length });
    messages.push({
      role: "assistant",
      content: assistant.content ?? "",
      reasoning_content: assistant.reasoning_content ?? "",
      tool_calls: assistant.tool_calls,
    });

    let roundHasSuccess = false;
    for (const call of assistant.tool_calls) {
      throwIfAborted(signal);
      onEvent({ type: "tool-start", name: call.function.name, args: call.function.arguments || "{}" });
      // 改良去重：只在关键词与本轮已搜过的完全等价时才复用；新关键词照常搜，不影响正确率
      let result: string;
      const callArgs = (() => { try { return JSON.parse(call.function.arguments || "{}"); } catch { return {}; } })();
      const key = call.function.name === "web_search" ? searchKey(String(callArgs.query ?? "")) : "";
      const reused = key ? searchPool.get(key) : undefined;
      if (reused) {
        result = `${reused}\n（本轮已搜索过相同关键词，直接复用结果）`;
        onEvent({ type: "notice", text: "复用已搜过的结果，跳过重复搜索" });
      } else {
        result = await executeTool(scope, call, signal);
        // 新搜的结果也进池，后续再搜同词同样复用
        if (key) searchPool.set(key, result);
      }
      throwIfAborted(signal);
      const ok = isToolOk(result);
      if (ok) roundHasSuccess = true;
      onEvent({ type: "tool-end", name: call.function.name, ok, result });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result,
      });
      toolCalls++;
    }

    // 三重熔断：连续全失败 / 到达收束轮次 / 累计工具数超限 → 强制总结并返回。
    // 第三道尤其关键：模型每轮都抓到"看似成功"的垃圾搜索页时，前两道都不会触发。
    failStreak = roundHasSuccess ? 0 : failStreak + 1;
    if (!nudged && (failStreak >= FAIL_STREAK_LIMIT || round >= NUDGE_ROUND || toolCalls >= TOOL_CALL_LIMIT)) {
      nudged = true;
      try {
        const answer = await forceSummary(messages, cfg, onEvent, signal);
        onEvent({ type: "done" });
        return answer;
      } catch (e) {
        if (isAbortError(e)) throw e;
        // 强制总结也失败：降级为"尽力回答"，至少不空手抛错
        onEvent({ type: "done" });
        return `已收集到一些信息，但生成最终回答时出错：${(e as Error).message}`;
      }
    }
  }

  // 兜底：理论上会在第 NUDGE_ROUND 轮收束，走到这里说明异常，仍强制总结
  onEvent({ type: "notice", text: "达到轮次上限，正在收束回答…" });
  try {
    const answer = await forceSummary(messages, cfg, onEvent, signal);
    onEvent({ type: "done" });
    return answer;
  } catch (e) {
    if (isAbortError(e)) throw e;
    onEvent({ type: "done" });
    return `达到轮次上限，且生成回答失败：${(e as Error).message}`;
  }
}

/** 执行单个工具调用；用户中断要原样抛出，其他错误才转成文本回传给模型 */
async function executeTool(scope: Scope, call: ToolCall, signal?: AbortSignal): Promise<string> {
  const tool: ToolDef | undefined = scope.getTool(call.function.name);
  if (!tool) return `错误：未知工具 ${call.function.name}`;
  try {
    const args = JSON.parse(call.function.arguments || "{}");
    return await tool.handler(args, { signal });
  } catch (e) {
    if (isAbortError(e)) throw e;
    return `工具执行出错：${(e as Error).message}`;
  }
}
