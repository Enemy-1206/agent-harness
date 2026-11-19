import { runAgentLoop } from "../agent-loop";
import { KnownEventTypes } from "../session/known-event-types";
import type { LlmConfig } from "../llm";
import type { Session } from "../session";
import type { Scope } from "../scope";

/**
 * Agent：把 scope / session / agent-loop / llm 组装起来的门面（facade）。
 * 使用者只需要：new Agent(session, scope, cfg) 然后 await agent.run("...")
 */
export class Agent {
  constructor(
    private session: Session,
    private scope: Scope,
    private cfg: LlmConfig,
  ) {}

  /** 处理一轮用户输入，返回助手的最终回答 */
  async run(userInput: string): Promise<string> {
    this.session.append(KnownEventTypes.UserMessage, userInput);
    return runAgentLoop(this.session, this.scope, this.cfg);
  }

  /**
   * fork 出一个新的 Agent：复制当前会话事件流，
   * 在分支上继续实验，不影响原会话。
   */
  forkAgent(): Agent {
    return new Agent(this.session.fork(), this.scope, this.cfg);
  }
}
