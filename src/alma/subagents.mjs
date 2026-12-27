const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const TOOL_TERMINAL_STATUSES = new Set(['completed', 'failed']);

export function subagentSupport() {
  return { stream: ['text', 'thought', 'tool', 'output'], progress: true, outputRead: 'final_tail', cancel: true };
}

function partLooksFailed(parts) {
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => part && typeof part === 'object' && (part.state === 'output-error' || part.state === 'output-denied'));
}

export function createSubagentRegistry(options = {}) {
  const tasks = new Map();
  const seenSeq = new Map();
  let threadId = typeof options.threadId === 'string' && options.threadId ? options.threadId : null;

  function setThread(value) {
    if (typeof value === 'string' && value) threadId = value;
    return threadId;
  }

  function contextOf(frame) {
    const context = frame && typeof frame.context === 'object' && frame.context !== null ? frame.context : null;
    if (!context || typeof context.taskId !== 'string' || !context.taskId) return null;
    if (typeof context.threadId !== 'string' || !context.threadId) return null;
    return context;
  }

  function snapshot(task) {
    return {
      taskId: task.taskId,
      threadId: task.threadId,
      state: task.state,
      parentToolCallId: task.parentToolCallId,
      subagentMessageId: task.subagentMessageId,
      modelId: task.modelId,
      reasoningEffort: task.reasoningEffort,
      reason: task.reason,
    };
  }

  function observeAdded(frame) {
    const context = contextOf(frame);
    if (!context) return { task: null, fresh: false };
    const existing = tasks.get(context.taskId);
    if (existing && TERMINAL_STATES.has(existing.state)) return { task: snapshot(existing), fresh: false };
    const task =
      existing ||
      {
        taskId: context.taskId,
        threadId: context.threadId,
        parentToolCallId: null,
        subagentMessageId: null,
        modelId: null,
        reasoningEffort: null,
        state: 'running',
        reason: null,
        tools: new Map(),
      };
    if (typeof context.parentToolCallId === 'string' && context.parentToolCallId) task.parentToolCallId = context.parentToolCallId;
    if (typeof context.subagentMessageId === 'string' && context.subagentMessageId) task.subagentMessageId = context.subagentMessageId;
    if (typeof context.model === 'string' && context.model) task.modelId = context.model;
    if (typeof context.reasoningEffort === 'string' && context.reasoningEffort) task.reasoningEffort = context.reasoningEffort;
    tasks.set(task.taskId, task);
    return { task: snapshot(task), fresh: !existing };
  }

  function acceptDeltas(messageId, deltas) {
    if (typeof messageId !== 'string' || !messageId) return [];
    let seen = seenSeq.get(messageId);
    if (!seen) {
      seen = new Set();
      seenSeq.set(messageId, seen);
    }
    const numbered = [];
    const unnumbered = [];
    for (const delta of Array.isArray(deltas) ? deltas : []) {
      if (!delta || typeof delta !== 'object') continue;
      if (Number.isFinite(delta.seq)) {
        const seq = delta.seq;
        if (seen.has(seq)) continue;
        seen.add(seq);
        numbered.push({ seq, delta });
      } else {
        unnumbered.push(delta);
      }
    }
    numbered.sort((a, b) => a.seq - b.seq);
    return [...numbered.map((item) => item.delta), ...unnumbered];
  }

  function observeCompleted(frame) {
    const context = contextOf(frame);
    if (!context) return { task: null, closed: false };
    const existing = tasks.get(context.taskId);
    if (!existing) return { task: null, closed: false };
    if (TERMINAL_STATES.has(existing.state)) return { task: snapshot(existing), closed: false };
    const failed = partLooksFailed(frame.finalMessage && frame.finalMessage.parts);
    existing.state = failed ? 'failed' : 'completed';
    existing.reason = failed ? 'subagent-error' : null;
    existing.tools.clear();
    seenSeq.delete(existing.subagentMessageId);
    return { task: snapshot(existing), closed: true };
  }

  function observeTool(taskId, toolCallId, status) {
    const task = tasks.get(taskId);
    if (!task || typeof toolCallId !== 'string' || !toolCallId) return { fresh: false, changed: false };
    const previous = task.tools.get(toolCallId);
    const fresh = !previous;
    const changed = !previous || previous.status !== status;
    if (!fresh && !changed) return { fresh: false, changed: false };
    if (TOOL_TERMINAL_STATUSES.has(status)) task.tools.delete(toolCallId);
    else task.tools.set(toolCallId, { status });
    return { fresh, changed };
  }

  function openTools(taskId) {
    const task = tasks.get(taskId);
    if (!task) return [];
    return [...task.tools.keys()];
  }

  function owns(taskId) {
    const task = tasks.get(taskId);
    if (!task) return false;
    return typeof threadId === 'string' && task.threadId === threadId;
  }

  function close(taskId, state, reason) {
    const task = tasks.get(taskId);
    if (!task) return false;
    if (!owns(taskId)) return false;
    if (TERMINAL_STATES.has(task.state)) return false;
    if (!TERMINAL_STATES.has(state)) return false;
    task.state = state;
    task.reason = typeof reason === 'string' && reason ? reason : null;
    task.tools.clear();
    return true;
  }

  function closeAll(state, reason) {
    const closed = [];
    for (const task of tasks.values()) {
      if (!owns(task.taskId) || TERMINAL_STATES.has(task.state)) continue;
      task.state = state;
      task.reason = typeof reason === 'string' && reason ? reason : null;
      task.tools.clear();
      closed.push(task.taskId);
    }
    return closed;
  }

  function get(taskId) {
    const task = tasks.get(taskId);
    return task ? snapshot(task) : null;
  }

  function live() {
    const out = [];
    for (const task of tasks.values()) {
      if (!TERMINAL_STATES.has(task.state)) out.push(snapshot(task));
    }
    return out;
  }

  return { setThread, observeAdded, acceptDeltas, observeCompleted, observeTool, openTools, owns, close, closeAll, get, live };
}
