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
  freezeTurnSelection,
  turnSelectionFields,
} from './shared.mjs';
import { createSteerRegistry } from './steering.mjs';
import { createSubagentRegistry, selectFinalEntries, subagentSupport } from './subagents.mjs';
import { goalUpdateFromFrame } from './commands.mjs';

export async function probeAlma(options = {}) {
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : timeouts.requestMs;
  const data = await requestJson(baseUrl, 'GET', '/api/health', undefined, { timeoutMs, signal: options.signal });
  if (!data || data.status !== 'ok') throw almaError('Alma health check did not report status ok', 'ALMA_UNAVAILABLE');
  return { ok: true, version: typeof data.version === 'string' ? data.version : null };
}
const NATIVE_TOOL_FIELDS = new Set(['noTools', 'tools', 'enabledMCPServerIds', 'readOnly']);
const PERMISSION_MODES = new Set(['ask', 'auto', 'deny']);
const STEER_PART_TYPES = new Set(['text', 'image']);
const DEFAULT_TOOL_WAIT_MS = 300000;

export const ISOLATED_THREAD_TITLE = 'ACP subagent task';

export function isolatedThreadUpdate() {
  return { isIncognito: true, metadata: { isolated: true }, skillIds: [] };
}

export function isolatedThreadCreationBody(workspaceId, selection) {
  return { title: ISOLATED_THREAD_TITLE, workspaceId, ...turnSelectionFields(selection) };
}

function validThreadId(value) {
  return typeof value === 'string' && value.trim().length > 0 && value !== '.' && value !== '..';
}

export function childThreadMatchesOwnership(thread, expected) {
  if (!thread || typeof thread !== 'object' || Array.isArray(thread)) return false;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false;
  if (!validThreadId(expected.parentThreadId)) return false;
  if (typeof expected.workspaceId !== 'string' || !expected.workspaceId) return false;
  if (typeof expected.model !== 'string' || !expected.model) return false;
  if (!validThreadId(thread.id)) return false;
  if (thread.id === expected.parentThreadId) return false;
  if (thread.workspaceId !== expected.workspaceId) return false;
  if (thread.model !== expected.model) return false;
  if (thread.isGenerating === true || thread.busy === true) return false;
  if (thread.activity && typeof thread.activity === 'object' && thread.activity.generating === true) return false;
  if (Object.prototype.hasOwnProperty.call(thread, 'messages')) {
    if (!Array.isArray(thread.messages) || thread.messages.length !== 0) return false;
  }
  return true;
}

export function isIsolatedChildThread(thread, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false;
  if (!validThreadId(expected.threadId)) return false;
  if (!childThreadMatchesOwnership(thread, expected)) return false;
  if (thread.id !== expected.threadId) return false;
  if (thread.isIncognito !== true) return false;
  if (!thread.metadata || typeof thread.metadata !== 'object' || Array.isArray(thread.metadata)) return false;
  if (thread.metadata.isolated !== true) return false;
  if (!Array.isArray(thread.skillIds) || thread.skillIds.length !== 0) return false;
  if (!Array.isArray(thread.messages) || thread.messages.length !== 0) return false;
  if (thread.isGenerating !== false) return false;
  return true;
}

export function verifiedIsolatedChildThreadId(thread, expected) {
  return isIsolatedChildThread(thread, expected) ? thread.id : null;
}

export function filterNativeToolFields(raw) {
  if (raw === undefined || raw === null) return { fields: { noTools: true }, rejected: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw almaError('Alma native tool fields must be an object', 'ALMA_INVALID_PARAMS');
  const fields = {};
  const rejected = [];
  for (const key of Object.keys(raw)) {
    if (!NATIVE_TOOL_FIELDS.has(key)) {
      rejected.push(key);
      continue;
    }
    const value = raw[key];
    if (key === 'noTools' || key === 'readOnly') {
      if (typeof value !== 'boolean') throw almaError('Alma native tool field ' + key + ' must be a boolean', 'ALMA_INVALID_PARAMS');
      fields[key] = value;
      continue;
    }
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item)) {
      throw almaError('Alma native tool field ' + key + ' must be an array of non-empty strings', 'ALMA_INVALID_PARAMS');
    }
    fields[key] = value.slice();
  }
  if (fields.noTools === undefined) fields.noTools = fields.tools === undefined && fields.enabledMCPServerIds === undefined;
  return { fields, rejected };
}

function validateSteerParts(parts) {
  if (!Array.isArray(parts) || parts.length === 0) throw almaError('steer parts must be a non-empty array', 'ALMA_INVALID_ARGUMENT');
  for (const part of parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) throw almaError('steer part must be an object', 'ALMA_INVALID_PARAMS');
    if (typeof part.type !== 'string' || !part.type) throw almaError('steer part requires a type', 'ALMA_INVALID_PARAMS');
    if (!STEER_PART_TYPES.has(part.type)) throw almaError('Unsupported steer part type: ' + sanitizeSnippet(part.type, 40), 'ALMA_UNSUPPORTED');
    if (part.type === 'text' && typeof part.text !== 'string') throw almaError('steer text part requires text', 'ALMA_INVALID_PARAMS');
  }
  return parts.map((part) => ({ ...part }));
}

