/**
 * plugin：极简插件上下文，对照 dsh 底层的 Cordis ctx。
 *
 * dsh 的核心理念是"万物皆插件"：每个插件导出 apply(ctx)，向共享 ctx 注册能力；
 * 注册是可逆副作用，插件卸载时自动清理。这里只实现"工具注册表"这一面，
 * 让工具以插件形式挂上来，而不是硬编码在数组里。
 *
 *   dsh:  apply(ctx) { ctx.tools.register('web_search', impl) }
 *   本项目: (ctx) => ctx.tools.register(webSearchTool)
 */

import type { ToolDef } from "../scope/index.js";

/** 插件 = 接收 ctx、做注册、可选返回清理函数的函数 */
export type Plugin = (ctx: PluginContext) => void | (() => void);

/** 工具注册表：register 返回注销函数，实现可逆副作用 */
class ToolRegistry {
  private tools = new Map<string, ToolDef>();

  register(tool: ToolDef): () => void {
    if (this.tools.has(tool.name)) {
      throw new Error(`工具 "${tool.name}" 已注册`);
    }
    this.tools.set(tool.name, tool);
    // 返回 cleanup：卸载插件时把注册撤销
    return () => {
      this.tools.delete(tool.name);
    };
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

  list(): ToolDef[] {
    return [...this.tools.values()];
  }
}

export interface PluginContext {
  tools: ToolRegistry;
}

export interface LoadedPlugins {
  getTool: (name: string) => ToolDef | undefined;
  allTools: () => ToolDef[];
  toolNames: () => string[];
  /** 逆序执行所有 cleanup，撤销注册 */
  unload: () => void;
}

/**
 * 依次 apply 所有插件，收集各自的 cleanup。
 * 对照 dsh：profile 里列出哪些插件 bundle 激活，按序 apply。
 */
export function loadPlugins(plugins: Plugin[]): LoadedPlugins {
  const tools = new ToolRegistry();
  const ctx: PluginContext = { tools };
  const cleanups: Array<() => void> = [];

  for (const apply of plugins) {
    const cleanup = apply(ctx);
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }

  return {
    getTool: (name) => tools.get(name),
    allTools: () => tools.list(),
    toolNames: () => [...tools.list()].map((t) => t.name),
    unload: () => cleanups.reverse().forEach((fn) => fn()),
  };
}
