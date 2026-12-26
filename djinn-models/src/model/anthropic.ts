import { DjinnError, extractImageParts, isContentPartArray, type ContentPart, type Json, type ModelUsage } from '@djinn-ai/core';
import type { ActMessage, AnthropicModelOptions } from '../types.js';
import type { ToolDescription } from '../tools/types.js';
import { LlmModel, ModelError, type RawDecodedActResponse, type RawDecodedToolCall } from './base.js';

function toAnthropicBlocks(value: Json): Json[] {
  if (isContentPartArray(value)) {
    return value.map((part: ContentPart): Json => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'image') {
        return { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.data } };
      }
      if (part.type === 'image_url') {
        return { type: 'image', source: { type: 'url', url: part.url } };
      }
      return { type: 'document', source: { type: 'base64', media_type: part.mimeType, data: part.data } };
    });
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return [{ type: 'text', text }];
}

function toAnthropicToolResultContent(result: Json): Json {
  const { images, sanitized } = extractImageParts(result);
  if (images.length === 0) return JSON.stringify(result);
  return [
    { type: 'text', text: JSON.stringify(sanitized) },
    ...images.map(img => ({
      type: 'image',
      source: { type: 'base64', media_type: img.mimeType, data: img.data },
    })),
  ];
}

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;
const EPHEMERAL_CACHE_CONTROL: Json = { type: 'ephemeral' };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: Json[];
}

