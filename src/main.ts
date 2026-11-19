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

dotenv.config();

const cfg: LlmConfig = {
  apiKey: process.env.LLM_API_KEY ?? "",
  baseUrl: process.env.LLM_BASE_URL || undefined,
  model: process.env.LLM_MODEL || undefined,
};

const C = "\x1b[";
const dim = `${C}2m`;
const reset = `${C}0m`;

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

  async function ask(question: string): Promise<void> {
    messages.push({ role: "user", content: question });
    view.resetRound();
    view.userPrompt(question);
    try {
      const answer = await runAgentLoop(messages, scope, cfg, (e) => view.onEvent(e));
      view.answer(answer);
      view.statusBar();
    } catch (e) {
      view.error((e as Error).message);
    }
  }

  if (args.question) {
    // 单次提问模式：npm run start -- "问题"
    view.header();
    await ask(args.question);
    plugins.unload();
    return;
  }

  // 交互模式：npm run start（TUI + 斜杠命令）
  view.header();
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const prompt = `${C}1m${C}92m❯${reset} `;
  try {
    while (true) {
      const raw = (await rl.question(prompt)).trim();
      if (!raw) continue;

      if (raw === "exit" || raw === "quit" || raw === "/exit") break;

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
      if (raw === "/clear") {
        messages = [{ role: "system", content: preset.systemPrompt }];
        console.log(`\n  ${dim}已清空对话上下文${reset}\n`);
        continue;
      }

      await ask(raw);
    }
  } finally {
    rl.close();
    plugins.unload();
    view.goodbye();
  }
}

main().catch(console.error);
