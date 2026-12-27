import path from 'node:path';
import { almaError, connectWebSocket, resolveEndpoint, requestJson, sanitizeSnippet } from './shared.mjs';
import {
  HANDOFF_POST_PATHS,
  buildApprovalResponse,
  buildElicitParams,
  buildPermissionRequest,
  buildQuestionResponse,
  createHandoffState,
  handoffSocketUrl,
  parseHandoffFrame,
  parsePermissionOutcome,
} from './handoff.mjs';

const CATALOG_TIMEOUT_MS = 10000;
const CONNECT_TIMEOUT_MS = 10000;
const POST_TIMEOUT_MS = 10000;
const WS_OPEN = 1;
const OPEN_KEYS = new Set(['baseUrl', 'threadId', 'sessionId', 'cwd', 'model', 'permissionMode', 'planMode', 'client', 'signal', 'onUpdate']);
const DENY_FIELDS = Object.freeze({ noTools: true, tools: [], enabledMCPServerIds: [] });
const READ_ONLY_LIST = 'Read/Glob/Grep/WebSearch/WebFetch';
const PLAN_NOTE = '计划只读模式：仅启用只读原生工具（' + READ_ONLY_LIST + '）。';
const COMMAND_REASON = '命令审批通道不可用：Alma 审批订阅未建立，未启用 Bash/BashOutput/KillShell';
const UNPROVEN_COMMAND_REASON = '命令审批通道未证实：订阅已连接但尚未收到 Alma 交接帧，未启用 Bash/BashOutput/KillShell';
const PERMISSION_REASON = '命令审批通道不可用：宿主未协商 permission 能力，未启用 Bash/BashOutput/KillShell';
const QUESTION_REASON = '提问表单通道不可用：Alma 提问订阅未建立，未启用 AskUserQuestion';
const UNPROVEN_QUESTION_REASON = '提问表单通道未证实：订阅已连接但尚未收到 Alma 交接帧，未启用 AskUserQuestion';
const ELICIT_REASON = '提问表单通道不可用：宿主未协商 elicitation 能力，未启用 AskUserQuestion';
const READ_ONLY_TAIL = '仅保留只读工具';
const CONFIRMED_CHANNELS = new Set();

export const NATIVE_TOOL_SETS = Object.freeze({
  readOnly: Object.freeze(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch']),
  command: Object.freeze(['Bash', 'BashOutput', 'KillShell']),
  write: Object.freeze(['Write', 'Edit', 'Task', 'TaskOutput']),
  askQuestion: Object.freeze(['AskUserQuestion']),
  approvable: Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion']),
  auto: Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'TaskOutput', 'WebSearch', 'WebFetch', 'AskUserQuestion']),
});

export const CHANNEL_STATES = Object.freeze(['unavailable', 'unproven', 'confirmed']);