export function buildSteerFrame(input) {
  const args = input === undefined ? {} : input;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw almaError('steer frame input must be an object', 'ALMA_INVALID_PARAMS');
  if (typeof args.threadId !== 'string' || !args.threadId) throw almaError('steer requires an Alma thread id', 'ALMA_INVALID_ARGUMENT');
  const parts = validateSteerParts(args.parts);
  const data = { threadId: args.threadId, userMessage: { role: 'user', parts } };
  if (typeof args.model === 'string' && args.model) data.model = args.model;
  return { type: 'steer_generation', data };
}

export function steerRefusal(turn) {
  if (!turn) return 'no-active-turn';
  if (turn.settled) return 'turn-settled';
  if (turn.cancelRequested) return 'turn-cancelled';
  if (!turn.sent) return 'turn-not-sent';
  if (turn.pendingTerminal || turn.terminalCheck) return 'turn-ending';
  if (turn.generating === false) return 'turn-ended';
  if (turn.activityState === 'idle') return 'turn-ended';
  return null;
}

function resolvePermissionMode(turnOptions) {
  const raw = turnOptions && typeof turnOptions === 'object' ? turnOptions.permissionMode : undefined;
  if (raw === undefined || raw === null || raw === '') return 'ask';
  if (typeof raw !== 'string' || !PERMISSION_MODES.has(raw)) throw almaError('permissionMode must be ask, auto or deny', 'ALMA_INVALID_PARAMS');
  return raw;
}

function resolvePlanMode(turnOptions) {
  const raw = turnOptions && typeof turnOptions === 'object' ? turnOptions.planMode : undefined;
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw almaError('planMode must be a boolean', 'ALMA_INVALID_PARAMS');
  return raw;
}

function resolveToolWaitMs(options) {
  const raw = options && typeof options === 'object' ? options.toolWaitMs : undefined;
  if (raw === undefined) return DEFAULT_TOOL_WAIT_MS;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw almaError('toolWaitMs must be a positive number', 'ALMA_INVALID_ARGUMENT');
  return raw;
}

const closedHandoffs = new WeakMap();

export async function closeHandoffValue(value, token = 0) {
  if (!value || typeof value !== 'object' || typeof value.close !== 'function') return;
  if (closedHandoffs.has(value) && closedHandoffs.get(value) === token) return;
  closedHandoffs.set(value, token);
  try {
    await value.close();
  } catch {}
}

function mapTurnEndReason(reason) {
  const value = typeof reason === 'string' ? reason.toLowerCase() : '';
  if (value === 'abort' || value === 'aborted' || value === 'stopped' || value === 'cancelled') return 'cancelled';
  return mapStopReason(reason);
}

export function classifyTerminal(turn, candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  if (candidate.kind === 'error') {
    const message = candidate.data && typeof candidate.data.error === 'string' && candidate.data.error ? sanitizeSnippet(candidate.data.error, 300) : 'unknown error';
    return { outcome: 'error', message };
  }
  if (candidate.kind === 'stopped') return { outcome: 'cancelled' };
  if (candidate.kind === 'completed') {
    const stopReason = mapTurnEndReason(candidate.data ? candidate.data.turnEndReason : undefined);
    if (stopReason === undefined) return { outcome: 'error', message: 'Alma ended the turn with an error' };
    if (stopReason === 'cancelled') return { outcome: 'cancelled' };
    return { outcome: 'completed', stopReason };
  }
  return null;
}

export function decideTerminalVerification(turn, candidate, state = {}) {
  const idle = state.idle === true;
  const failure = state.failure || null;
  const confirmed = idle && !failure;
  const verdict = classifyTerminal(turn, candidate);
  if (verdict && verdict.outcome === 'error') return { ...verdict, confirmed };
  if (failure && !idle) {
    if (turn && turn.cancelRequested) return { outcome: 'cancelled', confirmed: false };
    return {
      outcome: 'state-error',
      message: 'Could not verify Alma thread state: ' + sanitizeSnippet(failure && failure.message ? failure.message : String(failure)),
      failure,
      confirmed: false,
    };
  }
  if (!verdict) return null;
  if (verdict.outcome === 'completed' && turn && turn.cancelRequested) return { outcome: 'cancelled', confirmed };
  return { ...verdict, confirmed };
}

export function assertThreadReusable(status) {
  if (!isThreadGenerationIdle(status)) {
    throw almaError('The previous Alma turn is still running; refusing to reuse the thread', 'ALMA_UNCERTAIN_STOP');
  }
}

export function planGenerationCompletion(turn, data) {
  const assistantId = data && typeof data.assistantMessageId === 'string' && data.assistantMessageId ? data.assistantMessageId : '';
  const cancelRequested = Boolean(turn && turn.cancelRequested);
  if (assistantId) {
    if (!turn || !turn.messageIds || !turn.messageIds.has(assistantId)) return 'ignore';
    return cancelRequested ? 'verify' : 'confirm';
  }
  if (!cancelRequested && (!turn || (!turn.sawStart && (!turn.messageIds || turn.messageIds.size === 0)))) return 'ignore';
  return 'verify';
}

function isThreadGeneratingNow(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.activity && typeof status.activity === 'object' && typeof status.activity.generating === 'boolean') return status.activity.generating === true;
  if (typeof status.busy === 'boolean') return status.busy === true;
  return false;
}

function toolText(value) {
  if (typeof value === 'string') return value.slice(0, 2000);
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value).slice(0, 2000);
  } catch {
    return '';
  }
}

