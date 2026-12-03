import dotenv from "dotenv";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { runAgentLoop } from "./core/agent-loop/index.js";
import { Scope } from "./core/scope/index.js";
import { loadPlugins } from "./core/plugin/index.js";
import { PresetManager } from "./core/preset/index.js";
import type { PresetConfig } from "./core/preset/index.js";
import { builtinToolPlugins } from "./core/tools/index.js";
import { TuiView } from "./core/tui/index.js";
import type { ChatMessage, LlmConfig } from "./core/llm/index.js";
import { abortError, isAbortError } from "./core/abort.js";

dotenv.config();

const cfg: LlmConfig = {
  apiKey: process.env.LLM_API_KEY ?? "",
  baseUrl: process.env.LLM_BASE_URL || undefined,
  model: process.env.LLM_MODEL || undefined,
};

/** 可选模型清单（沿用官方 API 别名：chat/reasoner 实际都路由到 deepseek-flash，但别名才稳定可用） */
const MODEL_LIST: { id: string; tag: string }[] = [
  { id: "deepseek-chat", tag: "快" },
  { id: "deepseek-reasoner", tag: "深思" },
];

const C = "\x1b[";
const dim = `${C}2m`;
const reset = `${C}0m`;
const isTty = Boolean(process.stdout.isTTY);

// 全局统一主色：亮青（与「第 N 轮」三个字同色）。仅颜色码，不影响可见宽度。
const rainbow = (_t?: number): string => `${C}38;2;45;212;167m`;
/** 可见宽度恰为 n 的青色横杠（纯色，末尾 reset） */
const rainbowBar = (n: number, _phase = 0): string => `${C}38;2;31;174;140m${"─".repeat(Math.max(0, n))}${reset}`;

// 输入线框：宽度自适应，超长自动换行；文字按终端显示宽度对齐
const MAX_BOX_W = Math.max(24, (process.stdout.columns || 80) - 4);
const wide = (ch: string): boolean =>
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u3000-\u303F]/.test(ch);
const dw = (s: string): number => Array.from(s).reduce((n, ch) => n + (wide(ch) ? 2 : 1), 0);

/** 按显示宽度把文本折成多行 */
function wrapText(s: string, max: number): string[] {
  const out: string[] = [];
  let cur = "", w = 0;
  for (const ch of Array.from(s)) {
    const cw = wide(ch) ? 2 : 1;
    if (w + cw > max && cur) { out.push(cur); cur = ""; w = 0; }
    cur += ch;
    w += cw;
  }
  out.push(cur);
  return out;
}

