import path from 'node:path';
import {
  almaError,
  sanitizeSnippet,
  resolveEndpoint,
  resolveTimeouts,
  requestJson,
  workspacePathMatches,
  toWebSocketUrl,
  connectWebSocket,
  mapStopReason,
  isThreadGenerationIdle,
  mapToolStatus,
  isToolPart,
  toolNameOf,
  makeTitle,
  stripInjectedPrompt,
  isSubagentToolName,
  mapAlmaGoalSnapshot,
} from './shared.mjs';

export const ALMA_NATIVE_TOOLS = [
  'Task',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'SlashCommand',
  'Bash',
  'BashOutput',
  'KillShell',
  'Glob',
  'Grep',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'ToolSearch',
];
const APPROVAL_POLL_MS = 500;
const APPROVAL_POST_MAX_ATTEMPTS = 5;
const HANDOFF_WS_CONNECT_MS = 2000;
const HANDOFF_WS_RECONNECT_MAX = 2;
const HANDOFF_WS_RECONNECT_DELAY_MS = 100;
const ACTIVITY_POLL_MS = 1000;
const ACTIVITY_POLL_FAILURES = 3;
const ACTIVITY_POLL_BACKOFF_MS = 5000;
const GOAL_ADOPT_POLL_MS = 1000;
const GOAL_ADOPT_IDLE_READS = 2;
const GOAL_ADOPT_TIMEOUT_MS = 600000;
const COMPACTION_CANCELLED_REASON = 'compaction cancelled';
const COMPACTION_RECONNECT_MS = [1000, 2000, 5000, 10000, 30000];
const COMPACTION_FRAME_DEDUPE_MS = 5000;
const COMPACTION_FRAME_DEDUPE_LIMIT = 32;
const GOAL_POLL_EVERY = 5;
const QUESTION_WS_CONNECT_MS = 2000;
const QUESTION_WS_RECONNECT_MAX = 2;
const QUESTION_WS_RECONNECT_DELAY_MS = 100;
const QUESTION_POLL_MS = 500;
const QUESTION_POST_MAX_ATTEMPTS = 3;
const STEER_CONFIRM_MS = 1500;
const REGENERATE_TITLE_TIMEOUT_MS = 30000;
const REGENERATE_TITLE_ATTEMPTS = 2;

export async function probeAlma(options = {}) {
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : timeouts.requestMs;
  const data = await requestJson(baseUrl, 'GET', '/api/health', undefined, { timeoutMs, signal: options.signal });
  if (!data || data.status !== 'ok') throw almaError('Alma health check did not report status ok', 'ALMA_UNAVAILABLE');
  return { ok: true, version: typeof data.version === 'string' ? data.version : null };
}

