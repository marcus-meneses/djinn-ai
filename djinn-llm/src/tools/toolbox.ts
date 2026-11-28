import { DjinnError, type Json } from '@djinn-ai/core';
import { Mcp } from '../mcp/mcp.js';
import { CodeTool } from './code-tool.js';
import { LocalTool } from './local-tool.js';
import type { ToolCallOptions, ToolCallResult, ToolDescription } from './types.js';

/** Composes Mcp servers, LocalTool registries, and CodeTool registries into a single collision-checked tool catalog for LlmModel.act(). */
export class Toolbox {
  private readonly sources: (Mcp | LocalTool | CodeTool)[] = [];

  constructor(sources: readonly (Mcp | LocalTool | CodeTool)[] = []) {
    if (!Array.isArray(sources)) {
      throw new DjinnError('INVALID_TOOLBOX', 'Toolbox sources must be an array of Mcp, LocalTool, or CodeTool instances', 400);
    }
    for (const source of sources) {
      this.use(source);
    }
  }

  use(source: Mcp | LocalTool | CodeTool): this {
    if (!(source instanceof Mcp) && !(source instanceof LocalTool) && !(source instanceof CodeTool)) {
      throw new DjinnError('INVALID_TOOLBOX', 'Toolbox source must be an Mcp, LocalTool, or CodeTool instance', 400);
    }
    if (this.sources.includes(source)) return this;
    const existing = new Set(this.collectNames());
    for (const tool of source.list()) {
      if (existing.has(tool.name)) {
        throw new DjinnError('TOOL_EXISTS', `Tool "${tool.name}" is already present in this toolbox`, 409);
      }
      existing.add(tool.name);
    }
    this.sources.push(source);
    return this;
  }

  has(name: string): boolean {
    if (typeof name !== 'string' || !name) return false;
    return this.sources.some(source => source.has(name));
  }

  describe(name: string): ToolDescription {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('TOOL_NOT_FOUND', 'Tool name must be a nonempty string', 404);
    }
    for (const source of this.sources) {
      if (source.has(name)) return source.describe(name);
    }
    throw new DjinnError('TOOL_NOT_FOUND', `Unknown tool "${name}"`, 404);
  }

  list(): ToolDescription[] {
    const seen = new Set<string>();
    const descriptions: ToolDescription[] = [];
    for (const source of this.sources) {
      for (const tool of source.list()) {
        if (seen.has(tool.name)) {
          throw new DjinnError('TOOL_EXISTS', `Duplicate tool "${tool.name}" found across toolbox sources`, 409);
        }
        seen.add(tool.name);
        descriptions.push(tool);
      }
    }
    return descriptions;
  }

  async call(name: string, args: Record<string, Json> = {}, options: ToolCallOptions = {}): Promise<ToolCallResult> {
    if (typeof name !== 'string' || !name) {
      throw new DjinnError('TOOL_NOT_FOUND', 'Tool name must be a nonempty string', 404);
    }
    for (const source of this.sources) {
      if (source.has(name)) {
        return source.call(name, args, options);
      }
    }
    throw new DjinnError('TOOL_NOT_FOUND', `Unknown tool "${name}"`, 404);
  }

  private collectNames(): string[] {
    return this.sources.flatMap(source => source.list().map(tool => tool.name));
  }
}
