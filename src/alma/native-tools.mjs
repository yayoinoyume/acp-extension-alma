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
const SWEEP_MS = 30000;
const WS_OPEN = 1;
const OPEN_KEYS = new Set(['baseUrl', 'threadId', 'sessionId', 'cwd', 'model', 'permissionMode', 'planMode', 'client', 'signal', 'onUpdate']);
const NOTE_TOOLS = 'Read/Glob/Grep/WebSearch/WebFetch';
const PLAN_NOTE = '计划只读模式：仅启用只读原生工具（' + NOTE_TOOLS + '）。';
const NO_HANDOFF_NOTE = 'Alma 审批通道不可用：仅启用只读原生工具（' + NOTE_TOOLS + '）。';
const NO_ASK_NOTE = 'Lody 未协商 permission 能力：仅启用只读原生工具（' + NOTE_TOOLS + '）。';
const DENY_FIELDS = Object.freeze({ noTools: true, tools: [], enabledMCPServerIds: [] });

export const NATIVE_TOOL_SETS = Object.freeze({
  readOnly: Object.freeze(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch']),
  approvable: Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'AskUserQuestion']),
  auto: Object.freeze(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Task', 'TaskOutput', 'WebSearch', 'WebFetch', 'AskUserQuestion']),
});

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
  const names = new Set(allowed);
  const seen = new Set();
  const tools = [];
  for (const entry of catalog) {
    if (typeof entry !== 'string' || !names.has(entry) || seen.has(entry)) continue;
    seen.add(entry);
    tools.push(entry);
  }
  return tools;
}

