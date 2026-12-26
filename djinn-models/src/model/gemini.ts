import { extractImageParts, isContentPartArray, type ContentPart, type Json, type ModelUsage } from '@djinn-ai/core';
import type { ActMessage, LlmModelOptions } from '../types.js';
import type { ToolDescription } from '../tools/types.js';
import { LlmModel, ModelError, type RawDecodedActResponse, type RawDecodedToolCall } from './base.js';

function toGeminiParts(value: Json): Json[] {
  if (isContentPartArray(value)) {
    return value.map((part: ContentPart): Json => {
      if (part.type === 'text') return { text: part.text };
      if (part.type === 'image' || part.type === 'file') {
        return { inlineData: { mimeType: part.mimeType, data: part.data } };
      }
      return { fileData: { fileUri: part.url, mimeType: 'image/*' } };
    });
  }
  return [{ text: typeof value === 'string' ? value : JSON.stringify(value) }];
}

const GEMINI_REFUSAL_REASONS = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY']);

function sanitizeGeminiSchema(value: Json): Json {
  if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, Json> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '$schema' || key === 'additionalProperties') continue;
    result[key] = sanitizeGeminiSchema(entry);
  }
  return result;
}

export class GeminiModel extends LlmModel {
  readonly providerName = 'gemini';

  constructor(options: LlmModelOptions) {
    super(options, 'https://generativelanguage.googleapis.com/v1beta');
  }

  protected resolveEndpoint(base: URL, endpoint: string, model: string): string {
    const modelId = model.trim().replace(/^\/?models\/+/i, '').replace(/:generateContent\/?$/i, '').replace(/^\/+|\/+$/g, '');
    if (!modelId) throw new Error('Invalid Gemini model ID');
    const pathname = base.pathname.replace(/\/+$/, '');
    if (!pathname) return `${endpoint}/v1beta/models/${modelId}:generateContent`;
    if (/:generateContent$/i.test(pathname)) return `${endpoint.slice(0, -':generateContent'.length)}:generateContent`;
    if (pathname.endsWith('/models')) return `${endpoint}/${modelId}:generateContent`;
    if (/\/models\/[^/]+$/i.test(pathname)) return `${endpoint}:generateContent`;
    return `${endpoint}/models/${modelId}:generateContent`;
  }

  protected override resolveStreamEndpoint(): string {
    return this.endpoint.replace(/:generateContent$/i, ':streamGenerateContent?alt=sse');
  }

  protected applyAuthHeader(headers: Headers, apiKey: string): void {
    headers.set('x-goog-api-key', apiKey);
  }

