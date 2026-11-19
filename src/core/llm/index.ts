/**
 * llm：对 DeepSeek（OpenAI 兼容）Chat API 的最薄封装。
 * harness 的其他部分不直接碰 HTTP，只依赖这里给出的类型和函数。
 */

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

/**
 * 发起一次对话补全请求。
 * tools 传 OpenAI function-calling 格式的工具描述数组，不需要工具时传 []。
 */
export async function chatCompletion(
  messages: ChatMessage[],
  tools: unknown[],
  cfg: LlmConfig,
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
  });

  if (!res.ok) {
    throw new Error(`LLM 请求失败: HTTP ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  return data.choices[0].message as AssistantMessage;
}