function makeFields(tools) {
  if (tools.length === 0) return { noTools: true, tools: [], enabledMCPServerIds: [] };
  return { noTools: false, tools, enabledMCPServerIds: [] };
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
  const handoffAvailable = input.handoffAvailable === true;
  const canAsk = input.canAsk === true;
  if (planMode) {
    return { fields: makeFields(pickTools(input.catalog, NATIVE_TOOL_SETS.readOnly)), note: PLAN_NOTE };
  }
  if (permissionMode === 'deny') return { fields: { ...DENY_FIELDS }, note: null };
  if (permissionMode === 'auto') {
    if (handoffAvailable) return { fields: makeFields(pickTools(input.catalog, NATIVE_TOOL_SETS.auto)), note: null };
    return { fields: makeFields(pickTools(input.catalog, NATIVE_TOOL_SETS.readOnly)), note: NO_HANDOFF_NOTE };
  }
  if (handoffAvailable && canAsk) {
    return { fields: makeFields(pickTools(input.catalog, NATIVE_TOOL_SETS.approvable)), note: null };
  }
  return { fields: makeFields(pickTools(input.catalog, NATIVE_TOOL_SETS.readOnly)), note: canAsk ? NO_HANDOFF_NOTE : NO_ASK_NOTE };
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
      raw.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Alma 原生工具受限：' + note } });
    } catch {}
  };
  if (permissionMode === 'deny') {
    notify(null);
    return { fields: { ...DENY_FIELDS }, close: async () => {} };
  }
  const catalog = await fetchNativeToolCatalog(baseUrl, { signal: raw.signal });
  const optimistic = selectNativeToolFields({ catalog, permissionMode, planMode, handoffAvailable: true, canAsk });
  const needsHandoff =
    permissionMode !== 'deny' &&
    (optimistic.fields.tools.includes('Bash') || optimistic.fields.tools.includes('AskUserQuestion'));
  let approvalsWs = null;
  let questionsWs = null;
  let handoffAvailable = false;
  if (needsHandoff) {
    try {
      approvalsWs = await connectWebSocket(handoffSocketUrl(baseUrl, 'approvals'), CONNECT_TIMEOUT_MS, raw.signal);
      questionsWs = await connectWebSocket(handoffSocketUrl(baseUrl, 'questions'), CONNECT_TIMEOUT_MS, raw.signal);
      handoffAvailable = approvalsWs.readyState === WS_OPEN && questionsWs.readyState === WS_OPEN;
    } catch {
      handoffAvailable = false;
    }
    if (!handoffAvailable) {
      closeSocket(approvalsWs);
      closeSocket(questionsWs);
      approvalsWs = null;
      questionsWs = null;
    }
  }
  const selected = selectNativeToolFields({ catalog, permissionMode, planMode, handoffAvailable, canAsk });
  if (!handoffAvailable) {
    notify(selected.note);
    return { fields: selected.fields, close: async () => {} };
  }
  const local = new AbortController();
  const signal = raw.signal ? AbortSignal.any([raw.signal, local.signal]) : local.signal;
  const approvals = createHandoffState({ kind: 'approvals', threadId: raw.threadId });
  const questions = createHandoffState({ kind: 'questions', threadId: raw.threadId });
  let closed = false;

  async function post(kind, requestId, response) {
    if (closed || signal.aborted) return;
    try {
      await requestJson(baseUrl, 'POST', HANDOFF_POST_PATHS[kind], { requestId, response }, { timeoutMs: POST_TIMEOUT_MS, signal });
    } catch (err) {
      const message = err && typeof err.message === 'string' ? err.message : String(err);
      process.stderr.write('alma-acp: handoff reply failed (HTTP ' + HANDOFF_POST_PATHS[kind] + '): ' + sanitizeSnippet(message) + '\n');
    }
  }

  async function handleApproval(request) {
    const requestId = request.requestId;
    let response;
    if (permissionMode === 'auto') {
      response = { action: 'allow_once' };
    } else if (!canAsk) {
      response = { action: 'deny_with_reason', reason: 'Lody 未协商 permission 能力' };
    } else {
      try {
        const mapped = buildPermissionRequest(request);
        const outcome = parsePermissionOutcome(await client.requestPermission({ toolCall: mapped.toolCall, options: mapped.options, signal }));
        response = buildApprovalResponse(requestId, outcome).response;
      } catch (err) {
        response = buildApprovalResponse(requestId, { kind: 'invalid', reason: 'permission request failed' }).response;
      }
    }
    try {
      await post('approvals', requestId, response);
    } finally {
      approvals.resolve(requestId);
    }
  }

  async function handleQuestion(request) {
    const requestId = request.requestId;
    let response;
    if (!canElicit) {
      response = { action: 'decline', answers: [] };
    } else {
      try {
        const params = buildElicitParams(request);
        const answer = await client.elicit({ params, signal });
        response = buildQuestionResponse(requestId, answer, request.questions).response;
      } catch {
        response = { action: 'decline', answers: [] };
      }
    }
    try {
      await post('questions', requestId, response);
    } finally {
      questions.resolve(requestId);
    }
  }

  function onApprovalFrame(frame) {
    const parsed = parseHandoffFrame(frame);
    if (!parsed) return;
    if (parsed.type === 'resolved') {
      approvals.resolve(parsed.decision.requestId);
      return;
    }
    if (!approvals.claim(parsed.request)) return;
    handleApproval(parsed.request).catch(() => approvals.resolve(parsed.request.requestId));
  }

  function onQuestionFrame(frame) {
    const parsed = parseHandoffFrame(frame);
    if (!parsed) return;
    if (parsed.type === 'resolved') {
      questions.resolve(parsed.decision.requestId);
      return;
    }
    if (!questions.claim(parsed.request)) return;
    handleQuestion(parsed.request).catch(() => questions.resolve(parsed.request.requestId));
  }

  approvalsWs.addEventListener('message', (event) => onApprovalFrame(event.data));
  questionsWs.addEventListener('message', (event) => onQuestionFrame(event.data));
  const sweep = setInterval(() => {
    approvals.expire();
    questions.expire();
  }, SWEEP_MS);
  if (typeof sweep.unref === 'function') sweep.unref();

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweep);
    approvals.close();
    questions.close();
    closeSocket(approvalsWs);
    closeSocket(questionsWs);
    local.abort();
  }

  notify(selected.note);
  return { fields: selected.fields, close };
}
