export interface DjinnStreamEvent {
  type: string;
  [key: string]: unknown;
}

export interface DjinnClientOptions {
  /** Target Djinn endpoint URL (e.g. `https://api.example.com/chat` or `/api/interact`). */
  url: string;
  /** Mode determines session tracking field: `'flow'` tracks rotating `token`, `'agent'` tracks `sessionId`. Defaults to `'auto'`. */
  mode?: 'auto' | 'flow' | 'agent';
  /** Optional static or dynamic request headers (e.g. Authorization). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Request SSE streaming via `Accept: text/event-stream` (default `true`). */
  stream?: boolean;
  /** Optional initial continuation token (for flow endpoints). */
  token?: string;
  /** Optional initial sessionId (for agent/manager endpoints). */
  sessionId?: string;
  /** Optional custom fetch implementation. */
  fetch?: typeof globalThis.fetch;
}

export interface DjinnSendOptions {
  signal?: AbortSignal;
  onEvent?: (event: DjinnStreamEvent) => void;
  onDelta?: (text: string) => void;
  /** Optional extra top-level JSON fields merged into the POST body. */
  extraBody?: Record<string, unknown>;
}

export interface DjinnClientResponse<T = Record<string, unknown>> {
  result: T;
  events: DjinnStreamEvent[];
  streamedText: string;
  token?: string;
  sessionId?: string;
}

/**
 * Zero-dependency universal browser & Node.js client for Djinn Flow (`DjinnLlm` / `DjinnDecision`)
 * and Agent (`StatefulAgent` / `AgentManager`) HTTP JSON & SSE endpoints.
 */
export class DjinnClient {
  private readonly url: string;
  private readonly mode: 'auto' | 'flow' | 'agent';
  private readonly headersProvider: DjinnClientOptions['headers'];
  private readonly useStream: boolean;
  private readonly fetchImpl: typeof globalThis.fetch;
  private currentToken: string | undefined;
  private currentSessionId: string | undefined;
  private activeController: AbortController | null = null;

  constructor(options: DjinnClientOptions) {
    if (!options || typeof options.url !== 'string' || !options.url.trim()) {
      throw new Error('DjinnClient requires a nonempty url');
    }
    this.url = options.url.trim();
    this.mode = options.mode ?? 'auto';
    this.headersProvider = options.headers;
    this.useStream = options.stream !== false;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.currentToken = options.token;
    this.currentSessionId = options.sessionId;
  }

  get token(): string | undefined {
    return this.currentToken;
  }

  get sessionId(): string | undefined {
    return this.currentSessionId;
  }

  reset(): void {
    this.abort();
    this.currentToken = undefined;
    this.currentSessionId = undefined;
  }

  abort(): void {
    if (this.activeController && !this.activeController.signal.aborted) {
      this.activeController.abort(new DOMException('Request aborted by client', 'AbortError'));
    }
    this.activeController = null;
  }

  private captureSessionState(result: unknown): void {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return;
    const rec = result as Record<string, unknown>;
    if (typeof rec.token === 'string' && rec.token) {
      this.currentToken = rec.token;
    }
    if (typeof rec.sessionId === 'string' && rec.sessionId) {
      this.currentSessionId = rec.sessionId;
    }
    const val = rec.value;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const vrec = val as Record<string, unknown>;
      if (typeof vrec.sessionId === 'string' && vrec.sessionId) {
        this.currentSessionId = vrec.sessionId;
      }
    }
  }

  async send<T = Record<string, unknown>>(
    input: unknown,
    options: DjinnSendOptions = {},
  ): Promise<DjinnClientResponse<T>> {
    const controller = new AbortController();
    this.activeController = controller;
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

    const resolvedHeaders = typeof this.headersProvider === 'function'
      ? await this.headersProvider()
      : (this.headersProvider ?? {});

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: this.useStream ? 'text/event-stream, application/json' : 'application/json',
      ...resolvedHeaders,
    };

    const bodyObj: Record<string, unknown> = {
      ...(options.extraBody ?? {}),
      input,
    };
    if (this.mode !== 'agent' && this.currentToken) {
      bodyObj.token = this.currentToken;
    }
    if (this.mode !== 'flow' && this.currentSessionId && !bodyObj.token) {
      bodyObj.sessionId = this.currentSessionId;
    }

    try {
      const response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal,
      });

      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (!response.ok && !contentType.includes('text/event-stream')) {
        let detail: unknown = null;
        try { detail = await response.json(); } catch { /* ignore */ }
        const msg =
          detail && typeof detail === 'object' && 'error' in detail && detail.error && typeof detail.error === 'object' && 'message' in detail.error
            ? String((detail.error as Record<string, unknown>).message)
            : `HTTP ${response.status}`;
        throw new Error(msg);
      }

      const events: DjinnStreamEvent[] = [];
      let streamedText = '';

      if (!contentType.includes('text/event-stream') || !response.body) {
        const result = (await response.json()) as T;
        this.captureSessionState(result);
        return {
          result,
          events,
          streamedText,
          ...(this.currentToken ? { token: this.currentToken } : {}),
          ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
        };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalResult: T | undefined;
      let streamError: string | undefined;

      const processBlock = (block: string) => {
        let eventName = 'message';
        const dataLines: string[] = [];
        for (const rawLine of block.split(/\r?\n/)) {
          const line = rawLine.trimEnd();
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventName = line.slice('event:'.length).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice('data:'.length).trimStart());
          }
        }
        if (dataLines.length === 0) return;
        const rawData = dataLines.join('\n');
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          return;
        }
        if (eventName === 'result') {
          finalResult = parsed as T;
          return;
        }
        if (eventName === 'error') {
          const errRec = parsed && typeof parsed === 'object' && 'error' in parsed
            ? (parsed as Record<string, unknown>).error as Record<string, unknown>
            : undefined;
          streamError = typeof errRec?.message === 'string' ? errRec.message : 'Stream error';
          return;
        }
        const ev: DjinnStreamEvent =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? { type: eventName, ...(parsed as Record<string, unknown>) }
            : { type: eventName, data: parsed };
        events.push(ev);
        options.onEvent?.(ev);
        if (ev.type === 'text.delta' && typeof ev.text === 'string') {
          streamedText += ev.text;
          options.onDelta?.(ev.text);
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          processBlock(block);
          idx = buffer.indexOf('\n\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processBlock(buffer);

      if (streamError) throw new Error(streamError);
      if (finalResult === undefined) {
        throw new Error('SSE stream ended without a final result event');
      }
      this.captureSessionState(finalResult);
      return {
        result: finalResult,
        events,
        streamedText,
        ...(this.currentToken ? { token: this.currentToken } : {}),
        ...(this.currentSessionId ? { sessionId: this.currentSessionId } : {}),
      };
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }
}
