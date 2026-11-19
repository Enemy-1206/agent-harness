# core — dsh 最小实现

core 是 harness 的核心，由 5 个各司其职的模块组成：

| 模块 | 职责 |
|------|------|
| `llm/` | 对 DeepSeek（OpenAI 兼容）Chat API 的最薄封装 |
| `session/` | 会话状态的唯一事实来源：事件流记录 + fork 分支 |
| `scope/` | 一次 Agent 运行的配置作用域：系统提示词 + 工具注册表 |
| `agent-loop/` | Agent 的心脏：调 LLM → 执行工具并回填 → 循环直到给出最终回答 |
| `agent/` | 门面（facade）：组装上述模块，对外只暴露 `agent.run(输入)` |

数据流：用户输入 → Agent.run() → Session 记录 → AgentLoop 组装 messages 调 LLM
→ 有工具调用则执行 Scope 中注册的工具并把结果写回 Session → 再次调 LLM → 最终回答写回 Session。

后续开发爬虫 agent 时，只需在 Scope 里注册新的爬虫类工具（如 fetch_url、extract_links），core 无需改动。
