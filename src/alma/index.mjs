import { existsSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 23001;
const DEFAULT_TIMEOUTS = { requestMs: 10000, connectMs: 10000, idleMs: 120000, cancelMs: 5000 };

function almaError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function sanitizeSnippet(value, max = 200) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

function formatHost(host) {
  if (typeof host !== 'string' || host.trim() === '') throw almaError('Alma host must be a loopback address', 'ALMA_INVALID_ENDPOINT');
  let value = host.trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  return value.includes(':') ? '[' + value + ']' : value;
}

function resolveEndpoint(options) {
  const baseUrl = options.baseUrl !== undefined ? options.baseUrl : options.url;
  let parsed;
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw almaError('Alma endpoint URL must be a non-empty string', 'ALMA_INVALID_ENDPOINT');
    try {
      parsed = new URL(baseUrl.trim());
    } catch {
      throw almaError('Alma endpoint is not a valid URL', 'ALMA_INVALID_ENDPOINT');
    }
  } else {
    const resolvedPort = options.port === undefined ? DEFAULT_PORT : options.port;
    if (typeof resolvedPort !== 'number' || !Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
      throw almaError('Alma port must be an integer between 1 and 65535', 'ALMA_INVALID_ENDPOINT');
    }
    const hostPart = formatHost(options.host === undefined ? DEFAULT_HOST : options.host);
    try {
      parsed = new URL('http://' + hostPart + ':' + resolvedPort);
    } catch {
      throw almaError('Alma endpoint is not a valid URL', 'ALMA_INVALID_ENDPOINT');
    }
  }
  if (parsed.protocol !== 'http:') throw almaError('Alma endpoint must use http on a loopback address', 'ALMA_INVALID_ENDPOINT');
  if (parsed.username !== '' || parsed.password !== '') throw almaError('Alma endpoint must not include credentials', 'ALMA_INVALID_ENDPOINT');
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw almaError('Alma endpoint must not include a path, query or fragment', 'ALMA_INVALID_ENDPOINT');
  }
  if (parsed.port === '') throw almaError('Alma endpoint must include an explicit port', 'ALMA_INVALID_ENDPOINT');
  const portNumber = Number(parsed.port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw almaError('Alma port must be an integer between 1 and 65535', 'ALMA_INVALID_ENDPOINT');
  }
  if (!isLoopbackHostname(parsed.hostname.toLowerCase())) {
    throw almaError('Alma endpoint must point at a loopback address', 'ALMA_INVALID_ENDPOINT');
  }
  return parsed;
}

function resolveTimeouts(input) {
  const out = { ...DEFAULT_TIMEOUTS };
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object') throw almaError('Alma timeouts must be an object', 'ALMA_INVALID_ARGUMENT');
  for (const key of Object.keys(DEFAULT_TIMEOUTS)) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw almaError('Alma timeout ' + key + ' must be a positive number', 'ALMA_INVALID_ARGUMENT');
    }
    out[key] = value;
  }
  return out;
}

function describeFetchError(err) {
  const own = err && typeof err.message === 'string' ? err.message : String(err);
  const cause = err && err.cause && typeof err.cause.message === 'string' ? err.cause.message : '';
  return sanitizeSnippet(cause && cause !== own ? own + ': ' + cause : own);
}

async function requestJson(baseUrl, method, apiPath, body, opts) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs);
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let response;
    try {
      response = await fetch(new URL(apiPath, baseUrl), {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) throw almaError('Alma request timed out after ' + opts.timeoutMs + 'ms (' + method + ' ' + apiPath + ')', 'ALMA_TIMEOUT', err);
      if (opts.signal && opts.signal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED', err);
      throw almaError('Alma request failed (' + method + ' ' + apiPath + '): ' + describeFetchError(err), 'ALMA_REQUEST_FAILED', err);
    }
    if (!response.ok) {
      let detail = '';
      try {
        const data = await response.json();
        if (data && typeof data.error === 'string') detail = sanitizeSnippet(data.error);
      } catch {}
      throw almaError('Alma returned HTTP ' + response.status + ' for ' + method + ' ' + apiPath + (detail ? ': ' + detail : ''), 'ALMA_HTTP_ERROR');
    }
    try {
      return await response.json();
    } catch (err) {
      throw almaError('Alma returned an invalid JSON response for ' + method + ' ' + apiPath, 'ALMA_BAD_RESPONSE', err);
    }
  } finally {
    clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
  }
}

function gitTopLevel(dir) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      if (existsSync(path.join(current, '.git'))) return current;
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function workspacePathMatches(workspacePath, cwd) {
  const workspaceResolved = path.resolve(workspacePath);
  const cwdResolved = path.resolve(cwd);
  if (workspaceResolved === cwdResolved) return true;
  const rel = path.relative(workspaceResolved, cwdResolved);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return gitTopLevel(cwdResolved) === workspaceResolved;
}

