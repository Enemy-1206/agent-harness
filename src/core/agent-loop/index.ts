import { chatCompletion } from "../llm/index.js";
import type { ChatMessage, LlmConfig, ToolCall } from "../llm/index.js";
import type { Scope, ToolDef } from "../scope/index.js";

/** 防止模型无限调用工具 */
const MAX_ITERATIONS = 10;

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
  | { type: "done" };

export type LoopEventHandler = (event: LoopEvent) => void;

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
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    onEvent({ type: "round", n: i + 1 });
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

    for (const call of assistant.tool_calls) {
      onEvent({ type: "tool-start", name: call.function.name, args: call.function.arguments || "{}" });
      const result = await executeTool(scope, call);
      const ok = !/^(错误|工具执行出错)/.test(result);
      onEvent({ type: "tool-end", name: call.function.name, ok, result });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result,
      });
    }
  }
  onEvent({ type: "done" });
  throw new Error(`超过最大迭代次数 ${MAX_ITERATIONS}，仍未得到最终回答`);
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