function pushAnthropicMessage(messages: AnthropicMessage[], role: 'user' | 'assistant', blocks: Json[]): void {
  const prev = messages.at(-1);
  if (prev && prev.role === role) {
    prev.content.push(...blocks);
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

export class AnthropicModel extends LlmModel {
  readonly providerName = 'anthropic';
  private readonly promptCache: boolean;

  constructor(options: AnthropicModelOptions) {
    super(options, 'https://api.anthropic.com/v1');
    if (options.promptCache !== undefined && typeof options.promptCache !== 'boolean') {
      throw new DjinnError('INVALID_MODEL', 'AnthropicModel promptCache must be a boolean', 400);
    }
    this.promptCache = options.promptCache ?? true;
    if (!this.headers.has('anthropic-version')) {
      this.headers.set('anthropic-version', DEFAULT_ANTHROPIC_VERSION);
    }
  }

  protected resolveEndpoint(base: URL, endpoint: string): string {
    const pathname = base.pathname.replace(/\/+$/, '');
    if (!pathname) return `${endpoint}/v1/messages`;
    if (pathname.endsWith('/messages')) return endpoint;
    return `${endpoint}/messages`;
  }

  protected applyAuthHeader(headers: Headers, apiKey: string): void {
    headers.set('x-api-key', apiKey);
  }

  protected buildTextRequest(system: string, user: Json, maxTokens?: number, temperature?: number): Record<string, Json> {
    return {
      model: this.model,
      max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
      system,
      messages: [{ role: 'user', content: isContentPartArray(user) ? toAnthropicBlocks(user) : (typeof user === 'string' ? user : JSON.stringify(user)) }],
      ...(temperature === undefined ? {} : { temperature }),
    };
  }

  protected buildStreamTextRequest(system: string, user: Json, maxTokens?: number): Record<string, Json> {
    return {
      ...this.buildTextRequest(system, user, maxTokens),
      stream: true,
    };
  }

  protected extractUsage(body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const record = body as Record<string, unknown>;
    const source =
      record.usage && typeof record.usage === 'object' && !Array.isArray(record.usage)
        ? (record.usage as Record<string, unknown>)
        : record.type === 'message_start' &&
            record.message &&
            typeof record.message === 'object' &&
            !Array.isArray(record.message) &&
            'usage' in record.message &&
            record.message.usage &&
            typeof record.message.usage === 'object'
          ? (record.message.usage as Record<string, unknown>)
          : undefined;
    if (!source) return undefined;
    const hasInput = typeof source.input_tokens === 'number' && Number.isFinite(source.input_tokens);
    const hasOutput = typeof source.output_tokens === 'number' && Number.isFinite(source.output_tokens);
    if (!hasInput && !hasOutput) return undefined;
    const inputTokens = hasInput ? (source.input_tokens as number) : 0;
    const outputTokens = hasOutput ? (source.output_tokens as number) : 0;
    const cachedTokens =
      typeof source.cache_read_input_tokens === 'number' && Number.isFinite(source.cache_read_input_tokens)
        ? source.cache_read_input_tokens
        : undefined;
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
  }

  protected decodeTextResponse(body: unknown): { content: string; truncated: boolean } {
    const record = this.messageObject(body);
    const blocks = this.contentBlocks(record);
    const content = blocks
      .filter((block): block is Record<string, unknown> & { text: string } => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
    return {
      content,
      truncated: record.stop_reason === 'max_tokens',
    };
  }

  protected decodeStreamChunk(body: unknown): string {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
    }
    const event = body as Record<string, unknown>;
    if (event.type === 'error') {
      throw new ModelError('MODEL_UNAVAILABLE', 'The assistant stream reported an error. Please try again.', 502, true);
    }
    if (event.type === 'message_delta' && event.delta && typeof event.delta === 'object') {
      const delta = event.delta as Record<string, unknown>;
      if (delta.stop_reason === 'refusal') {
        throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
      }
      return '';
    }
    if (event.type === 'content_block_delta' && event.delta && typeof event.delta === 'object') {
      const delta = event.delta as Record<string, unknown>;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        return delta.text;
      }
    }
    return '';
  }

  protected buildSelectionRequest(system: string, user: string, tools: readonly { name: string; description: string }[]): Record<string, Json> {
    const toolDefs: Record<string, Json>[] = tools.map(({ name, description }) => ({
      name,
      description,
      input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    }));
    if (this.promptCache && toolDefs.length > 0) {
      toolDefs[toolDefs.length - 1]!.cache_control = EPHEMERAL_CACHE_CONTROL;
    }
    const maxTokens = this.effectiveMaxOutputTokens !== undefined
      ? Math.min(1024, this.effectiveMaxOutputTokens)
      : 1024;
    return {
      model: this.model,
      max_tokens: maxTokens,
      system: this.promptCache
        ? [{ type: 'text', text: system, cache_control: EPHEMERAL_CACHE_CONTROL }]
        : system,
      messages: [{ role: 'user', content: user }],
      tools: toolDefs,
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
      temperature: 0,
    };
  }

  protected decodeToolCall(body: unknown): { name: string; args: unknown } {
    const blocks = this.contentBlocks(this.messageObject(body));
    const calls = blocks.filter(block => block.type === 'tool_use');
    if (calls.length !== 1) {
      throw new ModelError('MODEL_TOOL_CALL_MISSING', 'The assistant did not select a routing action. Please rephrase your request.');
    }
    const call = calls[0]!;
    if (typeof call.name !== 'string' || !call.name.trim()) {
      throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid routing action. Please rephrase your request.');
    }
    const args: unknown = call.input !== undefined ? call.input : {};
    return { name: call.name, args };
  }

  protected buildActRequest(
    system: string,
    user: Json,
    tools: readonly ToolDescription[],
    requireTool: boolean,
    actMessages?: readonly ActMessage[],
    maxTokens?: number,
    allowParallelTools = false,
  ): Record<string, Json> {
    const messages: AnthropicMessage[] = [];
    if (actMessages && actMessages.length > 0) {
      let callSeq = 0;
      for (const entry of actMessages) {
        if (entry.role === 'user') {
          pushAnthropicMessage(messages, 'user', toAnthropicBlocks(entry.content));
        } else if (entry.role === 'assistant') {
          pushAnthropicMessage(messages, 'assistant', [{ type: 'text', text: entry.content }]);
        } else if (entry.role === 'tool_batch') {
          const useBlocks: Json[] = [];
          const resultBlocks: Json[] = [];
          for (const item of entry.calls) {
            callSeq += 1;
            const callId = item.callId ?? `toolu_${callSeq}`;
            useBlocks.push({
              type: 'tool_use',
              id: callId,
              name: item.tool,
              input: item.args,
            });
            resultBlocks.push({
              type: 'tool_result',
              tool_use_id: callId,
              content: toAnthropicToolResultContent(item.result),
            });
          }
          pushAnthropicMessage(messages, 'assistant', useBlocks);
          pushAnthropicMessage(messages, 'user', resultBlocks);
        } else {
          callSeq += 1;
          const callId = entry.callId ?? `toolu_${callSeq}`;
          pushAnthropicMessage(messages, 'assistant', [{
            type: 'tool_use',
            id: callId,
            name: entry.tool,
            input: entry.args,
          }]);
          pushAnthropicMessage(messages, 'user', [{
            type: 'tool_result',
            tool_use_id: callId,
            content: toAnthropicToolResultContent(entry.result),
          }]);
        }
      }
    } else {
      messages.push({ role: 'user', content: toAnthropicBlocks(user) });
    }
    const toolDefs: Record<string, Json>[] = tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      input_schema: inputSchema,
    }));
    if (this.promptCache) {
      if (toolDefs.length > 0) {
        toolDefs[toolDefs.length - 1]!.cache_control = EPHEMERAL_CACHE_CONTROL;
      }
      const lastMessage = messages.at(-1);
      const lastBlock = lastMessage?.content.at(-1);
      if (lastBlock && typeof lastBlock === 'object' && !Array.isArray(lastBlock)) {
        (lastBlock as Record<string, Json>).cache_control = EPHEMERAL_CACHE_CONTROL;
      }
    }
    return {
      model: this.model,
      max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
      system: this.promptCache
        ? [{ type: 'text', text: system, cache_control: EPHEMERAL_CACHE_CONTROL }]
        : system,
      messages: messages as unknown as Json[],
      tools: toolDefs,
      tool_choice: allowParallelTools
        ? { type: requireTool ? 'any' : 'auto' }
        : { type: requireTool ? 'any' : 'auto', disable_parallel_tool_use: true },
      temperature: 0,
    };
  }

  protected buildStreamActRequest(
    system: string,
    user: Json,
    tools: readonly ToolDescription[],
    requireTool: boolean,
    actMessages?: readonly ActMessage[],
    maxTokens?: number,
    allowParallelTools = false,
  ): Record<string, Json> {
    return {
      ...this.buildActRequest(system, user, tools, requireTool, actMessages, maxTokens, allowParallelTools),
      stream: true,
    };
  }

  protected decodeActResponse(body: unknown, allowParallelTools = false): RawDecodedActResponse {
    const blocks = this.contentBlocks(this.messageObject(body));
    const calls = blocks.filter(block => block.type === 'tool_use');
    if (calls.length > 0) {
      if (!allowParallelTools && calls.length !== 1) {
        throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
      }
      const decodedCalls: RawDecodedToolCall[] = [];
      for (const call of calls) {
        if (typeof call.name !== 'string' || !call.name.trim()) {
          throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
        }
        const args: unknown = call.input !== undefined ? call.input : {};
        const callId = typeof call.id === 'string' && call.id ? call.id : undefined;
        decodedCalls.push({ name: call.name, args, ...(callId ? { callId } : {}) });
      }
      if (decodedCalls.length === 1) {
        return { type: 'tool', ...decodedCalls[0]! };
      }
      return { type: 'tool_batch', calls: decodedCalls };
    }
    const content = blocks
      .filter((block): block is Record<string, unknown> & { text: string } => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('');
    return { type: 'answer', content };
  }

  protected createActStreamDecoder(allowParallelTools = false): {
    push(chunk: unknown, onText: (text: string) => void): void;
    finish(): RawDecodedActResponse;
  } {
    const toolMap = new Map<number, { name: string; id?: string; args: string }>();
    let activeToolIndex: number | null = null;
    let nextFallbackIndex = 0;
    let content = '';
    return {
      push(chunk: unknown, onText: (text: string) => void): void {
        if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
          throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
        }
        const event = chunk as Record<string, unknown>;
        if (event.type === 'error') {
          throw new ModelError('MODEL_UNAVAILABLE', 'The assistant stream reported an error. Please try again.', 502, true);
        }
        if (event.type === 'message_delta' && event.delta && typeof event.delta === 'object') {
          const delta = event.delta as Record<string, unknown>;
          if (delta.stop_reason === 'refusal') {
            throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
          }
          return;
        }
        if (event.type === 'content_block_start' && event.content_block && typeof event.content_block === 'object') {
          const block = event.content_block as Record<string, unknown>;
          if (block.type === 'tool_use') {
            if (!allowParallelTools && toolMap.size > 0) {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
            }
            if (typeof block.name !== 'string' || !block.name.trim()) {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
            }
            const idx = typeof event.index === 'number' ? event.index : nextFallbackIndex++;
            const id = typeof block.id === 'string' && block.id ? block.id : undefined;
            toolMap.set(idx, { name: block.name, ...(id ? { id } : {}), args: '' });
            activeToolIndex = idx;
          }
          return;
        }
        if (event.type === 'content_block_delta' && event.delta && typeof event.delta === 'object') {
          const delta = event.delta as Record<string, unknown>;
          if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const idx = typeof event.index === 'number' ? event.index : activeToolIndex;
            const target = idx !== null ? toolMap.get(idx) : undefined;
            if (target) target.args += delta.partial_json;
            return;
          }
          if (toolMap.size === 0 && delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            content += delta.text;
            onText(delta.text);
          }
        }
      },
      finish(): RawDecodedActResponse {
        if (toolMap.size > 0) {
          const ordered = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
          const calls: RawDecodedToolCall[] = [];
          for (const item of ordered) {
            let args: unknown;
            try { args = JSON.parse(item.args.trim() ? item.args : '{}'); }
            catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid tool arguments. Please try again.', 502, true); }
            calls.push({ name: item.name, args, ...(item.id ? { callId: item.id } : {}) });
          }
          if (calls.length === 1) return { type: 'tool', ...calls[0]! };
          return { type: 'tool_batch', calls };
        }
        return { type: 'answer', content };
      },
    };
  }

  private messageObject(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const record = body as Record<string, unknown>;
    if (record.stop_reason === 'refusal') {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    return record;
  }

  private contentBlocks(record: Record<string, unknown>): Record<string, unknown>[] {
    if (!Array.isArray(record.content)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const blocks: Record<string, unknown>[] = [];
    for (const block of record.content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) {
        throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
      }
      blocks.push(block as Record<string, unknown>);
    }
    return blocks;
  }
}
