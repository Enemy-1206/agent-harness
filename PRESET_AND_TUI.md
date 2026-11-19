# 实验四：Web Agent + 插件预设 + TUI

## 怎么运行（看界面）

SSH 连上服务器后：

```bash
cd /root/agent-harness
npm run start              # 交互模式：漂亮 TUI，可连续提问
npm run start -- --list    # 列出所有预设
npm run start -- --preset chat-only '你的问题'   # 单次提问
```

交互模式里的命令：
- `/help` 帮助  ·  `/presets` 列出预设  ·  `/use <id>` 切换预设
- `/clear` 清空上下文  ·  `/exit` 退出

## 三大能力对照

| 实验要求 | 实现 | 文件 |
|---|---|---|
| ① Web Search Tool | web_search / web_fetch 两个工具，LLM 自主调用 | src/core/tools/ |
| ② dsh 风格 preset 插件管理 | 万物皆插件：apply(ctx) 注册、可逆卸载；preset=人设+工具白名单+配置 | src/core/plugin/ src/core/preset/ |
| ③ TUI 交互界面 | 零依赖 ANSI：渐变 logo、spinner、工具时间线、markdown 渲染、斜杠命令 | src/core/tui/ src/main.ts |
