import { randomUUID } from 'node:crypto';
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


const TASK_TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);
const TASK_REASON_CODES = new Set(['error', 'timeout', 'cancelled', 'disconnected', 'lost']);

export function taskSubagentSupport() {
  return { stream: [], progress: false, outputRead: 'none', cancel: true };
}

export function hasIndependentTaskText(text) {
  return typeof text === 'string' && text.trim().length > 0;
}

export function independentTaskText(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return null;
  if (update.sessionUpdate !== 'agent_message_chunk') return null;
  const content = update.content;
  if (!content || typeof content !== 'object' || content.type !== 'text' || typeof content.text !== 'string' || content.text.length === 0) return null;
  return content.text;
}

export function createSubagentTaskRegistry(options = {}) {
  const sessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const makeId = typeof options.makeId === 'function' ? options.makeId : () => randomUUID();
  const runs = new Map();
  let activeRunId = null;

  function sameSession(run) {
    return Boolean(run) && run.sessionId === sessionId;
  }

  function snapshotOf(run) {
    const snapshot = {
      state: run.state,
      support: taskSubagentSupport(),
      startedAtEpochSeconds: run.startedAtEpochSeconds,
    };
    if (run.modelId) snapshot.modelId = run.modelId;
    if (run.reasoningEffort) snapshot.reasoningEffort = run.reasoningEffort;
    if (run.endedAtEpochSeconds !== null) snapshot.endedAtEpochSeconds = run.endedAtEpochSeconds;
    if (run.reason) snapshot.reason = { code: run.reason.code };
    return snapshot;
  }

  function eventOf(run) {
    return { version: 1, sessionId: run.sessionId, runId: run.runId, type: 'snapshot', snapshot: snapshotOf(run) };
  }

  function start(input = {}) {
    if (!sessionId || activeRunId !== null) return null;
    const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const suffix = makeId();
    if (typeof suffix !== 'string' || !suffix) return null;
    const runId = 'task-' + suffix;
    if (runs.has(runId)) return null;
    const started = Math.floor(now() / 1000);
    const run = {
      runId,
      sessionId,
      state: 'running',
      modelId: typeof args.modelId === 'string' && args.modelId ? args.modelId : null,
      reasoningEffort: typeof args.reasoningEffort === 'string' && args.reasoningEffort ? args.reasoningEffort : null,
      startedAtEpochSeconds: Number.isFinite(started) && started >= 0 ? started : 0,
      endedAtEpochSeconds: null,
      reason: null,
      cancelRequested: false,
      abort: new AbortController(),
    };
    runs.set(runId, run);
    activeRunId = runId;
    return run;
  }

  function get(runId) {
    const run = runs.get(runId);
    return sameSession(run) ? run : null;
  }

  function active() {
    return activeRunId === null ? null : get(activeRunId);
  }

  function owns(runId) {
    return sameSession(runs.get(runId));
  }

  function runningEvent(runId) {
    const run = get(runId);
    if (!run || run.state !== 'running') return null;
    return eventOf(run);
  }

  function cancel(runId) {
    const run = get(runId);
    if (!run || TASK_TERMINAL_STATES.has(run.state)) return null;
    const fresh = !run.cancelRequested;
    run.cancelRequested = true;
    if (fresh) {
      try {
        run.abort.abort();
      } catch {}
    }
    return { run, fresh };
  }

  function settle(runId, state, reasonCode) {
    const run = get(runId);
    if (!run) return null;
    if (TASK_TERMINAL_STATES.has(run.state) || !TASK_TERMINAL_STATES.has(state)) return null;
    run.state = state;
    const ended = Math.floor(now() / 1000);
    run.endedAtEpochSeconds = Number.isFinite(ended) && ended >= 0 ? ended : 0;
    if (state === 'failed') {
      run.reason = { code: typeof reasonCode === 'string' && TASK_REASON_CODES.has(reasonCode) && reasonCode !== 'cancelled' ? reasonCode : 'error' };
    } else if (state === 'cancelled') {
      run.reason = { code: 'cancelled' };
    } else {
      run.reason = null;
    }
    if (activeRunId === runId) activeRunId = null;
    runs.delete(runId);
    return { run, event: eventOf(run) };
  }

  return { start, get, active, owns, runningEvent, cancel, settle };
}
