/**
 * 会话中会出现的事件类型（最小集合，后续可扩展）
 */
export const KnownEventTypes = {
  /** 用户输入的消息 */
  UserMessage: "user_message",
  /** 助手（LLM）输出的消息 */
  AssistantMessage: "assistant_message",
  /** 助手发起的工具调用 */
  ToolCall: "tool_call",
  /** 工具执行结果 */
  ToolResult: "tool_result",
} as const;

export type KnownEventType = (typeof KnownEventTypes)[keyof typeof KnownEventTypes];

/** 会话事件流中的一条事件 */
export interface SessionEvent {
  type: KnownEventType;
  /** 事件负载：消息文本 / 工具调用 / 工具结果 */
  payload: unknown;
  /** 事件发生时间戳 */
  time: number;
}
