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
  cyan: `${E}38;2;31;174;140m`, // 青绿深：边框/分隔线
  green: `${E}32m`,
  yellow: `${E}33m`,
  red: `${E}31m`,
  blue: `${E}34m`,
  magenta: `${E}35m`,
  gray: `${E}90m`,
  white: `${E}97m`,
  brightCyan: `${E}38;2;45;212;167m`, // 青绿亮：标题/文字
  brightGreen: `${E}92m`,
  brightYellow: `${E}93m`,
  brightRed: `${E}91m`,
  brightWhite: `${E}97m`,
  brightMagenta: `${E}95m`,
};
/** 真彩色前景（24 位 RGB），保留给开场 Logo 的青色系流光 */
const rgb = (r: number, g: number, b: number) => `${E}38;2;${r};${g};${b}m`;
/** 全局统一主色：亮青（与「第 N 轮」三个字同色）。保留 t 参数只为兼容旧调用点。 */
const rainbow = (_t?: number): string => c.brightCyan;
/** 纯色分隔线：可见宽度恰为 width 个 ch，末尾带 reset */
const rainbowLine = (width: number, ch = "━"): string => {
  const n = Math.max(0, Math.floor(width));
  return c.cyan + ch.repeat(n) + c.reset;
};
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
      process.stdout.write(`  ${rainbow(0.4)}◌${c.reset} ${c.brightCyan}${label}${c.reset}… ${c.dim}[Ctrl+C 中断]${c.reset}\n`);
      return;
    }
    this.timer = setInterval(() => this.tick(), 80);
    this.tick();
  }

  private tick(): void {
    const f = SPINNER[this.frame++ % SPINNER.length];
    process.stdout.write(
      `\r  ${rainbow((this.frame * 0.12) % 1)}${f}${c.reset} ${c.brightCyan}${this.label}${c.reset}… ${c.gray}${elapsed(this.startAt)}s${c.reset}   ${c.dim}[Ctrl+C 中断]${c.reset}   `,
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
/** 行内格式：`代码`、**粗体**、*斜体* —— 统一青色系 */
function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, `${c.bold}${c.brightCyan}$1${c.reset}`)
    .replace(/\*\*([^*]+)\*\*/g, `${c.bold}${c.brightCyan}$1${c.reset}`)
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, `$1${c.italic}${c.cyan}$2${c.reset}`);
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
/** 剥离 ANSI 转义后的可见宽度 */
function visibleWidth(s: string): number {
  return displayWidth(s.replace(/\x1b\[[0-9;]*m/g, ""));
}
/** 按可见宽度补空格（跳过 ANSI 转义，保证框线对齐） */
function padVisible(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visibleWidth(s)));
}
/**
 * 按可见宽度折行（保留 ANSI 样式，绝不截断内容）。
 * 中文可在任意字符断开；英文按字符断，保证每行都能塞进框内。
 */