export function channelStateOf(evidence) {
  if (!isPlainObject(evidence)) throw almaError('Channel evidence must be an object', 'ALMA_INVALID_PARAMS');
  if (typeof evidence.connected !== 'boolean') throw almaError('Channel evidence needs a connected boolean', 'ALMA_INVALID_PARAMS');
  if (!evidence.connected) return 'unavailable';
  return evidence.frames === true ? 'confirmed' : 'unproven';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function closeSocket(ws) {
  if (!ws) return;
  try {
    ws.close();
  } catch {}
}

function pickTools(catalog, allowed) {
  const seen = new Set();
  const tools = [];
  for (const entry of catalog) {
    if (typeof entry !== 'string' || !allowed.has(entry) || seen.has(entry)) continue;
    seen.add(entry);
    tools.push(entry);
  }
  return tools;
}

function makeFields(tools) {
  if (tools.length === 0) return { noTools: true, tools: [], enabledMCPServerIds: [] };
  return { noTools: false, tools, enabledMCPServerIds: [] };
}

function assertBoolean(input, key) {
  if (input[key] !== undefined && typeof input[key] !== 'boolean') throw almaError(key + ' must be a boolean', 'ALMA_INVALID_PARAMS');
  return input[key] === true;
}

function assertChannelState(input, key) {
  const value = input[key] === undefined ? 'unavailable' : input[key];
  if (!CHANNEL_STATES.includes(value)) throw almaError(key + ' must be unavailable, unproven or confirmed', 'ALMA_INVALID_PARAMS');
  return value;
}

export function selectNativeToolFields(input) {
  if (!isPlainObject(input)) throw almaError('Native tool selection input must be an object', 'ALMA_INVALID_PARAMS');
  if (!Array.isArray(input.catalog)) throw almaError('Alma tool catalog must be an array', 'ALMA_INVALID_PARAMS');
  const permissionMode = input.permissionMode === undefined ? 'ask' : input.permissionMode;
  if (permissionMode !== 'ask' && permissionMode !== 'auto' && permissionMode !== 'deny') {
    throw almaError('permissionMode must be ask, auto or deny', 'ALMA_INVALID_PARAMS');
  }
  const planMode = input.planMode === undefined ? false : input.planMode;
  if (typeof planMode !== 'boolean') throw almaError('planMode must be a boolean', 'ALMA_INVALID_PARAMS');
  const approvalsState = assertChannelState(input, 'approvalsState');
  const questionsState = assertChannelState(input, 'questionsState');
  const canAsk = assertBoolean(input, 'canAsk');
  const canElicit = assertBoolean(input, 'canElicit');
  if (permissionMode === 'deny') return { fields: { ...DENY_FIELDS }, note: null };
  if (planMode) return { fields: makeFields(pickTools(input.catalog, new Set(NATIVE_TOOL_SETS.readOnly))), note: PLAN_NOTE };
  const allowed = new Set(NATIVE_TOOL_SETS.readOnly);
  const reasons = [];
  const approvalsConfirmed = approvalsState === 'confirmed';
  if (permissionMode === 'auto') {
    for (const name of NATIVE_TOOL_SETS.write) allowed.add(name);
    if (approvalsConfirmed) {
      for (const name of NATIVE_TOOL_SETS.command) allowed.add(name);
    } else {
      reasons.push(approvalsState === 'unproven' ? UNPROVEN_COMMAND_REASON : COMMAND_REASON);
    }
  } else if (approvalsConfirmed && canAsk) {
    for (const name of NATIVE_TOOL_SETS.command) allowed.add(name);
  } else if (approvalsConfirmed) {
    reasons.push(PERMISSION_REASON);
  } else {
    reasons.push(approvalsState === 'unproven' ? UNPROVEN_COMMAND_REASON : COMMAND_REASON);
  }
  if (questionsState === 'confirmed' && canElicit) {
    for (const name of NATIVE_TOOL_SETS.askQuestion) allowed.add(name);
  } else if (questionsState === 'confirmed') {
    reasons.push(ELICIT_REASON);
  } else {
    reasons.push(questionsState === 'unproven' ? UNPROVEN_QUESTION_REASON : QUESTION_REASON);
  }
  const tools = pickTools(input.catalog, allowed);
  const readOnlyOnly = tools.every((name) => NATIVE_TOOL_SETS.readOnly.includes(name));
  if (readOnlyOnly && reasons.length > 0) reasons.push(READ_ONLY_TAIL);
  return { fields: makeFields(tools), note: reasons.length ? '原生工具受限：' + reasons.join('；') + '。' : null };
}

export function autoApprovalAllowed(request, input) {
  if (!isPlainObject(input) || typeof input.commandsEnabled !== 'boolean') {
    throw almaError('autoApprovalAllowed requires a commandsEnabled boolean', 'ALMA_INVALID_PARAMS');
  }
  if (!isPlainObject(request)) return false;
  if (!input.commandsEnabled) return false;
  return request.source === 'bash';
}

export async function fetchNativeToolCatalog(baseUrl, options) {
  const settings = options === undefined ? {} : options;
  if (!isPlainObject(settings)) throw almaError('Tool catalog options must be an object', 'ALMA_INVALID_PARAMS');
  const timeoutMs = settings.timeoutMs === undefined ? CATALOG_TIMEOUT_MS : settings.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw almaError('Tool catalog timeout must be a positive number', 'ALMA_INVALID_PARAMS');
  }
  const data = await requestJson(baseUrl, 'GET', '/api/tools/list', undefined, { timeoutMs, signal: settings.signal });
  const list = Array.isArray(data) ? data : isPlainObject(data) && Array.isArray(data.tools) ? data.tools : null;
  if (!list) throw almaError('Alma returned an invalid tool catalog', 'ALMA_BAD_RESPONSE');
  const names = [];
  for (const entry of list) {
    if (isPlainObject(entry) && typeof entry.name === 'string' && entry.name) names.push(entry.name);
  }
  return names;
}

