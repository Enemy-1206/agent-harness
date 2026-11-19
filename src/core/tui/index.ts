/**
 * tui：零依赖的终端用户界面（对照 dsh 的 Web TUI 理念）。
 * 用 ANSI 转义序列渲染，不引入 Ink/React 等第三方库，SSH 里也能直接跑。
 * 核心是把 agent-loop 抛出的事件渲染成一条清晰的"工具调用时间线"，
 * 并用 spinner 让等待模型的时间不再是"死寂"。
 */

import type { LoopEvent } from "../agent-loop/index.js";
import type { PresetConfig } from "../preset/index.js";

// ---------- ANSI 基础 ----------
const E = "\x1b[";
const c = {
  reset: `${E}0m`,
  bold: `${E}1m`,
  dim: `${E}2m`,
  italic: `${E}3m`,
  cyan: `${E}36m`,
  green: `${E}32m`,
  yellow: `${E}33m`,
  red: `${E}31m`,
  blue: `${E}34m`,
  magenta: `${E}35m`,
  gray: `${E}90m`,
  white: `${E}97m`,
  brightCyan: `${E}96m`,
  brightGreen: `${E}92m`,
  brightYellow: `${E}93m`,
  brightRed: `${E}91m`,
  brightWhite: `${E}97m`,
  brightMagenta: `${E}95m`,
};
/** 256 色前景，用于 logo 渐变 */
const fg = (n: number) => `${E}38;5;${n}m`;

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const isTty = Boolean(process.stdout.isTTY);

function now(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}
function elapsed(since: number): string {
  return ((Date.now() - since) / 1000).toFixed(1);
}

/** 让非 TTY（重定向到文件/管道）时也能显示，只是不做动画 */
class Spinner {
  private timer?: ReturnType<typeof setInterval>;
  private startAt = 0;
  private frame = 0;
  private label = "";

  start(label: string): void {
    this.stop();
    this.label = label;
    this.startAt = Date.now();
    if (!isTty) {
      process.stdout.write(`  ${c.cyan}◌${c.reset} ${label}…\n`);
      return;
    }
    this.timer = setInterval(() => this.tick(), 80);
    this.tick();
  }

  private tick(): void {
    const f = SPINNER[this.frame++ % SPINNER.length];
    process.stdout.write(
      `\r  ${c.cyan}${f}${c.reset} ${this.label}… ${c.gray}${elapsed(this.startAt)}s${c.reset}   `,
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (isTty) process.stdout.write(`\r${E}2K`);
  }
}

// ---------- 轻量 markdown 渲染 ----------
/** 行内格式：`代码` 与 **粗体** */
function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, `${c.yellow}$1${c.reset}`)
    .replace(/\*\*([^*]+)\*\*/g, `${c.bold}${c.brightWhite}$1${c.reset}`);
}

/** 东亚语境下终端按 2 列显示的常见符号（wcwidth 经验值） */
const EXTRA_WIDE = new Set<number>([
  0x2103, // ℃ 摄氏度
  0x2109, // ℉ 华氏度
  0x212b, // Å 埃
]);