/** 完整闭合的输入框：宽度随文字伸缩，超长换行；光标始终在框内；边框纯青色（无流光） */
function readBoxedInput(
  onFrameLines?: (n: number) => void,
  onModelChange?: (id: string) => void,
): Promise<string> {
  if (!isTty) {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    return rl.question(`${C}1m${C}92m❯${C}0m `).finally(() => rl.close());
  }

  const MAX_INNER = MAX_BOX_W - 7; // 内容区最大宽度（框总宽 = inner + 7 ≤ MAX_BOX_W）
  // 默认宽度占满整个终端（框总宽 ≈ columns-4），文字超长则折行
  const MIN_INNER = MAX_INNER;

  return new Promise<string>((resolve) => {
    let line = "";
    let cursor = 0; // 光标在字符数组中的索引（Array.from 计数，中文算 1 个）
    let rows = 1; // 当前内容行数
    let cursorRow = 0; // 光标所在内容行（0 起）

    // 方案B：模型选择菜单状态（F3 弹出）
    let modelMenuOpen = false;
    let modelSel = Math.max(0, MODEL_LIST.findIndex((m) => m.id === cfg.model));
    const currentModelId = (): string => MODEL_LIST[modelSel]?.id ?? cfg.model ?? "";

    // 按文字长度决定内容区宽度与折行：短则框收缩，长则撑到上限并折行
    const layout = (): { parts: string[]; inner: number } => {
      const tw = dw(line);
      if (tw <= MAX_INNER) return { parts: [line], inner: Math.max(MIN_INNER, tw + 1) };
      return { parts: wrapText(line, MAX_INNER), inner: MAX_INNER };
    };

    const frameLines = (parts: string[], inner: number, _ph = 0): string[] => {
      const bar = rainbowBar(inner + 3);
      // 标题栏：把上边框中间一段替换为亮青标题「 输 入 」（用 dw 精确算宽，不掉格）
      const titleText = " 输 入 ";
      const titleW = dw(titleText);
      const barLen = inner + 3;
      const left = Math.max(0, Math.floor((barLen - titleW) / 2));
      const right = Math.max(0, barLen - titleW - left);
      const titleColored = `${C}1;38;2;45;212;167m${titleText}${reset}`;
      const topBar = rainbowBar(left) + titleColored + rainbowBar(right);
      const out = [`  ${C}38;2;31;174;140m${C}1m╭${reset}${topBar}${C}38;2;31;174;140m${C}1m╮${reset}`];
      for (let i = 0; i < parts.length; i++) {
        const pre = i === 0
          ? `  ${C}38;2;31;174;140m${C}1m│${reset} ${C}38;2;45;212;167m${C}1m❯${reset} `
          : `  ${C}38;2;31;174;140m${C}1m│${reset}   `;
        const pad = " ".repeat(Math.max(0, inner - dw(parts[i])));
        // 输入文字：亮青
        const textColored = `${C}38;2;45;212;167m${parts[i]}${reset}`;
        out.push(`${pre}${textColored}${pad}${C}38;2;31;174;140m${C}1m│${reset}`);
      }
      out.push(`  ${C}38;2;31;174;140m${C}1m╰${reset}${bar}${C}38;2;31;174;140m${C}1m╯${reset}`);
      return out;
    };

    // 画/重画整个框。clearFirst=true 时先按光标当前所在行上移并清屏，避免行数变化时留残影
    const paint = (clearFirst: boolean): void => {
      const { parts, inner } = layout();
      const fl = frameLines(parts, inner);
      // 光标前缀：用于定位光标应该落在哪一行、哪一列（中文按 2 列算）
      const before = Array.from(line).slice(0, cursor).join("");
      const beforeParts = dw(before) <= MAX_INNER ? [before] : wrapText(before, MAX_INNER);
      const cr = Math.max(0, beforeParts.length - 1);
      if (clearFirst) process.stdout.write(`\x1b[${1 + cursorRow}A\r\x1b[0J`);
      for (let i = 0; i < fl.length; i++) {
        process.stdout.write(fl[i]);
        if (i < fl.length - 1) process.stdout.write("\n");
      }
      // 光标此刻在下边框行 → 上移到光标所在内容行，再移到插入点
      process.stdout.write(`\x1b[${rows - cr}A\r\x1b[${6 + dw(beforeParts[beforeParts.length - 1])}C`);
      rows = parts.length;
      cursorRow = cr;
      onFrameLines?.(rows + 2); // 框相对裸提示符多占的行数，供折叠重绘补偿
    };

    // ---------- 方案B：F3 模型选择菜单 ----------
    const ansiW = (s: string): number => dw(s.replace(/\x1b\[[0-9;]*m/g, ""));
    const MENU_N = MODEL_LIST.length + 3; // 顶边 + 6 行 + 底边 + 提示

    const modelMenuLines = (): string[] => {
      const out: string[] = [
        `  ${C}38;2;31;174;140m${C}1m╭${reset}${C}1;38;2;45;212;167m─ 选择模型 ${"─".repeat(33)}${reset}${C}38;2;31;174;140m${C}1m╮${reset}`,
      ];
      for (let i = 0; i < MODEL_LIST.length; i++) {
        const m = MODEL_LIST[i];
        const on = i === modelSel;
        const mark = on ? `${C}1;38;2;45;212;167m▸${reset}` : `${C}2m·${reset}`;
        const num = on ? `${C}1;38;2;45;212;167m${i + 1}${reset}` : `${C}2m${i + 1}${reset}`;
        const name = on ? `${C}1;38;2;45;212;167m${m.id}${reset}` : `${C}2m${m.id}${reset}`;
        const tag = on ? `${C}1;38;2;45;212;167m${m.tag}${reset}` : `${C}2m${m.tag}${reset}`;
        const pad = " ".repeat(Math.max(0, 20 - m.id.length));
        const body = `  ${mark} ${num}. ${name}${pad}  ${tag}`;
        const fill = " ".repeat(Math.max(0, 44 - ansiW(body)));
        out.push(`  ${C}38;2;31;174;140m${C}1m│${reset}${body}${fill}${C}38;2;31;174;140m${C}1m│${reset}`);
      }
      out.push(`  ${C}38;2;31;174;140m${C}1m╰${reset}${rainbowBar(44)}${C}38;2;31;174;140m${C}1m╯${reset}`);
      out.push(`  ${C}2m↑↓ 选择 · Enter 确认 · Esc 取消${reset}`);
      return out;
    };

    const redrawMenu = (clear: boolean): void => {
      if (clear) process.stdout.write(`\x1b[${MENU_N - 1}A\r\x1b[0J`);
      const ml = modelMenuLines();
      for (let i = 0; i < ml.length; i++) {
        process.stdout.write(ml[i]);
        if (i < ml.length - 1) process.stdout.write("\n");
      }
    };

    const openMenu = (): void => {
      modelSel = Math.max(0, MODEL_LIST.findIndex((m) => m.id === cfg.model));
      // 清掉当前输入框（光标在内容行 cursorRow，上移到框顶行再清）
      process.stdout.write(`\x1b[${1 + cursorRow}A\r\x1b[0J`);
      modelMenuOpen = true;
      redrawMenu(false);
      onFrameLines?.(MENU_N + 1);
    };

    const closeMenu = (commit: boolean): void => {
      // 光标在菜单最后一行 → 上移到首行清掉整个菜单
      process.stdout.write(`\x1b[${MENU_N - 1}A\r\x1b[0J`);
      modelMenuOpen = false;
      if (commit) {
        const id = currentModelId();
        cfg.model = id;
        onModelChange?.(id);
      }
      paint(false);
    };

    // 首次画框：先换行，从当前行开始画（纯青色，无持续流光）
    process.stdout.write("\n");
    paint(false);

    const prevRaw = Boolean((stdin as NodeJS.ReadStream & { isRaw?: boolean }).isRaw);
    const setRaw = (v: boolean): void => {
      const s = stdin as NodeJS.ReadStream & { setRawMode?: (on: boolean) => void };
      s.setRawMode?.(v);
    };
    setRaw(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let esc = "";
    let escTimer: ReturnType<typeof setTimeout> | undefined;
    /** 独立 Esc（菜单里=取消）：收不到后续 CSI/SS3 字节时触发 */
    const armEsc = (): void => {
      if (escTimer) clearTimeout(escTimer);
      escTimer = setTimeout(() => {
        if (esc === "\x1b" && modelMenuOpen) { esc = ""; closeMenu(false); }
      }, 220);
    };

    // 方向键 / Home / End / Delete：改光标位置或删除光标处字符，再整框重绘
    const applySeq = (seq: string): void => {
      // 菜单打开时：↑↓ 移动、Enter 确认、Esc 取消（Esc 由 armEsc 处理）
      if (modelMenuOpen) {
        if (seq === "\x1b[A" || seq === "\x1bOA") {
          modelSel = (modelSel - 1 + MODEL_LIST.length) % MODEL_LIST.length;
          redrawMenu(true);
        } else if (seq === "\x1b[B" || seq === "\x1bOB") {
          modelSel = (modelSel + 1) % MODEL_LIST.length;
          redrawMenu(true);
        }
        return;
      }
      const n = Array.from(line).length;
      if (seq === "\x1b[D" || seq === "\x1bOD") {
        if (cursor > 0) { cursor--; paint(true); }
      } else if (seq === "\x1b[C" || seq === "\x1bOC") {
        if (cursor < n) { cursor++; paint(true); }
      } else if (seq === "\x1b[H" || seq === "\x1bOH" || seq === "\x1b[1~") {
        if (cursor !== 0) { cursor = 0; paint(true); }
      } else if (seq === "\x1b[F" || seq === "\x1bOF" || seq === "\x1b[4~") {
        if (cursor !== n) { cursor = n; paint(true); }
      } else if (seq === "\x1b[3~") {
        const arr = Array.from(line);
        if (cursor < n) { arr.splice(cursor, 1); line = arr.join(""); paint(true); }
      }
    };
    const done = (answer: string): void => {
      if (escTimer) { clearTimeout(escTimer); escTimer = undefined; }
      stdin.off("data", onData);
      setRaw(prevRaw);
      stdin.pause();
      // 光标可能在任意内容行：下移到越过底边框的下一行，回到行首，后续输出不会覆盖框
      process.stdout.write(`\x1b[${rows + 1 - cursorRow}B\r`);
      resolve(answer);
    };
    const onData = (chunk: string): void => {
      for (const ch of Array.from(chunk)) {
        if (esc) {
          if (escTimer) { clearTimeout(escTimer); escTimer = undefined; }
          esc += ch;
          if (esc.startsWith("\x1b[")) {
            if (/[A-Za-z~]/.test(ch)) {
              const seq = esc; esc = "";
              if (seq === "\x1b[13~") { openMenu(); continue; } // F3
              applySeq(seq);
            }
          } else if (esc.startsWith("\x1bO")) {
            if (/[A-Za-z]/.test(ch)) {
              const seq = esc; esc = "";
              if (seq === "\x1bOR") { openMenu(); continue; } // F3 (SS3)
              applySeq(seq);
            }
          } else if (esc.length > 8) esc = "";
          continue;
        }
        if (ch === "\x1b") { esc = "\x1b"; armEsc(); continue; }
        if (modelMenuOpen) {
          if (ch === "\r" || ch === "\n") { closeMenu(true); return; }
          if (ch === "\x03" || ch === "\x04") { closeMenu(false); return; } // Ctrl+C/D 取消
          continue; // 菜单里忽略普通字符
        }
        if (ch === "\r" || ch === "\n") { done(line); return; }
        if (ch === "\x7f" || ch === "\b") {
          const arr = Array.from(line);
          if (cursor > 0) { arr.splice(cursor - 1, 1); cursor--; line = arr.join(""); paint(true); }
          continue;
        }
        if (ch === "\x01") { // Ctrl+A → 行首
          if (cursor !== 0) { cursor = 0; paint(true); }
          continue;
        }
        if (ch === "\x05") { // Ctrl+E → 行尾
          const n = Array.from(line).length;
          if (cursor !== n) { cursor = n; paint(true); }
          continue;
        }
        if (ch === "\x03" || ch === "\x04") { done("/exit"); return; }
        if (ch >= " ") {
          const arr = Array.from(line);
          arr.splice(cursor, 0, ch); // 在光标处插入，而非总是追加末尾
          cursor++;
          line = arr.join("");
          paint(true);
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** 解析命令行：--preset <id> 切换预设；--list 列出预设；其余为单次提问 */
function parseArgs(argv: string[]) {
  let presetId = "";
  let list = false;
  const question: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--preset") presetId = argv[++i] ?? "";
    else if (a === "--list" || a === "-l") list = true;
    else question.push(a);
  }
  return { presetId, list, question: question.join(" ").trim() };
}

async function main(): Promise<void> {
  if (!cfg.apiKey || cfg.apiKey.includes("填")) {
    console.error("请先在 .env 中填写 LLM_API_KEY（参考 .env.example）");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const presets = PresetManager.fromDefault();

  // 加载插件 → 得到工具注册表（对照 dsh：profile 激活插件，apply(ctx) 注册工具）
  const plugins = loadPlugins(builtinToolPlugins);
  const registered = plugins.allTools();

  // --list：漂亮地列出所有预设
  if (args.list) {
    const view = new TuiView(presets.get(presets.defaultId()), cfg.model || presets.defaultId());
    view.listPresets(presets.list(), presets.defaultId(), presets.defaultId());
    plugins.unload();
    return;
  }

  // 当前会话状态：preset / scope / messages / view（斜杠命令可就地变更）
  let preset = presets.get(args.presetId || presets.defaultId());
  let scope!: Scope;
  let messages: ChatMessage[] = [];
  const view = new TuiView(preset, cfg.model || preset.model || "deepseek-chat");
  view.setModelOrder(MODEL_LIST.map((m) => m.id));
  // 输入线框比原来的裸提示符多占 3 行（空行 + 上边框 + 下边框），供折叠重绘精确回退
  if (isTty) view.setPromptFrameLines(3);

  function activate(p: PresetConfig, keepHistory: boolean): void {
    preset = p;
    const tools = presets.selectTools(p, registered);
    scope = new Scope(p.systemPrompt, tools, cfg.model || p.model || "deepseek-chat");
    if (!keepHistory) messages = [{ role: "system", content: p.systemPrompt }];
    else messages[0] = { role: "system", content: p.systemPrompt };
    view.setPreset(p);
    view.setModel(scope.model);
  }
  activate(preset, false);

  /** F3 选中模型后：更新真正发给 API 的 cfg.model + 界面显示 */
  function applyModel(id: string): void {
    cfg.model = id;
    view.setModel(id);
    view.modelSwitched(id);
  }

  async function ask(question: string): Promise<void> {
    const snapshot = messages.length;
    messages.push({ role: "user", content: question });
    view.resetRound();
    view.userPrompt(question);

    // 请求期间接管 Ctrl+C：中断当前搜索/思考，而不是退出整个 CLI
    const controller = new AbortController();
    const onInterrupt = (): void => {
      if (controller.signal.aborted) return;
      controller.abort(abortError("已中断"));
    };
    process.on("SIGINT", onInterrupt);

    try {
      const answer = await runAgentLoop(
        messages, scope, cfg, (e) => view.onEvent(e), controller.signal,
      );
      view.answer(answer);
      view.statusBar();
    } catch (e) {
      if (isAbortError(e)) {
        // 中断后回滚本轮写入的消息，避免下次提问时带着半截历史
        messages.length = snapshot;
        view.interrupted();
      } else {
        view.error((e as Error).message);
      }
    } finally {
      process.off("SIGINT", onInterrupt);
    }
  }

  if (args.question) {
    // 单次提问模式：npm run start -- "问题"
    await view.header();
    await ask(args.question);
    plugins.unload();
    return;
  }

  // 交互模式：npm run start（TUI + 斜杠命令）
  await view.header(); // Logo 仅在开场流光一次，之后定格
  try {
    while (true) {
      const raw = (await readBoxedInput(
        (n) => view.setPromptFrameLines(n),
        (id) => applyModel(id),
      )).trim();
      if (!raw) continue;

      if (raw === "exit" || raw === "quit" || raw === "/exit") break;

      if (raw === "/tools" || raw === "/t") {
        view.toggleTools();
        continue;
      }
      if (raw === "/help" || raw === "/h") {
        view.help();
        continue;
      }
      if (raw === "/presets" || raw === "/list") {
        view.listPresets(presets.list(), presets.defaultId(), preset.id);
        continue;
      }
      if (raw.startsWith("/use ") || raw.startsWith("/preset ")) {
        const id = raw.split(/\s+/)[1];
        try {
          const target = presets.get(id);
          activate(target, false);
          console.log(`\n  ${dim}已切换到预设 ${reset}${target.name}${dim} (${target.id})${reset}`);
          view.presetSwitched(target, scope.model);
        } catch (e) {
          view.error((e as Error).message);
        }
        continue;
      }
      if (raw === "/model" || raw === "/mode" || raw === "model" || raw === "mode") {
        // 无参数：列出模型（带序号）
        view.listModels(MODEL_LIST.map((m) => m.id), cfg.model || "");
        continue;
      }
      // 按序号切换：model 1 / /model 1 / mode 1 —— 切到序号 1 的模型
      const modelNum = raw.match(/^\/?(?:model|mode)\s+(\d+)$/i);
      if (modelNum) {
        const idx = parseInt(modelNum[1], 10) - 1;
        if (idx >= 0 && idx < MODEL_LIST.length) applyModel(MODEL_LIST[idx].id);
        else view.error(`没有序号 ${modelNum[1]} 的模型，可用范围 1-${MODEL_LIST.length}`);
        continue;
      }
      if (raw.startsWith("/model ")) {
        // 按模型名切换（兼容旧用法）
        const id = raw.split(/\s+/)[1];
        if (MODEL_LIST.some((m) => m.id === id)) { applyModel(id); }
        else view.error(`未知模型：${id}。可用：${MODEL_LIST.map((m) => m.id).join(", ")}`);
        continue;
      }
      if (raw === "/clear") {
        messages = [{ role: "system", content: preset.systemPrompt }];
        console.log(`\n  ${dim}已清空对话上下文${reset}\n`);
        continue;
      }

      await ask(raw);
    }
  } finally {
    plugins.unload();
    view.goodbye();
  }
}

main().catch(console.error);
