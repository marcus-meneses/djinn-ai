import { DjinnError, runWithScope, type Json } from '@djinn-ai/core';
import { Mcp, Tool } from '../mcp/mcp.js';
import { CodeTool } from './code-tool.js';
import { LocalTool } from './local-tool.js';
import {
  validateScopeNames,
  type ToolCallOptions,
  type ToolCallResult,
  type ToolDescription,
} from './types.js';

export type RegisteredTool = CodeTool | LocalTool | Tool;
export type ToolboxEntry = RegisteredTool | Mcp;

function isRegisteredTool(value: unknown): value is RegisteredTool {
  return value instanceof CodeTool || value instanceof LocalTool || value instanceof Tool;
}

/**
 * Composes individual CodeTool, LocalTool, and MCP Tool instances (or whole Mcp servers)
 * into a single collision-checked tool catalog with immutable enable/disable scoping.
 */
export class Toolbox {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(entries: readonly ToolboxEntry[] = []) {
    if (!Array.isArray(entries)) {
      throw new DjinnError(
        'INVALID_TOOLBOX',
        'Toolbox entries must be an array of CodeTool, LocalTool, Tool, or Mcp instances',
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

  /** Registers a single tool (CodeTool, LocalTool, or MCP Tool) or unpacks all tools from an Mcp server. */
  register(entry: ToolboxEntry): this {
    if (entry instanceof Mcp) {
      const incoming = entry.tools();
      for (const tool of incoming) {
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

    if (isRegisteredTool(entry)) {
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
      'Toolbox entry must be a CodeTool, LocalTool, Tool, or Mcp instance',
      400,
    );
  }

  /** Alias for register(). */
  use(entry: ToolboxEntry): this {
    return this.register(entry);
  }

  has(name: string): boolean {
    return typeof name === 'string' && this.tools.has(name);
  }

  get(name: string): RegisteredTool {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('TOOL_NOT_FOUND', 'Tool name must be a nonempty string', 404);
    }
    const tool = this.tools.get(name);
    if (!tool) {
      throw new DjinnError('TOOL_NOT_FOUND', `Unknown tool "${name}"`, 404);
    }
    return tool;
  }

  describe(name: string): ToolDescription {
    return this.get(name).describe();
  }

  list(): ToolDescription[] {
    return [...this.tools.values()].map(tool => tool.describe());
  }

  /** Allowlist: returns a new Toolbox containing only the named tools. */
  enable(names: readonly string[]): Toolbox {
    const allowed = validateScopeNames(name => this.has(name), 'enable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(tool => allowed.has(tool.name));
    return Toolbox.fromTools(filtered);
  }

  /** Denylist: returns a new Toolbox containing all tools except the named ones. */
  disable(names: readonly string[]): Toolbox {
    const blocked = validateScopeNames(name => this.has(name), 'disable', names, 'TOOL_NOT_FOUND');
    const filtered = [...this.tools.values()].filter(tool => !blocked.has(tool.name));
    return Toolbox.fromTools(filtered);
  }

  async call(name: string, args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    const tool = this.get(name);
    if (options.signal !== undefined || options.locals !== undefined) {
      return runWithScope({ signal: options.signal, locals: options.locals }, ({ signal }) =>
        tool.call(args, { ...options, signal }),
      );
    }
    return tool.call(args, options);
  }
}
