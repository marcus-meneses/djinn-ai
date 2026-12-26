import { extractImageParts, isContentPartArray, type ContentPart, type Json, type ModelUsage } from '@djinn-ai/core';
import type { ActMessage, LlmModelOptions } from '../types.js';
import type { ToolDescription } from '../tools/types.js';
import { LlmModel, ModelError, type RawDecodedActResponse, type RawDecodedToolCall } from './base.js';

function toOpenAIContent(value: Json): Json {
  if (isContentPartArray(value)) {
    return value.map((part: ContentPart): Json => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (part.type === 'image') return { type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
      if (part.type === 'image_url') return { type: 'image_url', image_url: { url: part.url } };
      return {
        type: 'file',
        file: {
          filename: part.name ?? 'document',
          file_data: `data:${part.mimeType};base64,${part.data}`,
        },
      };
    });
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export class OpenAIModel extends LlmModel {
  readonly providerName = 'openai';

  constructor(options: LlmModelOptions) {
    super(options, 'https://api.openai.com/v1');
  }

  protected resolveEndpoint(base: URL, endpoint: string): string {
    const pathname = base.pathname.replace(/\/+$/, '');
    if (!pathname) return `${endpoint}/v1/chat/completions`;
    if (pathname.endsWith('/chat/completions')) return endpoint;
    if (pathname.endsWith('/chat')) return `${endpoint}/completions`;
    return `${endpoint}/chat/completions`;
  }

  protected applyAuthHeader(headers: Headers, apiKey: string): void {
    headers.set('Authorization', `Bearer ${apiKey}`);
  }

  protected buildTextRequest(system: string, user: Json, maxTokens?: number, temperature?: number): Record<string, Json> {
    return {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: toOpenAIContent(user) },
      ],
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
      ...(temperature === undefined ? {} : { temperature }),
    };
  }

  protected buildStreamTextRequest(system: string, user: Json, maxTokens?: number): Record<string, Json> {
    return {
      ...this.buildTextRequest(system, user, maxTokens),
      stream: true,
      stream_options: { include_usage: true },
    };
  }

  protected extractUsage(body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    if (!body || typeof body !== 'object' || !('usage' in body) || !body.usage || typeof body.usage !== 'object') {
      return undefined;
    }
    const u = body.usage as Record<string, unknown>;
    const hasPrompt = typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens);
    const hasCompletion = typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens);
    const hasTotal = typeof u.total_tokens === 'number' && Number.isFinite(u.total_tokens);
    if (!hasPrompt && !hasCompletion && !hasTotal) return undefined;
    const inputTokens = hasPrompt ? (u.prompt_tokens as number) : 0;
    const outputTokens = hasCompletion ? (u.completion_tokens as number) : 0;
    const totalTokens = hasTotal ? (u.total_tokens as number) : inputTokens + outputTokens;
    const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? u.prompt_tokens_details as Record<string, unknown>
      : undefined;
    const cachedTokens = details && typeof details.cached_tokens === 'number' && Number.isFinite(details.cached_tokens)
      ? details.cached_tokens
      : undefined;
    return { inputTokens, outputTokens, totalTokens, ...(cachedTokens !== undefined ? { cachedTokens } : {}) };
  }

  protected decodeTextResponse(body: unknown): { content: string; truncated: boolean } {
    const choice = this.choice(body);
    const message = this.messageFromChoice(choice);
    return {
      content: typeof message.content === 'string' ? message.content : '',
      truncated: choice.finish_reason === 'length',
    };
  }

  protected decodeStreamChunk(body: unknown): string {
    if (!body || typeof body !== 'object' || !('choices' in body) || !Array.isArray(body.choices)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
    }
    if (body.choices.length === 0) return '';
    const choice: unknown = body.choices[0];
    if (!choice || typeof choice !== 'object') {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
    }
    const delta = 'delta' in choice ? choice.delta : undefined;
    if (!delta || typeof delta !== 'object') return '';
    if ('refusal' in delta && delta.refusal) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    return 'content' in delta && typeof delta.content === 'string' ? delta.content : '';
  }

  protected buildSelectionRequest(system: string, user: string, tools: readonly { name: string; description: string }[]): Record<string, Json> {
    return {
      model: this.model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      tools: tools.map(({ name, description }) => ({
        type: 'function',
        function: {
          name,
          description,
          strict: true,
          parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        },
      })),
      tool_choice: 'required',
      parallel_tool_calls: false,
      temperature: 0,
    };
  }

  protected decodeToolCall(body: unknown): { name: string; args: unknown } {
    const message = this.messageFromChoice(this.choice(body));
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length !== 1) {
      throw new ModelError('MODEL_TOOL_CALL_MISSING', 'The assistant did not select a routing action. Please rephrase your request.');
    }
    const call: unknown = message.tool_calls[0];
    if (!call || typeof call !== 'object' || !('type' in call) || call.type !== 'function' || !('function' in call) || !call.function || typeof call.function !== 'object' || !('name' in call.function) || typeof call.function.name !== 'string' || !('arguments' in call.function) || typeof call.function.arguments !== 'string') {
      throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid routing action. Please rephrase your request.');
    }
    let args: unknown;
    try { args = JSON.parse(call.function.arguments); }
    catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid routing arguments. Please rephrase your request.'); }
    return { name: call.function.name, args };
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
    const messages: Json[] = [{ role: 'system', content: system }];
    if (actMessages && actMessages.length > 0) {
      let callSeq = 0;
      for (const entry of actMessages) {
        if (entry.role === 'user') {
          messages.push({
            role: 'user',
            content: toOpenAIContent(entry.content),
          });
        } else if (entry.role === 'assistant') {
          messages.push({ role: 'assistant', content: entry.content });
        } else if (entry.role === 'tool_batch') {
          const toolCalls: Json[] = [];
          const toolMessages: Json[] = [];
          const followUpImages: Json[] = [];
          for (const item of entry.calls) {
            callSeq += 1;
            const callId = item.callId ?? `call_${callSeq}`;
            toolCalls.push({
              id: callId,
              type: 'function',
              function: {
                name: item.tool,
                arguments: JSON.stringify(item.args),
              },
            });
            const { images, sanitized } = extractImageParts(item.result);
            toolMessages.push({
              role: 'tool',
              tool_call_id: callId,
              content: JSON.stringify(images.length > 0 ? sanitized : item.result),
            });
            for (const img of images) {
              followUpImages.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
            }
          }
          messages.push({
            role: 'assistant',
            content: null,
            tool_calls: toolCalls,
          });
          messages.push(...toolMessages);
          if (followUpImages.length > 0) {
            messages.push({
              role: 'user',
              content: [{ type: 'text', text: 'Images returned by tool call:' }, ...followUpImages],
            });
          }
        } else {
          callSeq += 1;
          const callId = entry.callId ?? `call_${callSeq}`;
          const { images, sanitized } = extractImageParts(entry.result);
          messages.push({
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: callId,
              type: 'function',
              function: {
                name: entry.tool,
                arguments: JSON.stringify(entry.args),
              },
            }],
          });
          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: JSON.stringify(images.length > 0 ? sanitized : entry.result),
          });
          if (images.length > 0) {
            messages.push({
              role: 'user',
              content: [
                { type: 'text', text: `Image(s) returned by tool "${entry.tool}":` },
                ...images.map(img => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } })),
              ],
            });
          }
        }
      }
    } else {
      messages.push({ role: 'user', content: toOpenAIContent(user) });
    }
    return {
      model: this.model,
      messages,
      tools: tools.map(({ name, description, inputSchema }) => ({
        type: 'function',
        function: {
          name,
          description,
          parameters: inputSchema,
        },
      })),
      tool_choice: requireTool ? 'required' : 'auto',
      parallel_tool_calls: allowParallelTools,
      temperature: 0,
      ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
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
      stream_options: { include_usage: true },
    };
  }

  protected decodeActResponse(body: unknown, allowParallelTools = false): RawDecodedActResponse {
    const message = this.messageFromChoice(this.choice(body));
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      if (!allowParallelTools && message.tool_calls.length !== 1) {
        throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
      }
      const decodedCalls: RawDecodedToolCall[] = [];
      for (const call of message.tool_calls as unknown[]) {
        if (!call || typeof call !== 'object' || !('type' in call) || call.type !== 'function' || !('function' in call) || !call.function || typeof call.function !== 'object' || !('name' in call.function) || typeof call.function.name !== 'string' || !('arguments' in call.function) || typeof call.function.arguments !== 'string') {
          throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
        }
        let args: unknown;
        try { args = JSON.parse(call.function.arguments); }
        catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid tool arguments. Please try again.', 502, true); }
        const callId = 'id' in call && typeof call.id === 'string' && call.id ? call.id : undefined;
        decodedCalls.push({ name: call.function.name, args, ...(callId ? { callId } : {}) });
      }
      if (decodedCalls.length === 1) {
        return { type: 'tool', ...decodedCalls[0]! };
      }
      return { type: 'tool_batch', calls: decodedCalls };
    }
    return { type: 'answer', content: typeof message.content === 'string' ? message.content : '' };
  }

  protected createActStreamDecoder(allowParallelTools = false): {
    push(chunk: unknown, onText: (text: string) => void): void;
    finish(): RawDecodedActResponse;
  } {
    const toolMap = new Map<number, { id?: string; name: string; args: string }>();
    let content = '';
    return {
      push(chunk: unknown, onText: (text: string) => void): void {
        if (!chunk || typeof chunk !== 'object' || !('choices' in chunk) || !Array.isArray(chunk.choices)) {
          throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
        }
        if (chunk.choices.length === 0) return;
        const choice: unknown = chunk.choices[0];
        if (!choice || typeof choice !== 'object') {
          throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
        }
        const delta = 'delta' in choice ? choice.delta : undefined;
        if (!delta || typeof delta !== 'object') return;
        if ('refusal' in delta && delta.refusal) {
          throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
        }
        if ('tool_calls' in delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          for (const entry of delta.tool_calls) {
            if (!entry || typeof entry !== 'object') {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
            }
            const idx = 'index' in entry && typeof entry.index === 'number' ? entry.index : 0;
            if (!allowParallelTools && idx !== 0) {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
            }
            let acc = toolMap.get(idx);
            if (!acc) {
              acc = { name: '', args: '' };
              toolMap.set(idx, acc);
            }
            if ('id' in entry && typeof entry.id === 'string' && entry.id) {
              acc.id = entry.id;
            }
            if ('function' in entry && entry.function && typeof entry.function === 'object') {
              const fn = entry.function as Record<string, unknown>;
              if (typeof fn.name === 'string') acc.name += fn.name;
              if (typeof fn.arguments === 'string') acc.args += fn.arguments;
            }
          }
          return;
        }
        if (toolMap.size === 0 && 'content' in delta && typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onText(delta.content);
        }
      },
      finish(): RawDecodedActResponse {
        if (toolMap.size > 0) {
          const ordered = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
          const calls: RawDecodedToolCall[] = [];
          for (const item of ordered) {
            if (!item.name.trim()) {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
            }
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

  private choice(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== 'object' || !('choices' in body) || !Array.isArray(body.choices) || body.choices.length !== 1) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const choice: unknown = body.choices[0];
    if (!choice || typeof choice !== 'object') {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    return choice as Record<string, unknown>;
  }

  private messageFromChoice(choice: Record<string, unknown>): Record<string, unknown> {
    if (!('message' in choice) || !choice.message || typeof choice.message !== 'object') {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    if ('refusal' in choice.message && choice.message.refusal) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    return choice.message as Record<string, unknown>;
  }
}
