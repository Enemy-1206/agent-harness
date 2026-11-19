![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![License](https://img.shields.io/badge/License-ISC-blue)

# Web Agent CLI

> 一个极简的命令行 AI Agent：让模型自己决定何时联网搜索、何时抓取网页，再把结果整理成中文回答。

基于课程 `agent-harness` 骨架简化而来，核心只保留 **一个主循环 + 两个工具 + 一个 CLI**。TypeScript / Node.js 22，联网部分零额外依赖 —— 搜索与抓取全部用内置 `fetch` 实现。

## 它能做什么

| 工具 | 作用 | 实现 |
|---|---|---|
| `web_search` | 搜索关键词，返回前几条结果的标题与链接 | 直接解析 Bing 结果页 HTML，无需 API key |
| `web_fetch` | 抓取指定 URL，返回去标签后的正文 | 内置 `fetch` + 正文截断到 4000 字，避免撑爆上下文 |

- **Agent Loop**：模型自动判断要不要调工具、调几次；最多 10 轮，防止死循环。工具异常会转成文本回传给模型，不会中断对话。
- **CLI**：支持交互式多轮对话（`messages` 跨轮复用），也支持单次提问。

## 架构

```mermaid
flowchart LR
    U[用户输入] --> C[main.ts<br/>CLI 入口]
    C --> L[runAgentLoop<br/>维护 messages]
    L --> M[DeepSeek<br/>Chat API]
    M -->|tool_calls| T[executeTool]
    T --> S[web_search]
    T --> F[web_fetch]
    S -->|结果| L
    F -->|结果| L
    M -->|最终回答| C
```

一次典型流程：用户提问 → 主循环把 `messages` 交给模型 → 模型返回 `tool_calls` → 按名字分发到工具 → 结果以 `role: tool` 逐条回写 → 再次请求模型 → 得到最终回答。

## 快速开始

需要 Node.js 22 及以上。

```bash
npm install
cp .env.example .env
# 编辑 .env 填入 LLM_API_KEY
npm run dev
```

`.env` 配置项：

| 变量 | 说明 | 示例 |
|---|---|---|
| `LLM_API_KEY` | 模型服务密钥（必填） | `sk-...` |
| `LLM_BASE_URL` | OpenAI 兼容接口地址 | `https://api.deepseek.com` |
| `LLM_MODEL` | 模型名 | `deepseek-chat` |

> `.env` 已被 `.gitignore` 忽略，请勿把密钥提交到仓库。

## 使用示例

单次提问：

```bash
npm run dev -- "请用 web_fetch 抓取 https://example.com 并告诉我页面内容"
```

```
助手 > 已抓取成功。页面 https://example.com 的正文内容为：

**Example Domain**

> This domain is for use in documentation examples without needing permission.

要点说明：
- 标题是「Example Domain」，这是 IANA 保留的示例域名，专门用于文档或教程中的演示。
- 页面明确说明该域名并非可依赖的服务，不建议用于测试和监控用途。
```

交互模式：

```bash
npm run dev
Web Agent CLI 已就绪。输入问题开始对话，输入 exit 退出。

你 > 帮我查一下 Node.js 22 的 fetch 用法
助手 > ...
```

## 目录结构

```
src/
├── main.ts                    # CLI 入口、环境变量、系统提示词
└── core/
    ├── agent-loop/index.ts    # 简化后的主循环
    ├── llm/index.ts           # OpenAI 兼容 Chat API 的最薄封装
    ├── scope/index.ts         # ToolDef 定义与工具注册表
    └── tools/
        ├── index.ts           # 工具清单
        ├── webSearch.ts       # 搜索工具
        └── webFetch.ts        # 网页抓取工具
```

## 设计取舍

课堂骨架原本用 **Session 事件流** 记录对话（`UserMessage` / `AssistantMessage` / `ToolCall` / `ToolResult`），再在每轮开始时把事件 `switch` 拼回 `ChatMessage[]`。这个版本直接维护 `messages` 数组，去掉了事件类型与 Payload 定义，主循环从 102 行缩到约 50 行。`Session`、`Agent` 门面仍保留在仓库中作为对照，但不再进入调用链。

工具实现刻意保持零依赖：若后续接入正式搜索 API，只需替换 `webSearch.ts` 的内部实现，`ToolDef` 与主循环都无需改动。

## 技术栈

TypeScript · Node.js 22 · tsx · DeepSeek（OpenAI 兼容接口） · dotenv

## 说明

项目骨架来自课程 `agent-harness` 课堂练习，本仓库在其基础上做了核心简化与联网工具扩展。
