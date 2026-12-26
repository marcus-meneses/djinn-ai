import { useCallback, useEffect, useRef, useState } from 'react';
import { DjinnClient, type DjinnClientOptions, type DjinnStreamEvent } from './index.js';

export interface DjinnChatMessage {
  role: 'user' | 'assistant';
  content: unknown;
}

export interface UseDjinnOptions extends DjinnClientOptions {
  onEvent?: (event: DjinnStreamEvent) => void;
}

export interface UseDjinnState {
  messages: DjinnChatMessage[];
  streamingText: string;
  status: 'idle' | 'loading' | 'error';
  error: string | null;
  token: string | undefined;
  sessionId: string | undefined;
  send: (input: unknown) => Promise<unknown>;
  abort: () => void;
  reset: () => void;
}

function extractReplyText(result: unknown, streamedText: string): unknown {
  if (streamedText) return streamedText;
  if (!result || typeof result !== 'object') return '';
  const rec = result as Record<string, unknown>;
  if ('output' in rec && rec.output !== undefined) return rec.output;
  if ('value' in rec && rec.value && typeof rec.value === 'object') {
    const val = rec.value as Record<string, unknown>;
    if (typeof val.content === 'string') return val.content;
    if (val.args && typeof val.args === 'object') {
      const args = val.args as Record<string, unknown>;
      if (typeof args.question === 'string') return args.question;
      if (typeof args.action === 'string') return args.action;
    }
  }
  return '';
}

/** React hook wrapping `DjinnClient` for Flow (`DjinnLlm`/`DjinnDecision`) or Agent endpoints. */
export function useDjinn(options: UseDjinnOptions): UseDjinnState {
  const clientRef = useRef<DjinnClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new DjinnClient(options);
  }
  const onEventRef = useRef(options.onEvent);
  onEventRef.current = options.onEvent;

  const [messages, setMessages] = useState<DjinnChatMessage[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | undefined>(options.token);
  const [sessionId, setSessionId] = useState<string | undefined>(options.sessionId);

  useEffect(() => () => { clientRef.current?.abort(); }, []);

  const send = useCallback(async (input: unknown) => {
    const client = clientRef.current!;
    setStatus('loading');
    setError(null);
    setStreamingText('');
    setMessages(prev => [...prev, { role: 'user', content: input }]);
    try {
      const res = await client.send(input, {
        onEvent: ev => onEventRef.current?.(ev),
        onDelta: chunk => setStreamingText(prev => prev + chunk),
      });
      const reply = extractReplyText(res.result, res.streamedText);
      setMessages(prev => [...prev, { role: 'assistant', content: reply }]);
      setStreamingText('');
      setToken(res.token);
      setSessionId(res.sessionId);
      setStatus('idle');
      return res.result;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus('error');
      throw err;
    }
  }, []);

  const abort = useCallback(() => {
    clientRef.current?.abort();
    setStatus('idle');
  }, []);

  const reset = useCallback(() => {
    clientRef.current?.reset();
    setMessages([]);
    setStreamingText('');
    setError(null);
    setToken(undefined);
    setSessionId(undefined);
    setStatus('idle');
  }, []);

  return { messages, streamingText, status, error, token, sessionId, send, abort, reset };
}

/** Alias for `useDjinn({ ...options, mode: 'agent' })` for `StatefulAgent` / `AgentManager` endpoints. */
export function useDjinnAgent(options: Omit<UseDjinnOptions, 'mode'>): UseDjinnState {
  return useDjinn({ ...options, mode: 'agent' });
}
