/**
 * A conversation has sessions, a queue and a running turn of its own. It is a chat, or one topic of a Telegram chat,
 * written "<chat>:<topic>". Access, memory and scheduled tasks belong to the chat as a whole.
 */
export function conversationId(where: { chatId: string; threadId?: string }): string {
  return where.threadId ? `${where.chatId}:${where.threadId}` : where.chatId;
}

export function parseConversationId(id: string): { chatId: string; threadId?: string } {
  const match = /^(.+):(\d+)$/.exec(id);
  return match ? { chatId: match[1], threadId: match[2] } : { chatId: id };
}
