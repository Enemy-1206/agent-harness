/**
 * tui：零依赖的终端用户界面（对照 dsh 的 Web TUI 理念）。
 * 用 ANSI 转义序列渲染，不引入 Ink/React 等第三方库，SSH 里也能直接跑。
 * 核心是把 agent-loop 抛出的事件渲染成一条清晰的"工具调用时间线"。
 */

import type { LoopEvent } from "../agent-loop/index.js";
import type { PresetConfig } from "../preset/index.js";

// ANSI 颜色与样式
const E = "\x1b[";
const s = {
  reset: `${E}0m`,
  bold: `${E}1m`,
  dim: `${E}2m`,
  cyan: `${E}36m`,
  green: `${E}32m`,
  yellow: `${E}33m`,
  red: `${E}31m`,
  gray: `${E}90m`,
  white: `${E}97m`,
};

function now(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** 把正文里最简单的 markdown 轻量渲染成终端可读文本 */
function renderAnswer(text: string): void {
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (/^#{1,4}\s/.test(line)) {
      console.log(`  ${s.bold}${s.cyan}${line.replace(/^#+\s*/, "")}${s.reset}`);
    } else if (/^\s*[-*]\s/.test(line) || /^\s*\d+\.\s/.test(line)) {
      console.log(`  ${s.green}•${s.reset} ${line.replace(/^\s*(?:[-*]|\d+\.)\s*/, "")}`);
    } else if (/^\s*>/.test(line)) {
      console.log(`  ${s.dim}${line.replace(/^\s*>\s*/, "  ")}${s.reset}`);
    } else {
      console.log(`  ${line}`);
    }
  }
}

export class TuiView {
  private toolCount = 0;
  private startedAt = Date.now();
  private llmStartAt = 0;

  constructor(private preset: PresetConfig, private model: string) {}

  /** 会话开始时的头部信息 */
  header(): void {
    const bar = "═".repeat(46);
    console.log(`\n${s.cyan}${bar}${s.reset}`);
    console.log(`${s.bold}${s.white}  Web Agent · TUI${s.reset}  ${s.gray}v2 万物皆插件${s.reset}`);
    console.log(
      `${s.dim}  预设 ${s.reset}${s.yellow}${this.preset.name}${s.reset}` +
        `${s.dim}  ·  模型 ${s.reset}${this.model}` +
        `${s.dim}  ·  工具 ${s.reset}${this.preset.tools.length ? this.preset.tools.join(", ") : "无"}`,
    );
    console.log(`${s.cyan}${bar}${s.reset}\n`);
  }

  /** 用户输入回显 */
  userPrompt(q: string): void {
    console.log(`\n${s.bold}${s.green}你 >${s.reset} ${q}\n`);
  }

  /** 处理来自 agent-loop 的实时事件，渲染工具调用时间线 */
  onEvent(e: LoopEvent): void {
    switch (e.type) {
      case "round":
        console.log(`${s.gray}  ── 第 ${e.n} 轮 ──${s.reset}`);
        break;
      case "llm-start":
        this.llmStartAt = Date.now();
        console.log(`${s.dim}  ◌ ${now()}  调用模型…${s.reset}`);
        break;
      case "llm-end": {
        const sec = ((Date.now() - this.llmStartAt) / 1000).toFixed(1);
        if (e.toolCalls > 0) {
          console.log(`${s.dim}  ✓ 模型响应（${sec}s），请求调用 ${e.toolCalls} 个工具${s.reset}`);
        } else {
          console.log(`${s.dim}  ✓ 模型响应（${sec}s），直接回答${s.reset}`);
        }
        break;
      }
      case "tool-start": {
        this.toolCount++;
        console.log(`${s.yellow}  ├─ [${this.toolCount}] ${e.name}${s.reset}`);
        let args = e.args;
        try {
          args = JSON.stringify(JSON.parse(e.args));
        } catch {
          /* 保持原始字符串 */
        }
        console.log(`${s.dim}  │    参数: ${args.slice(0, 160)}${s.reset}`);
        break;
      }
      case "tool-end": {
        const icon = e.ok ? `${s.green}✓ 成功${s.reset}` : `${s.red}✗ 失败${s.reset}`;
        const preview = e.result.replace(/\s+/g, " ").slice(0, 140);
        console.log(`${icon}  结果: ${s.dim}${preview}${s.reset}`);
        break;
      }
      case "done":
        break;
    }
  }

  /** 渲染最终回答 */
  answer(text: string): void {
    console.log(`\n${s.bold}${s.cyan}助手 >${s.reset}`);
    renderAnswer(text || "(空回答)");
  }

  /** 一轮结束后的状态栏 */
  statusBar(): void {
    const sec = ((Date.now() - this.startedAt) / 1000).toFixed(1);
    console.log(`\n${s.gray}${"─".repeat(46)}`);
    console.log(`  预设 ${this.preset.name} · 工具调用 ${this.toolCount} 次 · 用时 ${sec}s${s.reset}\n`);
  }

  error(msg: string): void {
    console.log(`\n${s.red}✗ 出错了：${msg}${s.reset}\n`);
  }
}