function validateOpenArgs(raw) {
  if (!isPlainObject(raw)) throw almaError('openNativeTools arguments must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(raw)) {
    if (!OPEN_KEYS.has(key)) throw almaError('Unsupported openNativeTools field: ' + key, 'ALMA_INVALID_PARAMS');
  }
  if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) throw almaError('openNativeTools requires a baseUrl string', 'ALMA_INVALID_PARAMS');
  if (typeof raw.threadId !== 'string' || !raw.threadId) throw almaError('openNativeTools requires a threadId', 'ALMA_INVALID_PARAMS');
  if (typeof raw.sessionId !== 'string' || !raw.sessionId) throw almaError('openNativeTools requires a sessionId', 'ALMA_INVALID_PARAMS');
  if (raw.cwd !== undefined && (typeof raw.cwd !== 'string' || !path.isAbsolute(raw.cwd))) {
    throw almaError('openNativeTools cwd must be an absolute path', 'ALMA_INVALID_PARAMS');
  }
  if (raw.model !== undefined && raw.model !== null && (typeof raw.model !== 'string' || !raw.model)) {
    throw almaError('openNativeTools model must be a non-empty string', 'ALMA_INVALID_PARAMS');
  }
  const permissionMode = raw.permissionMode === undefined ? 'ask' : raw.permissionMode;
  if (permissionMode !== 'ask' && permissionMode !== 'auto' && permissionMode !== 'deny') {
    throw almaError('openNativeTools permissionMode must be ask, auto or deny', 'ALMA_INVALID_PARAMS');
  }
  const planMode = raw.planMode === undefined ? false : raw.planMode;
  if (typeof planMode !== 'boolean') throw almaError('openNativeTools planMode must be a boolean', 'ALMA_INVALID_PARAMS');
  if (raw.client !== undefined && raw.client !== null && (typeof raw.client !== 'object' || Array.isArray(raw.client))) {
    throw almaError('openNativeTools client must be an object', 'ALMA_INVALID_PARAMS');
  }
  if (raw.onUpdate !== undefined && typeof raw.onUpdate !== 'function') {
    throw almaError('openNativeTools onUpdate must be a function', 'ALMA_INVALID_PARAMS');
  }
  if (raw.signal !== undefined && (typeof raw.signal !== 'object' || raw.signal === null || typeof raw.signal.aborted !== 'boolean')) {
    throw almaError('openNativeTools signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
  }
  return { permissionMode, planMode };
}

async function tryConnect(baseUrl, kind, signal) {
  try {
    return await connectWebSocket(handoffSocketUrl(baseUrl, kind), CONNECT_TIMEOUT_MS, signal);
  } catch {
    return null;
  }
}

function channelEvidenceKey(baseUrl, kind) {
  return baseUrl.origin + '|' + kind;
}

