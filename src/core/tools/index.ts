/**
 * tools：把工具声明为插件（对照 dsh：一个工具 = 一个 apply(ctx) 插件）。
 * 每个插件只负责往 ctx.tools 注册自己；具体工具实现仍在各自文件里。
 */

import type { Plugin } from "../plugin/index.js";
import type { ToolDef } from "../scope/index.js";
import { webFetchTool } from "./webFetch.js";
import { webSearchTool } from "./webSearch.js";
import { imageSearchTool } from "./imageSearch.js";

/** 内置工具插件清单。新增工具时，加一个 apply 即可，不用动主循环。 */
export const builtinToolPlugins: Plugin[] = [
  (ctx) => ctx.tools.register(webFetchTool),
  (ctx) => ctx.tools.register(webSearchTool),
  (ctx) => ctx.tools.register(imageSearchTool),
];

// 保留直接导出，方便单测与旧代码引用
export const tools: ToolDef[] = [webSearchTool, webFetchTool, imageSearchTool];
export { webSearchTool, webFetchTool, imageSearchTool };
