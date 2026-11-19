import dotenv from "dotenv";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { runAgentLoop } from "./core/agent-loop/index.js";
import { Scope } from "./core/scope/index.js";
import { loadPlugins } from "./core/plugin/index.js";
import { PresetManager } from "./core/preset/index.js";
import { builtinToolPlugins } from "./core/tools/index.js";
import { TuiView } from "./core/tui/index.js";
import type { ChatMessage, LlmConfig } from "./core/llm/index.js";

dotenv.config();

const cfg: LlmConfig = {
  apiKey: process.env.LLM_API_KEY ?? "",
  baseUrl: process.env.LLM_BASE_URL || undefined,
  model: process.env.LLM_MODEL || undefined,
};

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

  // --list：列出所有预设（preset 插件管理的人机入口）
  if (args.list) {
    console.log("\n可用预设（preset）：");
    for (const p of presets.list()) {
      const mark = p.id === presets.defaultId() ? "  [默认]" : "";
      console.log(`  ${p.id.padEnd(14)} ${p.name}${mark}`);
      console.log(`    ${p.description}`);
      console.log(`    工具: ${p.tools.length ? p.tools.join(", ") : "无"}\n`);
    }
    return;
  }

  // 加载插件 → 得到工具注册表（对照 dsh：profile 激活插件，apply(ctx) 注册工具）
  const plugins = loadPlugins(builtinToolPlugins);
  const registered = plugins.allTools();

  // 选定 preset → 按白名单挑工具 → 组装 Scope（人设 + 工具面 + 模型）
  const preset = presets.get(args.presetId || presets.defaultId());
  const tools = presets.selectTools(preset, registered);
  const scope = new Scope(preset.systemPrompt, tools, cfg.model || preset.model || "deepseek-chat");
  const model = scope.model;

  const messages: ChatMessage[] = [{ role: "system", content: preset.systemPrompt }];
  const view = new TuiView(preset, model);

  async function ask(question: string): Promise<void> {
    messages.push({ role: "user", content: question });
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
    // 单次提问模式：npm run dev -- "问题"
    view.header();
    await ask(args.question);
    plugins.unload(); // 撤销插件注册（可逆副作用）
    return;
  }

  // 交互模式：npm run dev（TUI）
  view.header();
  console.log("输入问题开始对话，输入 exit 退出；切换预设用 --preset <id>，查看预设用 --list。\n");
  const rl = readline.createInterface({ input: stdin, output: stdout });
  while (true) {
    const q = (await rl.question(`${"\x1b[1m\x1b[32m"}你 >${"\x1b[0m"} `)).trim();
    if (!q) continue;
    if (q === "exit" || q === "quit") break;
    await ask(q);
  }
  rl.close();
  plugins.unload();
  console.log("再见。\n");
}

main().catch(console.error);
