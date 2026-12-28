import { isToolPart, mapToolStatus, toolNameOf } from './shared.mjs';

const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const TOOL_TERMINAL_STATUSES = new Set(['completed', 'failed']);

export function subagentSupport() {
  return { stream: ['text', 'thought', 'tool'], progress: false, outputRead: 'final_tail', cancel: true };
}

export function selectFinalEntries(parts, alreadyStreamedText) {
  if (!Array.isArray(parts)) return [];
  const entries = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (alreadyStreamedText && !isToolPart(part)) continue;
    entries.push([index, part]);
  }
  return entries;
}

export function selectFinalParts(parts, alreadyStreamedText) {
  return selectFinalEntries(parts, alreadyStreamedText).map((entry) => entry[1]);
}

function outputMarker(value) {
  if (typeof value === 'string') return value.slice(0, 1200);
  try {
    return JSON.stringify(value).slice(0, 1200);
  } catch {
    return '';
  }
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
        parts: new Map(),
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
    if (typeof context.subagentMessageId === 'string' && context.subagentMessageId) existing.parts.delete(context.subagentMessageId);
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
    task.tools.set(toolCallId, TOOL_TERMINAL_STATUSES.has(status) ? { status, closed: true } : { status });
    return { fresh, changed };
  }

  function partMap(task, messageId) {
    let map = task.parts.get(messageId);
    if (!map) {
      map = new Map();
      task.parts.set(messageId, map);
    }
    return map;
  }

  function observeToolPart(taskId, messageId, partIndex, part) {
    const task = tasks.get(taskId);
    if (!task || TERMINAL_STATES.has(task.state)) return null;
    if (typeof messageId !== 'string' || !messageId) return null;
    if (!part || typeof part !== 'object' || !isToolPart(part)) return null;
    const explicit = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : null;
    const index = Number.isInteger(partIndex) && partIndex >= 0 ? partIndex : null;
    let toolCallId = explicit;
    if (index !== null) {
      const map = partMap(task, messageId);
      if (!map.has(index)) map.set(index, explicit || messageId + ':' + index);
      if (!toolCallId) toolCallId = map.get(index) || null;
    }
    if (!toolCallId) return null;
    const status = mapToolStatus(part.state);
    const observed = observeTool(taskId, toolCallId, status);
    return { toolCallId, name: toolNameOf(part), status, fresh: observed.fresh, changed: observed.changed, output: part.output, errorText: part.errorText };
  }

  function observeToolDelta(taskId, messageId, delta) {
    const task = tasks.get(taskId);
    if (!task || TERMINAL_STATES.has(task.state)) return null;
    if (!delta || typeof delta !== 'object') return null;
    if (typeof messageId !== 'string' || !messageId) return null;
    const explicit = typeof delta.toolCallId === 'string' && delta.toolCallId ? delta.toolCallId : null;
    let toolCallId = explicit;
    if (!toolCallId) {
      const index = Number.isInteger(delta.partIndex) && delta.partIndex >= 0 ? delta.partIndex : null;
      if (index === null) return null;
      const map = task.parts.get(messageId);
      if (!map) return null;
      toolCallId = map.get(index) || null;
      if (!toolCallId) return null;
    }
    const updates = delta.updates && typeof delta.updates === 'object' ? delta.updates : null;
    const rawState = typeof delta.state === 'string' ? delta.state : updates && typeof updates.state === 'string' ? updates.state : null;
    if (!rawState) return null;
    const status = mapToolStatus(rawState);
    const output = delta.output !== undefined ? delta.output : updates && updates.output !== undefined ? updates.output : undefined;
    const errorText = typeof delta.errorText === 'string' ? delta.errorText : updates && typeof updates.errorText === 'string' ? updates.errorText : null;
    const marker = output === undefined ? null : outputMarker(output);
    const observed = observeTool(taskId, toolCallId, status);
    const record = task.tools.get(toolCallId);
    const outputChanged = marker !== null && (!record || record.marker !== marker);
    if (record && marker !== null) record.marker = marker;
    const changed = observed.changed || outputChanged;
    if (!changed) return null;
    return { toolCallId, status, fresh: observed.fresh, changed, output, errorText };
  }

  function openTools(taskId) {
    const task = tasks.get(taskId);
    if (!task) return [];
    const open = [];
    for (const [toolCallId, record] of task.tools) {
      if (record && record.closed === true) continue;
      open.push(toolCallId);
    }
    return open;
  }

  function owns(taskId) {
    const task = tasks.get(taskId);
    if (!task) return false;
    return typeof threadId === 'string' && task.threadId === threadId;
  }

  function isRunning(taskId) {
    const task = tasks.get(taskId);
    return Boolean(task) && !TERMINAL_STATES.has(task.state);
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
    task.parts.clear();
    return true;
  }

  function closeAll(state, reason) {
    const closed = [];
    for (const task of tasks.values()) {
      if (!owns(task.taskId) || TERMINAL_STATES.has(task.state)) continue;
      task.state = state;
      task.reason = typeof reason === 'string' && reason ? reason : null;
      task.tools.clear();
      task.parts.clear();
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

  return { setThread, observeAdded, acceptDeltas, observeCompleted, observeTool, observeToolPart, observeToolDelta, openTools, owns, isRunning, close, closeAll, get, live };
}
