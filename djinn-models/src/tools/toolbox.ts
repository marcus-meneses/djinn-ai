import { DjinnError, runWithScope, type Json } from '@djinn-ai/core';
import { BaseTool, ToolProvider } from './base-tool.js';
import {
  validateScopeNames,
  type ToolCallOptions,
  type ToolCallResult,
  type ToolDescription,
} from './types.js';

export type RegisteredTool = BaseTool;
export type ToolboxEntry = BaseTool | ToolProvider;

/**
 * Composes individual BaseTool instances (CodeTool, LocalTool, MCP Tool, etc.) or multi-tool
 * ToolProvider instances (such as Mcp) into a single collision-checked tool catalog with immutable enable/disable scoping.
 */
export class Toolbox {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(entries: readonly ToolboxEntry[] = []) {
    if (!Array.isArray(entries)) {
      throw new DjinnError(
        'INVALID_TOOLBOX',
        'Toolbox entries must be an array of BaseTool or ToolProvider instances',
        400,
      );
    }
    for (const entry of entries) {
      this.register(entry);
    }
  }

  private static fromTools(tools: readonly RegisteredTool[]): Toolbox {
    const instance = new Toolbox();
    for (const tool of tools) {
      instance.tools.set(tool.name, tool);
    }
    return instance;
  }

  /** Registers a single BaseTool or unpacks all tools from a ToolProvider (e.g., Mcp). */
  register(entry: ToolboxEntry): this {
    if (entry instanceof ToolProvider) {
      const incoming = entry.tools();
      for (const tool of incoming) {
        if (!(tool instanceof BaseTool)) {
          throw new DjinnError('INVALID_TOOLBOX', 'ToolProvider.tools() must return BaseTool instances', 400);
        }
        const existing = this.tools.get(tool.name);
        if (existing && existing !== tool) {
          throw new DjinnError('TOOL_EXISTS', `Tool "${tool.name}" is already present in this toolbox`, 409);
        }
      }
      for (const tool of incoming) {
        this.tools.set(tool.name, tool);
      }
      return this;
    }

    if (entry instanceof BaseTool) {
      const existing = this.tools.get(entry.name);
      if (existing === entry) return this;
      if (existing) {
        throw new DjinnError('TOOL_EXISTS', `Tool "${entry.name}" is already present in this toolbox`, 409);
      }
      this.tools.set(entry.name, entry);
      return this;
    }

    throw new DjinnError(
      'INVALID_TOOLBOX',
      'Toolbox entry must be a BaseTool or ToolProvider instance',
      400,
    );
  }

  /** Alias for register(). */
  use(entry: ToolboxEntry): this {
    return this.register(entry);
  }

  /** Alias for register(). */
  add(entry: ToolboxEntry): this {
    return this.register(entry);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): RegisteredTool {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new DjinnError('TOOL_NOT_FOUND', `Tool "${name}" is not registered in this toolbox`, 404);
    }
    return tool;
  }

  describe(name: string): ToolDescription {
    return this.get(name).describe();
  }

  list(): ToolDescription[] {
    return [...this.tools.values()].map(tool => tool.describe());
  }

  /** Returns a new immutable Toolbox view restricted to the named tools (allowlist). */
  enable(names: readonly string[]): Toolbox {
    const allowed = validateScopeNames(name => this.tools.has(name), 'enable', names, 'TOOL_NOT_FOUND');
    return Toolbox.fromTools([...this.tools.values()].filter(tool => allowed.has(tool.name)));
  }

  /** Returns a new immutable Toolbox view excluding the named tools (denylist). */
  disable(names: readonly string[]): Toolbox {
    const blocked = validateScopeNames(name => this.tools.has(name), 'disable', names, 'TOOL_NOT_FOUND');
    return Toolbox.fromTools([...this.tools.values()].filter(tool => !blocked.has(tool.name)));
  }

  /** Awaits all in-flight `async: true` tool executions registered in this toolbox. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tools.values()].map(tool => tool.drain?.()));
  }

  async call(name: string, args: Record<string, Json>, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    const tool = this.get(name);
    if (options.locals !== undefined) {
      return runWithScope({ locals: options.locals, signal: options.signal }, () => tool.call(args, options));
    }
    return tool.call(args, options);
  }
}