export async function openNativeTools(raw) {
  const { permissionMode, planMode } = validateOpenArgs(raw);
  const baseUrl = resolveEndpoint({ baseUrl: raw.baseUrl });
  if (raw.signal && raw.signal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED');
  const client = raw.client === undefined || raw.client === null ? null : raw.client;
  const canAsk = client !== null && typeof client.requestPermission === 'function';
  const canElicit = client !== null && typeof client.elicit === 'function';
  const notify = (note) => {
    if (!note || typeof raw.onUpdate !== 'function') return;
    try {
      raw.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ ' + note } });
    } catch {}
  };
  if (permissionMode === 'deny') return { fields: { ...DENY_FIELDS }, close: async () => {} };
  const catalog = await fetchNativeToolCatalog(baseUrl, { signal: raw.signal });
  const optimistic = selectNativeToolFields({ catalog, permissionMode, planMode, approvalsState: 'confirmed', questionsState: 'confirmed', canAsk, canElicit });
  const commandSet = new Set(NATIVE_TOOL_SETS.command);
  const approvalsWs = optimistic.fields.tools.some((name) => commandSet.has(name)) ? await tryConnect(baseUrl, 'approvals', raw.signal) : null;
  const questionsWs = optimistic.fields.tools.includes('AskUserQuestion') ? await tryConnect(baseUrl, 'questions', raw.signal) : null;
  const approvalsState = channelStateOf({
    connected: approvalsWs !== null && approvalsWs.readyState === WS_OPEN,
    frames: CONFIRMED_CHANNELS.has(channelEvidenceKey(baseUrl, 'approvals')),
  });
  const questionsState = channelStateOf({
    connected: questionsWs !== null && questionsWs.readyState === WS_OPEN,
    frames: CONFIRMED_CHANNELS.has(channelEvidenceKey(baseUrl, 'questions')),
  });
  if (approvalsState === 'unavailable') closeSocket(approvalsWs);
  if (questionsState === 'unavailable') closeSocket(questionsWs);
  const selected = selectNativeToolFields({ catalog, permissionMode, planMode, approvalsState, questionsState, canAsk, canElicit });
  notify(selected.note);
  const commandsEnabled = selected.fields.tools.some((name) => commandSet.has(name));
  const channels = new Map();
  if (approvalsState !== 'unavailable') {
    channels.set('approvals', {
      kind: 'approvals',
      key: channelEvidenceKey(baseUrl, 'approvals'),
      ws: approvalsWs,
      state: createHandoffState({ kind: 'approvals', threadId: raw.threadId }),
      open: true,
      enabled: approvalsState === 'confirmed',
    });
  }
  if (questionsState !== 'unavailable') {
    channels.set('questions', {
      kind: 'questions',
      key: channelEvidenceKey(baseUrl, 'questions'),
      ws: questionsWs,
      state: createHandoffState({ kind: 'questions', threadId: raw.threadId }),
      open: true,
      enabled: questionsState === 'confirmed',
    });
  }
  if (channels.size === 0) return { fields: selected.fields, close: async () => {} };
  const local = new AbortController();
  const signal = raw.signal ? AbortSignal.any([raw.signal, local.signal]) : local.signal;
  const inflight = new Map();
  const timers = new Map();
  let closed = false;

  function clearTimer(requestId) {
    const timer = timers.get(requestId);
    if (!timer) return;
    clearTimeout(timer);
    timers.delete(requestId);
  }

  function abortInflight(requestId) {
    const controller = inflight.get(requestId);
    if (!controller) return;
    controller.abort();
    inflight.delete(requestId);
  }

  async function post(kind, requestId, response) {
    if (closed || signal.aborted) return 'failed';
    try {
      await requestJson(baseUrl, 'POST', HANDOFF_POST_PATHS[kind], { requestId, response }, { timeoutMs: POST_TIMEOUT_MS, signal });
      return 'ok';
    } catch (err) {
      const message = err && typeof err.message === 'string' ? err.message : String(err);
      process.stderr.write('alma-acp: handoff reply failed (HTTP ' + HANDOFF_POST_PATHS[kind] + '): ' + sanitizeSnippet(message) + '\n');
      return /HTTP 409/.test(message) ? 'gone' : 'failed';
    }
  }

  function deliver(kind, requestId, response) {
    const channel = channels.get(kind);
    if (!channel || !channel.open || !channel.enabled || closed || signal.aborted) return false;
    const verdict = channel.state.claimReply(requestId);
    if (!verdict.ok) return false;
    post(kind, requestId, response).then((outcome) => {
      if (outcome === 'failed') {
        if (!closed && !signal.aborted) channel.state.failReply(requestId);
        return;
      }
      channel.state.resolve(requestId);
      clearTimer(requestId);
    });
    return true;
  }

  function armDeadline(kind, requestId) {
    const channel = channels.get(kind);
    if (!channel) return;
    const deadline = channel.state.deadlineOf(requestId);
    if (typeof deadline !== 'number') return;
    const timer = setTimeout(() => {
      timers.delete(requestId);
      expireRequest(kind, requestId);
    }, Math.max(0, deadline - Date.now()));
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(requestId, timer);
  }

  function expireRequest(kind, requestId) {
    const channel = channels.get(kind);
    if (!channel) return;
    abortInflight(requestId);
    if (closed || signal.aborted) {
      channel.state.expire(Date.now());
      return;
    }
    const expired = channel.state.expire(Date.now());
    for (const id of expired) {
      clearTimer(id);
      abortInflight(id);
      if (!channel.open || !channel.enabled) continue;
      void post(kind, id, kind === 'approvals' ? { action: 'deny' } : { action: 'cancel', answers: [] });
    }
  }

  async function handleApproval(request) {
    const requestId = request.requestId;
    const controller = new AbortController();
    inflight.set(requestId, controller);
    armDeadline('approvals', requestId);
    let response;
    try {
      if (permissionMode === 'auto') {
        response = autoApprovalAllowed(request, { commandsEnabled })
          ? { action: 'allow_once' }
          : { action: 'deny_with_reason', reason: 'Auto approval only covers owned bash requests of this session' };
      } else if (!canAsk) {
        response = { action: 'deny_with_reason', reason: 'Lody did not negotiate permission requests' };
      } else {
        const mapped = buildPermissionRequest(request);
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        const outcome = parsePermissionOutcome(await client.requestPermission({ toolCall: mapped.toolCall, options: mapped.options, signal: requestSignal }));
        response = buildApprovalResponse(requestId, outcome).response;
      }
    } catch {
      response = { action: 'deny_with_reason', reason: 'Alma permission request failed' };
    } finally {
      inflight.delete(requestId);
    }
    deliver('approvals', requestId, response);
  }

  async function handleQuestion(request) {
    const requestId = request.requestId;
    const controller = new AbortController();
    inflight.set(requestId, controller);
    armDeadline('questions', requestId);
    let response = { action: 'decline', answers: [] };
    try {
      if (canElicit) {
        const params = buildElicitParams(request);
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        response = buildQuestionResponse(requestId, await client.elicit({ params, signal: requestSignal }), request.questions).response;
      }
    } catch {
      response = { action: 'decline', answers: [] };
    } finally {
      inflight.delete(requestId);
    }
    deliver('questions', requestId, response);
  }

  function onFrame(kind, data) {
    const channel = channels.get(kind);
    if (!channel || !channel.open) return;
    const frame = parseHandoffFrame(typeof data === 'string' ? data : '');
    if (!frame) return;
    CONFIRMED_CHANNELS.add(channel.key);
    if (!channel.enabled) return;
    if (frame.type === 'resolved') {
      const requestId = frame.decision.requestId;
      channel.state.resolve(requestId);
      clearTimer(requestId);
      abortInflight(requestId);
      return;
    }
    if (!channel.state.claim(frame.request)) return;
    if (kind === 'approvals') void handleApproval(frame.request);
    else void handleQuestion(frame.request);
  }

  function windDown(kind) {
    if (closed) return;
    const channel = channels.get(kind);
    if (!channel || !channel.open) return;
    channel.open = false;
    for (const requestId of channel.state.pendingIds()) {
      clearTimer(requestId);
      abortInflight(requestId);
    }
    channel.state.close();
    channels.delete(kind);
    const message = kind === 'approvals' ? 'Alma 审批通道已断开，本回合不再弹出新的审批。' : 'Alma 提问通道已断开，本回合不再弹出新的提问。';
    notify(message);
    process.stderr.write('alma-acp: handoff ' + kind + ' channel closed\n');
  }

  for (const channel of channels.values()) {
    channel.ws.addEventListener('message', (event) => onFrame(channel.kind, event.data));
    channel.ws.addEventListener('close', () => windDown(channel.kind));
    channel.ws.addEventListener('error', () => {
      process.stderr.write('alma-acp: handoff ' + channel.kind + ' channel error\n');
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
    for (const channel of channels.values()) {
      channel.open = false;
      channel.state.close();
      closeSocket(channel.ws);
    }
    channels.clear();
    local.abort();
  }

  return { fields: selected.fields, close };
}
