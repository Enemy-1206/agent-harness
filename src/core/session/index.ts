import type { SessionEvent, KnownEventType } from "./known-event-types";
import type { ToolCall } from "../llm";

/** 助手消息的事件负载 */
export interface AssistantPayload {
  content: string;
  toolCalls?: ToolCall[];
}

/** 工具结果的事件负载 */
export interface ToolResultPayload {
  callId: string;
  name: string;
  content: string;
}

/**
 * Session：会话状态的唯一事实来源（source of truth）。
 * 以"事件流"的形式保存一轮对话中发生的所有事情，
 * 并支持 fork：复制出一条独立分支，两个会话互不影响。
 */
export class Session {
  constructor(private events: SessionEvent[] = []) {}

  /** 追加一条事件，返回它（方便调用方拿到 callId 等） */
  append(type: KnownEventType, payload: unknown): SessionEvent {
    const event: SessionEvent = { type, payload, time: Date.now() };
    this.events.push(event);
    return event;
  }

  /** 只读访问全部事件 */
  getAll(): readonly SessionEvent[] {
    return this.events;
  }

  /**
   * fork：复制当前事件流，得到一条全新的、互不影响的会话。
   * （参考示例 core/session 里的 fork.ts 就是这个职责）
   */
  fork(): Session {
    return new Session([...this.events]);
  }
}
