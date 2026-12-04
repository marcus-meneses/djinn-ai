import type { ConversationMessage, Json } from './types.js';

const MAX_TOTAL_CONVERSATION_CHARS = 12_000;
const MAX_MESSAGE_CHARS = 4_000;

export function formatConversationText(value: Json): string {
  if (typeof value === 'string') return value;
  if (value && !Array.isArray(value) && typeof value === 'object' && typeof value.message === 'string') {
    return value.message;
  }
  return JSON.stringify(value);
}

export function boundConversation(
  messages: readonly ConversationMessage[],
  limit: number,
): ConversationMessage[] {
  if (limit === 0) return [];
  let remaining = MAX_TOTAL_CONVERSATION_CHARS;
  const bounded: ConversationMessage[] = [];
  for (let index = messages.length - 1; index >= 0 && bounded.length < limit && remaining > 0; index--) {
    const message = messages[index]!;
    const content = message.content.slice(0, Math.min(MAX_MESSAGE_CHARS, remaining));
    if (!content) continue;
    remaining -= content.length;
    bounded.unshift({ role: message.role, content });
  }
  return bounded;
}

export function appendConversationTurn(
  existing: readonly ConversationMessage[] | undefined,
  userInput: Json,
  output: Json,
  limit: number,
): ConversationMessage[] {
  return boundConversation(
    [
      ...(existing ?? []),
      { role: 'user', content: formatConversationText(userInput) },
      { role: 'assistant', content: formatConversationText(output) },
    ],
    limit,
  );
}
