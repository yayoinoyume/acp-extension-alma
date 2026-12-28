import { almaError, isToolPart, mapToolStatus, toolNameOf } from './shared.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function orderActiveMessages(thread, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const hasActivePath = Boolean(thread.metadata) && Array.isArray(thread.metadata.activePath);
  if (hasActivePath) {
    const pathIds = thread.metadata.activePath.filter((id) => typeof id === 'string' && id);
    if (pathIds.length === 0) return [];
    const byId = new Map();
    for (const message of list) {
      if (!isPlainObject(message) || message.threadId !== thread.id) continue;
      if (typeof message.id !== 'string' || !message.id) continue;
      byId.set(message.id, message);
    }
    const ordered = [];
    for (const id of pathIds) {
      const message = byId.get(id);
      if (!message) throw almaError('Alma thread history is incomplete', 'ALMA_BAD_RESPONSE');
      if (message.parentToolCallId) continue;
      ordered.push(message);
    }
    return ordered;
  }
  return list
    .filter((message) => isPlainObject(message) && message.threadId === thread.id && !message.parentToolCallId)
    .slice()
    .sort((a, b) => {
      const at = typeof a.timestamp === 'string' ? a.timestamp : '';
      const bt = typeof b.timestamp === 'string' ? b.timestamp : '';
      if (at !== bt) return at < bt ? -1 : 1;
      const ai = typeof a.id === 'string' ? a.id : '';
      const bi = typeof b.id === 'string' ? b.id : '';
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    });
}

export function buildHistoryReplay(thread, messages) {
  const ordered = orderActiveMessages(thread, messages);
  const updates = [];
  for (const message of ordered) {
    const id = message.id;
    if (typeof id !== 'string' || !id) continue;
    const body = isPlainObject(message.message) ? message.message : null;
    if (!body || typeof body.role !== 'string' || !Array.isArray(body.parts)) {
      throw almaError('Alma returned an invalid message history', 'ALMA_BAD_RESPONSE');
    }
    if (body.role === 'user') {
      for (const part of body.parts) {
        if (!isPlainObject(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (part.type === 'file' && typeof part.url === 'string' && typeof part.mediaType === 'string') {
          const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(part.url);
          if (match && match[2]) {
            updates.push({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'image', mimeType: match[1], data: match[2] } });
          }
        }
      }
    } else if (body.role === 'assistant') {
      for (let index = 0; index < body.parts.length; index++) {
        const part = body.parts[index];
        if (!isPlainObject(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'agent_thought_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (isToolPart(part)) {
          const toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : id + ':' + index;
          const name = toolNameOf(part);
          const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status: mapToolStatus(part.state) };
          if (part.input !== undefined) update.rawInput = part.input;
          updates.push(update);
        }
      }
    }
  }
  return updates;
}

export function buildHistoryResult(thread, messages) {
  const ordered = orderActiveMessages(thread, messages);
  return { updates: buildHistoryReplay(thread, messages), messageCount: ordered.length };
}

export function buildHistoryResponse(args) {
  const response = {
    sessionId: args.sessionId,
    threadId: args.threadId,
    updates: args.updates,
    messageCount: args.messageCount,
  };
  if (typeof args.title === 'string' && args.title.trim()) response.title = args.title;
  return response;
}