  protected buildTextRequest(system: string, user: Json, maxTokens?: number, temperature?: number): Record<string, Json> {
    const generationConfig: Record<string, Json> = {};
    if (maxTokens !== undefined) generationConfig.maxOutputTokens = maxTokens;
    if (temperature !== undefined) generationConfig.temperature = temperature;
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: toGeminiParts(user) }],
      ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
    };
  }

  protected buildStreamTextRequest(system: string, user: Json, maxTokens?: number): Record<string, Json> {
    return this.buildTextRequest(system, user, maxTokens);
  }

  protected extractUsage(body: unknown): Omit<ModelUsage, 'latencyMs'> | undefined {
    if (!body || typeof body !== 'object' || !('usageMetadata' in body) || !body.usageMetadata || typeof body.usageMetadata !== 'object') {
      return undefined;
    }
    const u = body.usageMetadata as Record<string, unknown>;
    const hasPrompt = typeof u.promptTokenCount === 'number' && Number.isFinite(u.promptTokenCount);
    const hasCandidates = typeof u.candidatesTokenCount === 'number' && Number.isFinite(u.candidatesTokenCount);
    const hasTotal = typeof u.totalTokenCount === 'number' && Number.isFinite(u.totalTokenCount);
    if (!hasPrompt && !hasCandidates && !hasTotal) return undefined;
    const inputTokens = hasPrompt ? (u.promptTokenCount as number) : 0;
    const outputTokens = hasCandidates ? (u.candidatesTokenCount as number) : 0;
    const totalTokens = hasTotal ? (u.totalTokenCount as number) : inputTokens + outputTokens;
    const cachedTokens = typeof u.cachedContentTokenCount === 'number' && Number.isFinite(u.cachedContentTokenCount)
      ? u.cachedContentTokenCount
      : undefined;
    return { inputTokens, outputTokens, totalTokens, ...(cachedTokens !== undefined ? { cachedTokens } : {}) };
  }

  protected decodeTextResponse(body: unknown): { content: string; truncated: boolean } {
    const candidate = this.candidate(body);
    const parts = this.partsFromCandidate(candidate);
    const content = parts
      .filter((part): part is Record<string, unknown> & { text: string } => part.thought !== true && typeof part.text === 'string')
      .map(part => part.text)
      .join('');
    return {
      content,
      truncated: candidate.finishReason === 'MAX_TOKENS',
    };
  }

  protected decodeStreamChunk(body: unknown): string {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
    }
    if ('promptFeedback' in body && body.promptFeedback && typeof body.promptFeedback === 'object' && 'blockReason' in body.promptFeedback && body.promptFeedback.blockReason) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    if (!('candidates' in body) || !Array.isArray(body.candidates) || body.candidates.length === 0) return '';
    const candidate: unknown = body.candidates[0];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
    }
    if ('finishReason' in candidate && typeof candidate.finishReason === 'string' && GEMINI_REFUSAL_REASONS.has(candidate.finishReason)) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    if (!('content' in candidate) || !candidate.content || typeof candidate.content !== 'object' || Array.isArray(candidate.content)) {
      return '';
    }
    const parts = this.partsFromCandidate(candidate as Record<string, unknown>);
    return parts
      .filter((part): part is Record<string, unknown> & { text: string } => part.thought !== true && typeof part.text === 'string')
      .map(part => part.text)
      .join('');
  }

  protected buildSelectionRequest(system: string, user: string, tools: readonly { name: string; description: string }[]): Record<string, Json> {
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      tools: [{
        functionDeclarations: tools.map(({ name, description }) => ({
          name,
          description,
          parameters: { type: 'object', properties: {}, required: [] },
        })),
      }],
      toolConfig: { functionCallingConfig: { mode: 'ANY' } },
      generationConfig: { temperature: 0 },
    };
  }

  protected decodeToolCall(body: unknown): { name: string; args: unknown } {
    const parts = this.partsFromCandidate(this.candidate(body));
    const calls = parts.filter(part => 'functionCall' in part && part.functionCall !== undefined);
    if (calls.length !== 1) {
      throw new ModelError('MODEL_TOOL_CALL_MISSING', 'The assistant did not select a routing action. Please rephrase your request.');
    }
    const fn = calls[0]!.functionCall;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn) || !('name' in fn) || typeof fn.name !== 'string' || !fn.name.trim()) {
      throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid routing action. Please rephrase your request.');
    }
    let args: unknown = 'args' in fn && fn.args !== undefined ? fn.args : {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); }
      catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid routing arguments. Please rephrase your request.'); }
    }
    return { name: fn.name, args };
  }

  protected buildActRequest(
    system: string,
    user: Json,
    tools: readonly ToolDescription[],
    requireTool: boolean,
    actMessages?: readonly ActMessage[],
    maxTokens?: number,
    _allowParallelTools = false,
  ): Record<string, Json> {
    const contents: Json[] = [];
    if (actMessages && actMessages.length > 0) {
      for (const entry of actMessages) {
        if (entry.role === 'user') {
          contents.push({
            role: 'user',
            parts: toGeminiParts(entry.content),
          });
        } else if (entry.role === 'assistant') {
          contents.push({
            role: 'model',
            parts: [{ text: entry.content }],
          });
        } else if (entry.role === 'tool_batch') {
          const callParts: Json[] = [];
          const responseParts: Json[] = [];
          for (const item of entry.calls) {
            const { images, sanitized } = extractImageParts(item.result);
            const payload = images.length > 0 ? sanitized : item.result;
            const responseObj: Record<string, Json> =
              payload && typeof payload === 'object' && !Array.isArray(payload)
                ? (payload as Record<string, Json>)
                : { result: payload };
            callParts.push({
              functionCall: { name: item.tool, args: item.args },
              ...(item.thoughtSignature ? { thoughtSignature: item.thoughtSignature } : {}),
            });
            responseParts.push({
              functionResponse: { name: item.tool, response: responseObj },
            });
            for (const img of images) {
              responseParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
            }
          }
          contents.push({ role: 'model', parts: callParts });
          contents.push({ role: 'user', parts: responseParts });
        } else {
          const { images, sanitized } = extractImageParts(entry.result);
          const payload = images.length > 0 ? sanitized : entry.result;
          const responseObj: Record<string, Json> =
            payload && typeof payload === 'object' && !Array.isArray(payload)
              ? (payload as Record<string, Json>)
              : { result: payload };
          contents.push({
            role: 'model',
            parts: [{
              functionCall: { name: entry.tool, args: entry.args },
              ...(entry.thoughtSignature ? { thoughtSignature: entry.thoughtSignature } : {}),
            }],
          });
          contents.push({
            role: 'user',
            parts: [
              { functionResponse: { name: entry.tool, response: responseObj } },
              ...images.map(img => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
            ],
          });
        }
      }
    } else {
      contents.push({ role: 'user', parts: toGeminiParts(user) });
    }
    return {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{
        functionDeclarations: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          parameters: sanitizeGeminiSchema(inputSchema),
        })),
      }],
      toolConfig: { functionCallingConfig: { mode: requireTool ? 'ANY' : 'AUTO' } },
      generationConfig: {
        temperature: 0,
        ...(maxTokens === undefined ? {} : { maxOutputTokens: maxTokens }),
      },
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
    return this.buildActRequest(system, user, tools, requireTool, actMessages, maxTokens, allowParallelTools);
  }

  protected decodeActResponse(body: unknown, allowParallelTools = false): RawDecodedActResponse {
    const parts = this.partsFromCandidate(this.candidate(body));
    const calls = parts.filter(part => 'functionCall' in part && part.functionCall !== undefined);
    if (calls.length > 0) {
      if (!allowParallelTools && calls.length !== 1) {
        throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
      }
      const decodedCalls: RawDecodedToolCall[] = [];
      for (const part of calls) {
        const fn = part.functionCall;
        if (!fn || typeof fn !== 'object' || Array.isArray(fn) || !('name' in fn) || typeof fn.name !== 'string' || !fn.name.trim()) {
          throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
        }
        let args: unknown = 'args' in fn && fn.args !== undefined ? fn.args : {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args); }
          catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid tool arguments. Please try again.', 502, true); }
        }
        const thoughtSignature = typeof part.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : undefined;
        decodedCalls.push({ name: fn.name, args, ...(thoughtSignature ? { thoughtSignature } : {}) });
      }
      if (decodedCalls.length === 1) {
        return { type: 'tool', ...decodedCalls[0]! };
      }
      return { type: 'tool_batch', calls: decodedCalls };
    }
    const content = parts
      .filter((part): part is Record<string, unknown> & { text: string } => part.thought !== true && typeof part.text === 'string')
      .map(part => part.text)
      .join('');
    return { type: 'answer', content };
  }

  protected createActStreamDecoder(allowParallelTools = false): {
    push(chunk: unknown, onText: (text: string) => void): void;
    finish(): RawDecodedActResponse;
  } {
    const self = this;
    const toolCalls: RawDecodedToolCall[] = [];
    let content = '';
    return {
      push(chunk: unknown, onText: (text: string) => void): void {
        if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
          throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
        }
        if ('promptFeedback' in chunk && chunk.promptFeedback && typeof chunk.promptFeedback === 'object' && 'blockReason' in chunk.promptFeedback && chunk.promptFeedback.blockReason) {
          throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
        }
        if (!('candidates' in chunk) || !Array.isArray(chunk.candidates) || chunk.candidates.length === 0) return;
        const candidate: unknown = chunk.candidates[0];
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid stream chunk. Please try again.', 502, true);
        }
        if ('finishReason' in candidate && typeof candidate.finishReason === 'string' && GEMINI_REFUSAL_REASONS.has(candidate.finishReason)) {
          throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
        }
        if (!('content' in candidate) || !candidate.content || typeof candidate.content !== 'object' || Array.isArray(candidate.content)) {
          return;
        }
        const parts = self.partsFromCandidate(candidate as Record<string, unknown>);
        const calls = parts.filter(part => 'functionCall' in part && part.functionCall !== undefined);
        if (calls.length > 0) {
          if (!allowParallelTools && (calls.length !== 1 || toolCalls.length > 0)) {
            throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected too many tools at once. Please try again.', 502, true);
          }
          for (const part of calls) {
            const fn = part.functionCall;
            if (!fn || typeof fn !== 'object' || Array.isArray(fn) || !('name' in fn) || typeof fn.name !== 'string' || !fn.name.trim()) {
              throw new ModelError('MODEL_TOOL_CALL_INVALID', 'The assistant selected an invalid tool action. Please try again.', 502, true);
            }
            let args: unknown = 'args' in fn && fn.args !== undefined ? fn.args : {};
            if (typeof args === 'string') {
              try { args = JSON.parse(args); }
              catch { throw new ModelError('MODEL_ARGUMENTS_INVALID', 'The assistant returned invalid tool arguments. Please try again.', 502, true); }
            }
            const thoughtSignature = typeof part.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : undefined;
            toolCalls.push({ name: fn.name, args, ...(thoughtSignature ? { thoughtSignature } : {}) });
          }
          return;
        }
        if (toolCalls.length === 0) {
          const piece = parts
            .filter((part): part is Record<string, unknown> & { text: string } => part.thought !== true && typeof part.text === 'string')
            .map(part => part.text)
            .join('');
          if (piece) {
            content += piece;
            onText(piece);
          }
        }
      },
      finish(): RawDecodedActResponse {
        if (toolCalls.length > 0) {
          if (toolCalls.length === 1) return { type: 'tool', ...toolCalls[0]! };
          return { type: 'tool_batch', calls: toolCalls };
        }
        return { type: 'answer', content };
      },
    };
  }

  private candidate(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    if ('promptFeedback' in body && body.promptFeedback && typeof body.promptFeedback === 'object' && 'blockReason' in body.promptFeedback && body.promptFeedback.blockReason) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    if (!('candidates' in body) || !Array.isArray(body.candidates) || body.candidates.length !== 1) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const candidate: unknown = body.candidates[0];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    if ('finishReason' in candidate && typeof candidate.finishReason === 'string' && GEMINI_REFUSAL_REASONS.has(candidate.finishReason)) {
      throw new ModelError('MODEL_REFUSED', 'The assistant declined that request. Please rephrase it.');
    }
    return candidate as Record<string, unknown>;
  }

  private partsFromCandidate(candidate: Record<string, unknown>): Record<string, unknown>[] {
    if (!('content' in candidate) || !candidate.content || typeof candidate.content !== 'object' || Array.isArray(candidate.content)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const content = candidate.content as Record<string, unknown>;
    if (!('parts' in content) || content.parts === undefined) return [];
    if (!Array.isArray(content.parts)) {
      throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
    }
    const parts: Record<string, unknown>[] = [];
    for (const part of content.parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) {
        throw new ModelError('MODEL_RESPONSE_SCHEMA', 'The assistant returned an invalid model response. Please try again.');
      }
      parts.push(part as Record<string, unknown>);
    }
    return parts;
  }
}