/** 显示宽度：CJK / 全角 / emoji / 常见单位符号按 2 列算，保证表格对齐 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      EXTRA_WIDE.has(code) ||
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f9ff);
    w += wide ? 2 : 1;
  }
  return w;
}
function padDisplay(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - displayWidth(s)));
}
/** 判断是否为 markdown 表格分隔行，如 |---|:---:| */
function isTableSep(line: string): boolean {
  return /^\s*\|?[\s|:-]+\|?\s*$/.test(line) && line.includes("-");
}
function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((x) => x.trim().replace(/\*\*/g, "").replace(/`/g, ""));
}
/** 把 markdown 表格渲染成对齐的 ANSI 表格 */
function renderTable(lines: string[]): void {
  const rows = lines.filter((l) => !isTableSep(l)).map(splitRow);
  if (!rows.length) return;
  const cols = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, i) => Math.max(...rows.map((r) => displayWidth(r[i] ?? ""))));
  const border = (l: string, m: string, r: string) =>
    `  ${c.gray}${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${r}${c.reset}`;
  console.log(border("┌", "┬", "┐"));
  rows.forEach((row, idx) => {
    const cells = widths
      .map((w, i) => {
        const txt = padDisplay(row[i] ?? "", w);
        const styled = idx === 0 ? `${c.bold}${c.brightCyan}${txt}${c.reset}` : `${c.white}${txt}${c.reset}`;
        return ` ${styled} `;
      })
      .join(`${c.gray}│${c.reset}`);
    console.log(`  ${c.gray}│${c.reset}${cells}${c.gray}│${c.reset}`);
    if (idx === 0) console.log(border("├", "┼", "┤"));
  });
  console.log(border("└", "┴", "┘"));
}

function renderAnswer(text: string): void {
  let inCode = false;
  const lines = (text || "(空回答)").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trimEnd();
    if (/^\s*```/.test(line)) {
      inCode = !inCode;
      console.log(`  ${c.gray}${inCode ? "┌─ 代码 ─" : "└─"}${"─".repeat(30)}${c.reset}`);
      i++;
      continue;
    }
    if (inCode) {
      console.log(`  ${c.white}│ ${line}${c.reset}`);
      i++;
      continue;
    }
    // 表格块：当前行以 | 开头且下一行是分隔行 → 收集连续表格行一起渲染
    if (/^\s*\|/.test(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const tableLines: string[] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        tableLines.push(lines[i]);
        i++;
      }
      renderTable(tableLines);
      continue;
    }
    if (/^#{1,4}\s/.test(line)) {
      console.log(`\n  ${c.bold}${c.brightCyan}▎${inline(line.replace(/^#+\s*/, ""))}${c.reset}`);
    } else if (/^\s*[-*+]\s/.test(line)) {
      console.log(`  ${c.brightGreen}●${c.reset} ${inline(line.replace(/^\s*[-*+]\s*/, ""))}`);
    } else if (/^\s*\d+\.\s/.test(line)) {
      console.log(`  ${c.brightYellow}${line.match(/^\s*(\d+)\./)?.[1] ?? ""}.${c.reset} ${inline(line.replace(/^\s*\d+\.\s*/, ""))}`);
    } else if (/^\s*>/.test(line)) {
      console.log(`  ${c.dim}${c.italic}${line.replace(/^\s*>\s*/, "  ")}${c.reset}`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      console.log(`  ${c.gray}${"─".repeat(40)}${c.reset}`);
    } else if (!line.trim()) {
      console.log("");
    } else {
      console.log(`  ${inline(line)}`);
    }
    i++;
  }
}

// ---------- 视图 ----------
export class TuiView {
  private toolCount = 0;
  private startedAt = Date.now();
  private llmStartAt = 0;
  private toolStartAt = 0;
  private spinner = new Spinner();

  constructor(private preset: PresetConfig, private model: string) {}

  /** 设置当前模型（交互中切换预设时更新） */
  setModel(model: string): void {
    this.model = model;
  }
  /** 设置当前预设 */
  setPreset(preset: PresetConfig): void {
    this.preset = preset;
  }

  /** 漂亮开关场：ASCII logo + 会话信息卡 */
  header(): void {
    const g = [51, 45, 39, 33, 27, 21]; // 青→蓝 渐变色号
    const top = " ▄▀▀ █▀▀ █▀▀ █▀▀ ▄▀▀ █▀▀ █▀▀ █ █ █▀▀ █▀█";
    const bot = " ▀▄▄ █▄▄ █▄▄ █▀▀ █▀▀ █▄▄ █▄▄ █ █ █▄▄ █▀▄";
    console.log("");
    for (const row of [top, bot]) {
      let out = "   ";
      for (let i = 0; i < row.length; i++) {
        out += row[i] === " " ? " " : `${fg(g[Math.min(g.length - 1, Math.floor((i / row.length) * g.length))])}${row[i]}`;
      }
      console.log(`${out}${c.reset}`);
    }
    console.log(`   ${c.brightCyan}H A R N E S S${c.reset}  ${c.gray}· 万物皆插件 · v2.0${c.reset}`);
    console.log(`   ${c.gray}${"─".repeat(50)}${c.reset}`);
    console.log(`   ${c.brightYellow}◆${c.reset} ${c.dim}预设${c.reset}  ${c.bold}${this.preset.name}${c.reset} ${c.gray}(${this.preset.id})${c.reset}`);
    console.log(`   ${c.brightYellow}◆${c.reset} ${c.dim}模型${c.reset}  ${c.white}${this.model}${c.reset}`);
    const tools = this.preset.tools.length ? this.preset.tools.join(" · ") : "无（纯对话）";
    console.log(`   ${c.brightYellow}◆${c.reset} ${c.dim}工具${c.reset}  ${c.green}${tools}${c.reset}`);
    console.log(`   ${c.gray}${"─".repeat(50)}${c.reset}`);
    console.log(`   ${c.dim}输入问题开始 · ${c.cyan}/help${c.reset}${c.dim} 查看命令 · ${c.cyan}/exit${c.reset}${c.dim} 退出${c.reset}\n`);
  }

  /** 用户输入回显 */
  userPrompt(q: string): void {
    console.log(`\n${c.bold}${c.brightGreen}❯ 你${c.reset} ${c.gray}${now()}${c.reset}`);
    console.log(`  ${q}\n`);
  }

  /** 处理来自 agent-loop 的实时事件 */
  onEvent(e: LoopEvent): void {
    switch (e.type) {
      case "round":
        console.log(`  ${c.gray}${"╌".repeat(24)} 第 ${e.n} 轮 ${"╌".repeat(24)}${c.reset}`);
        break;
      case "llm-start":
        this.llmStartAt = Date.now();
        this.spinner.start("模型思考中");
        break;
      case "llm-end": {
        this.spinner.stop();
        const sec = elapsed(this.llmStartAt);
        if (e.toolCalls > 0) {
          console.log(`  ${c.brightCyan}◇${c.reset} ${c.dim}响应 ${sec}s · 请求调用 ${e.toolCalls} 个工具${c.reset}`);
        } else {
          console.log(`  ${c.brightCyan}◇${c.reset} ${c.dim}响应 ${sec}s · 直接回答${c.reset}`);
        }
        break;
      }
      case "tool-start": {
        this.toolCount++;
        this.toolStartAt = Date.now();
        let args = e.args;
        try {
          args = JSON.stringify(JSON.parse(e.args));
        } catch {
          /* 保持原始字符串 */
        }
        console.log(`\n  ${c.brightMagenta}┌─ 工具 ${this.toolCount} ${c.reset}${c.bold}${e.name}${c.reset}`);
        console.log(`  ${c.magenta}│${c.reset} ${c.dim}参数 ${c.reset}${args.slice(0, 160)}`);
        break;
      }
      case "tool-end": {
        const sec = elapsed(this.toolStartAt);
        if (e.ok) {
          console.log(`  ${c.magenta}│${c.reset} ${c.brightGreen}✓ 成功${c.reset} ${c.gray}${sec}s${c.reset}`);
        } else {
          console.log(`  ${c.magenta}│${c.reset} ${c.brightRed}✗ 失败${c.reset} ${c.gray}${sec}s${c.reset}`);
        }
        const preview = e.result.replace(/\s+/g, " ").slice(0, 120);
        console.log(`  ${c.magenta}└${c.reset} ${c.gray}${preview}${c.reset}`);
        break;
      }
      case "notice":
        console.log(`\n  ${c.brightYellow}◈ ${e.text}${c.reset}\n`);
        break;
      case "done":
        break;
    }
  }

  /** 渲染最终回答 */
  answer(text: string): void {
    console.log(`\n  ${c.bold}${c.brightCyan}✦ 助手${c.reset}  ${c.gray}${now()}${c.reset}`);
    console.log(`  ${c.brightCyan}${"─".repeat(46)}${c.reset}`);
    renderAnswer(text);
    console.log(`  ${c.brightCyan}${"─".repeat(46)}${c.reset}`);
  }

  /** 一轮结束后的状态栏 */
  statusBar(): void {
    const sec = elapsed(this.startedAt);
    console.log(
      `  ${c.gray}预设 ${c.white}${this.preset.id}${c.reset}${c.gray} · 工具 ${c.white}${this.toolCount}${c.reset}${c.gray} 次 · 用时 ${c.white}${sec}s${c.reset}${c.gray} · ${now()}${c.reset}\n`,
    );
  }

  /** 重置单轮计数（每次提问前调用） */
  resetRound(): void {
    this.toolCount = 0;
    this.startedAt = Date.now();
  }

  /** 提示：已切换预设（轻量，不重复大 logo） */
  presetSwitched(p: PresetConfig, model: string): void {
    const tools = p.tools.length ? p.tools.join(" · ") : "无（纯对话）";
    console.log(`   ${c.gray}预设${c.reset} ${c.bold}${p.name}${c.reset} ${c.gray}· 模型${c.reset} ${c.white}${model}${c.reset} ${c.gray}· 工具${c.reset} ${c.green}${tools}${c.reset}`);
  }

  /** 帮助面板 */
  help(): void {
    console.log(`\n  ${c.bold}${c.brightCyan}可用命令${c.reset}`);
    console.log(`  ${c.gray}${"─".repeat(46)}${c.reset}`);
    const rows: [string, string][] = [
      ["/help", "显示本帮助"],
      ["/presets", "列出所有预设"],
      ["/use <id>", "切换预设，如 /use chat-only"],
      ["/clear", "清空当前对话上下文"],
      ["/exit", "退出程序"],
    ];
    for (const [cmd, desc] of rows) {
      console.log(`  ${c.cyan}${cmd.padEnd(12)}${c.reset} ${c.gray}${desc}${c.reset}`);
    }
    console.log(`  ${c.gray}${"─".repeat(46)}${c.reset}`);
    console.log(`  ${c.dim}也可以直接用命令行参数：--list / --preset <id>${c.reset}\n`);
  }

  /** 漂亮地列出预设 */
  listPresets(presets: PresetConfig[], defaultId: string, currentId: string): void {
    console.log(`\n  ${c.bold}${c.brightCyan}可用预设${c.reset}`);
    console.log(`  ${c.gray}${"─".repeat(52)}${c.reset}`);
    for (const p of presets) {
      const tags: string[] = [];
      if (p.id === defaultId) tags.push(`${c.yellow}默认${c.reset}`);
      if (p.id === currentId) tags.push(`${c.brightGreen}当前${c.reset}`);
      const tagStr = tags.length ? ` ${tags.join(" ")}` : "";
      console.log(`  ${c.brightWhite}${p.id.padEnd(14)}${c.reset}${c.bold}${p.name}${c.reset}${tagStr}`);
      console.log(`  ${c.gray}  ${p.description}${c.reset}`);
      console.log(`  ${c.dim}  工具: ${p.tools.length ? p.tools.join(", ") : "无"}${c.reset}`);
    }
    console.log(`  ${c.gray}${"─".repeat(52)}${c.reset}\n`);
  }

  error(msg: string): void {
    this.spinner.stop();
    console.log(`\n  ${c.brightRed}✗ 出错${c.reset} ${c.red}${msg}${c.reset}\n`);
  }

  goodbye(): void {
    console.log(`\n  ${c.brightCyan}再见${c.reset} ${c.gray}— 会话结束 ${now()}${c.reset}\n`);
  }
}
