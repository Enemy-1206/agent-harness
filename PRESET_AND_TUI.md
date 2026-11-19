# 实验四实现说明：websearch tool + preset 插件管理 + TUI

## 一、实验四三项要求的完成情况

| 要求 | 实现 | 验证 |
|---|---|---|
| ① 构建 websearch tool 并接入 | `src/core/tools/webSearch.ts` 抓 Bing 结果页、解析前 5 条标题+链接；零 API key、零额外依赖 | 实测返回真实结果；完整链路能联网回答 |
| ② 理解 dsh 的 preset 插件管理原理并落地 | `src/core/plugin`（插件注册）+ `src/core/preset`（预设管理）+ `presets.json`（配置驱动） | 三个 preset 可切换，工具白名单实测生效 |
| ③ 构建 TUI，实现启动 websearch 工具的回复 | `src/core/tui` 零依赖 ANSI 终端界面，含工具调用时间线 | 实测一次提问调用 3 次工具、多轮循环、输出带来源回答 |

## 二、dsh 的 preset 插件管理原理（对照）

DeepSeek Harness（dsh）的核心是"万物皆插件"（everything is a plugin）：

- 底层是插件框架 **Cordis**，每个插件导出 `apply(ctx)`，向共享上下文 `ctx` 注册能力；注册是**可逆副作用**，卸载时自动清理。
- 一个 **preset（预设）** 把几类配置绑在一起：**人设提示词 + 工具白名单 + 运行时配置**；创建会话时选择 preset，就决定了这轮 Agent 的人设和可用工具。
- **profile** 决定激活哪些插件 bundle，按序 apply。

本项目的对照落地：

| dsh 概念 | 本项目实现 |
|---|---|
| `apply(ctx)` 插件注册 | `Plugin = (ctx) => cleanup`，`loadPlugins()` 按序执行并收集 cleanup |
| `ctx.tools.register()` | `ToolRegistry.register()` 返回注销函数（可逆副作用） |
| profile 激活插件 | `builtinToolPlugins` 插件清单，`main.ts` 里 `loadPlugins()` |
| preset = 人设 + 工具白名单 + 配置 | `PresetConfig` + `presets.json` |
| preset 的工具 scope 白名单 | `PresetManager.selectTools()` 按白名单过滤已注册工具 |
| 换 preset = 换 Scope | `new Scope(preset.systemPrompt, tools, model)`，主循环无需改动 |

数据流：

```
presets.json ──> PresetManager ──┐
                                ├─> Scope(人设 + 工具白名单 + 模型) ──> runAgentLoop ──> TUI
builtinToolPlugins ─> loadPlugins ┘         ↑
        (apply(ctx) 注册工具)          onEvent 事件
```

## 三、三个预设

1. **web-agent（默认，联网助手）**：工具白名单 `web_search, web_fetch`，能搜索并抓网页正文。
2. **search-only（仅搜索）**：只开放 `web_search`，不能抓网页——实测整个流程只调用 web_search。
3. **chat-only（纯聊天）**：不加载任何工具，纯对话（对照 dsh 的极简模式）。

## 四、使用方式

```bash
# 列出所有预设
npm run dev -- --list

# 用默认预设单次提问（会触发 websearch 工具）
npm run dev -- "用 web_search 查一下 TypeScript 最新版本"

# 指定预设
npm run dev -- --preset search-only "Node.js 最新版本是多少"

# 交互模式（TUI）
npm run dev
# 输入 exit 退出

# 编译
npm run build
```

配置：在 `.env` 里填 `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL`（OpenAI 兼容接口）。

## 五、工程收尾

- 修复了原 `tsconfig.json` 的 TS5011 编译错误（显式设置 `rootDir: "src"`）。
- 把已不在调用链、且签名过时的 `src/core/agent`、`src/core/session` 从编译中排除（文件保留作对照）。
- `npm run build` 通过，`npm run dev` 三种预设均实测正常。