function toWebSocketUrl(baseUrl) {
  const url = new URL(baseUrl.toString());
  url.protocol = 'ws:';
  url.pathname = '/ws/threads';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function connectWebSocket(wsUrl, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {}
      reject(almaError('Alma WebSocket connection timed out after ' + timeoutMs + 'ms', 'ALMA_TIMEOUT'));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {}
      reject(almaError('Alma WebSocket connection cancelled', 'ALMA_ABORTED'));
    };
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      cleanup();
      reject(almaError('Alma WebSocket connection failed', 'ALMA_WS_CONNECT', err));
      return;
    }
    ws.addEventListener(
      'open',
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ws);
      },
      { once: true }
    );
    ws.addEventListener(
      'error',
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(almaError('Alma WebSocket connection failed at ' + wsUrl, 'ALMA_WS_CONNECT'));
      },
      { once: true }
    );
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function mapStopReason(reason) {
  if (reason === undefined || reason === null) return 'end_turn';
  const value = String(reason).toLowerCase();
  if (value === 'length' || value === 'max_tokens' || value === 'max_output_tokens') return 'max_tokens';
  if (value === 'content-filter' || value === 'content_filter' || value === 'refusal' || value === 'safety') return 'refusal';
  if (value === 'error' || value === 'failed') return undefined;
  return 'end_turn';
}

function isThreadGenerationIdle(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.activity && typeof status.activity === 'object' && typeof status.activity.generating === 'boolean') {
    return status.activity.generating === false;
  }
  if (typeof status.busy === 'boolean') return status.busy === false;
  return false;
}

function mapToolStatus(state) {
  switch (state) {
    case 'input-streaming':
      return 'pending';
    case 'input-available':
      return 'in_progress';
    case 'approval-requested':
      return 'pending';
    case 'approval-responded':
      return 'pending';
    case 'output-available':
      return 'completed';
    case 'output-error':
      return 'failed';
    case 'output-denied':
      return 'failed';
    default:
      return 'pending';
  }
}

function isToolPart(part) {
  if (!part || typeof part !== 'object') return false;
  if (part.type === 'dynamic-tool') return true;
  return typeof part.type === 'string' && part.type.startsWith('tool-');
}

function toolNameOf(part) {
  if (part.type === 'dynamic-tool') return typeof part.toolName === 'string' && part.toolName ? part.toolName : 'tool';
  return part.type.slice(5) || 'tool';
}

function makeTitle(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, 50) : 'ACP session';
}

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
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const wsUrl = toWebSocketUrl(baseUrl);

  let workspaceId = null;
  let threadId = null;
  let threadUncertain = false;
  let activeTurn = null;
  let closed = false;
  let closing = null;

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

  function emitChunk(turn, messageId, kind, text) {
    if (typeof text !== 'string' || text.length === 0) return;
    if (kind === 'reasoning') {
      pushUpdate(turn, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text }, messageId });
    } else {
      pushUpdate(turn, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId });
    }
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
    const record = state.toolCalls.get(toolCallId);
    if (!record) {
      state.toolCalls.set(toolCallId, { name, status });
      const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status };
      if (part.input !== undefined) update.rawInput = part.input;
      pushUpdate(turn, update);
      return;
    }
    if (record.status !== status) {
      record.status = status;
      pushUpdate(turn, { sessionUpdate: 'tool_call_update', toolCallId, status });
    }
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

  function queueTerminalVerification(turn, candidate) {
    if (turn.settled) return;
    if (turn.terminalCheck) {
      turn.pendingTerminal = candidate;
      return;
    }
    turn.terminalCheck = true;
    (async () => {
      let idle = false;
      let failure = null;
      try {
        idle = await fetchThreadIdle(turn);
      } catch (err) {
        failure = err;
      }
      turn.terminalCheck = false;
      const queued = turn.pendingTerminal || candidate;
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
    const frameThreadId = data && typeof data === 'object' ? (type === 'thread_generating' ? data.id : data.threadId) : undefined;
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

  async function runTurn(turn, text) {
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
    }
    if (!threadId) {
      const thread = await requestJson(
        baseUrl,
        'POST',
        '/api/threads',
        { title: makeTitle(text), workspaceId },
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
    try {
      ws.send(
        JSON.stringify({
          type: 'generate_response',
          data: {
            threadId,
            userMessage: { role: 'user', parts: [{ type: 'text', text }] },
            noTools: true,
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
    if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
    if (typeof text !== 'string') throw almaError('prompt text must be a string', 'ALMA_INVALID_ARGUMENT');
    if (onUpdate !== undefined && typeof onUpdate !== 'function') throw almaError('onUpdate must be a function', 'ALMA_INVALID_ARGUMENT');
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
      runTurn(turn, text).catch((err) => finishTurn(turn, null, err));
    });
  }

  async function cancel() {
    const turn = activeTurn;
    if (!turn) return;
    await cancelTurn(turn);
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

  return { prompt, cancel, close };
}
