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
  if (options.ensureRecord !== undefined && typeof options.ensureRecord !== 'function') {
    throw almaError('ensureRecord must be a function', 'ALMA_INVALID_ARGUMENT');
  }
  if (options.usageLedger !== undefined && (!options.usageLedger || typeof options.usageLedger.update !== 'function')) {
    throw almaError('usageLedger must provide update()', 'ALMA_INVALID_ARGUMENT');
  }
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const wsUrl = toWebSocketUrl(baseUrl);
  const handoffWsUrl = toWebSocketUrl(baseUrl, '/ws/handoff/tool-approvals');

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

  function messageState(turn, messageId) {
    let state = turn.messages.get(messageId);
    if (!state) {
      state = { text: '', reasoning: '', toolCalls: new Map(), partTools: new Map() };
      turn.messages.set(messageId, state);
    }
    return state;
  }

  function pushUpdate(turn, update) {
    if (!turn.onUpdate || turn.cancelRequested) return;
    turn.queue = turn.queue.then(async () => {
      if (turn.updateError) return;
      try {
        await turn.onUpdate(update);
      } catch (err) {
        turn.updateError = err instanceof Error ? err : almaError(String(err), 'ALMA_UPDATE_FAILED');
      }
    });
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
    if (changed) pushUpdate(turn, update);
  }

  function createToolRecord(turn, toolCallId, name, status, input, output, errorText, emitRawInput) {
    const record = { name, status, input: input !== undefined ? cloneToolInput(input) : undefined, output, errorText, contentText: '' };
    const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status };
    if (emitRawInput) update.rawInput = input;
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

  function syncToolPart(turn, messageId, partIndex, part) {
    const state = messageState(turn, messageId);
    let toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : null;
    if (!toolCallId) toolCallId = messageId + ':' + partIndex;
    if (Number.isInteger(partIndex)) state.partTools.set(partIndex, toolCallId);
    const name = toolNameOf(part);
    const status = mapToolStatus(part.state);
    const record = state.toolCalls.get(toolCallId);
    if (!record) {
      const created = createToolRecord(turn, toolCallId, name, status, part.input, part.output, part.errorText, part.input !== undefined);
      state.toolCalls.set(toolCallId, created);
      return;
    }
    const patch = { status };
    if (part.input !== undefined) patch.input = part.input;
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
    if (!approvalAborted(turn)) {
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
      const message = candidate.data && typeof candidate.data.error === 'string' ? sanitizeSnippet(candidate.data.error, 300) : 'unknown error';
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
    stopApprovalPolling(turn);
    closeHandoffSocket(turn);
    turn.approvals.clear();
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
    })();
  }

  function cancelTurn(turn) {
    if (!turn) return Promise.resolve();
    if (turn.settled) return turn.done;
    if (turn.cancelRequested) return turn.done;
    turn.cancelRequested = true;
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    stopApprovalPolling(turn);
    closeHandoffSocket(turn);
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
      }
    }
  }

  function handleSubagentFrame(turn, type, data) {
    if (!turn.onNotification) return;
    const context = data && typeof data.context === 'object' ? data.context : null;
    if (!context || typeof context.taskId !== 'string' || !context.taskId) return;
    const parentToolCallId = typeof context.parentToolCallId === 'string' && context.parentToolCallId ? context.parentToolCallId : undefined;
    const subagentMessageId = typeof context.subagentMessageId === 'string' && context.subagentMessageId ? context.subagentMessageId : undefined;
    const modelId = typeof context.model === 'string' && context.model ? context.model : undefined;
    const reasoningEffort = typeof context.reasoningEffort === 'string' && context.reasoningEffort ? context.reasoningEffort : undefined;
    const baseSnapshot = {
      ...(parentToolCallId ? { parentToolCallId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    const support = () => ({ stream: ['text', 'thought', 'tool', 'plan'], progress: false, outputRead: 'final_tail', cancel: false });
    if (type === 'subagent_message_added') {
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: context.taskId,
        type: 'snapshot',
        snapshot: { state: 'running', ...baseSnapshot, support: support() },
      });
      if (subagentMessageId && data.message && Array.isArray(data.message.parts)) {
        const state = { textEmitted: false, toolByPart: new Map() };
        subagentState.set(subagentMessageId, state);
        emitSubagentParts(turn, context.taskId, subagentMessageId, data.message.parts, state);
      }
      return;
    }
    if (type === 'subagent_message_delta') {
      if (!subagentMessageId) return;
      let state = subagentState.get(subagentMessageId);
      if (!state) {
        state = { textEmitted: false, toolByPart: new Map() };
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
            runId: context.taskId,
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
              runId: context.taskId,
              type: 'output',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
            });
          } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
            pushNotification(turn, '_lody/subagents/event', {
              version: 1,
              sessionId: options.sessionId,
              runId: context.taskId,
              type: 'output',
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: part.text }, messageId: subagentMessageId },
            });
          } else if (isToolPart(part)) {
            const toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : subagentMessageId + ':' + (Number.isInteger(delta.partIndex) ? delta.partIndex : 0);
            if (Number.isInteger(delta.partIndex)) state.toolByPart.set(delta.partIndex, toolCallId);
            const name = toolNameOf(part);
            const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status: mapToolStatus(part.state) };
            if (part.input !== undefined) update.rawInput = part.input;
            pushNotification(turn, '_lody/subagents/event', { version: 1, sessionId: options.sessionId, runId: context.taskId, type: 'output', update });
          }
        } else if (delta.type === 'tool_output_set') {
          let toolCallId = typeof delta.toolCallId === 'string' && delta.toolCallId ? delta.toolCallId : null;
          if (!toolCallId && Number.isInteger(delta.partIndex)) toolCallId = state.toolByPart.get(delta.partIndex) || null;
          if (!toolCallId) continue;
          pushNotification(turn, '_lody/subagents/event', {
            version: 1,
            sessionId: options.sessionId,
            runId: context.taskId,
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
            runId: context.taskId,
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
        const finalState = state || { textEmitted: false, toolByPart: new Map() };
        emitSubagentParts(turn, context.taskId, subagentMessageId, data.finalMessage.parts, finalState);
      }
      if (subagentMessageId) subagentState.delete(subagentMessageId);
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: context.taskId,
        type: 'snapshot',
        snapshot: { state: 'completed', ...baseSnapshot, endedAtEpochSeconds: Math.floor(Date.now() / 1000), support: support() },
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
    armIdleTimer(turn);
    if (type === 'thread_generating') {
      if (data.isGenerating === true) turn.sawStart = true;
      return;
    }
    if (type === 'message_added') {
      if (!data || data.threadId !== threadId) return;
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
    if (!threadId) {
      const desiredTitle = pendingTitle || makeTitle(turn.titleText || '');
      const thread = await requestJson(
        baseUrl,
        'POST',
        '/api/threads',
        { title: desiredTitle, workspaceId },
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
    const ws = await connectWebSocket(wsUrl, timeouts.connectMs, turn.abort.signal);
    if (turn.cancelRequested) {
      try {
        ws.close();
      } catch {}
      return;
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
    const turnOptions = options.getTurnOptions ? options.getTurnOptions() : null;
    const model = turnOptions && typeof turnOptions.model === 'string' && turnOptions.model ? turnOptions.model : null;
    const reasoningEffort = turnOptions && typeof turnOptions.reasoningEffort === 'string' && turnOptions.reasoningEffort ? turnOptions.reasoningEffort : null;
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
    if (turn.requestPermission) pollApprovals(turn).catch(() => {});
  }

  async function prompt(args = {}) {
    const text = args ? args.text : undefined;
    const promptSignal = args ? args.signal : undefined;
    const onUpdate = args ? args.onUpdate : undefined;
    const onNotification = args ? args.onNotification : undefined;
    const requestPermission = args ? args.requestPermission : undefined;
    if (requestPermission !== undefined && typeof requestPermission !== 'function') {
      throw almaError('requestPermission must be a function', 'ALMA_INVALID_ARGUMENT');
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

    return new Promise((resolve, reject) => {
      const turn = {
        settled: false,
        cancelRequested: false,
        sent: false,
        confirmedEnd: false,
        terminalCheck: false,
        pendingTerminal: null,
        sawStart: false,
        ws: null,
        idleTimer: null,
        cancelTimer: null,
        approvalTimer: null,
        approvalAbort: new AbortController(),
        approvalTasks: new Set(),
        approvals: new Map(),
        handoffWs: null,
        handoffTimer: null,
        handoffCloseListener: null,
        handoffErrorListener: null,
        handoffReconnects: 0,
        requestPermission: requestPermission || null,
        queue: Promise.resolve(),
        updateError: null,
        messageIds: new Set(),
        messages: new Map(),
        abort: new AbortController(),
        resolve,
        reject,
        done: null,
        resolveDone: null,
        onUpdate,
        onNotification,
        usageEmitted: false,
        userParts,
        titleText,
        sequence: ++turnSequence,
        cleanupSignals: () => {},
      };
      turn.done = new Promise((doneResolve) => {
        turn.resolveDone = doneResolve;
      });
      const onPromptAbort = () => cancelTurn(turn);
      if (promptSignal) promptSignal.addEventListener('abort', onPromptAbort, { once: true });
      if (signal) signal.addEventListener('abort', onPromptAbort, { once: true });
      turn.cleanupSignals = () => {
        if (promptSignal) promptSignal.removeEventListener('abort', onPromptAbort);
        if (signal) signal.removeEventListener('abort', onPromptAbort);
      };
      activeTurn = turn;
      lastTurn = turn;
      runTurn(turn).catch((err) => finishTurn(turn, null, err));
    });
  }

  async function cancel() {
    const turn = activeTurn;
    if (!turn) return;
    await cancelTurn(turn);
  }

  function waitApprovalTasks(turn, timeoutMs) {
    const tasks = [...turn.approvalTasks];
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
    closing = (async () => {
      const turn = activeTurn || lastTurn;
      if (activeTurn) await cancelTurn(activeTurn);
      if (turn) {
        await waitApprovalTasks(turn, Math.min(timeouts.requestMs, 2000));
        turn.approvals.clear();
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

  return { prompt, cancel, close, setTitle, getThreadInfo };
}
