![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![License](https://img.shields.io/badge/License-ISC-blue)

# Web Agent CLI

> 一个极简的命令行 AI Agent：让模型自己决定何时联网搜索、何时抓取网页，再把结果整理成中文回答。

基于课程 `agent-harness` 骨架简化而来，核心是 **一个主循环 + 三个工具 + 一个 TUI**。TypeScript / Node.js 22，联网部分零额外依赖 —— 搜索与抓取全部用内置 `fetch` 实现。

## 它能做什么

| 工具 | 作用 | 实现 |
|---|---|---|
| `web_search` | 搜索关键词，返回标题、链接、摘要（带站点类型标签） | Bing + 360 双引擎融合，对比类查询自动走「实测/对比」变体 |
| `web_fetch` | 抓取指定 URL，返回正文 | 内置 `fetch` + 编码嗅探 + 失败重试 + 正文提取 |
| `image_search` | 搜索图片，返回可直接发送的原图直链 | 360 图片为主、Bing 图片兜底 |

其他能力：

- **程序级预搜索**：遇到梗/八卦/时效性问题时，程序先自动搜一次，结果作为工具消息回灌，避免模型以「这不是事实」为由拒答。
- **三重熔断**：连续失败 / 轮次到顶 / 工具调用超限，自动强制模型收束回答。
- **估算兜底**：当回答是「无官方比例/无法换算/约合」这类结论时，自动追加一段带假设与区间的「估算（仅供参考）」。
- **来源标注**：prompt 要求引用数字带 `[来源:链接]`，无来源的明确标「估算」，不伪装成查证事实。
- **搜索缓存**：同一会话内重复查询直接命中缓存；预搜索与模型搜索等价时自动复用，节省等待。
- **中断**：搜索或思考中按 `Ctrl+C` 真正取消当前请求，不退出程序；输入消息时按 `Ctrl+C` 仍是退出。
- **CLI**：交互式多轮对话（`messages` 跨轮复用），支持 `/mode` 切模型、`/tools` 展开工具时间线、`/clear` 清上下文。

## 架构

```mermaid
flowchart LR
    U[用户输入] --> C[main.ts<br/>CLI 入口 · TUI]
    C --> L[runAgentLoop<br/>主循环 + 预搜索 + 熔断]
    L --> M[DeepSeek<br/>Chat API]
    M -->|tool_calls| T[executeTool]
    T --> S[web_search]
    T --> F[web_fetch]
    T --> I[image_search]
    S -->|结果| L
    F -->|结果| L
    I -->|结果| L
    M -->|最终回答| E[估算兜底<br/>必要时追加估算段]
    E --> C
```

一次典型流程：用户提问 → 程序视情况预搜索 → 主循环把 `messages` 交给模型 → 模型返回 `tool_calls` → 按名字分发到工具 → 结果以 `role: tool` 逐条回写 → 再次请求模型 → 得到最终回答 → 必要时追加估算段。

### 模块结构

```mermaid
flowchart TB
    CLI["main.ts<br/>CLI 入口 · TUI · 斜杠命令"]
    LOOP["agent-loop<br/>主循环 · 预搜索 · 熔断 · 估算"]
    LLM["llm<br/>chatCompletion · XML 工具调用兼容"]
    SCOPE["scope<br/>系统提示词 + 工具注册表"]
    TOOLS["tools<br/>web_search / web_fetch / image_search"]
    ABORT["abort<br/>中断信号 · 超时 · 可中断等待"]
    SUPPORT["plugin / preset / session<br/>插件管理 · 预设 · 事件流对照"]

    CLI --> LOOP
    LOOP --> LLM
    LOOP --> SCOPE
    LOOP --> ABORT
    LLM --> TOOLS
    SCOPE --> TOOLS
    SUPPORT -.-> SCOPE
```

## 快速开始

需要 Node.js 22 及以上。

```bash
npm install
cp .env.example .env
# 编辑 .env 填入 LLM_API_KEY
npm run build    # tsc 编译到 dist/
npm run start    # 运行编译产物（推荐）
npm run dev      # tsx 直接跑源码
```

`.env` 配置项：

| 变量 | 说明 | 示例 |
|---|---|---|
| `LLM_API_KEY` | 模型服务密钥（必填） | `sk-...` |
| `LLM_BASE_URL` | OpenAI 兼容接口地址 | `https://api.deepseek.com` |
| `LLM_MODEL` | 模型名 | `deepseek-chat`（默认）或 `deepseek-reasoner` |

> `.env` 已被 `.gitignore` 忽略，请勿把密钥提交到仓库。

## 交互命令

| 命令 | 作用 |
|---|---|
| `/help` | 帮助 |
| `/mode` 或 `model` | 列出模型（带序号） |
| `model 1` / `model 2` | 按序号切换模型 |
| `/model <id>` | 按模型名切换 |
| `/tools` | 展开/收起本轮工具时间线 |
| `/presets` / `/use <id>` | 列出/切换预设 |
| `/clear` | 清空当前对话上下文 |
| `/exit` | 退出程序 |
| `Ctrl+C` | 搜索/思考中中断当前请求；输入时退出 |

模型菜单（`deepseek-chat` 与 `deepseek-reasoner` 均为官方 API 别名，实际路由到 `deepseek-flash`）：

```text
1. deepseek-chat      快
2. deepseek-reasoner  深思
```

## 使用示例

联网问答：

```text
你 > 二阶功法是什么梗

助手 > 「二阶功法」是网络小说/游戏圈的调侃用语……
▎ 具体所指
1. **含义**：……
**简单说：一句话结论**
▸ 工具时间线 · 本轮 2 次调用 · 输入 /tools 展开
```

找图：

```text
你 > 发我一张悲伤蛙表情包
```

模型会调用 `image_search`，返回可直接发送的图片直链。

## 目录结构

```
src/
├── main.ts                    # CLI 入口、环境变量、TUI、斜杠命令
└── core/
    ├── abort.ts               # 中断信号 · 超时 · 可中断等待
    ├── agent-loop/index.ts    # 主循环 · 预搜索 · 熔断 · 估算兜底
    ├── llm/index.ts           # OpenAI 兼容 Chat API + XML 工具调用兼容
    ├── scope/index.ts         # ToolDef 定义与工具注册表
    ├── tui/index.ts           # ANSI 界面 · markdown 渲染 · 工具卡
    └── tools/
        ├── index.ts           # 工具清单
        ├── webSearch.ts       # 搜索（Bing + 360 · 站点标签 · 缓存）
        ├── webFetch.ts        # 网页抓取
        └── imageSearch.ts     # 图片搜索
```

## 设计取舍

课堂骨架原本用 **Session 事件流** 记录对话（`UserMessage` / `AssistantMessage` / `ToolCall` / `ToolResult`），再在每轮开始时把事件 `switch` 拼回 `ChatMessage[]`。这个版本直接维护 `messages` 数组，去掉了事件类型与 Payload 定义。`Session`、`Agent` 门面仍保留在仓库中作为对照，但不再进入调用链。

工具实现刻意保持零依赖：若后续接入正式搜索 API，只需替换 `webSearch.ts` 的内部实现，`ToolDef` 与主循环都无需改动。

## 技术栈

TypeScript · Node.js 22 · tsx · DeepSeek（OpenAI 兼容接口） · dotenv

## 说明

项目骨架来自课程 `agent-harness` 课堂练习，本仓库在其基础上做了核心简化与联网工具扩展。
