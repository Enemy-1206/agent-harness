/**
 * scope：一次 Agent 运行的"配置作用域"——系统提示词、工具集、模型参数。
 * 由 preset 决定装哪些工具进来，换一个 preset 就得到一个行为不同的 Agent。
 */

export type ToolHandler = (args: Record<string, unknown>) => Promise<string> | string;

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: ToolHandler;
}

export class Scope {
  constructor(
    public systemPrompt: string,
    public tools: ToolDef[] = [],
    public model: string = "deepseek-chat",
  ) {}

  /** 转成 OpenAI function-calling 需要的工具描述格式 */
  toOpenAITools(): unknown[] {
    return this.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  getTool(name: string): ToolDef | undefined {
    return this.tools.find((t) => t.name === name);
  }
}