function wrapAnsi(s: string, max: number): string[] {
  const out: string[] = [];
  let cur = "", w = 0, style = "", i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
      if (m) {
        cur += m[0];
        i += m[0].length;
        if (m[0] === "\x1b[0m") style = "";
        else style += m[0];
        continue;
      }
    }
    const ch = s[i];
    const cw = displayWidth(ch);
    if (w + cw > max && cur) {
      out.push(cur + c.reset);
      cur = style;
      w = 0;
    }
    cur += ch;
    w += cw;
    i += 1;
  }
  out.push(cur + c.reset);
  return out;
}
/** 按终端宽度裁切单行，超长以 … 收尾（保留 ANSI 颜色，绝不折行） */
function fitToWidth(s: string, max: number): string {
  if (visibleWidth(s) <= max) return s;
  let out = "", w = 0, i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    const ch = s[i];
    const cw = displayWidth(ch);
    if (w + cw > max - 1) break;
    out += ch; w += cw; i += 1;
  }
  return out + c.reset + `${c.gray}…${c.reset}`;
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
      const level = (line.match(/^(#+)/)?.[1] ?? "#").length;
      const title = inline(line.replace(/^#+\s*/, ""));
      if (level === 1) {
        // 主标题：青色实底横幅，视觉焦点
        console.log(`\n  ${c.bold}${c.brightCyan}◆ ${title}${c.reset}`);
        console.log(`  ${c.cyan}${"━".repeat(30)}${c.reset}`);
      } else {
        // 副标题：左侧色块 + 下划线，层级清晰
        console.log(`\n  ${c.bold}${c.cyan}▎ ${title}${c.reset}`);
        console.log(`  ${c.dim}${"╌".repeat(Math.min(24, Math.max(8, displayWidth(line.replace(/^#+\s*/, "")) + 2)))}${c.reset}`);
      }
    } else if (/^\s*[-*+]\s/.test(line)) {
      // 无序列表：菱形符号 + 加粗首词（冒号前）
      const body = line.replace(/^\s*[-*+]\s*/, "");
      console.log(`  ${c.brightCyan}◆${c.reset} ${inline(body)}`);
    } else if (/^\s*\d+\.\s/.test(line)) {
      // 有序列表：圈号 + 首句加粗
      const num = line.match(/^\s*(\d+)\./)?.[1] ?? "";
      const body = line.replace(/^\s*\d+\.\s*/, "");
      console.log(`  ${c.bold}${c.brightCyan}${num}.${c.reset} ${inline(body)}`);
    } else if (/^\s*>/.test(line)) {
      console.log(`  ${c.dim}${c.italic}${line.replace(/^\s*>\s*/, "  ")}${c.reset}`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      console.log(`  ${c.gray}${"─".repeat(40)}${c.reset}`);
    } else if (!line.trim()) {
      console.log("");
    } else if (/^\*\*[^*]+\*\*$/.test(line.trim())) {
      // 整行加粗 = 结论句：高亮成结论框
      const conclusion = line.trim().replace(/^\*\*|\*\*$/g, "");
      console.log(`\n  ${c.bold}${c.brightCyan}┌ 结论 ${"─".repeat(24)}${c.reset}`);
      console.log(`  ${c.bold}${c.brightCyan}${inline(conclusion)}${c.reset}`);
      console.log(`  ${c.brightCyan}${"─".repeat(30)}${c.reset}`);
    } else {
      console.log(`  ${inline(line)}`);
    }
    i++;
  }
}

// ---------- 视图 ----------
/** 一条工具调用记录：默认折叠，按需展开 */
interface ToolRecord {
  name: string;
  args: string;
  ok: boolean;
  sec: string;
  preview: string;
}

export class TuiView {
  private toolCount = 0;
  private startedAt = Date.now();
  private llmStartAt = 0;
  private toolStartAt = 0;
  private spinner = new Spinner();
  private toolRecords: ToolRecord[] = [];
  private currentRound = 0;
  private pendingArgs = "";
  private toolsExpanded = false;
  private panelLines = 0;
  /** 输入提示符额外占用的行数（线框比裸提示符多的行），由 main 注入 */
  private promptFrameLines = 0;
  /** 模型序号表（1-based 下标即序号），用于在卡片/提示里标出当前模型序号 */
  private modelOrder: string[] = [];

  constructor(private preset: PresetConfig, private model: string) {}

  /** 渲染单行 Logo：青绿系流光（青绿→亮薄荷→青绿循环），无彩虹 */
  private logoLine(row: string, phase: number): string {
    let out = "";
    for (let i = 0; i < row.length; i++) {
      if (row[i] === " ") { out += " "; continue; }
      // 以字符位置 + 相位做正弦波，在青绿(45,212,167)与亮薄荷(160,255,220)之间流动
      const w = (Math.sin(i * 0.55 - phase * Math.PI * 2) + 1) / 2;
      const r = Math.round(45 + w * 115);
      const g = Math.round(212 + w * 43);
      const b = Math.round(167 + w * 53);
      out += `${c.bold}${rgb(r, g, b)}${row[i]}`;
    }
    return out + c.reset;
  }

  /** 设置输入提示符额外占用的行数，供折叠重绘精确回退 */
  setPromptFrameLines(n: number): void {
    this.promptFrameLines = n;
  }
  /** 设置当前模型（交互中切换预设时更新） */
  setModel(model: string): void {
    this.model = model;
  }
  /** 设置模型序号表（main 注入，供卡片/提示显示序号） */
  setModelOrder(ids: string[]): void {
    this.modelOrder = ids;
  }
  /** 当前模型在序号表里的显示，如 "[1] deepseek-chat"；未命中则只显示名字 */
  private modelWithNo(): string {
    const i = this.modelOrder.indexOf(this.model);
    return i >= 0 ? `${c.brightCyan}[${i + 1}]${c.reset} ${this.model}` : this.model;
  }
  /** 设置当前预设 */
  setPreset(preset: PresetConfig): void {
    this.preset = preset;
  }

  /** 开场：细立体块字 + 像素老虎玩偶（流光仅此一次）+ 信息卡 + 提示 */
  async header(): Promise<void> {
    const W = 106;
    const ORANGE = (s: string) => `${c.bold}${rgb(255, 145, 55)}${s}${c.reset}`;
    const PINK = (s: string) => `${c.bold}${rgb(255, 160, 180)}${s}${c.reset}`;
    const CYAN = (s: string) => `${c.bold}${rgb(88, 203, 224)}${s}${c.reset}`;
    const GREEN = (s: string) => `${c.bold}${rgb(120, 235, 150)}${s}${c.reset}`;
    const WHITE = (s: string) => `${c.bold}${rgb(245, 248, 255)}${s}${c.reset}`;
    const INK = (s: string) => `${rgb(35, 32, 40)}${s}${c.reset}`;

    // 细立体块字（加粗前的版本）：每字母 6 列×6 行，笔画 1 格宽，
    // █=青块，░=右下深色阴影，空格=透明。
    const GLYPHS: Record<string, string[]> = {
      H: ["█   █ ", "█░  █░", "█████░", "█░░░█░", "█░  █░", " ░   ░"],
      A: [" ███  ", "█ ░░█ ", "█████░", "█░░░█░", "█░  █░", " ░   ░"],
      R: ["████  ", "█░░░█ ", "████ ░", "█░░█░ ", "█░  █ ", " ░   ░"],
      N: ["█   █ ", "██  █░", "█░█ █░", "█░ ██░", "█░  █░", " ░   ░"],
      E: ["█████ ", "█░░░░░", "████  ", "█░░░░ ", "█████ ", " ░░░░░"],
      S: [" ████ ", "█ ░░░░", " ███  ", "  ░░█ ", "████ ░", " ░░░░ "],
      O: [" ███  ", "█░ ░█ ", "█░ ░█ ", "█░ ░█ ", " ███  ", "  ░░  "],
      L: ["█     ", "█░    ", "█░    ", "█░    ", "█████ ", " ░░░░░"],
    };
    const word = "HARNESS";
    // logo[r] 每个字符带语义：█ 青块 / ░ 深色阴影 / 空格透明
    const logo: string[] = [];
    for (let r = 0; r < 6; r++) {
      logo.push(word.split("").map((ch) => GLYPHS[ch][r]).join(" "));
    }
    // 渲染：█ 走流光青绿，░ 走深色阴影
    const logoColor = (row: string, phase: number): string => {
      let out = "";
      for (let i = 0; i < row.length; i++) {
        const ch = row[i];
        if (ch === " ") { out += " "; continue; }
        if (ch === "░") { out += INK("░"); continue; }
        // 方案C 波浪跑马灯：按列正弦相位延迟，字母依次点亮；用 pow 收紧波峰更明显
        const w = (Math.sin(i * 0.42 - phase * Math.PI * 2) + 1) / 2;
        const wave = Math.pow(w, 1.5);
        const r0 = Math.round(26 + wave * 190);
        const g0 = Math.round(112 + wave * 143);
        const b0 = Math.round(90 + wave * 150);
        out += `${c.bold}${rgb(r0, g0, b0)}${ch}`;
      }
      return out + c.reset;
    };

    // 像素老虎（15 行×40 列，按终端 1:2 比例绘制，左右对称）
    // 额头"王"字为标准三横一竖（上横/竖/中横/竖/下横，共 5 行）
    // O=橙脸 R=粉耳/鼻 K=黑纹/眼/嘴 W=白眼白/口鼻（空格=透明）
    const buddy: string[] = [
      "      OOOOO    OOOOOOOOOO    OOOOO      ",
      "     OORRROOOOOOOOOOOOOOOOOOOORRROO     ",
      "     OOOROOOOOOOOOOOOOOOOOOOOOOROOO     ",
      "   OOOOOOOOOOOOOOKKKKKKOOOOOOOOOOOOOO   ",
      "  OOOOOOOOOOOOOOOOOKKOOOOOOOOOOOOOOOOO  ",
      "  OOOOOOOOOOOOOOOOKKKKOOOOOOOOOOOOOOOO  ",
      "  OOOOOOOOOOOOOOOOOKKOOOOOOOOOOOOOOOOO  ",
      " OOOOOOOOOKOOOOOOKKKKKKOOOOOOKOOOOOOOOO ",
      " OKKOOOOKWWKKOOOOOOOOOOOOOOKKWWKOOOOKKO ",
      " OKKOOOKWKKKKKOOOOOOOOOOOOKKKKKWKOOOKKO ",
      "  OOOOOOKKKKKOOOOOWWWWOOOOOKKKKKOOOOOO  ",
      "   OOOOOOOKOOWWWWWRRRRWWWWWOOKOOOOOOO   ",
      "     OOOOOOOWWWWWWWRRWWWWWWWOOOOOOO     ",
      "         OOOOWWWWKKWWKKWWWWOOOO         ",
      "               OOOWKKWOOO               ",
    ];
    // 老虎像素调色板（A+B 流光用：呼吸打底 + 亮带扫过，phase 0→1，末帧定格原样）
    const TIGER_RGB: Record<string, [number, number, number]> = {
      O: [255, 145, 55],   // 橙脸
      R: [255, 160, 180],  // 粉耳/鼻
      K: [35, 32, 40],     // 黑纹/眼/嘴
      W: [245, 248, 255],  // 白眼白/口鼻
    };
    const buddyColor = (row: string, phase: number): string => {
      const breath = 1 + 0.5 * Math.sin(phase * Math.PI);       // 呼吸：1 → 1.5 → 1
      const sweep = phase * (row.length + 12) - 6;              // 亮带中心从画外扫到画外
      let out = "";
      for (let x = 0; x < row.length; x++) {
        const ch = row[x];
        if (ch === " ") { out += " "; continue; }
        const base = TIGER_RGB[ch];
        if (!base) { out += ch; continue; }
        const dist = Math.abs(x - sweep);
        const glow = dist < 6 ? 1 - dist / 6 : 0;               // 亮带宽 6 列，向白插值
        let r = base[0] * breath, g = base[1] * breath, b = base[2] * breath;
        if (glow > 0) {
          r += (255 - r) * glow * 0.9;
          g += (255 - g) * glow * 0.9;
          b += (255 - b) * glow * 0.9;
        }
        const rr = Math.min(255, Math.round(r));
        const gg = Math.min(255, Math.round(g));
        const bb = Math.min(255, Math.round(b));
        const bd = ch === "K" ? "" : c.bold;                    // 黑纹不加粗，与原样一致
        out += `${bd}${rgb(rr, gg, bb)}█`;
      }
      return out + c.reset;
    };

    const pause = (ms: number): Promise<void> =>
      isTty ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
    // 拼一帧：左侧 6 行 Logo + 3 行立体底座 + 右侧老虎，玩偶靠右不贴字
    const LOGO_W = 48; // 7 字母 × 6 列 + 6 组单空格
    const GAP = 11; // 字与玩偶之间留白，玩偶更靠右
    // 立体底座：亮薄荷顶盖 + 深青绿侧面 + 暗底面，宽度与整排字对齐
    const BASE_LINE = (s: string): string => `${c.bold}${rgb(160, 255, 220)}${s}${c.reset}`;
    const BASE_SIDE = (s: string): string => `${c.bold}${rgb(31, 174, 140)}${s}${c.reset}`;
    const BASE_DARK = (s: string): string => `${rgb(22, 62, 52)}${s}${c.reset}`;
    const LOGO_ROWS = logo.length; // 6 行字
    const BASE_ROWS = 3; // 顶盖 / 侧面 / 底面
    const LOGO_BLOCK = LOGO_ROWS + BASE_ROWS; // 9 行整体
    const LOGO_START = Math.floor((buddy.length - LOGO_BLOCK) / 2); // 在老虎旁垂直居中
    const baseLine = (i: number): string =>
      i === 0 ? BASE_LINE("▀".repeat(LOGO_W))
      : i === 1 ? BASE_SIDE("█".repeat(LOGO_W))
      : BASE_DARK("▓".repeat(LOGO_W));
    const frame = (phase: number): string[] => {
      const out: string[] = [];
      for (let r = 0; r < buddy.length; r++) {
        const lr = r - LOGO_START;
        const l = lr >= 0 && lr < LOGO_ROWS ? logoColor(logo[lr], phase)
                : lr >= LOGO_ROWS && lr < LOGO_BLOCK ? baseLine(lr - LOGO_ROWS)
                : "";
        out.push(`   ${padVisible(l, LOGO_W)}${" ".repeat(GAP)}${buddyColor(buddy[r], phase)}`);
      }
      return out;
    };

    console.log("");
    console.log(`   ${c.dim}Welcome to Agent Harness${c.reset}`);
    console.log(`   ${c.brightCyan}┌${"─".repeat(W - 2)}┐${c.reset}`);
    await pause(30);

    if (isTty) {
      const f0 = frame(0);
      for (const line of f0) console.log(line);
      // 启动流光 1 秒：40 帧 × 25ms，Logo 波浪流光 + 老虎 A+B 光效同步，结束即定格
      const GLOW_FRAMES = 40;
      for (let f = 1; f < GLOW_FRAMES; f++) {
        process.stdout.write(`\x1b[${buddy.length}A`);
        for (const line of frame(f / GLOW_FRAMES)) process.stdout.write(line + "\n");
        await pause(25);
      }
      // 定格：重绘相位 0，精确回到原样（呼吸=1、扫光退出画外）
      process.stdout.write(`\x1b[${buddy.length}A`);
      for (const line of frame(0)) process.stdout.write(line + "\n");
    } else {
      for (const line of frame(0)) console.log(line);
    }

    console.log(`   ${c.brightCyan}└${"─".repeat(W - 2)}┘${c.reset}`);
    // 方案A：顶部状态灯（不触碰上方 Logo / 老虎区）
    const online = `${c.brightGreen}●${c.reset}${c.brightCyan} ONLINE${c.reset}`;
    const statusLine = `   ${online}  ${c.white}${this.preset.name}${c.reset}  ${c.dim}v2.0${c.reset}` +
      `  ${c.dim}[ ${this.preset.tools.length} tools ready ]${c.reset}`;
    console.log(statusLine);
    console.log(`   ${c.dim}CLI Version 2.0 · Commit harness-local${c.reset}`);

    // 方案A：标语 + 三张状态卡（预设/模型/工具）+ 快捷键条，全部不触碰 Logo / 老虎
    // 工具卡显示完整工具名；每张卡按内容自动定宽，保证「文字 → ✓」之间的空格数三卡一致
    const tools = this.preset.tools.length
      ? this.preset.tools.join(" · ")
      : "无（纯对话）";
    // 三张卡统一留 4 个空格再显示 ✓；卡片宽度 = 内容宽 + 左边距2 + 空格4 + ✓1 + 右边框1
    const CHECK_GAP = 4;
    const cardWidth = (value: string): number => visibleWidth(value) + CHECK_GAP + 4;
    // 兜底：value 超过内容区宽度时去色截断，防止任意长文本顶破卡片
    const fitValue = (v: string, max: number): string => {
      if (visibleWidth(v) <= max) return v;
      const plain = v.replace(/\x1b\[[0-9;]*m/g, "");
      return `${c.brightCyan}${plain.slice(0, Math.max(0, max - 1))}…${c.reset}`;
    };
    const cardLine = (label: string, value: string): string[] => {
      const cardW = cardWidth(value);
      // 顶边标签两侧都补横线，避免 ┌ 与标签之间留缝隙；按 ┐ 单字符计算宽度，保证与底边对齐
      const head = `┌${c.dim}──${c.reset} ${c.bold}${label}${c.reset} `;
      const body = `│ ${fitValue(value, cardW - 4)}`;
      const top = head + `${c.dim}${"─".repeat(Math.max(0, cardW - visibleWidth(head) - 1))}${c.reset}┐`;
      const mid = body + " ".repeat(CHECK_GAP) + `${c.brightCyan}✓${c.reset}│`;
      const bottom = `└${"─".repeat(cardW - 2)}┘`;
      return [top, mid, bottom];
    };
    const cardPreset = cardLine("预设", `${c.bold}${c.brightCyan}${this.preset.name}${c.reset} ${c.gray}(${this.preset.id})${c.reset}`);
    const cardModel = cardLine("模型", `${c.brightCyan}${this.modelWithNo()}${c.reset}`);
    const cardTools = cardLine("工具", `${c.brightCyan}${tools}${c.reset}`);
    const hs = cardPreset, ms = cardModel, ts = cardTools;
    const rest: string[] = [
      `   ${rainbowLine(W, "─")}`,
      "",
      `   ${hs[0]}  ${ms[0]}  ${ts[0]}`,
      `   ${hs[1]}  ${ms[1]}  ${ts[1]}`,
      `   ${hs[2]}  ${ms[2]}  ${ts[2]}`,
      "",
      `   ${c.dim}[F1]${c.reset} help   ${c.dim}[F2]${c.reset} tools   ${c.dim}[/mode]${c.reset} 模型   ${c.dim}[Ctrl+C]${c.reset} 中断请求   ${c.dim}[ESC]${c.reset} exit`,
      "",
    ];
    for (const line of rest) {
      console.log(line);
      await pause(18);
    }
  }

  /** 用户输入回显：亮青箭头 + 青色文字 */
  userPrompt(q: string): void {
    console.log(`\n  ${c.bold}${c.brightCyan}❯ 你${c.reset} ${c.dim}${now()}${c.reset}`);
    console.log(`  ${c.cyan}${q}${c.reset}\n`);
  }

  /** 处理来自 agent-loop 的实时事件 */
  onEvent(e: LoopEvent): void {
    switch (e.type) {
      case "round":
        this.currentRound = e.n;
        console.log(`  ${c.cyan}${"╌".repeat(20)} ${c.bold}${c.brightCyan}第 ${e.n} 轮${c.reset}${c.cyan}${" ╌".repeat(20)}${c.reset}`);
        break;
      case "llm-start":
        this.llmStartAt = Date.now();
        this.spinner.start("模型思考中");
        break;
      case "llm-end": {
        this.spinner.stop();
        const sec = elapsed(this.llmStartAt);
        if (e.toolCalls > 0) {
          console.log(`  ${c.cyan}◇${c.reset} ${c.dim}响应 ${c.brightCyan}${sec}s${c.reset}${c.dim} · 请求调用 ${c.brightCyan}${e.toolCalls}${c.reset}${c.dim} 个工具${c.reset}`);
        } else {
          console.log(`  ${c.cyan}◇${c.reset} ${c.dim}响应 ${c.brightCyan}${sec}s${c.reset}${c.dim} · 直接回答${c.reset}`);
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
        this.pendingArgs = args.slice(0, 160);
        this.spinner.start(`调用工具 ${e.name}`);
        break;
      }
      case "tool-end": {
        this.spinner.stop();
        // 屏幕上留痕：让截图/审核能直接看到每一轮调用了什么工具，而不只是折叠在 /tools 里
        const sec = elapsed(this.toolStartAt);
        const okMark = e.ok ? `${c.brightCyan}✓${c.reset}` : `${c.red}✗${c.reset}`;
        const argsPreview = this.pendingArgs.slice(0, 72);
        const roundLabel = this.currentRound > 0 ? `第 ${this.currentRound} 轮` : "预搜索";
        console.log(
          `  ${c.dim}[${roundLabel}]${c.reset} ${okMark} ${c.bold}${c.brightCyan}${e.name}${c.reset}` +
          `${c.dim}(${sec})${c.reset} ${c.dim}${argsPreview}${c.reset}`,
        );
        this.toolRecords.push({
          name: e.name,
          args: this.pendingArgs,
          ok: e.ok,
          sec: elapsed(this.toolStartAt),
          preview: e.result.replace(/\s+/g, " ").slice(0, 500),
        });
        break;
      }
      case "notice":
        console.log(`\n  ${c.bold}${c.brightCyan}◈ ${e.text}${c.reset}\n`);
        break;
      case "done":
        break;
    }
  }

  /** 渲染最终回答（整体用青色方框包起来） */
  answer(text: string): void {
    console.log(`\n  ${c.bold}${c.brightCyan}✦ 助手${c.reset}  ${c.dim}${now()}${c.reset}`);

    // 临时接管 console.log，把 renderAnswer 的逐行输出收集起来，统一加框后一次打印
    const captured: string[] = [];
    const originalLog = console.log;
    console.log = (...args: any[]): void => {
      for (const part of args) {
        const s = String(part);
        if (s.startsWith("\n")) {
          captured.push("");
          captured.push(s.slice(1));
        } else {
          captured.push(s);
        }
      }
    };
    try {
      renderAnswer(text);
    } finally {
      console.log = originalLog;
    }

    // 去掉原有的两空格缩进（改由边框统一留白），合并连续空行，按可见宽度自适应框宽
    const body: string[] = [];
    for (const l of captured) {
      const line = l.replace(/^ {2}/, "");
      if (line === "" && body[body.length - 1] === "") continue;
      body.push(line);
    }
    const termW = process.stdout.columns || 100;
    const maxContent = Math.max(0, ...body.map(visibleWidth));
    const boxW = Math.max(44, Math.min(termW - 6, maxContent + 4, 88));
    const innerW = boxW - 4; // 左右各 1 空格 + 1 边框列

    console.log(`  ${c.brightCyan}╭─ 回答 ${"─".repeat(Math.max(0, boxW - 9))}╮${c.reset}`);
    for (const raw of body) {
      for (const line of wrapAnsi(raw, innerW)) {
        console.log(`  ${c.brightCyan}│${c.reset} ${padVisible(line, innerW)} ${c.brightCyan}│${c.reset}`);
      }
    }
    console.log(`  ${c.brightCyan}╰${"─".repeat(boxW - 2)}╯${c.reset}`);
    this.renderToolPanel();
  }

  /** 渲染可折叠的工具时间线（紧跟在回答之后） */
  private renderToolPanel(): void {
    const n = this.toolRecords.length;
    const arrow = this.toolsExpanded ? "▾" : "▸";
    const act = this.toolsExpanded ? "收起" : "展开";
    if (n) {
      console.log(
        `\n  ${c.bold}${c.brightCyan}${arrow}${c.reset} ${c.dim}工具时间线 · 本轮 ${c.brightCyan}${n}${c.reset}${c.dim} 次调用 · 输入 ${c.brightCyan}/tools${c.reset}${c.dim} ${act}${c.reset}`,
      );
    } else {
      console.log(`\n  ${c.gray}（本轮无工具调用）${c.reset}`);
    }
    let lines = 2; // 一个空行 + 摘要行
    if (this.toolsExpanded && n) {
      // 关键：每行裁到终端宽度内、绝不折行，保证“逻辑行 = 物理行”。
      // 否则长 preview 折行后实际占用远超计数，收起时会擦不干净、把内容留在回滚区。
      const width = Math.max(40, (process.stdout.columns || 80) - 2);
      // 面板整块必须留在一屏内：滚进回滚区的内容光标控制无法擦除。
      const rows = process.stdout.rows || 24;
      const reserve = 6; // 状态栏 2 行 + 输入回显 1 行 + 余量
      const maxTools = Math.max(1, rows - reserve - lines);
      const shown = Math.min(n, maxTools);
      for (let i = 0; i < shown; i++) {
        const r = this.toolRecords[i];
        const mark = r.ok ? `${c.brightCyan}✓` : `${c.cyan}✗`;
        const row =
          `  ${c.cyan}├${c.reset} ${c.dim}${String(i + 1).padStart(2)}${c.reset} ${c.bold}${r.name}${c.reset} ${mark}${c.reset} ${c.gray}${r.sec}s${c.reset}` +
          `  ${c.dim}参数 ${c.reset}${r.args} ${c.gray}→ ${r.preview}${c.reset}`;
        console.log(fitToWidth(row, width));
        lines += 1;
      }
      if (shown < n) {
        console.log(fitToWidth(`  ${c.dim}… 其余 ${n - shown} 项省略（终端高度限制）${c.reset}`, width));
        lines += 1;
      }
    }
    this.panelLines = lines;
  }

  /** 展开/收起工具面板：就地重绘面板与状态栏 */
  toggleTools(): void {
    if (!this.toolRecords.length) return;
    this.toolsExpanded = !this.toolsExpanded;
    if (isTty) {
      // 从“/tools 回车后的当前行”上移到面板首行：
      // 面板行数 + 状态栏 2 行 + 命令回显 1 行 + 输入线框额外行数
      const up = this.panelLines + 3 + this.promptFrameLines;
      process.stdout.write(`\x1b[${up}A\r\x1b[0J`);
    }
    this.renderToolPanel();
    this.statusBar();
  }

  /** 一轮结束后的状态栏（保持单行，折叠重绘依赖此行数） */
  statusBar(): void {
    const sec = elapsed(this.startedAt);
    console.log(
      `  ${c.dim}预设 ${c.brightCyan}${this.preset.id}${c.reset}${c.dim} · 工具 ${c.brightCyan}${this.toolCount}${c.reset}${c.dim} 次 · 用时 ${c.brightCyan}${sec}s${c.reset}${c.dim} · ${now()}${c.reset}\n`,
    );
  }

  /** 重置单轮计数（每次提问前调用） */
  resetRound(): void {
    this.toolCount = 0;
    this.startedAt = Date.now();
    this.toolRecords = [];
    this.pendingArgs = "";
    this.toolsExpanded = false;
    this.panelLines = 0;
  }

  /** 提示：已切换预设（轻量，不重复大 logo） */
  presetSwitched(p: PresetConfig, model: string): void {
    const tools = p.tools.length ? p.tools.join(" · ") : "无（纯对话）";
    console.log(`   ${c.dim}预设${c.reset} ${c.bold}${c.brightCyan}${p.name}${c.reset} ${c.dim}· 模型${c.reset} ${c.brightCyan}${model}${c.reset} ${c.dim}· 工具${c.reset} ${c.brightCyan}${tools}${c.reset}`);
  }

  /** 提示：已切换模型（F3 菜单 / model N 命令共用） */
  modelSwitched(model: string): void {
    this.model = model;
    console.log(`\n   ${c.bold}${c.brightCyan}◇ 模型已切换${c.reset} → ${c.bold}${c.brightCyan}${this.modelWithNo()}${c.reset}\n`);
  }

  /** 列出所有可选模型（/model 无参数时） */
  listModels(models: string[], current: string): void {
    console.log(`\n  ${c.bold}${c.brightCyan}可选模型${c.reset}  ${c.dim}输入序号切换，如 ${c.brightCyan}model 1${c.reset}${c.dim}${c.reset}`);
    console.log(`  ${rainbowLine(46, "─")}`);
    models.forEach((m, i) => {
      const cur = m === current ? ` ${c.brightCyan}◀ 当前${c.reset}` : "";
      console.log(`  ${c.brightCyan}${String(i + 1).padStart(2)}${c.reset}. ${m}${cur}`);
    });
    console.log(`  ${rainbowLine(46, "─")}`);
    console.log(`  ${c.dim}用法：${c.brightCyan}model <序号>${c.reset}${c.dim} 切换，如 ${c.brightCyan}model 1${c.reset}${c.dim}；或 ${c.brightCyan}/model <模型名>${c.reset}${c.dim}\n`);
  }

  /** 帮助面板 */
  help(): void {
    console.log(`\n  ${c.bold}${rainbow(0.5)}可用命令${c.reset}`);
    console.log(`  ${rainbowLine(46, "─")}`);
    const rows: [string, string][] = [
      ["/help", "显示本帮助"],
      ["/presets", "列出所有预设"],
      ["/use <id>", "切换预设，如 /use chat-only"],
      ["/mode", "列出可选模型（带序号）"],
      ["model <序号>", "按序号切换，如 model 1 切到序号 1"],
      ["/model <id>", "按模型名切换，如 /model deepseek-reasoner"],
      ["/clear", "清空当前对话上下文"],
      ["/tools", "展开/收起本轮工具时间线（默认收起）"],
      ["Ctrl+C", "搜索/思考中中断当前请求（输入时退出）"],
      ["/exit", "退出程序"],
    ];
    for (const [cmd, desc] of rows) {
      console.log(`  ${c.bold}${c.brightCyan}${cmd.padEnd(14)}${c.reset} ${c.dim}${desc}${c.reset}`);
    }
    console.log(`  ${rainbowLine(46, "─")}`);
    console.log(`  ${c.dim}模型切换：${c.brightCyan}/mode${c.reset}${c.dim} 看列表 → ${c.brightCyan}model 1${c.reset}${c.dim} 按序号切换${c.reset}`);
    console.log(`  ${c.dim}也可以直接用命令行参数：${c.brightCyan}--list${c.reset}${c.dim} / ${c.brightCyan}--preset <id>${c.reset}\n`);
  }

  /** 漂亮地列出预设 */
  listPresets(presets: PresetConfig[], defaultId: string, currentId: string): void {
    console.log(`\n  ${c.bold}${rainbow(0.62)}可用预设${c.reset}`);
    console.log(`  ${rainbowLine(52, "─")}`);
    for (const p of presets) {
      const tags: string[] = [];
      if (p.id === defaultId) tags.push(`${c.brightCyan}默认${c.reset}`);
      if (p.id === currentId) tags.push(`${c.brightCyan}当前${c.reset}`);
      const tagStr = tags.length ? ` ${c.brightCyan}${tags.join(" ")}${c.reset}` : "";
      console.log(`  ${c.bold}${c.brightCyan}${p.id.padEnd(14)}${c.reset}${c.cyan}${p.name}${c.reset}${tagStr}`);
      console.log(`  ${c.dim}  ${p.description}${c.reset}`);
      console.log(`  ${c.gray}  工具: ${p.tools.length ? p.tools.join(", ") : "无"}${c.reset}`);
    }
    console.log(`  ${rainbowLine(52, "─")}\n`);
  }

  /** 用户按 Ctrl+C 中断请求：清掉 spinner，明确提示可继续输入 */
  interrupted(): void {
    this.spinner.stop();
    console.log(`\n  ${c.bold}${c.brightCyan}⏹ 已中断${c.reset} ${c.dim}当前请求已取消，可继续输入${c.reset}\n`);
  }

  error(msg: string): void {
    this.spinner.stop();
    console.log(`\n  ${c.bold}${c.brightCyan}✗ 出错${c.reset} ${c.cyan}${msg}${c.reset}\n`);
  }

  goodbye(): void {
    console.log(`\n  ${c.bold}${c.brightCyan}再见${c.reset} ${c.dim}— 会话结束 ${now()}${c.reset}\n`);
  }
}
