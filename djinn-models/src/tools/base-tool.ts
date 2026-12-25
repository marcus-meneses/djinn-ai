import type { Json } from '@djinn-ai/core';
import type { ToolCallOptions, ToolCallResult, ToolDescription } from './types.js';

export interface ToolAsyncCompleteContext {
  readonly jobId: string;
  readonly args: Record<string, Json>;
}

export type ToolAsyncCompleteHandler = (
  result: ToolCallResult,
  context: ToolAsyncCompleteContext,
) => void | Promise<void>;

/**
 * Abstract base class for all Djinn tools (`CodeTool`, `LocalTool`, `@djinn-ai/mcp` `Tool`, etc.).
 * Enables `Toolbox` to compose tools from any package without circular dependencies.
 */
export abstract class BaseTool {
  abstract readonly name: string;
  abstract readonly description: string;
  readonly suspend?: boolean;
  readonly async?: boolean;
  abstract describe(): ToolDescription;
  abstract call(args: Record<string, Json>, options?: ToolCallOptions): Promise<ToolCallResult>;
  drain?(): Promise<void>;
}

/**
 * Abstract base class for multi-tool providers (such as `@djinn-ai/mcp`'s `Mcp` client)
 * that unpack into a `Toolbox` via `tools()`.
 */
export abstract class ToolProvider {
  abstract tools(): BaseTool[];
}