function delayMs(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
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
  if (options.expectedWorkspaceId !== undefined) {
    if (typeof options.expectedWorkspaceId !== 'string' || !options.expectedWorkspaceId) {
      throw almaError('createAlmaSession expectedWorkspaceId must be a non-empty string', 'ALMA_INVALID_ARGUMENT');
    }
    if (hasInitialThread && options.expectedWorkspaceId !== options.workspaceId) {
      throw almaError('createAlmaSession expectedWorkspaceId must match workspaceId', 'ALMA_INVALID_ARGUMENT');
    }
  }
  const isolatedParentThreadId = options.isolatedParentThreadId;
  if (isolatedParentThreadId !== undefined) {
    if (typeof isolatedParentThreadId !== 'string' || !isolatedParentThreadId) {
      throw almaError('createAlmaSession isolatedParentThreadId must be a non-empty string', 'ALMA_INVALID_ARGUMENT');
    }
    if (hasInitialThread) {
      throw almaError('createAlmaSession isolation is only available for a new thread', 'ALMA_INVALID_ARGUMENT');
    }
    if (options.expectedWorkspaceId === undefined) {
      throw almaError('createAlmaSession isolation requires expectedWorkspaceId', 'ALMA_INVALID_ARGUMENT');
    }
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
  if (options.openNativeTools !== undefined && typeof options.openNativeTools !== 'function') {
    throw almaError('openNativeTools must be a function', 'ALMA_INVALID_ARGUMENT');
  }
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const wsUrl = toWebSocketUrl(baseUrl);
  const toolWaitMs = resolveToolWaitMs(options);

  const isolated = typeof isolatedParentThreadId === 'string';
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
  const subagents = createSubagentRegistry({ threadId });
  const subagentMarks = new Map();

  function isolationFailure(err) {
    if (err && err.code === 'ALMA_ABORTED') return err;
    return almaError('Alma child thread isolation could not be confirmed', 'ALMA_THREAD_ISOLATION');
  }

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

  function pushNotification(turn, method, params, force) {
    if (!turn.onNotification || (!force && turn.cancelRequested)) return;
    turn.queue = turn.queue.then(async () => {
      if (turn.updateError) return;
      try {
        await turn.onNotification(method, params);
      } catch (err) {
        turn.updateError = err instanceof Error ? err : almaError(String(err), 'ALMA_UPDATE_FAILED');
      }
    });
  }

  function setActivity(turn, state, force) {
    if (!turn.onNotification) return;
    if (turn.activityState === state) return;
    turn.activityState = state;
    pushNotification(turn, '_lody/session/activity_update', {
      version: 1,
      sessionId: options.sessionId,
      state,
      backgroundTaskCount: subagents.live().filter((task) => subagents.owns(task.taskId)).length,
    }, force);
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

  function syncToolPart(turn, messageId, partIndex, part) {
    const state = messageState(turn, messageId);
    let toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : null;
    if (!toolCallId) toolCallId = messageId + ':' + partIndex;
    if (Number.isInteger(partIndex)) state.partTools.set(partIndex, toolCallId);
    const name = toolNameOf(part);
    const status = mapToolStatus(part.state);
    if (part.state === 'approval-requested') setActivity(turn, 'requires_action');
    else setActivity(turn, 'running');
    const record = state.toolCalls.get(toolCallId);
    if (!record) {
      state.toolCalls.set(toolCallId, { name, status });
      const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status };
      if (part.input !== undefined) update.rawInput = part.input;
      pushUpdate(turn, update);
      return;
    }
    if (record.status === status) return;
    record.status = status;
    const update = { sessionUpdate: 'tool_call_update', toolCallId, status };
    if (status === 'completed' && part.output !== undefined) update.rawOutput = part.output;
    if (status === 'failed') {
      const errorText = typeof part.errorText === 'string' && part.errorText ? sanitizeSnippet(part.errorText, 300) : 'Tool call failed';
      update.rawOutput = errorText;
      update.content = [{ type: 'content', content: { type: 'text', text: errorText } }];
    }
    pushUpdate(turn, update);
  }

  function hasOpenTools(turn) {
    for (const state of turn.messages.values()) {
      for (const record of state.toolCalls.values()) {
        if (record.status === 'pending' || record.status === 'in_progress') return true;
      }
    }
    for (const task of subagents.live()) {
      if (!subagents.owns(task.taskId)) continue;
      if (subagents.openTools(task.taskId).length > 0) return true;
    }
    return false;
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
    if (delta.type === 'tool_output_set') {
      const state = messageState(turn, messageId);
      let toolCallId = typeof delta.toolCallId === 'string' && delta.toolCallId ? delta.toolCallId : null;
      if (!toolCallId && Number.isInteger(delta.partIndex)) toolCallId = state.partTools.get(delta.partIndex) || null;
      if (!toolCallId) return;
      const status = mapToolStatus(delta.state);
      const record = state.toolCalls.get(toolCallId);
      if (!record) {
        state.toolCalls.set(toolCallId, { name: 'tool', status });
        pushUpdate(turn, { sessionUpdate: 'tool_call', toolCallId, title: 'tool', name: 'tool', status });
        return;
      }
      if (record.status !== status) {
        record.status = status;
        pushUpdate(turn, { sessionUpdate: 'tool_call_update', toolCallId, status });
      }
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
    if (!modelKey) modelKey = turn.selection.model || 'unknown';
    const operationId = typeof data.assistantMessageId === 'string' && data.assistantMessageId ? data.assistantMessageId : 'turn-' + turn.sequence;
    turn.usageEmitted = true;
    const update = options.usageLedger.update({ sessionId: options.sessionId, operationId, model: modelKey, usage: mapped });
    if (update) pushNotification(turn, '_lody/session/usage_update', update);
  }

  function applyTerminalDecision(turn, candidate, decision) {
    if (!candidate || turn.settled) return;
    if (!decision) {
      turn.steers.failAll('turn-ended');
      return;
    }
    if (decision.outcome === 'state-error') {
      turn.confirmedEnd = false;
      finishTurn(turn, null, almaError(decision.message, 'ALMA_THREAD_STATE', decision.failure));
      return;
    }
    turn.steers.failAll(decision.outcome === 'cancelled' ? 'turn-cancelled' : 'turn-ended');
    turn.confirmedEnd = decision.confirmed === true;
    if (decision.outcome === 'cancelled') {
      finishTurn(turn, { stopReason: 'cancelled' });
      return;
    }
    if (decision.outcome === 'completed') {
      emitUsage(turn, candidate.data);
      finishTurn(turn, { stopReason: decision.stopReason });
      return;
    }
    finishTurn(turn, null, almaError('Alma turn failed: ' + decision.message, 'ALMA_TURN_ERROR'));
  }

  function applyConfirmedTerminal(turn, candidate) {
    if (!candidate || turn.settled) return;
    applyTerminalDecision(turn, candidate, decideTerminalVerification(turn, candidate, { idle: true }));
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
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await delayMs(250);
        if (turn.settled) return;
        try {
          idle = await fetchThreadIdle(turn);
          failure = null;
        } catch (err) {
          failure = err;
          idle = false;
        }
        if (idle) break;
      }
      turn.terminalCheck = false;
      const queued = turn.pendingTerminal;
      turn.pendingTerminal = null;
      if (turn.settled) return;
      applyTerminalDecision(turn, queued, decideTerminalVerification(turn, queued, { idle, failure }));
    })();
  }

  function armIdleTimer(turn, delayMs) {
    if (turn.settled) return;
    if (turn.toolWaitStart !== null && !hasOpenTools(turn)) turn.toolWaitStart = null;
    clearTimeout(turn.idleTimer);
    turn.idleTimer = setTimeout(() => {
      if (turn.settled) return;
      if (turn.cancelRequested) {
        finishTurn(turn, { stopReason: 'cancelled' });
        return;
      }
      if (hasOpenTools(turn)) {
        if (turn.toolWaitStart === null) turn.toolWaitStart = Date.now();
        if (Date.now() - turn.toolWaitStart < toolWaitMs) {
          armIdleTimer(turn, Math.min(timeouts.idleMs, 1000));
          return;
        }
      }
      sendStopGeneration(turn);
      finishTurn(turn, null, almaError('Alma turn timed out after ' + timeouts.idleMs + 'ms without progress', 'ALMA_TIMEOUT'));
    }, typeof delayMs === 'number' && delayMs > 0 ? delayMs : timeouts.idleMs);
  }

  function closeHandoff(turn) {
    if (turn.handoffClosing) return turn.handoffClosing;
    const handoff = turn.handoff;
    turn.handoff = null;
    turn.handoffClosing = closeHandoffValue(handoff, turn.sequence);
    return turn.handoffClosing;
  }

  function closeSubagentTasks(turn, state, reason) {
    for (const task of subagents.live()) {
      if (!subagents.owns(task.taskId)) continue;
      const open = subagents.openTools(task.taskId);
      if (!subagents.close(task.taskId, state, reason)) continue;
      for (const toolCallId of open) {
        pushNotification(turn, '_lody/subagents/event', {
          version: 1,
          sessionId: options.sessionId,
          runId: task.taskId,
          type: 'output',
          update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' },
        }, true);
      }
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: task.taskId,
        type: 'snapshot',
        snapshot: {
          state,
          ...(task.parentToolCallId ? { parentToolCallId: task.parentToolCallId } : {}),
          ...(task.modelId ? { modelId: task.modelId } : {}),
          support: subagentSupport(),
          endedAtEpochSeconds: Math.floor(Date.now() / 1000),
        },
      }, true);
    }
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
    const cancelled = Boolean(result && result.stopReason === 'cancelled');
    turn.steers.failAll(cancelled ? 'turn-cancelled' : error ? 'turn-failed' : 'turn-ended');
    if (error || cancelled) closeSubagentTasks(turn, cancelled ? 'cancelled' : 'failed', error ? 'turn-error' : 'turn-cancelled');
    setActivity(turn, 'idle', true);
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
      await closeHandoff(turn);
      try {
        await turn.queue;
      } catch {}
      if (error) {
        turn.reject(error instanceof Error ? error : almaError(String(error), 'ALMA_ERROR'));
      } else if (turn.updateError && !cancelled) {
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

  function subagentSnapshot(task) {
    return {
      state: task.state,
      ...(task.parentToolCallId ? { parentToolCallId: task.parentToolCallId } : {}),
      ...(task.modelId ? { modelId: task.modelId } : {}),
      ...(task.reasoningEffort ? { reasoningEffort: task.reasoningEffort } : {}),
      support: subagentSupport(),
    };
  }

  function emitSubagentOutput(turn, runId, update) {
    pushNotification(turn, '_lody/subagents/event', { version: 1, sessionId: options.sessionId, runId, type: 'output', update });
  }

  function emitSubagentText(turn, runId, subagentMessageId, kind, text) {
    if (typeof text !== 'string' || !text) return;
    emitSubagentOutput(turn, runId, {
      sessionUpdate: kind === 'reasoning' ? 'agent_thought_chunk' : 'agent_message_chunk',
      content: { type: 'text', text },
      messageId: subagentMessageId,
    });
  }

  function toolContent(status, output, errorText) {
    const text = status === 'failed' ? toolText(errorText || 'Tool call failed') : status === 'completed' ? toolText(output) : '';
    if (!text) return null;
    return [{ type: 'content', content: { type: 'text', text } }];
  }

  function emitSubagentTool(turn, runId, subagentMessageId, partIndex, part) {
    const observed = subagents.observeToolPart(runId, subagentMessageId, partIndex, part);
    if (!observed) return null;
    if (!observed.fresh && !observed.changed) return observed.toolCallId;
    const content = toolContent(observed.status, observed.output, observed.errorText);
    if (observed.fresh) {
      const update = { sessionUpdate: 'tool_call', toolCallId: observed.toolCallId, title: observed.name, name: observed.name, status: observed.status };
      if (part.input !== undefined) update.rawInput = part.input;
      if (content) update.content = content;
      emitSubagentOutput(turn, runId, update);
      return observed.toolCallId;
    }
    const update = { sessionUpdate: 'tool_call_update', toolCallId: observed.toolCallId, status: observed.status };
    if (content) update.content = content;
    emitSubagentOutput(turn, runId, update);
    return observed.toolCallId;
  }

  function emitSubagentParts(turn, runId, subagentMessageId, entries, marks) {
    for (const [index, part] of entries) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text') {
        if (typeof part.text !== 'string' || !part.text) continue;
        marks.textEmitted = true;
        emitSubagentText(turn, runId, subagentMessageId, 'text', part.text);
      } else if (part.type === 'reasoning') {
        emitSubagentText(turn, runId, subagentMessageId, 'reasoning', part.text);
      } else if (isToolPart(part)) {
        emitSubagentTool(turn, runId, subagentMessageId, index, part);
      }
    }
  }

  function handleSubagentDelta(turn, taskId, subagentMessageId, deltas, marks) {
    for (const delta of deltas) {
      if (!delta || typeof delta !== 'object') continue;
      if (delta.type === 'text_append' && typeof delta.text === 'string' && delta.text.length > 0) {
        const isReasoning = delta.partType === 'reasoning';
        if (!isReasoning) marks.textEmitted = true;
        emitSubagentText(turn, taskId, subagentMessageId, isReasoning ? 'reasoning' : 'text', delta.text);
        continue;
      }
      if (delta.type === 'part_add' && delta.part && typeof delta.part === 'object') {
        const part = delta.part;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          marks.textEmitted = true;
          emitSubagentText(turn, taskId, subagentMessageId, 'text', part.text);
        } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
          emitSubagentText(turn, taskId, subagentMessageId, 'reasoning', part.text);
        } else if (isToolPart(part)) {
          emitSubagentTool(turn, taskId, subagentMessageId, Number.isInteger(delta.partIndex) ? delta.partIndex : 0, part);
        }
        continue;
      }
      const observed = subagents.observeToolDelta(taskId, subagentMessageId, delta);
      if (!observed) continue;
      const update = { sessionUpdate: observed.fresh ? 'tool_call' : 'tool_call_update', toolCallId: observed.toolCallId, status: observed.status };
      if (observed.fresh) {
        update.title = 'tool';
        update.name = 'tool';
      }
      const content = toolContent(observed.status, observed.output, observed.errorText);
      if (content) update.content = content;
      emitSubagentOutput(turn, taskId, update);
    }
  }

  function handleSubagentFrame(turn, type, data) {
    if (!data || typeof data.context !== 'object' || data.context === null) return;
    const context = data.context;
    if (typeof context.taskId !== 'string' || !context.taskId) return;
    if (typeof context.threadId !== 'string' || context.threadId !== threadId) return;
    if (!turn.onNotification) return;
    const subagentMessageId = typeof context.subagentMessageId === 'string' && context.subagentMessageId ? context.subagentMessageId : null;
    if (type === 'subagent_message_added') {
      const added = subagents.observeAdded(data);
      if (!added.task || !added.fresh) return;
      pushNotification(turn, '_lody/subagents/event', { version: 1, sessionId: options.sessionId, runId: added.task.taskId, type: 'snapshot', snapshot: subagentSnapshot(added.task) });
      if (!subagentMessageId) return;
      if (data.message && Array.isArray(data.message.parts)) {
        const marks = { textEmitted: false };
        subagentMarks.set(subagentMessageId, marks);
        emitSubagentParts(turn, added.task.taskId, subagentMessageId, data.message.parts.map((part, index) => [index, part]), marks);
      }
      return;
    }
    if (type === 'subagent_message_delta') {
      if (!subagentMessageId) return;
      if (!subagents.isRunning(context.taskId)) return;
      const fresh = subagents.acceptDeltas(subagentMessageId, data.deltas);
      if (fresh.length === 0) return;
      let marks = subagentMarks.get(subagentMessageId);
      if (!marks) {
        marks = { textEmitted: false };
        subagentMarks.set(subagentMessageId, marks);
      }
      handleSubagentDelta(turn, context.taskId, subagentMessageId, fresh, marks);
      return;
    }
    if (type === 'subagent_message_completed') {
      if (!subagents.isRunning(context.taskId)) {
        if (subagentMessageId) subagentMarks.delete(subagentMessageId);
        return;
      }
      const marks = subagentMessageId ? subagentMarks.get(subagentMessageId) : null;
      const finalEntries = data.finalMessage ? selectFinalEntries(data.finalMessage.parts, Boolean(marks && marks.textEmitted)) : [];
      if (subagentMessageId && finalEntries.length > 0) {
        emitSubagentParts(turn, context.taskId, subagentMessageId, finalEntries, marks || { textEmitted: false });
      }
      const leftover = subagents.openTools(context.taskId);
      const closedTask = subagents.observeCompleted(data);
      if (!closedTask.closed) return;
      for (const toolCallId of leftover) {
        emitSubagentOutput(turn, context.taskId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
      }
      if (subagentMessageId) subagentMarks.delete(subagentMessageId);
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: context.taskId,
        type: 'snapshot',
        snapshot: {
          state: closedTask.state,
          ...(context.parentToolCallId ? { parentToolCallId: context.parentToolCallId } : {}),
          ...(context.model ? { modelId: context.model } : {}),
          support: subagentSupport(),
          endedAtEpochSeconds: Math.floor(Date.now() / 1000),
        },
      });
    }
  }

  function handleSteerFrame(turn, type, data) {
    if (!data || typeof data !== 'object') return false;
    const metadata = typeof data.metadata === 'object' && data.metadata !== null ? data.metadata : null;
    if (!metadata || metadata.steering !== true) return false;
    if (!data.message || typeof data.message !== 'object' || data.message.role !== 'user') return false;
    if (type === 'message_added') {
      turn.steers.observeRow(data);
      return true;
    }
    if (type === 'message_updated') {
      const settled = turn.steers.observeState(data);
      if (settled && settled.state === 'applied') {
        pushNotification(turn, '_lody/session/steer_applied', { sessionId: options.sessionId, steerId: settled.steerId });
      }
      return true;
    }
    return false;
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
    if (type === 'message_added' || type === 'message_updated') {
      if (handleSteerFrame(turn, type, data)) return;
    }
    if (turn.cancelRequested) {
      if (type === 'generation_completed' && planGenerationCompletion(turn, data) === 'ignore') return;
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
      turn.generating = data.isGenerating === true;
      if (turn.generating) turn.sawStart = true;
      setActivity(turn, turn.generating ? 'running' : 'idle');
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
    if (type === 'goal_updated') {
      const goalUpdate = goalUpdateFromFrame(threadId, data);
      if (goalUpdate) pushUpdate(turn, goalUpdate);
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
      const action = planGenerationCompletion(turn, data);
      if (action === 'ignore') return;
      if (action === 'confirm') {
        applyConfirmedTerminal(turn, { kind: 'completed', data });
        return;
      }
      queueTerminalVerification(turn, { kind: 'completed', data });
      return;
    }
    if (type === 'generation_error') {
      if (!turn.sent) return;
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
    if (isolated && (typeof turn.selection.model !== 'string' || !turn.selection.model)) {
      throw almaError('No Alma model has been selected for this session; choose a model and retry', 'ALMA_MODEL_REQUIRED');
    }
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
      if (options.expectedWorkspaceId !== undefined && workspaceId !== options.expectedWorkspaceId) {
        workspaceId = null;
        workspacePath = null;
        throw almaError('Alma resolved a workspace different from the expected workspace', 'ALMA_WORKSPACE');
      }
    }
    if (!threadId) {
      const creationBody = isolated
        ? isolatedThreadCreationBody(workspaceId, turn.selection)
        : { title: pendingTitle || makeTitle(turn.titleText || ''), workspaceId, ...turnSelectionFields(turn.selection) };
      let thread;
      try {
        thread = await requestJson(
          baseUrl,
          'POST',
          '/api/threads',
          creationBody,
          { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
        );
      } catch (err) {
        if (turn.cancelRequested) return;
        if (isolated) throw isolationFailure(err);
        throw err;
      }
      if (turn.cancelRequested) return;
      let candidateId = null;
      if (isolated) {
        if (!childThreadMatchesOwnership(thread, { parentThreadId: isolatedParentThreadId, workspaceId, model: turn.selection.model })) {
          throw almaError('Alma child thread isolation could not be confirmed', 'ALMA_THREAD_ISOLATION');
        }
        candidateId = thread.id;
      } else {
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
      }
      pendingTitle = null;
      if (isolated) {
        let detail;
        try {
          await requestJson(
            baseUrl,
            'PUT',
            '/api/threads/' + encodeURIComponent(candidateId),
            isolatedThreadUpdate(),
            { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
          );
          if (turn.cancelRequested) return;
          detail = await requestJson(
            baseUrl,
            'GET',
            '/api/threads/' + encodeURIComponent(candidateId),
            undefined,
            { timeoutMs: timeouts.requestMs, signal: turn.abort.signal }
          );
        } catch (err) {
          if (turn.cancelRequested) return;
          throw isolationFailure(err);
        }
        if (turn.cancelRequested) return;
        const verifiedId = verifiedIsolatedChildThreadId(detail, {
          parentThreadId: isolatedParentThreadId,
          threadId: candidateId,
          workspaceId,
          model: turn.selection.model,
        });
        if (verifiedId === null) {
          throw almaError('Alma child thread isolation could not be confirmed', 'ALMA_THREAD_ISOLATION');
        }
        threadId = verifiedId;
        if (typeof thread.title === 'string') lastTitle = thread.title;
      }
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
      assertThreadReusable(status);
      threadUncertain = false;
    }
    subagents.setThread(threadId);
    let nativeFields = filterNativeToolFields(undefined).fields;
    if (options.openNativeTools) {
      let handoff = null;
      try {
        handoff = await options.openNativeTools({
          baseUrl: baseUrl.toString(),
          threadId,
          sessionId,
          cwd,
          model: turn.selection.model,
          permissionMode: turn.permissionMode,
          planMode: turn.planMode,
          client: turn.client,
          signal: turn.abort.signal,
          onUpdate: turn.onUpdate,
        });
      } catch (err) {
        if (turn.cancelRequested) return;
        throw almaError('Alma native tools handoff failed: ' + sanitizeSnippet(err && err.message ? err.message : String(err)), 'ALMA_NATIVE_TOOLS', err);
      }
      if (turn.cancelRequested) {
        await closeHandoffValue(handoff, turn.sequence);
        return;
      }
      if (!handoff || typeof handoff !== 'object' || typeof handoff.close !== 'function') {
        throw almaError('Alma native tools handoff must resolve to { fields, close() }', 'ALMA_NATIVE_TOOLS');
      }
      turn.handoff = handoff;
      try {
        nativeFields = filterNativeToolFields(handoff.fields).fields;
      } catch (err) {
        throw almaError('Alma native tools handoff was rejected: ' + sanitizeSnippet(err && err.message ? err.message : String(err)), 'ALMA_NATIVE_TOOLS', err);
      }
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
    try {
      ws.send(
        JSON.stringify({
          type: 'generate_response',
          data: {
            threadId,
            userMessage: { role: 'user', parts: turn.userParts },
            ...nativeFields,
            ...turnSelectionFields(turn.selection),
          },
        })
      );
    } catch (err) {
      throw almaError('Could not send the prompt to Alma', 'ALMA_WS_SEND', err);
    }
    turn.sent = true;
    armIdleTimer(turn);
  }

  async function prompt(args = {}) {
    const text = args ? args.text : undefined;
    const promptSignal = args ? args.signal : undefined;
    const onUpdate = args ? args.onUpdate : undefined;
    const onNotification = args ? args.onNotification : undefined;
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
    const client = args ? args.client : undefined;
    if (client !== undefined && (client === null || typeof client !== 'object')) throw almaError('prompt client must be an object', 'ALMA_INVALID_ARGUMENT');
    if (activeTurn) throw almaError('An Alma turn is already in progress for this session', 'ALMA_BUSY');
    if ((signal && signal.aborted) || (promptSignal && promptSignal.aborted)) return { stopReason: 'cancelled' };
    const turnOptions = options.getTurnOptions ? options.getTurnOptions() : null;
    const selection = freezeTurnSelection(turnOptions, { requireExplicitSelection: options.requireExplicitSelection === true });
    const permissionMode = resolvePermissionMode(turnOptions);
    const planMode = resolvePlanMode(turnOptions);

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
        client,
        permissionMode,
        planMode,
        handoff: null,
        handoffClosing: null,
        steers: createSteerRegistry({ threadId }),
        toolWaitStart: null,
        activityState: null,
        generating: null,
        usageEmitted: false,
        userParts,
        titleText,
        selection,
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
      runTurn(turn).catch((err) => finishTurn(turn, null, err));
    });
  }

  async function cancel() {
    const turn = activeTurn;
    if (!turn) return;
    await cancelTurn(turn);
  }

  async function fetchThreadGenerating(turn, steerSignal) {
    if (typeof threadId !== 'string' || !threadId) return false;
    const status = await requestJson(baseUrl, 'GET', '/api/threads/' + encodeURIComponent(threadId) + '/run-status', undefined, {
      timeoutMs: timeouts.requestMs,
      signal: steerSignal || turn.abort.signal,
    });
    return isThreadGeneratingNow(status);
  }

  async function steer(args = {}) {
    const steerArgs = args === undefined ? {} : args;
    if (!steerArgs || typeof steerArgs !== 'object' || Array.isArray(steerArgs)) throw almaError('steer requires an object argument', 'ALMA_INVALID_PARAMS');
    for (const key of Object.keys(steerArgs)) {
      if (!['steerId', 'parts', 'signal'].includes(key)) throw almaError('Unsupported steer argument: ' + sanitizeSnippet(key, 40), 'ALMA_INVALID_PARAMS');
    }
    if (typeof steerArgs.steerId !== 'string' || !steerArgs.steerId) throw almaError('steer requires a steerId', 'ALMA_INVALID_PARAMS');
    const steerSignal = steerArgs.signal;
    if (steerSignal !== undefined && (steerSignal === null || typeof steerSignal !== 'object' || typeof steerSignal.aborted !== 'boolean')) {
      throw almaError('steer signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
    }
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    const refusal = steerRefusal(activeTurn);
    if (refusal) return { outcome: 'failed', reason: refusal };
    if (steerSignal && steerSignal.aborted) return { outcome: 'failed', reason: 'aborted' };
    const turn = activeTurn;
    const frame = buildSteerFrame({ threadId, model: turn.selection.model, parts: steerArgs.parts });
    turn.steers.register(steerArgs.steerId);
    let live = false;
    try {
      live = await fetchThreadGenerating(turn, steerSignal);
    } catch {
      turn.steers.fail(steerArgs.steerId, 'liveness-unverified');
      return { outcome: 'failed', reason: steerSignal && steerSignal.aborted ? 'aborted' : 'liveness-unverified' };
    }
    if (!live) {
      turn.steers.fail(steerArgs.steerId, 'turn-ended');
      return { outcome: 'failed', reason: 'turn-ended' };
    }
    if (activeTurn !== turn || turn.settled || turn.cancelRequested || turn.pendingTerminal || turn.terminalCheck || turn.generating === false || turn.activityState === 'idle') {
      turn.steers.fail(steerArgs.steerId, 'turn-ended');
      return { outcome: 'failed', reason: 'turn-ended' };
    }
    if (!turn.ws || turn.ws.readyState !== 1) {
      turn.steers.fail(steerArgs.steerId, 'socket-closed');
      return { outcome: 'failed', reason: 'socket-closed' };
    }
    let written = false;
    try {
      turn.ws.send(JSON.stringify(frame));
      written = true;
    } catch {}
    if (!written) {
      turn.steers.fail(steerArgs.steerId, 'send-failed');
      return { outcome: 'failed', reason: 'send-failed' };
    }
    turn.steers.markSent(steerArgs.steerId);
    return { outcome: 'injected' };
  }

  async function cancelSubagent(args = {}) {
    const cancelArgs = args === undefined ? {} : args;
    if (!cancelArgs || typeof cancelArgs !== 'object' || Array.isArray(cancelArgs)) throw almaError('cancelSubagent requires an object argument', 'ALMA_INVALID_PARAMS');
    for (const key of Object.keys(cancelArgs)) {
      if (!['taskId', 'reason', 'signal'].includes(key)) throw almaError('Unsupported cancelSubagent argument: ' + sanitizeSnippet(key, 40), 'ALMA_INVALID_PARAMS');
    }
    if (typeof cancelArgs.taskId !== 'string' || !cancelArgs.taskId) throw almaError('cancelSubagent requires a taskId', 'ALMA_INVALID_PARAMS');
    if (cancelArgs.reason !== undefined && typeof cancelArgs.reason !== 'string') throw almaError('cancelSubagent reason must be a string', 'ALMA_INVALID_PARAMS');
    const cancelSignal = cancelArgs.signal;
    if (cancelSignal !== undefined && (cancelSignal === null || typeof cancelSignal !== 'object' || typeof cancelSignal.aborted !== 'boolean')) {
      throw almaError('cancelSubagent signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
    }
    if (cancelSignal && cancelSignal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED');
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    if (!threadId) throw almaError('Alma session has no thread yet', 'ALMA_NOT_FOUND');
    const taskId = cancelArgs.taskId;
    if (!subagents.owns(taskId)) throw almaError('Subagent ' + sanitizeSnippet(taskId, 64) + ' does not belong to this session thread', 'ALMA_NOT_FOUND');
    const live = await requestJson(baseUrl, 'GET', '/api/threads/' + encodeURIComponent(threadId) + '/subagents/live', undefined, {
      timeoutMs: timeouts.requestMs,
      signal: cancelSignal,
    });
    if (!Array.isArray(live)) throw almaError('Alma returned an invalid subagent snapshot list', 'ALMA_BAD_RESPONSE');
    const running = live.some((entry) => entry && entry.context && entry.context.taskId === taskId && entry.context.threadId === threadId);
    if (!running) throw almaError('Subagent ' + sanitizeSnippet(taskId, 64) + ' is not running on this Alma thread', 'ALMA_NOT_FOUND');
    await requestJson(baseUrl, 'POST', '/api/subagents/' + encodeURIComponent(taskId) + '/stop', undefined, {
      timeoutMs: timeouts.requestMs,
      signal: cancelSignal,
    });
    const open = subagents.openTools(taskId);
    const stopped = subagents.get(taskId);
    subagents.close(taskId, 'cancelled', cancelArgs.reason || 'host-cancelled');
    const turn = activeTurn;
    if (turn && turn.onNotification && stopped) {
      for (const toolCallId of open) {
        pushNotification(turn, '_lody/subagents/event', {
          version: 1,
          sessionId: options.sessionId,
          runId: taskId,
          type: 'output',
          update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' },
        }, true);
      }
      pushNotification(turn, '_lody/subagents/event', {
        version: 1,
        sessionId: options.sessionId,
        runId: taskId,
        type: 'snapshot',
        snapshot: {
          state: 'cancelled',
          ...(stopped.parentToolCallId ? { parentToolCallId: stopped.parentToolCallId } : {}),
          ...(stopped.modelId ? { modelId: stopped.modelId } : {}),
          support: subagentSupport(),
          endedAtEpochSeconds: Math.floor(Date.now() / 1000),
        },
      }, true);
    }
    return {};
  }

  async function close() {
    if (closed) {
      if (closing) await closing;
      return;
    }
    closed = true;
    closing = (async () => {
      const turn = activeTurn;
      if (turn) await cancelTurn(turn);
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

  return { prompt, cancel, close, setTitle, getThreadInfo, steer, cancelSubagent };
}
