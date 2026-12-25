export const stripThinking = (text: string): string => text.replace(/^(?:\s*<think>[\s\S]*?<\/think>\s*)+/i, '');

export function safeDelta(onDelta: (text: string) => void, text: string): void {
  if (!text) return;
  try {
    onDelta(text);
  } catch {
    /* Stream listeners must never abort or alter model execution. */
  }
}

/** Strips leading <think>...</think> blocks while streaming deltas with minimal buffering. */
export function createThinkFilter(onDelta: (text: string) => void): { push: (chunk: string) => void; flush: () => void } {
  let state: 'checking' | 'thinking' | 'passthrough' = 'checking';
  let buffer = '';
  const openTag = '<think>';
  const closeTag = '</think>';

  const push = (chunk: string): void => {
    if (!chunk) return;
    if (state === 'passthrough') {
      safeDelta(onDelta, chunk);
      return;
    }
    buffer += chunk;
    while (true) {
      if (state === 'checking') {
        const trimmedStart = buffer.trimStart();
        if (!trimmedStart) return;
        const lower = trimmedStart.toLowerCase();
        if (lower.startsWith(openTag)) {
          const leading = buffer.length - trimmedStart.length;
          buffer = buffer.slice(leading + openTag.length);
          state = 'thinking';
          continue;
        }
        if (openTag.startsWith(lower)) return;
        state = 'passthrough';
        const out = buffer;
        buffer = '';
        safeDelta(onDelta, out);
        return;
      }
      if (state === 'thinking') {
        const idx = buffer.toLowerCase().indexOf(closeTag);
        if (idx === -1) return;
        buffer = buffer.slice(idx + closeTag.length);
        state = 'checking';
      }
    }
  };

  const flush = (): void => {
    if (state === 'checking' && buffer) {
      const out = buffer;
      buffer = '';
      safeDelta(onDelta, out);
    }
    state = 'passthrough';
    buffer = '';
  };

  return { push, flush };
}

export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  const dispatchEvent = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (payload && payload !== '[DONE]') onData(payload);
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatchEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        processLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) processLine(buffer);
    dispatchEvent();
  } finally {
    reader.releaseLock();
  }
}