export function createAlmaSession(options = {}) {
  const sessionId = options.sessionId;
  const cwd = options.cwd;
  const signal = options.signal;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw almaError('createAlmaSession requires a sessionId', 'ALMA_INVALID_ARGUMENT');
  }
  if (typeof cwd !== 'string' || cwd.length === 0 || !path.isAbsolute(cwd)) {
    throw almaError('createAlmaSession requires an absolute cwd', 'ALMA_INVALID_ARGUMENT');
  }
  const hasInitialThread = options.threadId !== undefined;
  if (hasInitialThread) {
    if (typeof options.threadId !== 'string' || !options.threadId) {
      throw almaError('createAlmaSession threadId must be a non-empty string', 'ALMA_INVALID_ARGUMENT');
    }
    if (typeof options.workspaceId !== 'string' || !options.workspaceId) {
      throw almaError('createAlmaSession requires workspaceId with threadId', 'ALMA_INVALID_ARGUMENT');
    }
    if (options.workspacePath !== undefined && (typeof options.workspacePath !== 'string' || !path.isAbsolute(options.workspacePath))) {
      throw almaError('createAlmaSession workspacePath must be absolute', 'ALMA_INVALID_ARGUMENT');
    }
  } else if (options.workspaceId !== undefined) {
    throw almaError('createAlmaSession requires threadId with workspaceId', 'ALMA_INVALID_ARGUMENT');
  }
  if (options.getTurnOptions !== undefined && typeof options.getTurnOptions !== 'function') {
    throw almaError('getTurnOptions must be a function', 'ALMA_INVALID_ARGUMENT');
  }
  if (options.getPermissionMode !== undefined && typeof options.getPermissionMode !== 'function') {
    throw almaError('getPermissionMode must be a function', 'ALMA_INVALID_ARGUMENT');
  }
  if (options.ensureRecord !== undefined && typeof options.ensureRecord !== 'function') {
    throw almaError('ensureRecord must be a function', 'ALMA_INVALID_ARGUMENT');
  }
  if (options.usageLedger !== undefined && (!options.usageLedger || typeof options.usageLedger.update !== 'function')) {
    throw almaError('usageLedger must provide update()', 'ALMA_INVALID_ARGUMENT');
  }
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const goalAdoptTimeoutMs = typeof options.goalAdoptTimeoutMs === 'number' && Number.isFinite(options.goalAdoptTimeoutMs) && options.goalAdoptTimeoutMs > 0 ? options.goalAdoptTimeoutMs : GOAL_ADOPT_TIMEOUT_MS;
  const goalAdoptPollMs = typeof options.goalAdoptPollMs === 'number' && Number.isFinite(options.goalAdoptPollMs) && options.goalAdoptPollMs > 0 ? options.goalAdoptPollMs : GOAL_ADOPT_POLL_MS;
  const wsUrl = toWebSocketUrl(baseUrl);
  const handoffWsUrl = toWebSocketUrl(baseUrl, '/ws/handoff/tool-approvals');
  const questionWsUrl = toWebSocketUrl(baseUrl, '/ws/handoff/user-questions');

  let workspaceId = hasInitialThread ? options.workspaceId : null;
  let workspacePath = hasInitialThread && typeof options.workspacePath === 'string' ? path.resolve(options.workspacePath) : null;
  let threadId = hasInitialThread ? options.threadId : null;
  let threadUncertain = false;
  let recordEnsured = hasInitialThread;
  let lastTitle = typeof options.initialTitle === 'string' && options.initialTitle ? options.initialTitle : null;
  let pendingTitle = null;
  let activeTurn = null;
  let closed = false;
  let closing = null;
  let turnSequence = 0;
  const subagentState = new Map();
  let lastTurn = null;
  let eventSink = null;
  let monitorTimer = null;
  let monitorRunning = false;
  let monitorKicked = false;
  let monitorTicks = 0;
  let monitorDelayMs = ACTIVITY_POLL_MS;
  let monitorFailures = 0;
  let monitorAbort = null;
  let lastActivity = null;
  let lastGoalSnapshot;
  let compactionSocket = null;
  let compactionConnecting = null;
  let compactionRetryTimer = null;
  let compactionRetryIndex = 0;
  let compactionLive = null;
  let lastCompactionSignature = null;
  const compactionFrameSeen = new Array(COMPACTION_FRAME_DEDUPE_LIMIT).fill(null);
  let compactionFrameSeenIndex = 0;

  function messageState(turn, messageId) {
    let state = turn.messages.get(messageId);
    if (!state) {
      state = { text: '', reasoning: '', toolCalls: new Map(), partTools: new Map() };
      turn.messages.set(messageId, state);
    }
    return state;
  }

  function pushUpdate(turn, update, force = false) {
    if (!turn.onUpdate) return Promise.resolve();
    if (turn.cancelRequested && !force) return Promise.resolve();
    turn.queue = turn.queue.then(async () => {
      if (turn.updateError) return;
      try {
        await turn.onUpdate(update);
      } catch (err) {
        turn.updateError = err instanceof Error ? err : almaError(String(err), 'ALMA_UPDATE_FAILED');
      }
    });
    return turn.queue.catch(() => {});
  }

  function pushNotification(turn, method, params) {
    if (!turn.onNotification || turn.cancelRequested) return;
    turn.queue = turn.queue.then(async () => {
      if (turn.updateError) return;
      try {
        await turn.onNotification(method, params);
      } catch (err) {
        turn.updateError = err instanceof Error ? err : almaError(String(err), 'ALMA_UPDATE_FAILED');
      }
    });
  }

  function emitSinkUpdate(update) {
    if (!eventSink || typeof eventSink.update !== 'function') return;
    try {
      const result = eventSink.update(update);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
  }

  function emitSinkNotification(method, params) {
    if (!eventSink || typeof eventSink.notification !== 'function') return;
    try {
      const result = eventSink.notification(method, params);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
  }

  function activePermissionMode() {
    return options.getPermissionMode && options.getPermissionMode() === 'auto' ? 'auto' : 'ask';
  }

  function hasPendingApprovals() {
    if (!activeTurn || !activeTurn.approvals) return false;
    for (const state of activeTurn.approvals.values()) {
      if (state && !state.done) return true;
    }
    return false;
  }

  function hasPendingQuestions() {
    if (!activeTurn || !activeTurn.questions) return false;
    for (const state of activeTurn.questions.values()) {
      if (state && !state.done) return true;
    }
    return false;
  }

  function emitActivityState(state, backgroundTaskCount) {
    if (!eventSink) return;
    const count = Number.isSafeInteger(backgroundTaskCount) && backgroundTaskCount >= 0 ? backgroundTaskCount : 0;
    const nextState = state === 'running' || state === 'requires_action' ? state : 'idle';
    if (lastActivity && lastActivity.state === nextState && lastActivity.backgroundTaskCount === count) return;
    lastActivity = { state: nextState, backgroundTaskCount: count };
    emitSinkNotification('_lody/session/activity_update', { version: 1, sessionId, state: nextState, backgroundTaskCount: count });
  }

  function emitGoalSnapshot(snapshot) {
    if (!eventSink) return;
    const next = snapshot === null || snapshot === undefined ? null : snapshot;
    if (lastGoalSnapshot !== undefined && JSON.stringify(lastGoalSnapshot) === JSON.stringify(next)) return;
    if (lastGoalSnapshot === undefined && next === null) {
      lastGoalSnapshot = null;
      return;
    }
    lastGoalSnapshot = next;
    emitSinkUpdate({ sessionUpdate: 'session_info_update', _meta: { lody: { goal: next } } });
  }

  function emitGoalFromAlma(goal) {
    emitGoalSnapshot(mapAlmaGoalSnapshot(goal));
  }

  async function refreshMonitor() {
    if (closed || !eventSink) return;
    const signal = monitorAbort ? monitorAbort.signal : undefined;
    if (threadId) {
      try {
        const status = await requestJson(baseUrl, 'GET', '/api/threads/' + encodeURIComponent(threadId) + '/run-status', undefined, { timeoutMs: timeouts.requestMs, signal });
        monitorFailures = 0;
        monitorDelayMs = ACTIVITY_POLL_MS;
        if (closed || !eventSink) return;
        const activity = status && typeof status.activity === 'object' && status.activity ? status.activity : {};
        const shells = typeof activity.backgroundShells === 'number' && Number.isFinite(activity.backgroundShells) && activity.backgroundShells > 0 ? Math.floor(activity.backgroundShells) : 0;
        const tasks = typeof activity.backgroundTasks === 'number' && Number.isFinite(activity.backgroundTasks) && activity.backgroundTasks > 0 ? Math.floor(activity.backgroundTasks) : 0;
        const busy = status && status.busy === true;
        let state = busy ? 'running' : 'idle';
        if (hasPendingApprovals() || hasPendingQuestions()) state = 'requires_action';
        emitActivityState(state, shells + tasks);
      } catch {
        monitorFailures += 1;
        if (monitorFailures >= ACTIVITY_POLL_FAILURES) monitorDelayMs = ACTIVITY_POLL_BACKOFF_MS;
      }
      if (monitorTicks % GOAL_POLL_EVERY === 0 && !closed && eventSink) {
        try {
          const payload = await requestJson(baseUrl, 'GET', '/api/threads/' + encodeURIComponent(threadId) + '/goal', undefined, { timeoutMs: timeouts.requestMs, signal });
          if (!closed && eventSink) emitGoalFromAlma(payload && typeof payload === 'object' ? payload.goal : null);
        } catch {}
      }
    }
    monitorTicks += 1;
  }

  function scheduleMonitor(delay) {
    if (closed || !eventSink || monitorTimer) return;
    monitorTimer = setTimeout(() => {
      monitorTimer = null;
      runMonitor();
    }, delay);
  }

  async function runMonitor() {
    if (closed || !eventSink) return;
    if (monitorRunning) {
      monitorKicked = true;
      return;
    }
    monitorRunning = true;
    try {
      await refreshMonitor();
    } catch {}
    monitorRunning = false;
    if (closed || !eventSink) return;
    if (monitorKicked) {
      monitorKicked = false;
      scheduleMonitor(0);
    } else {
      scheduleMonitor(monitorDelayMs);
    }
  }

  function kickMonitor() {
    if (closed || !eventSink) return;
    if (monitorRunning) {
      monitorKicked = true;
      return;
    }
    if (monitorTimer) {
      clearTimeout(monitorTimer);
      monitorTimer = null;
    }
    scheduleMonitor(0);
  }

  function startMonitor() {
    if (monitorTimer || monitorRunning) return;
    monitorAbort = new AbortController();
    if (threadId) kickMonitor();
    else scheduleMonitor(ACTIVITY_POLL_MS);
  }

  function stopMonitor() {
    if (monitorTimer) {
      clearTimeout(monitorTimer);
      monitorTimer = null;
    }
    if (monitorAbort) {
      try {
        monitorAbort.abort();
      } catch {}
      monitorAbort = null;
    }
    monitorKicked = false;
  }

  function setEventSink(sink) {
    eventSink = sink && typeof sink === 'object' ? sink : null;
    if (eventSink) startMonitor();
    else stopMonitor();
  }

  function emitChunk(turn, messageId, kind, text) {
    if (typeof text !== 'string' || text.length === 0) return;
    if (kind === 'reasoning') {
      pushUpdate(turn, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text }, messageId });
      return;
    }
    const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId };
    if (!turn.turnIdEmitted) {
      update._meta = { lody: { turnId: messageId } };
      turn.turnIdEmitted = true;
    }
    pushUpdate(turn, update);
  }

  function appendStreamText(turn, messageId, kind, text) {
    if (typeof text !== 'string' || text.length === 0) return;
    const state = messageState(turn, messageId);
    if (kind === 'reasoning') state.reasoning += text;
    else state.text += text;
    emitChunk(turn, messageId, kind, text);
  }

  function syncAccumulated(turn, messageId, kind, full) {
    if (typeof full !== 'string') return;
    const state = messageState(turn, messageId);
    const current = kind === 'reasoning' ? state.reasoning : state.text;
    if (full.length <= current.length) return;
    if (!full.startsWith(current)) return;
    const extra = full.slice(current.length);
    if (kind === 'reasoning') state.reasoning = full;
    else state.text = full;
    emitChunk(turn, messageId, kind, extra);
  }

  function cloneToolInput(input) {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) return { ...input };
    return input;
  }

  function sameJsonValue(a, b) {
    if (a === b) return true;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }

  function stringifyToolValue(value) {
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) return '';
    try {
      const text = JSON.stringify(value);
      return typeof text === 'string' ? text : String(value);
    } catch {
      return String(value);
    }
  }

  function toolContentText(output, errorText) {
    if (errorText !== undefined && errorText !== null && errorText !== '') return stringifyToolValue(errorText);
    return stringifyToolValue(output);
  }

  function toolContentBlocks(text) {
    return [{ type: 'content', content: { type: 'text', text } }];
  }

  function mapSubagentTaskStatus(status, output, errorText) {
    if (typeof status === 'string') {
      const value = status.toLowerCase();
      if (value === 'running' || value === 'in_progress' || value === 'pending' || value === 'active') return 'in_progress';
      if (value === 'completed' || value === 'complete' || value === 'success' || value === 'succeeded' || value === 'done') return 'completed';
      if (value === 'failed' || value === 'error' || value === 'errored' || value === 'killed' || value === 'cancelled' || value === 'canceled' || value === 'stopped' || value === 'timed_out' || value === 'timeout') return 'failed';
    }
    if (output && typeof output === 'object') {
      if (typeof output.status === 'string') {
        const mapped = mapSubagentTaskStatus(output.status, null, errorText);
        if (mapped) return mapped;
      }
      if (typeof output.error === 'string' && output.error) return 'failed';
    }
    if (typeof errorText === 'string' && errorText) return 'failed';
    if (status === 'completed') return 'completed';
    if (status === 'failed') return 'failed';
    if (status === 'in_progress') return 'in_progress';
    return 'pending';
  }

  function buildTaskMeta(toolCallId, name, input, output, errorText, status) {
    if (!isSubagentToolName(name)) return null;
    const out = output && typeof output === 'object' && !Array.isArray(output) ? output : null;
    const inp = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const taskId = out && typeof out.taskId === 'string' && out.taskId ? out.taskId : toolCallId;
    const meta = {
      version: 1,
      taskId,
      kind: 'subagent',
      status: mapSubagentTaskStatus(out && out.status, out, errorText) || status || 'pending',
    };
    if (typeof inp.description === 'string' && inp.description) meta.description = inp.description;
    else if (out && typeof out.description === 'string' && out.description) meta.description = out.description;
    if (out && typeof out.result === 'string' && out.result) meta.summary = sanitizeSnippet(out.result, 200);
    if (out && typeof out.error === 'string' && out.error) meta.error = sanitizeSnippet(out.error, 200);
    else if (typeof errorText === 'string' && errorText) meta.error = sanitizeSnippet(errorText, 200);
    return meta;
  }

  function resolveDeltaToolCallId(state, delta) {
    if (typeof delta.toolCallId === 'string' && delta.toolCallId) {
      if (Number.isInteger(delta.partIndex) && delta.partIndex >= 0) state.partTools.set(delta.partIndex, delta.toolCallId);
      return delta.toolCallId;
    }
    if (Number.isInteger(delta.partIndex) && state.partTools.has(delta.partIndex)) return state.partTools.get(delta.partIndex);
    return null;
  }

  function applyToolRecord(turn, toolCallId, record, patch) {
    const update = { sessionUpdate: 'tool_call_update', toolCallId };
    let changed = false;
    if (patch.status !== undefined && patch.status !== record.status) {
      record.status = patch.status;
      update.status = patch.status;
      changed = true;
    }
    if (patch.input !== undefined) {
      const nextInput = cloneToolInput(patch.input);
      if (!sameJsonValue(record.input, nextInput)) {
        record.input = nextInput;
        update.rawInput = nextInput;
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'output')) record.output = patch.output;
    if (Object.prototype.hasOwnProperty.call(patch, 'errorText')) record.errorText = patch.errorText;
    if (record.status === 'completed' || record.status === 'failed') {
      const text = toolContentText(record.output, record.errorText);
      if (text !== record.contentText) {
        record.contentText = text;
        if (text) {
          update.content = toolContentBlocks(text);
          changed = true;
        }
      }
    }
    const nextTaskMeta = buildTaskMeta(toolCallId, record.name, record.input, record.output, record.errorText, record.status);
    if (nextTaskMeta && JSON.stringify(nextTaskMeta) !== JSON.stringify(record.taskMeta)) {
      record.taskMeta = nextTaskMeta;
      update._meta = { lody: { task: nextTaskMeta } };
      changed = true;
    } else if (!nextTaskMeta && record.taskMeta) {
      record.taskMeta = null;
    }
    if (changed) pushUpdate(turn, update);
  }

  function createToolRecord(turn, toolCallId, name, status, input, output, errorText, emitRawInput) {
    const taskMeta = buildTaskMeta(toolCallId, name, input, output, errorText, status);
    const record = { name, status, input: input !== undefined ? cloneToolInput(input) : undefined, output, errorText, contentText: '', taskMeta };
    const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status };
    if (emitRawInput) update.rawInput = input;
    if (taskMeta) update._meta = { lody: { task: taskMeta } };
    pushUpdate(turn, update);
    if (status === 'completed' || status === 'failed') {
      const text = toolContentText(output, errorText);
      if (text) {
        record.contentText = text;
        pushUpdate(turn, { sessionUpdate: 'tool_call_update', toolCallId, content: toolContentBlocks(text) });
      }
    }
    return record;
  }

  function toolPartInput(part) {
    return part.input !== undefined ? part.input : part.rawInput;
  }

  function syncToolPart(turn, messageId, partIndex, part) {
    const state = messageState(turn, messageId);
    let toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : null;
    if (!toolCallId) toolCallId = messageId + ':' + partIndex;
    if (Number.isInteger(partIndex)) state.partTools.set(partIndex, toolCallId);
    const name = toolNameOf(part);
    const status = mapToolStatus(part.state);
    const record = state.toolCalls.get(toolCallId);
    if (!record) {
      const partInput = toolPartInput(part);
      const created = createToolRecord(turn, toolCallId, name, status, partInput, part.output, part.errorText, partInput !== undefined);
      state.toolCalls.set(toolCallId, created);
      return;
    }
    const patch = { status };
    const partInput = toolPartInput(part);
    if (partInput !== undefined) patch.input = partInput;
    if (Object.prototype.hasOwnProperty.call(part, 'output')) patch.output = part.output;
    if (Object.prototype.hasOwnProperty.call(part, 'errorText')) patch.errorText = part.errorText;
    applyToolRecord(turn, toolCallId, record, patch);
  }

  function syncSnapshot(turn, chatMessage) {
    const message = chatMessage.message || {};
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const messageId = chatMessage.id;
    const text = parts
      .filter((p) => p && p.type === 'text')
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    const reasoning = parts
      .filter((p) => p && p.type === 'reasoning')
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    syncAccumulated(turn, messageId, 'text', text);
    syncAccumulated(turn, messageId, 'reasoning', reasoning);
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (isToolPart(part)) syncToolPart(turn, messageId, index, part);
    }
  }

  function applyDelta(turn, delta, fallbackMessageId) {
    if (!delta || typeof delta !== 'object') return;
    const messageId = typeof delta.messageId === 'string' ? delta.messageId : fallbackMessageId;
    if (typeof messageId !== 'string' || !turn.messageIds.has(messageId)) return;
    if (delta.type === 'text_append') {
      if (delta.partType === 'reasoning') appendStreamText(turn, messageId, 'reasoning', delta.text);
      else if (delta.partType === 'text' || delta.partType === undefined) appendStreamText(turn, messageId, 'text', delta.text);
      return;
    }
    if (delta.type === 'part_add') {
      const part = delta.part;
      if (!part || typeof part !== 'object') return;
      if (part.type === 'text') appendStreamText(turn, messageId, 'text', part.text);
      else if (part.type === 'reasoning') appendStreamText(turn, messageId, 'reasoning', part.text);
      else if (isToolPart(part)) syncToolPart(turn, messageId, delta.partIndex, part);
      return;
    }
    if (delta.type === 'tool_input_append') {
      const state = messageState(turn, messageId);
      const toolCallId = resolveDeltaToolCallId(state, delta);
      if (!toolCallId) return;
      const record = state.toolCalls.get(toolCallId);
      const inputKey = typeof delta.inputKey === 'string' && delta.inputKey ? delta.inputKey : null;
      const text = typeof delta.text === 'string' ? delta.text : '';
      if (!record || !inputKey || !text) return;
      const nextInput = record.input !== null && typeof record.input === 'object' && !Array.isArray(record.input) ? { ...record.input } : {};
      const previous = nextInput[inputKey];
      const base = typeof previous === 'string' ? previous : previous === undefined || previous === null ? '' : String(previous);
      nextInput[inputKey] = base + text;
      applyToolRecord(turn, toolCallId, record, { input: nextInput });
      return;
    }
    if (delta.type === 'part_update') {
      const state = messageState(turn, messageId);
      const toolCallId = resolveDeltaToolCallId(state, delta);
      const updates = delta.updates && typeof delta.updates === 'object' && !Array.isArray(delta.updates) ? delta.updates : null;
      if (!toolCallId || !updates) return;
      const record = state.toolCalls.get(toolCallId);
      if (!record) return;
      const patch = {};
      if (typeof updates.state === 'string') patch.status = mapToolStatus(updates.state);
      if (updates.input !== undefined) patch.input = updates.input;
      if (Object.prototype.hasOwnProperty.call(updates, 'output')) patch.output = updates.output;
      if (Object.prototype.hasOwnProperty.call(updates, 'errorText')) patch.errorText = updates.errorText;
      if (Object.keys(patch).length === 0) return;
      applyToolRecord(turn, toolCallId, record, patch);
      return;
    }
    if (delta.type === 'tool_output_set') {
      const state = messageState(turn, messageId);
      const toolCallId = resolveDeltaToolCallId(state, delta);
      if (!toolCallId) return;
      const status = mapToolStatus(delta.state);
      const record = state.toolCalls.get(toolCallId);
      if (!record) {
        const created = createToolRecord(turn, toolCallId, 'tool', status, delta.input, delta.output, delta.errorText, delta.input !== undefined);
        state.toolCalls.set(toolCallId, created);
        return;
      }
      const patch = { status };
      if (delta.output !== undefined) patch.output = delta.output;
      if (delta.errorText !== undefined) patch.errorText = delta.errorText;
      if (delta.input !== undefined) patch.input = delta.input;
      applyToolRecord(turn, toolCallId, record, patch);
    }
  }

  function approvalAborted(turn) {
    return turn.settled || turn.cancelRequested || closed || turn.approvalAbort.signal.aborted || activeTurn !== turn;
  }

  function stopApprovalPolling(turn) {
    if (turn.approvalTimer) {
      clearTimeout(turn.approvalTimer);
      turn.approvalTimer = null;
    }
    try {
      turn.approvalAbort.abort();
    } catch {}
  }

  function scheduleApprovalPoll(turn) {
    if (!turn.requestPermission || approvalAborted(turn) || turn.approvalTimer) return;
    turn.approvalTimer = setTimeout(() => {
      turn.approvalTimer = null;
      pollApprovals(turn).catch(() => {});
    }, APPROVAL_POLL_MS);
  }

  async function pollApprovals(turn) {
    if (!turn.requestPermission || approvalAborted(turn)) return;
    try {
      const list = await requestJson(baseUrl, 'GET', '/api/handoff/tool-approvals', undefined, {
        timeoutMs: timeouts.requestMs,
        signal: turn.approvalAbort.signal,
      });
      if (!approvalAborted(turn) && Array.isArray(list)) {
        for (const item of list) handleApproval(turn, item);
      }
    } catch {}
    scheduleApprovalPoll(turn);
  }

  function handleApproval(turn, item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    if (approvalAborted(turn)) return;
    if (typeof threadId !== 'string' || !threadId) return;
    if (typeof item.threadId !== 'string' || item.threadId !== threadId) return;
    if (typeof item.requestId !== 'string' || !item.requestId) return;
    if (item.active === false) return;
    const existing = turn.approvals.get(item.requestId);
    if (existing) {
      if (existing.done || existing.resolving || existing.posting) return;
      if (existing.action && existing.postAttempts < APPROVAL_POST_MAX_ATTEMPTS) {
        const retryTask = postApprovalResponse(existing)
          .catch(() => {})
          .finally(() => {
            turn.approvalTasks.delete(retryTask);
          });
        turn.approvalTasks.add(retryTask);
      }
      return;
    }
    const state = { item, action: null, resolving: true, posting: false, postAttempts: 0, done: false };
    turn.approvals.set(item.requestId, state);
    kickMonitor();
    const task = resolveApproval(turn, state)
      .catch(() => {})
      .finally(() => {
        state.resolving = false;
        turn.approvalTasks.delete(task);
      });
    turn.approvalTasks.add(task);
  }

  function raceApproval(promise, signal) {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value === true);
      };
      const onAbort = () => finish(false);
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => finish(value === true),
        () => finish(false)
      );
    });
  }

  async function resolveApproval(turn, state) {
    let allowed = false;
    if (activePermissionMode() === 'auto') {
      allowed = true;
      const metadata = state.item.metadata && typeof state.item.metadata === 'object' ? state.item.metadata : {};
      const toolCallId = typeof metadata.toolCallId === 'string' && metadata.toolCallId ? metadata.toolCallId : 'alma-approval-' + state.item.requestId;
      const command = typeof metadata.command === 'string' && metadata.command ? metadata.command : null;
      const title = typeof state.item.title === 'string' && state.item.title.trim() ? state.item.title.trim() : command || 'Tool approval';
      const text = '已按 auto 策略自动允许' + (command ? ': ' + command : '');
      pushUpdate(turn, { sessionUpdate: 'tool_call', toolCallId, title, status: 'pending', rawInput: metadata });
      pushUpdate(turn, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: toolContentBlocks(text) });
    } else if (!approvalAborted(turn)) {
      try {
        const pending = turn.requestPermission(state.item, turn.approvalAbort.signal);
        allowed = await raceApproval(pending, turn.approvalAbort.signal);
      } catch {
        allowed = false;
      }
    }
    if (approvalAborted(turn)) allowed = false;
    state.action = allowed ? 'allow_once' : 'deny';
    await postApprovalResponse(state);
  }

  async function postApprovalResponse(state) {
    if (state.done || state.posting || !state.action) return;
    state.posting = true;
    state.postAttempts += 1;
    try {
      await requestJson(baseUrl, 'POST', '/api/handoff/tool-approvals', { requestId: state.item.requestId, response: { action: state.action } }, { timeoutMs: timeouts.requestMs });
      state.done = true;
    } catch (err) {
      if (err && (err.status === 404 || err.status === 409)) state.done = true;
      else if (state.postAttempts >= APPROVAL_POST_MAX_ATTEMPTS) state.done = true;
    } finally {
      state.posting = false;
      kickMonitor();
    }
  }

  function handoffAborted(turn) {
    return turn.settled || turn.cancelRequested || closed || activeTurn !== turn || turn.abort.signal.aborted;
  }

  function closeHandoffSocket(turn) {
    if (turn.handoffTimer) {
      clearTimeout(turn.handoffTimer);
      turn.handoffTimer = null;
    }
    const ws = turn.handoffWs;
    turn.handoffWs = null;
    if (!ws) return;
    try {
      if (turn.handoffCloseListener) ws.removeEventListener('close', turn.handoffCloseListener);
      if (turn.handoffErrorListener) ws.removeEventListener('error', turn.handoffErrorListener);
    } catch {}
    turn.handoffCloseListener = null;
    turn.handoffErrorListener = null;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close();
    } catch {}
  }

  function attachHandoffSocket(turn, ws) {
    const onClose = () => {
      try {
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('error', onError);
      } catch {}
      if (turn.handoffCloseListener === onClose) {
        turn.handoffCloseListener = null;
        turn.handoffErrorListener = null;
      }
      if (turn.handoffWs !== ws) return;
      turn.handoffWs = null;
      scheduleHandoffReconnect(turn);
    };
    const onError = () => {};
    turn.handoffWs = ws;
    turn.handoffCloseListener = onClose;
    turn.handoffErrorListener = onError;
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
    if (ws.readyState === 2 || ws.readyState === 3) onClose();
  }

  function scheduleHandoffReconnect(turn) {
    if (handoffAborted(turn) || turn.handoffWs || turn.handoffTimer) return;
    if (turn.handoffReconnects >= HANDOFF_WS_RECONNECT_MAX) return;
    turn.handoffReconnects += 1;
    turn.handoffTimer = setTimeout(() => {
      turn.handoffTimer = null;
      if (handoffAborted(turn) || turn.handoffWs) return;
      openHandoffSocket(turn).catch(() => {
        scheduleHandoffReconnect(turn);
      });
    }, HANDOFF_WS_RECONNECT_DELAY_MS);
  }

  async function openHandoffSocket(turn) {
    if (handoffAborted(turn)) return false;
    const ws = await connectWebSocket(handoffWsUrl, Math.min(timeouts.connectMs, HANDOFF_WS_CONNECT_MS), turn.abort.signal);
    if (handoffAborted(turn)) {
      try {
        ws.close();
      } catch {}
      return false;
    }
    attachHandoffSocket(turn, ws);
    return true;
  }

  function questionAborted(turn) {
    return turn.settled || turn.cancelRequested || closed || activeTurn !== turn || turn.questionAbort.signal.aborted;
  }

  function stopQuestionPolling(turn) {
    if (turn.questionPollTimer) {
      clearTimeout(turn.questionPollTimer);
      turn.questionPollTimer = null;
    }
    try {
      turn.questionAbort.abort();
    } catch {}
  }

  function closeQuestionSocket(turn) {
    if (turn.questionTimer) {
      clearTimeout(turn.questionTimer);
      turn.questionTimer = null;
    }
    const ws = turn.questionWs;
    turn.questionWs = null;
    if (!ws) return;
    try {
      if (turn.questionCloseListener) ws.removeEventListener('close', turn.questionCloseListener);
      if (turn.questionErrorListener) ws.removeEventListener('error', turn.questionErrorListener);
      if (turn.questionMessageListener) ws.removeEventListener('message', turn.questionMessageListener);
    } catch {}
    turn.questionCloseListener = null;
    turn.questionErrorListener = null;
    turn.questionMessageListener = null;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close();
    } catch {}
  }

  function handleQuestionRequest(turn, request) {
    if (!turn.requestElicitation) return;
    if (questionAborted(turn)) return;
    if (!request || typeof request !== 'object' || Array.isArray(request)) return;
    if (typeof threadId !== 'string' || !threadId) return;
    if (typeof request.threadId !== 'string' || request.threadId !== threadId) return;
    if (typeof request.requestId !== 'string' || !request.requestId) return;
    if (!Array.isArray(request.questions) || request.questions.length === 0) return;
    if (turn.questions.has(request.requestId)) return;
    const state = { request, response: null, resolving: true, posting: false, done: false };
    turn.questions.set(request.requestId, state);
    kickMonitor();
    const task = resolveQuestion(turn, state)
      .catch(() => {})
      .finally(() => {
        state.resolving = false;
        turn.questionTasks.delete(task);
      });
    turn.questionTasks.add(task);
  }

  function attachQuestionSocket(turn, ws) {
    const onClose = () => {
      try {
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('message', onMessage);
      } catch {}
      if (turn.questionCloseListener === onClose) {
        turn.questionCloseListener = null;
        turn.questionErrorListener = null;
        turn.questionMessageListener = null;
      }
      if (turn.questionWs !== ws) return;
      turn.questionWs = null;
      scheduleQuestionReconnect(turn);
    };
    const onError = () => {};
    const onMessage = (event) => {
      if (questionAborted(turn)) return;
      let frame;
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      if (frame && frame.type === 'show' && frame.request && typeof frame.request === 'object') handleQuestionRequest(turn, frame.request);
    };
    turn.questionWs = ws;
    turn.questionCloseListener = onClose;
    turn.questionErrorListener = onError;
    turn.questionMessageListener = onMessage;
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);
    ws.addEventListener('message', onMessage);
    if (ws.readyState === 2 || ws.readyState === 3) onClose();
  }

  function scheduleQuestionReconnect(turn) {
    if (questionAborted(turn) || turn.questionWs || turn.questionTimer) return;
    if (turn.questionReconnects >= QUESTION_WS_RECONNECT_MAX) return;
    turn.questionReconnects += 1;
    turn.questionTimer = setTimeout(() => {
      turn.questionTimer = null;
      if (questionAborted(turn) || turn.questionWs) return;
      openQuestionSocket(turn).catch(() => {
        scheduleQuestionReconnect(turn);
      });
    }, QUESTION_WS_RECONNECT_DELAY_MS);
  }

  async function openQuestionSocket(turn) {
    if (questionAborted(turn)) return false;
    const ws = await connectWebSocket(questionWsUrl, Math.min(timeouts.connectMs, QUESTION_WS_CONNECT_MS), turn.abort.signal);
    if (questionAborted(turn)) {
      try {
        ws.close();
      } catch {}
      return false;
    }
    attachQuestionSocket(turn, ws);
    return true;
  }

  function scheduleQuestionPoll(turn) {
    if (!turn.requestElicitation || questionAborted(turn) || turn.questionPollTimer) return;
    turn.questionPollTimer = setTimeout(() => {
      turn.questionPollTimer = null;
      pollQuestions(turn).catch(() => {});
    }, QUESTION_POLL_MS);
  }

  async function pollQuestions(turn) {
    if (!turn.requestElicitation || questionAborted(turn)) return;
    try {
      const list = await requestJson(baseUrl, 'GET', '/api/handoff/user-questions', undefined, {
        timeoutMs: timeouts.requestMs,
        signal: turn.questionAbort.signal,
      });
      if (!questionAborted(turn) && Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object' && !Array.isArray(item)) handleQuestionRequest(turn, item);
        }
      }
    } catch {}
    scheduleQuestionPoll(turn);
  }

  function mapQuestionAnswers(questions, result) {
    let content = null;
    if (result && typeof result === 'object') {
      if (result.content && typeof result.content === 'object' && !Array.isArray(result.content)) content = result.content;
      else if (result.answers && typeof result.answers === 'object' && !Array.isArray(result.answers)) content = result.answers;
      else if (result._meta && typeof result._meta === 'object' && result._meta.lody && typeof result._meta.lody === 'object' && result._meta.lody.answers && typeof result._meta.lody.answers === 'object' && !Array.isArray(result._meta.lody.answers)) content = result._meta.lody.answers;
    }
    if (!content) content = {};
    const answers = [];
    for (let index = 0; index < questions.length; index++) {
      const q = questions[index] && typeof questions[index] === 'object' ? questions[index] : {};
      const options = Array.isArray(q.options) ? q.options.map((option) => (option && typeof option.label === 'string' ? option.label : null)).filter(Boolean) : [];
      const allowCustom = q.allowCustomAnswer === true || options.length === 0;
      const key = 'question_' + index;
      const raw = content[key];
      const rawCustom = content[key + '__custom'];
      const selected = [];
      let custom = typeof rawCustom === 'string' ? rawCustom.trim() : '';
      const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
      for (const value of values) {
        if (typeof value !== 'string') continue;
        if (options.includes(value)) selected.push(value);
        else if (allowCustom && !custom) custom = value.trim();
      }
      if (!allowCustom && options.length > 0) custom = '';
      const answer = { selected };
      if (custom) answer.custom = custom;
      answers.push(answer);
    }
    return answers;
  }

  async function postQuestionResponse(state) {
    if (state.done || state.posting || !state.response) return;
    state.posting = true;
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await requestJson(baseUrl, 'POST', '/api/handoff/user-questions', { requestId: state.request.requestId, response: state.response }, { timeoutMs: timeouts.requestMs });
          state.done = true;
          return;
        } catch (err) {
          if (err && (err.status === 404 || err.status === 409)) {
            state.done = true;
            return;
          }
          if (attempt >= QUESTION_POST_MAX_ATTEMPTS) {
            state.done = true;
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, QUESTION_POLL_MS));
        }
      }
    } finally {
      state.posting = false;
      kickMonitor();
    }
  }

  async function resolveQuestion(turn, state) {
    let result = null;
    if (!questionAborted(turn)) {
      try {
        result = await turn.requestElicitation(state.request, turn.questionAbort.signal);
      } catch {
        result = null;
      }
    }
    let response;
    if (questionAborted(turn) || !result || typeof result !== 'object') {
      response = { action: 'decline' };
    } else if (result.action === 'accept') {
      response = { action: 'accept', answers: mapQuestionAnswers(state.request.questions, result) };
    } else if (result.action === 'decline' || result.action === 'cancel') {
      response = { action: result.action };
    } else {
      response = { action: 'decline' };
    }
    state.response = response;
    await postQuestionResponse(state);
  }

  function declinePendingQuestions(turn) {
    if (!turn.questions) return;
    for (const state of turn.questions.values()) {
      if (!state || state.done || state.response) continue;
      state.response = { action: 'decline' };
      const task = postQuestionResponse(state)
        .catch(() => {})
        .finally(() => {
          turn.questionTasks.delete(task);
        });
      turn.questionTasks.add(task);
    }
  }

  function sendStopGeneration(turn) {
    const ws = turn.ws;
    if (!turn.sent || !threadId || !ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({ type: 'stop_generation', data: { threadId } }));
      return true;
    } catch {
      return false;
    }
  }

  async function fetchThreadIdle(turn) {
    const status = await requestJson(
      baseUrl,
      'GET',
      '/api/threads/' + encodeURIComponent(threadId) + '/run-status',
      undefined,
      { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
    );
    return isThreadGenerationIdle(status);
  }

  function emitUsage(turn, data) {
    if (turn.usageEmitted) return;
    if (!options.usageLedger || typeof options.usageLedger.update !== 'function') return;
    const usage = data && data.usage && typeof data.usage === 'object' ? data.usage : null;
    if (!usage) return;
    const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
    const inputRaw = num(usage.inputTokens);
    const outputRaw = num(usage.outputTokens);
    if (inputRaw === undefined && outputRaw === undefined) return;
    const inputRawN = inputRaw ?? 0;
    const outputRawN = outputRaw ?? 0;
    const cacheRead = num(usage.cachedInputTokens) ?? 0;
    const cacheWrite = num(usage.cacheWriteInputTokens);
    const reasoning = num(usage.reasoningTokens) ?? 0;
    const totalCache = cacheRead + (cacheWrite ?? 0);
    const excludesCache = totalCache > 0 && totalCache > inputRawN;
    const inputTokens = excludesCache ? inputRawN : Math.max(0, inputRawN - cacheRead - (cacheWrite ?? 0));
    const outputTokens = Math.max(0, outputRawN - reasoning);
    const mapped = { inputTokens, outputTokens, cacheReadInputTokens: cacheRead };
    if (cacheWrite !== undefined) mapped.cacheCreationInputTokens = cacheWrite;
    if (reasoning > 0) mapped.reasoningOutputTokens = reasoning;
    const providerId = typeof data.providerId === 'string' && data.providerId ? data.providerId : '';
    const modelId = typeof data.model === 'string' && data.model ? data.model : '';
    let modelKey = providerId && modelId ? providerId + ':' + modelId : modelId || providerId;
    if (!modelKey) {
      const turnOptions = options.getTurnOptions ? options.getTurnOptions() : null;
      modelKey = turnOptions && typeof turnOptions.model === 'string' && turnOptions.model ? turnOptions.model : 'unknown';
    }
    const operationId = typeof data.assistantMessageId === 'string' && data.assistantMessageId ? data.assistantMessageId : 'turn-' + turn.sequence;
    turn.usageEmitted = true;
    const update = options.usageLedger.update({ sessionId: options.sessionId, operationId, model: modelKey, usage: mapped });
    if (update) pushNotification(turn, '_lody/session/usage_update', update);
  }

  function applyConfirmedTerminal(turn, candidate) {
    if (!candidate || turn.settled) return;
    if (turn.cancelRequested) {
      turn.confirmedEnd = true;
      finishTurn(turn, { stopReason: 'cancelled' });
      return;
    }
    if (candidate.kind === 'completed') {
      const stopReason = mapStopReason(candidate.data ? candidate.data.turnEndReason : undefined);
      if (stopReason === undefined) {
        turn.confirmedEnd = true;
        finishTurn(turn, null, almaError('Alma ended the turn with an error', 'ALMA_TURN_ERROR'));
        return;
      }
      emitUsage(turn, candidate.data);
      turn.confirmedEnd = true;
      finishTurn(turn, { stopReason });
      return;
    }
    if (candidate.kind === 'error') {
      const rawError = candidate.data && typeof candidate.data.error === 'string' ? candidate.data.error : '';
      const endReason = candidate.data && typeof candidate.data.turnEndReason === 'string' ? candidate.data.turnEndReason.toLowerCase() : '';
      // Alma reports its own stop as generation_error; only a real failure may reach ACP as an error.
      if (/generation stopped/i.test(rawError) || endReason === 'stopped') {
        turn.confirmedEnd = true;
        finishTurn(turn, { stopReason: 'cancelled' });
        return;
      }
      const message = rawError ? sanitizeSnippet(rawError, 300) : 'unknown error';
      turn.confirmedEnd = true;
      finishTurn(turn, null, almaError('Alma turn failed: ' + message, 'ALMA_TURN_ERROR'));
      return;
    }
    if (candidate.kind === 'stopped') {
      turn.confirmedEnd = true;
      finishTurn(turn, { stopReason: 'cancelled' });
    }
  }

  function terminalPriority(candidate) {
    if (!candidate) return 0;
    if (candidate.kind === 'error') return 3;
    if (candidate.kind === 'completed') {
      const stopReason = mapStopReason(candidate.data ? candidate.data.turnEndReason : undefined);
      return stopReason === undefined ? 3 : 2;
    }
    if (candidate.kind === 'stopped') return 1;
    return 0;
  }

  function queueTerminalVerification(turn, candidate) {
    if (turn.settled) return;
    if (turn.terminalCheck) {
      if (!turn.pendingTerminal || terminalPriority(candidate) > terminalPriority(turn.pendingTerminal)) {
        turn.pendingTerminal = candidate;
      }
      return;
    }
    turn.terminalCheck = true;
    turn.pendingTerminal = candidate;
    (async () => {
      let idle = false;
      let failure = null;
      try {
        idle = await fetchThreadIdle(turn);
      } catch (err) {
        failure = err;
      }
      turn.terminalCheck = false;
      const queued = turn.pendingTerminal;
      turn.pendingTerminal = null;
      if (turn.settled) return;
      if (failure) {
        turn.confirmedEnd = false;
        if (turn.cancelRequested) {
          finishTurn(turn, { stopReason: 'cancelled' });
          return;
        }
        finishTurn(turn, null, almaError('Could not verify Alma thread state: ' + sanitizeSnippet(failure && failure.message ? failure.message : String(failure)), 'ALMA_THREAD_STATE', failure));
        return;
      }
      if (!idle) return;
      applyConfirmedTerminal(turn, queued);
    })();
  }

  function armIdleTimer(turn) {
    if (turn.settled || turn.cancelRequested) return;
    clearTimeout(turn.idleTimer);
    turn.idleTimer = setTimeout(() => {
      if (turn.settled || turn.cancelRequested) return;
      sendStopGeneration(turn);
      finishTurn(turn, null, almaError('Alma turn timed out after ' + timeouts.idleMs + 'ms without progress', 'ALMA_TIMEOUT'));
    }, timeouts.idleMs);
  }

  function compactionFailedUpdate(started, reason) {
    return {
      sessionUpdate: 'tool_call_update',
      toolCallId: started.toolCallId,
      status: 'failed',
      content: toolContentBlocks(reason),
      _meta: { lody: { activity: { version: 1, kind: 'context_compaction', automatic: true, failureReason: reason } } },
    };
  }

  function buildCompactedUpdate(started, data) {
    const toolCallId = started ? started.toolCallId : 'compaction:' + threadId + ':' + Date.now();
    const success = !data || data.success !== false;
    const activity = { version: 1, kind: 'context_compaction', automatic: true };
    if (started) activity.durationMs = Math.max(0, Date.now() - started.startedAt);
    if (data && typeof data.originalTokens === 'number' && Number.isFinite(data.originalTokens)) activity.usedTokensBefore = Math.max(0, Math.floor(data.originalTokens));
    if (data && typeof data.compactedTokens === 'number' && Number.isFinite(data.compactedTokens)) activity.usedTokensAfter = Math.max(0, Math.floor(data.compactedTokens));
    if (!success) activity.failureReason = data && typeof data.error === 'string' && data.error ? sanitizeSnippet(data.error) : 'compaction failed';
    const summaryParts = [];
    if (data && typeof data.originalTokens === 'number' && typeof data.compactedTokens === 'number') summaryParts.push(data.originalTokens + ' -> ' + data.compactedTokens + ' tokens');
    if (data && typeof data.compactedMessageCount === 'number') summaryParts.push(data.compactedMessageCount + ' messages');
    if (!success) summaryParts.push(activity.failureReason);
    return {
      toolCallId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: success ? 'completed' : 'failed',
        ...(summaryParts.length > 0 ? { content: toolContentBlocks(summaryParts.join(', ')) } : {}),
        _meta: { lody: { activity } },
      },
    };
  }

  function compactionTarget() {
    return activeTurn && !activeTurn.settled ? activeTurn : null;
  }

  function emitCompactionUpdate(update, force = false) {
    const turn = compactionTarget();
    if (turn) {
      pushUpdate(turn, update, force);
      return;
    }
    emitSinkUpdate(update);
  }

  function openCompactionSocket() {
    if (closed || compactionSocket || compactionConnecting) return;
    if (compactionRetryTimer) {
      clearTimeout(compactionRetryTimer);
      compactionRetryTimer = null;
    }
    compactionConnecting = connectWebSocket(wsUrl, timeouts.connectMs)
      .then((ws) => {
        compactionConnecting = null;
        if (closed) {
          try {
            ws.close();
          } catch {}
          return;
        }
        compactionSocket = ws;
        compactionRetryIndex = 0;
        ws.addEventListener('message', (event) => {
          if (closed) return;
          let frame;
          try {
            const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
            frame = JSON.parse(raw);
          } catch {
            return;
          }
          handleCompactionFrame(frame);
        });
        ws.addEventListener('close', () => {
          if (compactionSocket !== ws) return;
          compactionSocket = null;
          scheduleCompactionReconnect();
        });
        ws.addEventListener('error', () => {});
      })
      .catch(() => {
        compactionConnecting = null;
        scheduleCompactionReconnect();
      });
  }

  function scheduleCompactionReconnect() {
    if (closed || compactionSocket || compactionConnecting || compactionRetryTimer) return;
    const delay = COMPACTION_RECONNECT_MS[Math.min(compactionRetryIndex, COMPACTION_RECONNECT_MS.length - 1)];
    compactionRetryIndex += 1;
    compactionRetryTimer = setTimeout(() => {
      compactionRetryTimer = null;
      openCompactionSocket();
    }, delay);
    if (typeof compactionRetryTimer.unref === 'function') compactionRetryTimer.unref();
  }

  function closeCompactionSocket() {
    if (compactionRetryTimer) {
      clearTimeout(compactionRetryTimer);
      compactionRetryTimer = null;
    }
    const ws = compactionSocket;
    compactionSocket = null;
    if (!ws) return;
    try {
      if (ws.readyState === 0 || ws.readyState === 1) ws.close();
    } catch {}
  }

  function sortedForSignature(value) {
    if (Array.isArray(value)) return value.map(sortedForSignature);
    if (!value || typeof value !== 'object') return value;
    const sorted = Object.create(null);
    for (const key of Object.keys(value).sort()) sorted[key] = sortedForSignature(value[key]);
    return sorted;
  }

  function isReplayedCompactionFrame(type, data) {
    const now = Date.now();
    const signature = type + '|' + JSON.stringify(sortedForSignature(data));
    for (const entry of compactionFrameSeen) {
      if (entry && entry.signature === signature && now - entry.at < COMPACTION_FRAME_DEDUPE_MS) return true;
    }
    compactionFrameSeen[compactionFrameSeenIndex] = { signature, at: now };
    compactionFrameSeenIndex = (compactionFrameSeenIndex + 1) % COMPACTION_FRAME_DEDUPE_LIMIT;
    return false;
  }

  function handleCompactionFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    const type = frame.type;
    if (type !== 'context_compaction_started' && type !== 'context_compacted') return;
    const data = frame.data;
    if (!data || typeof data !== 'object' || data.threadId !== threadId) return;
    if (isReplayedCompactionFrame(type, data)) return;
    if (type === 'context_compaction_started') startCompaction(data);
    else finishCompaction(data);
  }

  function startCompaction(data) {
    const messageCount = Number.isFinite(data.messageCount) ? data.messageCount : undefined;
    const key = threadId + '|started|' + (messageCount === undefined ? '' : messageCount);
    if (compactionLive) {
      if (compactionLive.key === key) return;
      failActiveCompaction('compaction restarted');
    }
    const startedAt = Date.now();
    const toolCallId = 'compaction:' + threadId + ':' + startedAt;
    compactionLive = { key, toolCallId, startedAt, messageCount };
    emitCompactionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'Context compaction',
      name: 'context_compaction',
      kind: 'other',
      status: 'in_progress',
      rawInput: messageCount === undefined ? {} : { messageCount },
      _meta: { lody: { activity: { version: 1, kind: 'context_compaction', automatic: true } } },
    });
  }

  function finishCompaction(data) {
    const live = compactionLive;
    compactionLive = null;
    const counts = [data.compactedMessageCount, data.originalTokens, data.compactedTokens, data.savedTokens];
    const key = threadId + '|compacted|' + counts.map((value) => (Number.isFinite(value) ? value : '')).join(':') + (data.success === false ? '|failed' : '');
    if (!live && key === lastCompactionSignature) return;
    lastCompactionSignature = key;
    const built = buildCompactedUpdate(live, data);
    if (!live) {
      emitCompactionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: built.toolCallId,
        title: 'Context compaction',
        name: 'context_compaction',
        kind: 'other',
        status: 'in_progress',
        _meta: { lody: { activity: { version: 1, kind: 'context_compaction', automatic: true } } },
      });
    }
    emitCompactionUpdate(built.update);
  }

  function failActiveCompaction(reason) {
    const live = compactionLive;
    if (!live) return;
    compactionLive = null;
    emitCompactionUpdate(compactionFailedUpdate(live, reason), true);
  }

  async function regenerateTitleIfTemporary(turn) {
    const temporaryTitle = turn.temporaryTitle;
    if (!threadId || !temporaryTitle || turn.titleAttempted || !turn.titleInjected) return;
    if (lastTitle !== temporaryTitle) return;
    turn.titleAttempted = true;
    const regeneratePath = '/api/threads/' + encodeURIComponent(threadId) + '/regenerate-title';
    let regenerated = false;
    for (let attempt = 0; attempt < REGENERATE_TITLE_ATTEMPTS && !regenerated; attempt += 1) {
      try {
        await requestJson(baseUrl, 'POST', regeneratePath, {}, { timeoutMs: REGENERATE_TITLE_TIMEOUT_MS });
        regenerated = true;
      } catch {}
    }
    if (!regenerated) return;
    try {
      const thread = await requestJson(baseUrl, 'GET', '/api/threads/' + encodeURIComponent(threadId), undefined, { timeoutMs: timeouts.requestMs });
      const title = thread && typeof thread.title === 'string' ? thread.title.trim() : '';
      if (!title || title === lastTitle) return;
      lastTitle = title;
      pushUpdate(turn, { sessionUpdate: 'session_info_update', title, _meta: { lody: { titleSource: 'generated' } } });
    } catch {}
  }

  function finishTurn(turn, result, error) {
    if (turn.settled) return;
    turn.settled = true;
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    if (turn.cancelTimer) {
      clearTimeout(turn.cancelTimer);
      turn.cancelTimer = null;
    }
    if (turn.goalTimer) {
      clearTimeout(turn.goalTimer);
      turn.goalTimer = null;
    }
    if (turn.goalTimeout) {
      clearTimeout(turn.goalTimeout);
      turn.goalTimeout = null;
    }
    subagentState.clear();
    stopApprovalPolling(turn);
    closeHandoffSocket(turn);
    stopQuestionPolling(turn);
    closeQuestionSocket(turn);
    declinePendingQuestions(turn);
    turn.approvals.clear();
    if (turn.steerWait) turn.steerWait.finish(false);
    turn.cleanupSignals();
    try {
      turn.abort.abort();
    } catch {}
    const ws = turn.ws;
    if (ws) {
      try {
        if (turn.onWsMessage) ws.removeEventListener('message', turn.onWsMessage);
        if (turn.onWsClose) ws.removeEventListener('close', turn.onWsClose);
        if (turn.onWsError) ws.removeEventListener('error', turn.onWsError);
      } catch {}
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close();
      } catch {}
    }
    if (activeTurn === turn) activeTurn = null;
    kickMonitor();
    if (turn.sent) threadUncertain = !turn.confirmedEnd;
    (async () => {
      try {
        await turn.queue;
      } catch {}
      if (error) {
        turn.reject(error instanceof Error ? error : almaError(String(error), 'ALMA_ERROR'));
      } else if (turn.updateError && !(result && result.stopReason === 'cancelled')) {
        turn.reject(turn.updateError);
      } else {
        turn.resolve(result || { stopReason: 'end_turn' });
      }
      turn.resolveDone();
      if (!error && result && result.stopReason === 'end_turn' && turn.sent && !turn.goalAdopt) {
        regenerateTitleIfTemporary(turn).catch(() => {});
      }
    })();
  }

  function cancelTurn(turn) {
    if (!turn) return Promise.resolve();
    if (turn.settled) return turn.done;
    if (turn.cancelRequested) return turn.done;
    turn.cancelRequested = true;
    failActiveCompaction(COMPACTION_CANCELLED_REASON);
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    stopApprovalPolling(turn);
    closeHandoffSocket(turn);
    stopQuestionPolling(turn);
    closeQuestionSocket(turn);
    declinePendingQuestions(turn);
    kickMonitor();
    if (turn.sent) {
      const sentStop = sendStopGeneration(turn);
      if (sentStop) {
        turn.cancelTimer = setTimeout(() => {
          if (!turn.settled) finishTurn(turn, { stopReason: 'cancelled' });
        }, timeouts.cancelMs);
        return turn.done;
      }
    }
    finishTurn(turn, { stopReason: 'cancelled' });
    return turn.done;
  }

  function handleWsClose(turn) {
    if (turn.settled) return;
    if (turn.cancelRequested) {
      finishTurn(turn, { stopReason: 'cancelled' });
      return;
    }
    finishTurn(turn, null, almaError('Alma connection closed before the turn completed', 'ALMA_DISCONNECTED'));
  }

  function emitSubagentProgress(turn, runId, state, toolName) {
    if (!turn.onNotification) return;
    state.toolCallCount = (state.toolCallCount || 0) + 1;
    pushNotification(turn, '_lody/subagents/event', {
      version: 1,
      sessionId: options.sessionId,
      runId,
      type: 'progress',
      progress: { lastToolName: toolName, toolCallCount: state.toolCallCount },
    });
  }

  function emitSubagentParts(turn, runId, subagentMessageId, parts, state) {
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
        state.textEmitted = true;
        pushNotification(turn, '_lody/subagents/event', {
          version: 1,
          sessionId: options.sessionId,
          runId,
          type: 'output',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
        });
      } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
        pushNotification(turn, '_lody/subagents/event', {
          version: 1,
          sessionId: options.sessionId,
          runId,
          type: 'output',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
        });
      } else if (isToolPart(part)) {
        const toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : subagentMessageId + ':' + index;
        state.toolByPart.set(index, toolCallId);
        const name = toolNameOf(part);
        const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status: mapToolStatus(part.state) };
        if (part.input !== undefined) update.rawInput = part.input;
        pushNotification(turn, '_lody/subagents/event', { version: 1, sessionId: options.sessionId, runId, type: 'output', update });
        emitSubagentProgress(turn, runId, state, name);
      }
    }
  }

  function handleSubagentFrame(turn, type, data) {
    if (!turn.onNotification) return;
    const context = data && typeof data.context === 'object' ? data.context : null;
    if (!context) return;
    const parentToolCallId = typeof context.parentToolCallId === 'string' && context.parentToolCallId ? context.parentToolCallId : undefined;
    const taskId = typeof context.taskId === 'string' && context.taskId ? context.taskId : parentToolCallId;
    if (!taskId) return;
    const subagentMessageId = typeof context.subagentMessageId === 'string' && context.subagentMessageId ? context.subagentMessageId : undefined;
    const msgMeta = data && data.message && typeof data.message.metadata === 'object' && data.message.metadata ? data.message.metadata : data && data.finalMessage && typeof data.finalMessage.metadata === 'object' && data.finalMessage.metadata ? data.finalMessage.metadata : {};
    const modelId = (typeof context.model === 'string' && context.model) || (typeof msgMeta.subagentModel === 'string' && msgMeta.subagentModel) || undefined;
    const reasoningEffort = (typeof context.reasoningEffort === 'string' && context.reasoningEffort) || (typeof msgMeta.subagentEffort === 'string' && msgMeta.subagentEffort) || undefined;
    const baseSnapshot = {
      ...(parentToolCallId ? { parentToolCallId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    const support = () => ({ stream: ['text', 'thought', 'tool'], progress: true, outputRead: 'final_tail', cancel: Boolean(context.taskId) });
    if (type === 'subagent_message_added') {
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: taskId,
        type: 'snapshot',
        snapshot: { state: 'running', ...baseSnapshot, support: support() },
      });
      if (subagentMessageId && data.message && Array.isArray(data.message.parts)) {
        const state = { textEmitted: false, toolByPart: new Map(), toolCallCount: 0 };
        subagentState.set(subagentMessageId, state);
        emitSubagentParts(turn, taskId, subagentMessageId, data.message.parts, state);
      }
      return;
    }
    if (type === 'subagent_message_delta') {
      if (!subagentMessageId) return;
      let state = subagentState.get(subagentMessageId);
      if (!state) {
        state = { textEmitted: false, toolByPart: new Map(), toolCallCount: 0 };
        subagentState.set(subagentMessageId, state);
      }
      const deltas = Array.isArray(data.deltas) ? data.deltas.slice() : [];
      deltas.sort((a, b) => (a && Number.isFinite(a.seq) && b && Number.isFinite(b.seq) ? a.seq - b.seq : 0));
      for (const delta of deltas) {
        if (!delta || typeof delta !== 'object') continue;
        if (delta.type === 'text_append' && typeof delta.text === 'string' && delta.text.length > 0) {
          const isReasoning = delta.partType === 'reasoning';
          if (!isReasoning) state.textEmitted = true;
          pushNotification(turn, '_lody/subagents/event', {
            version: 1,
            sessionId: options.sessionId,
            runId: taskId,
            type: 'output',
            update: {
              sessionUpdate: isReasoning ? 'agent_thought_chunk' : 'agent_message_chunk',
              content: { type: 'text', text: delta.text },
              messageId: subagentMessageId,
            },
          });
        } else if (delta.type === 'part_add' && delta.part && typeof delta.part === 'object') {
          const part = delta.part;
          if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
            state.textEmitted = true;
            pushNotification(turn, '_lody/subagents/event', {
              version: 1,
              sessionId: options.sessionId,
              runId: taskId,
              type: 'output',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
            });
          } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
            pushNotification(turn, '_lody/subagents/event', {
              version: 1,
              sessionId: options.sessionId,
              runId: taskId,
              type: 'output',
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
            });
          } else if (isToolPart(part)) {
            const toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : subagentMessageId + ':' + (Number.isInteger(delta.partIndex) ? delta.partIndex : 0);
            if (Number.isInteger(delta.partIndex)) state.toolByPart.set(delta.partIndex, toolCallId);
            const name = toolNameOf(part);
            const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status: mapToolStatus(part.state) };
            if (part.input !== undefined) update.rawInput = part.input;
            pushNotification(turn, '_lody/subagents/event', { version: 1, sessionId: options.sessionId, runId: taskId, type: 'output', update });
            emitSubagentProgress(turn, taskId, state, name);
          }
        } else if (delta.type === 'tool_output_set') {
          let toolCallId = typeof delta.toolCallId === 'string' && delta.toolCallId ? delta.toolCallId : null;
          if (!toolCallId && Number.isInteger(delta.partIndex)) toolCallId = state.toolByPart.get(delta.partIndex) || null;
          if (!toolCallId) continue;
          pushNotification(turn, '_lody/subagents/event', {
            version: 1,
            sessionId: options.sessionId,
            runId: taskId,
            type: 'output',
            update: { sessionUpdate: 'tool_call_update', toolCallId, status: mapToolStatus(delta.state) },
          });
        } else if (delta.type === 'part_update' && delta.updates && typeof delta.updates === 'object') {
          let toolCallId = typeof delta.toolCallId === 'string' && delta.toolCallId ? delta.toolCallId : null;
          if (!toolCallId && Number.isInteger(delta.partIndex)) toolCallId = state.toolByPart.get(delta.partIndex) || null;
          if (!toolCallId || typeof delta.updates.state !== 'string') continue;
          pushNotification(turn, '_lody/subagents/event', {
            version: 1,
            sessionId: options.sessionId,
            runId: taskId,
            type: 'output',
            update: { sessionUpdate: 'tool_call_update', toolCallId, status: mapToolStatus(delta.updates.state) },
          });
        }
      }
      return;
    }
    if (type === 'subagent_message_completed') {
      const state = subagentMessageId ? subagentState.get(subagentMessageId) : null;
      if (subagentMessageId && data.finalMessage && Array.isArray(data.finalMessage.parts) && (!state || !state.textEmitted)) {
        const finalState = state || { textEmitted: false, toolByPart: new Map(), toolCallCount: 0 };
        emitSubagentParts(turn, taskId, subagentMessageId, data.finalMessage.parts, finalState);
      }
      if (subagentMessageId) subagentState.delete(subagentMessageId);
      const snapshot = { state: 'completed', ...baseSnapshot, endedAtEpochSeconds: Math.floor(Date.now() / 1000), support: support() };
      if (data && typeof data.error === 'string' && data.error) {
        snapshot.state = 'failed';
        snapshot.reason = { code: 'error', message: sanitizeSnippet(data.error) };
      }
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: taskId,
        type: 'snapshot',
        snapshot,
      });
    }
  }

  function handleWsMessage(turn, event) {
    if (turn.settled) return;
    let frame;
    try {
      const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    const type = frame.type;
    const data = frame.data;
    if (type === 'error') {
      if (turn.cancelRequested) return;
      const message = data && typeof data.error === 'string' ? sanitizeSnippet(data.error) : 'unknown error';
      finishTurn(turn, null, almaError('Alma rejected the request: ' + message, 'ALMA_SERVER_ERROR'));
      return;
    }
    let frameThreadId;
    if (data && typeof data === 'object') {
      if (type === 'thread_generating' || type === 'title_generated' || type === 'title_generating' || type === 'thread_updated') frameThreadId = data.id;
      else if (type === 'subagent_message_added' || type === 'subagent_message_delta' || type === 'subagent_message_completed') {
        frameThreadId = data.context && typeof data.context === 'object' ? data.context.threadId : undefined;
      } else frameThreadId = data.threadId;
    }
    if (frameThreadId !== threadId) return;
    if (turn.goalAdopt) turn.goalIdleReads = 0;
    if (type === 'context_compaction_started' || type === 'context_compacted') return;
    if (turn.cancelRequested) {
      if (type === 'generation_completed') {
        const assistantId = data && typeof data.assistantMessageId === 'string' && data.assistantMessageId ? data.assistantMessageId : '';
        if (assistantId) {
          if (!turn.messageIds.has(assistantId)) return;
          turn.confirmedEnd = true;
          finishTurn(turn, { stopReason: 'cancelled' });
          return;
        }
      }
      const candidate =
        type === 'generation_stopped'
          ? { kind: 'stopped', data }
          : type === 'generation_error'
            ? { kind: 'error', data }
            : type === 'generation_completed'
              ? { kind: 'completed', data }
              : type === 'thread_generating' && data.isGenerating === false
                ? { kind: 'stopped', data }
                : null;
      if (candidate) queueTerminalVerification(turn, candidate);
      return;
    }
    if (!turn.goalAdopt) armIdleTimer(turn);
    if (type === 'thread_generating' || type === 'generation_completed' || type === 'generation_error' || type === 'generation_stopped' || type === 'thread_updated') kickMonitor();
    if (type === 'goal_updated') {
      emitGoalFromAlma(data ? data.goal : null);
      return;
    }
    if (type === 'thread_generating') {
      if (data.isGenerating === true) turn.sawStart = true;
      return;
    }
    if (type === 'message_added') {
      if (!data || data.threadId !== threadId) return;
      if (data.message && data.message.role === 'user' && turn.steerWait) {
        const echo = Array.isArray(data.message.parts) ? data.message.parts.map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('') : '';
        if (echo.includes(turn.steerWait.text)) turn.steerWait.finish(true);
      }
      if (data.parentToolCallId) return;
      if (!data.message || data.message.role !== 'assistant') return;
      if (typeof data.id !== 'string' || !data.id) return;
      turn.messageIds.add(data.id);
      turn.sawStart = true;
      syncSnapshot(turn, data);
      return;
    }
    if (type === 'message_delta') {
      if (!data) return;
      const deltas = Array.isArray(data.deltas) ? data.deltas : [];
      for (const delta of deltas) applyDelta(turn, delta, data.messageId);
      return;
    }
    if (type === 'message_updated') {
      if (!data || data.threadId !== threadId) return;
      if (data.parentToolCallId) return;
      if (!data.message || data.message.role !== 'assistant') return;
      if (!turn.messageIds.has(data.id)) return;
      syncSnapshot(turn, data);
      return;
    }
    if (type === 'context_usage_update') {
      const used = data.totalTokens;
      const size = data.contextWindow;
      if (Number.isInteger(used) && used >= 0 && Number.isInteger(size) && size > 0) {
        pushUpdate(turn, { sessionUpdate: 'usage_update', used, size });
      }
      return;
    }
    if (type === 'todo_update') {
      if (!data || !Array.isArray(data.todos)) return;
      const statuses = new Set(['pending', 'in_progress', 'completed']);
      const entries = [];
      for (const todo of data.todos) {
        if (!todo || typeof todo !== 'object' || typeof todo.content !== 'string' || !statuses.has(todo.status)) continue;
        entries.push({ content: todo.content, priority: 'medium', status: todo.status });
      }
      if (data.todos.length > 0 && entries.length === 0) return;
      pushUpdate(turn, { sessionUpdate: 'plan', entries });
      return;
    }
    if (type === 'title_generated') {
      if (!data || typeof data.title !== 'string') return;
      const title = data.title.trim();
      if (!title || title === lastTitle) return;
      lastTitle = title;
      pushUpdate(turn, { sessionUpdate: 'session_info_update', title, _meta: { lody: { titleSource: 'generated' } } });
      return;
    }
    if (type === 'thread_updated') {
      if (!data || typeof data.title !== 'string') return;
      const title = data.title.trim();
      if (!title || title === lastTitle) return;
      lastTitle = title;
      const titleSource = data.metadata && data.metadata.titleByUser === true ? 'explicit' : 'generated';
      pushUpdate(turn, { sessionUpdate: 'session_info_update', title, _meta: { lody: { titleSource } } });
      return;
    }
    if (type === 'subagent_message_added' || type === 'subagent_message_delta' || type === 'subagent_message_completed') {
      handleSubagentFrame(turn, type, data);
      return;
    }
    if (turn.goalAdopt && (type === 'generation_completed' || type === 'generation_error' || type === 'generation_stopped')) {
      if (type === 'generation_completed') turn.sawStart = true;
      return;
    }
    if (type === 'generation_completed') {
      const assistantId = data && typeof data.assistantMessageId === 'string' && data.assistantMessageId ? data.assistantMessageId : '';
      if (assistantId) {
        if (!turn.messageIds.has(assistantId)) return;
        applyConfirmedTerminal(turn, { kind: 'completed', data });
        return;
      }
      if (!turn.sawStart && turn.messageIds.size === 0) return;
      queueTerminalVerification(turn, { kind: 'completed', data });
      return;
    }
    if (type === 'generation_error') {
      if (!turn.sawStart && turn.messageIds.size === 0) return;
      queueTerminalVerification(turn, { kind: 'error', data });
      return;
    }
    if (type === 'generation_stopped') {
      if (!turn.sawStart && turn.messageIds.size === 0) return;
      queueTerminalVerification(turn, { kind: 'stopped', data });
    }
  }

  async function attachThreadSocket(turn) {
    const ws = await connectWebSocket(wsUrl, timeouts.connectMs, turn.abort.signal);
    if (turn.cancelRequested) {
      try {
        ws.close();
      } catch {}
      return false;
    }
    turn.ws = ws;
    turn.onWsMessage = (event) => handleWsMessage(turn, event);
    turn.onWsClose = () => handleWsClose(turn);
    turn.onWsError = () => {
      if (!turn.settled) finishTurn(turn, null, almaError('Alma WebSocket connection failed', 'ALMA_WS_ERROR'));
    };
    ws.addEventListener('message', turn.onWsMessage);
    ws.addEventListener('close', turn.onWsClose);
    ws.addEventListener('error', turn.onWsError);
    return true;
  }

  async function runTurn(turn) {
    if (turn.cancelRequested) return;
    if (!workspaceId) {
      const workspace = await requestJson(
        baseUrl,
        'POST',
        '/api/workspaces/resolve-path',
        { path: cwd },
        { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
      );
      if (turn.cancelRequested) return;
      if (!workspace || typeof workspace.id !== 'string' || !workspace.id) {
        throw almaError('Alma did not return a workspace id for the working directory', 'ALMA_WORKSPACE');
      }
      if (typeof workspace.path !== 'string' || !path.isAbsolute(workspace.path) || !workspacePathMatches(workspace.path, cwd)) {
        throw almaError('Alma returned a workspace that does not match the working directory', 'ALMA_WORKSPACE');
      }
      workspaceId = workspace.id;
      workspacePath = path.resolve(workspace.path);
    }
    const turnOptions = options.getTurnOptions ? options.getTurnOptions() : null;
    const model = turnOptions && typeof turnOptions.model === 'string' && turnOptions.model ? turnOptions.model : null;
    const reasoningEffort = turnOptions && typeof turnOptions.reasoningEffort === 'string' && turnOptions.reasoningEffort ? turnOptions.reasoningEffort : null;
    if (!threadId) {
      const autoTitle = !pendingTitle;
      const rawTitleText = turn.titleText || '';
      const strippedTitleText = stripInjectedPrompt(rawTitleText);
      const desiredTitle = pendingTitle || makeTitle(strippedTitleText);
      const thread = await requestJson(
        baseUrl,
        'POST',
        '/api/threads',
        { title: desiredTitle, workspaceId, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) },
        { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
      );
      if (turn.cancelRequested) return;
      if (!thread || typeof thread.id !== 'string' || !thread.id) {
        throw almaError('Alma did not return a thread id', 'ALMA_THREAD');
      }
      if (thread.workspaceId !== workspaceId) {
        workspaceId = null;
        throw almaError('Alma created the thread in a different workspace', 'ALMA_WORKSPACE');
      }
      threadId = thread.id;
      if (typeof thread.title === 'string') lastTitle = thread.title;
      if (autoTitle) {
        turn.temporaryTitle = desiredTitle;
        turn.titleInjected = strippedTitleText !== rawTitleText.trim();
      }
      if (pendingTitle && pendingTitle !== thread.title) {
        const updated = await requestJson(
          baseUrl,
          'PUT',
          '/api/threads/' + encodeURIComponent(threadId),
          { title: pendingTitle },
          { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
        );
        if (turn.cancelRequested) return;
        lastTitle = updated && typeof updated.title === 'string' && updated.title ? updated.title : pendingTitle;
      }
      pendingTitle = null;
    }
    if (!recordEnsured && options.ensureRecord) {
      await options.ensureRecord({ threadId, workspaceId, workspacePath, cwd });
      if (turn.cancelRequested) return;
      recordEnsured = true;
    }
    if (turn.cancelRequested) return;
    kickMonitor();
    if (threadId && threadUncertain) {
      let status;
      try {
        status = await requestJson(
          baseUrl,
          'GET',
          '/api/threads/' + encodeURIComponent(threadId) + '/run-status',
          undefined,
          { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
        );
      } catch (err) {
        if (turn.cancelRequested) return;
        throw almaError('Could not confirm that the previous Alma turn stopped; refusing to reuse the thread', 'ALMA_UNCERTAIN_STOP', err);
      }
      if (turn.cancelRequested) return;
      if (!isThreadGenerationIdle(status)) {
        throw almaError('The previous Alma turn is still running; refusing to reuse the thread', 'ALMA_UNCERTAIN_STOP');
      }
      threadUncertain = false;
    }
    if (!(await attachThreadSocket(turn))) return;
    const ws = turn.ws;
    if (turn.requestPermission) {
      try {
        await openHandoffSocket(turn);
      } catch {}
      if (turn.cancelRequested || turn.settled) {
        closeHandoffSocket(turn);
        try {
          ws.close();
        } catch {}
        return;
      }
    }
    if (turn.requestElicitation) {
      try {
        await openQuestionSocket(turn);
      } catch {}
      if (turn.cancelRequested || turn.settled) {
        closeQuestionSocket(turn);
        closeHandoffSocket(turn);
        try {
          ws.close();
        } catch {}
        return;
      }
    }
    try {
      ws.send(
        JSON.stringify({
          type: 'generate_response',
          data: {
            threadId,
            userMessage: { role: 'user', parts: turn.userParts },
            tools: [...ALMA_NATIVE_TOOLS],
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
          },
        })
      );
    } catch (err) {
      throw almaError('Could not send the prompt to Alma', 'ALMA_WS_SEND', err);
    }
    turn.sent = true;
    armIdleTimer(turn);
    kickMonitor();
    if (turn.requestPermission) pollApprovals(turn).catch(() => {});
    if (turn.requestElicitation) pollQuestions(turn).catch(() => {});
  }

  function createTurn(fields) {
    let resolvePrompt;
    let rejectPrompt;
    const promise = new Promise((resolve, reject) => {
      resolvePrompt = resolve;
      rejectPrompt = reject;
    });
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const turn = {
      settled: false,
      cancelRequested: false,
      sent: false,
      confirmedEnd: false,
      temporaryTitle: null,
      titleInjected: false,
      titleAttempted: false,
      steerWait: null,
      terminalCheck: false,
      pendingTerminal: null,
      sawStart: false,
      ws: null,
      idleTimer: null,
      cancelTimer: null,
      goalAdopt: fields.goalAdopt === true,
      goalTimer: null,
      goalTimeout: null,
      goalIdleReads: 0,
      approvalTimer: null,
      approvalAbort: new AbortController(),
      approvalTasks: new Set(),
      approvals: new Map(),
      handoffWs: null,
      handoffTimer: null,
      handoffCloseListener: null,
      handoffErrorListener: null,
      handoffReconnects: 0,
      questionWs: null,
      questionTimer: null,
      questionCloseListener: null,
      questionErrorListener: null,
      questionMessageListener: null,
      questionReconnects: 0,
      questionPollTimer: null,
      questionAbort: new AbortController(),
      questionTasks: new Set(),
      questions: new Map(),
      requestPermission: fields.requestPermission || null,
      requestElicitation: fields.requestElicitation || null,
      queue: Promise.resolve(),
      updateError: null,
      messageIds: new Set(),
      messages: new Map(),
      abort: new AbortController(),
      resolve: resolvePrompt,
      reject: rejectPrompt,
      done,
      resolveDone,
      onUpdate: fields.onUpdate,
      onNotification: fields.onNotification,
      usageEmitted: false,
      userParts: fields.userParts,
      titleText: fields.titleText,
      sequence: ++turnSequence,
      cleanupSignals: () => {},
    };
    const promptSignal = fields.promptSignal;
    const abortSignal = fields.signal;
    const onAbort = () => cancelTurn(turn);
    if (promptSignal) promptSignal.addEventListener('abort', onAbort, { once: true });
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
    turn.cleanupSignals = () => {
      if (promptSignal) promptSignal.removeEventListener('abort', onAbort);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    };
    activeTurn = turn;
    lastTurn = turn;
    return { turn, promise };
  }

  function scheduleGoalPoll(turn, delay) {
    if (turn.settled || turn.cancelRequested || turn.goalTimer) return;
    turn.goalTimer = setTimeout(() => {
      turn.goalTimer = null;
      pollGoalRun(turn).catch(() => {});
    }, delay);
  }

  async function goalStillActive(turn) {
    const payload = await requestJson(
      baseUrl,
      'GET',
      '/api/threads/' + encodeURIComponent(threadId) + '/goal',
      undefined,
      { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
    );
    const goal = payload && typeof payload === 'object' && payload.goal && typeof payload.goal === 'object' ? payload.goal : null;
    if (!goal || typeof goal.condition !== 'string' || !goal.condition) return false;
    if (goal.achievedAt !== undefined && goal.achievedAt !== null) return false;
    if (goal.pausedAt !== undefined && goal.pausedAt !== null) return false;
    return true;
  }

  async function pollGoalRun(turn) {
    if (turn.settled || turn.cancelRequested) return;
    let idle = false;
    try {
      const status = await requestJson(
        baseUrl,
        'GET',
        '/api/threads/' + encodeURIComponent(threadId) + '/run-status',
        undefined,
        { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
      );
      const activity = status && typeof status.activity === 'object' && status.activity ? status.activity : {};
      idle = !(status && status.busy === true) && activity.goalRunning !== true;
    } catch (err) {
      if (turn.settled || turn.cancelRequested) return;
      if (err && err.code === 'ALMA_ABORTED') return;
      idle = false;
    }
    if (turn.settled || turn.cancelRequested) return;
    turn.goalIdleReads = idle ? turn.goalIdleReads + 1 : 0;
    if (turn.goalIdleReads >= GOAL_ADOPT_IDLE_READS) {
      let active = true;
      try {
        active = await goalStillActive(turn);
      } catch (err) {
        if (turn.settled || turn.cancelRequested) return;
        if (err && err.code === 'ALMA_ABORTED') return;
      }
      if (turn.settled || turn.cancelRequested) return;
      if (!active) {
        finishTurn(turn, { stopReason: 'end_turn' });
        return;
      }
      turn.goalIdleReads = 0;
    }
    scheduleGoalPoll(turn, goalAdoptPollMs);
  }

  async function runGoalTurn(turn) {
    if (turn.cancelRequested) return;
    if (!threadId) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (!(await attachThreadSocket(turn))) return;
    if (turn.requestPermission) {
      try {
        await openHandoffSocket(turn);
      } catch {}
      if (turn.cancelRequested || turn.settled) {
        closeHandoffSocket(turn);
        return;
      }
    }
    if (turn.requestElicitation) {
      try {
        await openQuestionSocket(turn);
      } catch {}
      if (turn.cancelRequested || turn.settled) {
        closeQuestionSocket(turn);
        closeHandoffSocket(turn);
        return;
      }
    }
    turn.goalTimeout = setTimeout(() => {
      if (turn.settled || turn.cancelRequested) return;
      pushUpdate(turn, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'The goal is still running in Alma; reload the session to see its remaining output.' },
      });
      finishTurn(turn, { stopReason: 'end_turn' });
    }, goalAdoptTimeoutMs);
    kickMonitor();
    if (turn.requestPermission) pollApprovals(turn).catch(() => {});
    if (turn.requestElicitation) pollQuestions(turn).catch(() => {});
    scheduleGoalPoll(turn, goalAdoptPollMs);
  }

  async function prompt(args = {}) {
    const text = args ? args.text : undefined;
    const promptSignal = args ? args.signal : undefined;
    const onUpdate = args ? args.onUpdate : undefined;
    const onNotification = args ? args.onNotification : undefined;
    const requestPermission = args ? args.requestPermission : undefined;
    const requestElicitation = args ? args.requestElicitation : undefined;
    if (requestPermission !== undefined && typeof requestPermission !== 'function') {
      throw almaError('requestPermission must be a function', 'ALMA_INVALID_ARGUMENT');
    }
    if (requestElicitation !== undefined && typeof requestElicitation !== 'function') {
      throw almaError('requestElicitation must be a function', 'ALMA_INVALID_ARGUMENT');
    }
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    let userParts;
    let titleText;
    if (args && args.parts !== undefined) {
      if (!Array.isArray(args.parts) || args.parts.length === 0) throw almaError('prompt parts must be a non-empty array', 'ALMA_INVALID_ARGUMENT');
      userParts = args.parts;
      titleText = typeof args.titleText === 'string' ? args.titleText : typeof text === 'string' ? text : '';
    } else {
      if (typeof text !== 'string') throw almaError('prompt text must be a string', 'ALMA_INVALID_ARGUMENT');
      userParts = [{ type: 'text', text }];
      titleText = text;
    }
    if (onUpdate !== undefined && typeof onUpdate !== 'function') throw almaError('onUpdate must be a function', 'ALMA_INVALID_ARGUMENT');
    if (onNotification !== undefined && typeof onNotification !== 'function') throw almaError('onNotification must be a function', 'ALMA_INVALID_ARGUMENT');
    if (activeTurn) throw almaError('An Alma turn is already in progress for this session', 'ALMA_BUSY');
    if ((signal && signal.aborted) || (promptSignal && promptSignal.aborted)) return { stopReason: 'cancelled' };
    const started = createTurn({
      onUpdate,
      onNotification,
      requestPermission,
      requestElicitation,
      signal,
      promptSignal,
      userParts,
      titleText,
    });
    runTurn(started.turn).catch((err) => finishTurn(started.turn, null, err));
    return started.promise;
  }

  async function adoptGoalTurn(args = {}) {
    const onUpdate = args ? args.onUpdate : undefined;
    const onNotification = args ? args.onNotification : undefined;
    const requestPermission = args ? args.requestPermission : undefined;
    const requestElicitation = args ? args.requestElicitation : undefined;
    const adoptSignal = args ? args.signal : undefined;
    if (onUpdate !== undefined && typeof onUpdate !== 'function') throw almaError('onUpdate must be a function', 'ALMA_INVALID_ARGUMENT');
    if (onNotification !== undefined && typeof onNotification !== 'function') throw almaError('onNotification must be a function', 'ALMA_INVALID_ARGUMENT');
    if (requestPermission !== undefined && typeof requestPermission !== 'function') throw almaError('requestPermission must be a function', 'ALMA_INVALID_ARGUMENT');
    if (requestElicitation !== undefined && typeof requestElicitation !== 'function') throw almaError('requestElicitation must be a function', 'ALMA_INVALID_ARGUMENT');
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    if (!threadId) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (activeTurn) throw almaError('An Alma turn is already in progress for this session', 'ALMA_BUSY');
    if (adoptSignal && adoptSignal.aborted) return { stopReason: 'cancelled' };
    const started = createTurn({
      goalAdopt: true,
      onUpdate,
      onNotification,
      requestPermission,
      requestElicitation,
      signal: adoptSignal,
      userParts: null,
      titleText: '',
    });
    runGoalTurn(started.turn).catch((err) => finishTurn(started.turn, null, err));
    return started.promise;
  }

  async function cancel() {
    const turn = activeTurn;
    if (turn) await cancelTurn(turn);
    failActiveCompaction(COMPACTION_CANCELLED_REASON);
  }

  function waitApprovalTasks(turn, timeoutMs) {
    const tasks = [...turn.approvalTasks, ...turn.questionTasks];
    if (tasks.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      Promise.allSettled(tasks).then(finish, finish);
    });
  }

  async function close() {
    if (closed) {
      if (closing) await closing;
      return;
    }
    closed = true;
    stopMonitor();
    closeCompactionSocket();
    compactionFrameSeen.fill(null);
    compactionFrameSeenIndex = 0;
    closing = (async () => {
      failActiveCompaction(COMPACTION_CANCELLED_REASON);
      const turn = activeTurn || lastTurn;
      if (activeTurn) await cancelTurn(activeTurn);
      if (turn) {
        await waitApprovalTasks(turn, Math.min(timeouts.requestMs, 2000));
        turn.approvals.clear();
        turn.questions.clear();
      }
    })();
    await closing;
  }

  async function setTitle(args = {}) {
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    const title = args ? args.title : undefined;
    const titleSignal = args ? args.signal : undefined;
    if (typeof title !== 'string') throw almaError('title must be a string', 'ALMA_INVALID_PARAMS');
    const normalized = title.trim();
    if (!normalized) throw almaError('title must not be empty', 'ALMA_INVALID_PARAMS');
    if (titleSignal && titleSignal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED');
    if (threadId) {
      const result = await requestJson(
        baseUrl,
        'PUT',
        '/api/threads/' + encodeURIComponent(threadId),
        { title: normalized },
        { timeoutMs: timeouts.requestMs, signal: titleSignal }
      );
      const stored = result && typeof result.title === 'string' && result.title ? result.title : normalized;
      lastTitle = stored;
      return { title: stored };
    }
    pendingTitle = normalized;
    return { title: normalized };
  }

  function getThreadInfo() {
    return { threadId, workspaceId, workspacePath };
  }

  async function goalControl(args = {}) {
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    if (!threadId) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const result = await almaGoalControl({
      baseUrl,
      timeouts,
      threadId,
      action: args ? args.action : undefined,
      objective: args ? args.objective : undefined,
      signal: args ? args.signal : undefined,
    });
    emitGoalSnapshot(result.goal);
    return result;
  }

  function waitForSteerEcho(turn, text, timeoutMs) {
    return new Promise((resolve) => {
      const finish = (ok) => {
        if (!turn.steerWait || turn.steerWait.finish !== finish) return;
        turn.steerWait = null;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      turn.steerWait = { text, finish };
    });
  }

  async function steer(args = {}) {
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    if (!threadId) return { outcome: 'failed' };
    const turn = activeTurn;
    if (!turn) return { outcome: 'failed' };
    const text = args && typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw almaError('steer text must be non-empty', 'ALMA_INVALID_PARAMS');
    const ws = turn.ws;
    if (ws && ws.readyState === 1) {
      try {
        const echo = waitForSteerEcho(turn, text, STEER_CONFIRM_MS);
        ws.send(JSON.stringify({ type: 'steer_generation', data: { threadId, userMessage: { role: 'user', parts: [{ type: 'text', text }] } } }));
        if (await echo) return { outcome: 'injected' };
      } catch {}
    }
    try {
      const result = await requestJson(
        baseUrl,
        'POST',
        '/api/threads/' + encodeURIComponent(threadId) + '/send',
        { text },
        { timeoutMs: timeouts.requestMs, signal: args ? args.signal : undefined }
      );
      if (result && result.steered === true) return { outcome: 'injected' };
      return { outcome: 'failed' };
    } catch (err) {
      if (err && err.code === 'ALMA_ABORTED') throw err;
      return { outcome: 'failed' };
    }
  }

  openCompactionSocket();

  return { prompt, adoptGoalTurn, cancel, close, setTitle, getThreadInfo, setEventSink, goalControl, steer };
}

export async function almaGoalControl(args) {
  const { baseUrl, timeouts, threadId, action, objective, signal } = args || {};
  if (typeof threadId !== 'string' || !threadId) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  const goalPath = '/api/threads/' + encodeURIComponent(threadId) + '/goal';
  if (action === 'set') {
    if (typeof objective !== 'string' || !objective.trim()) throw almaError('goal objective must be a non-empty string', 'ALMA_INVALID_PARAMS');
    const response = await requestJson(baseUrl, 'PUT', goalPath, { condition: objective.trim() }, { timeoutMs: timeouts.requestMs, signal });
    return { goal: mapAlmaGoalSnapshot(response && response.goal), started: Boolean(response && response.started === true) };
  }
  if (action === 'pause' || action === 'resume') {
    const currentPayload = await requestJson(baseUrl, 'GET', goalPath, undefined, { timeoutMs: timeouts.requestMs, signal });
    const current = currentPayload && typeof currentPayload === 'object' ? currentPayload.goal : null;
    if (!current || typeof current.condition !== 'string' || !current.condition) return { goal: null };
    if (current.achievedAt !== undefined && current.achievedAt !== null) return { goal: mapAlmaGoalSnapshot(current) };
    const response = await requestJson(baseUrl, 'PUT', goalPath, { condition: current.condition, paused: action === 'pause' }, { timeoutMs: timeouts.requestMs, signal });
    return { goal: mapAlmaGoalSnapshot(response && response.goal) };
  }
  if (action === 'clear') {
    await requestJson(baseUrl, 'DELETE', goalPath, undefined, { timeoutMs: timeouts.requestMs, signal });
    return { goal: null };
  }
  throw almaError('Unsupported goal action', 'ALMA_INVALID_PARAMS');
}
