import { chatCompletion } from "../llm/index.js";
import type { ChatMessage, LlmConfig, ToolCall } from "../llm/index.js";
import type { Scope, ToolDef } from "../scope/index.js";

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
): Promise<string> {
  onEvent({ type: "notice", text: "正在基于已收集的信息生成回答…" });
  messages.push({
    role: "user",
    content:
      "请立即基于以上所有信息给出最终回答，不要再调用任何工具。" +
      "如果信息不足，请如实说明目前能确认的内容和不确定之处，不要编造。",
  });
  const final = await chatCompletion(messages, [], cfg);
  // 模型万一仍返回 tool_calls，忽略，只取正文
  const answer = (final.content ?? "").trim() || "（模型未能生成回答）";
  messages.push({ role: "assistant", content: answer });
  return answer;
}

/**
 * 简化版主循环：直接维护 OpenAI 兼容的 messages 数组，
 * 不再经过 Session 事件流。messages 由调用方持有，可跨轮复用。
 */
export async function runAgentLoop(
  messages: ChatMessage[],
  scope: Scope,
  cfg: LlmConfig,
  onEvent: LoopEventHandler = () => {},
): Promise<string> {
  let failStreak = 0;
  let nudged = false;
  let toolCalls = 0;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const round = i + 1;
    onEvent({ type: "round", n: round });
    onEvent({ type: "llm-start" });
    const assistant = await chatCompletion(messages, scope.toOpenAITools(), cfg);

    // 情况一：模型直接回答，循环结束
    if (!assistant.tool_calls?.length) {
      const answer = assistant.content ?? "";
      messages.push({ role: "assistant", content: answer });
      onEvent({ type: "llm-end", toolCalls: 0 });
      onEvent({ type: "done" });
      return answer;
    }

    // 情况二：模型要求调用工具，把结果按 tool_call_id 逐条回写
    onEvent({ type: "llm-end", toolCalls: assistant.tool_calls.length });
    messages.push({
      role: "assistant",
      content: assistant.content ?? "",
      tool_calls: assistant.tool_calls,
    });

    let roundHasSuccess = false;
    for (const call of assistant.tool_calls) {
      onEvent({ type: "tool-start", name: call.function.name, args: call.function.arguments || "{}" });
      const result = await executeTool(scope, call);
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
        const answer = await forceSummary(messages, cfg, onEvent);
        onEvent({ type: "done" });
        return answer;
      } catch (e) {
        // 强制总结也失败：降级为"尽力回答"，至少不空手抛错
        onEvent({ type: "done" });
        return `已收集到一些信息，但生成最终回答时出错：${(e as Error).message}`;
      }
    }
  }

  // 兜底：理论上会在第 NUDGE_ROUND 轮收束，走到这里说明异常，仍强制总结
  onEvent({ type: "notice", text: "达到轮次上限，正在收束回答…" });
  try {
    const answer = await forceSummary(messages, cfg, onEvent);
    onEvent({ type: "done" });
    return answer;
  } catch (e) {
    onEvent({ type: "done" });
    return `达到轮次上限，且生成回答失败：${(e as Error).message}`;
  }
}

/** 执行单个工具调用，任何错误都转成文本回传给模型 */
async function executeTool(scope: Scope, call: ToolCall): Promise<string> {
  const tool: ToolDef | undefined = scope.getTool(call.function.name);
  if (!tool) return `错误：未知工具 ${call.function.name}`;
  try {
    const args = JSON.parse(call.function.arguments || "{}");
    return await tool.handler(args);
  } catch (e) {
    return `工具执行出错：${(e as Error).message}`;
  }
}
