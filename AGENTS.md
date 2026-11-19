# agent-harness 项目说明

一个基于 DeepSeek API 的最小智能体框架（TypeScript）。

## 目录约定
- src/core: 智能体核心循环（调用模型、执行工具）
- src/interaction: 用户交互（输入输出）
- src/session: 会话与上下文管理
- src/attachment: 附件处理
- src/utils: 工具函数

## 命令
- npm run dev: 直接运行入口
- npm run build: 编译（tsc）

## 规范
- 密钥只放 .env，禁止提交到 git
- 每完成一个功能 git commit 一次
