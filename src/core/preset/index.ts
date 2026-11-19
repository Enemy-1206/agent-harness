/**
 * preset：对照 dsh 里的"Agent 预设（preset）"机制。
 *
 * dsh 一个 preset 把几类配置绑在一起：人设提示词 + 工具白名单 + 运行时配置；
 * 创建会话时选哪个 preset，就决定了这轮 Agent 能用哪些工具、以什么人设工作。
 * 这里用 presets.json 配置驱动实现同样的思路：
 *   - 切换 preset = 换一套 Scope（人设 + 工具面 + 模型），主循环无需改动
 *   - 工具白名单在"注册后的工具集"上过滤，只有列入白名单的工具才注入模型
 *
 * 数据流：presets.json → PresetManager.selectTools() → 过滤后的 ToolDef[] → Scope
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { ToolDef } from "../scope/index.js";

export interface PresetConfig {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  /** 工具白名单：空数组 = 不加载任何工具；"*" = 全部工具；否则只注入列出的名字 */
  tools: string[];
  /** 可选：模型覆盖 */
  model?: string;
}

interface PresetsFile {
  default: string;
  presets: PresetConfig[];
}

export class PresetManager {
  private file: PresetsFile;

  constructor(configPath: string) {
    this.file = JSON.parse(readFileSync(configPath, "utf-8")) as PresetsFile;
    if (!Array.isArray(this.file.presets) || this.file.presets.length === 0) {
      throw new Error("presets.json 里没有可用预设");
    }
  }

  /** 从项目根目录的 presets.json 加载（tsx 直接跑 src/ 与 tsc 跑 dist/ 都能找到） */
  static fromDefault(): PresetManager {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(here, "presets.json"),
      join(here, "..", "presets.json"),
      join(process.cwd(), "presets.json"),
    ];
    for (const p of candidates) {
      try {
        return new PresetManager(p);
      } catch {
        /* 继续找下一个候选路径 */
      }
    }
    throw new Error("找不到 presets.json（已尝试：" + candidates.join(", ") + "）");
  }

  list(): PresetConfig[] {
    return this.file.presets;
  }

  defaultId(): string {
    return this.file.default;
  }

  get(id: string): PresetConfig {
    const preset = this.file.presets.find((p) => p.id === id);
    if (!preset) {
      throw new Error(`未知预设 "${id}"，可用：${this.file.presets.map((p) => p.id).join(", ")}`);
    }
    return preset;
  }

  /**
   * 按白名单从已注册工具里挑出本 preset 可用的工具。
   * 对照 dsh preset 的"工具 scope 白名单模式"。
   */
  selectTools(preset: PresetConfig, registered: ToolDef[]): ToolDef[] {
    if (!Array.isArray(preset.tools) || preset.tools.includes("*")) {
      return registered;
    }
    const allow = new Set(preset.tools);
    return registered.filter((t) => allow.has(t.name));
  }
}
