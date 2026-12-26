import { existsSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 23001;
const DEFAULT_TIMEOUTS = { requestMs: 10000, connectMs: 10000, idleMs: 120000, cancelMs: 5000 };

export function almaError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

export function sanitizeSnippet(value, max = 200) {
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

export function resolveEndpoint(options) {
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

export function resolveTimeouts(input) {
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

export async function requestJson(baseUrl, method, apiPath, body, opts) {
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
      const error = almaError('Alma returned HTTP ' + response.status + ' for ' + method + ' ' + apiPath + (detail ? ': ' + detail : ''), 'ALMA_HTTP_ERROR');
      error.status = response.status;
      throw error;
    }
    if (response.status === 204 || response.status === 205) return null;
    let text;
    try {
      text = await response.text();
    } catch (err) {
      throw almaError('Alma returned an invalid JSON response for ' + method + ' ' + apiPath, 'ALMA_BAD_RESPONSE', err);
    }
    if (text.length === 0) return null;
    try {
      return JSON.parse(text);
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

export function workspacePathMatches(workspacePath, cwd) {
  const workspaceResolved = path.resolve(workspacePath);
  const cwdResolved = path.resolve(cwd);
  if (workspaceResolved === cwdResolved) return true;
  const rel = path.relative(workspaceResolved, cwdResolved);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return gitTopLevel(cwdResolved) === workspaceResolved;
}

export function toWebSocketUrl(baseUrl, pathname = '/ws/threads') {
  const url = new URL(baseUrl.toString());
  url.protocol = 'ws:';
  url.pathname = pathname;
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function connectWebSocket(wsUrl, timeoutMs, signal) {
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
        try {
          ws.close();
        } catch {}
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

export function mapStopReason(reason) {
  if (reason === undefined || reason === null) return 'end_turn';
  const value = String(reason).toLowerCase();
  if (value === 'length' || value === 'max_tokens' || value === 'max_output_tokens') return 'max_tokens';
  if (value === 'content-filter' || value === 'content_filter' || value === 'refusal' || value === 'safety') return 'refusal';
  if (value === 'error' || value === 'failed') return undefined;
  return 'end_turn';
}

export function isThreadGenerationIdle(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.activity && typeof status.activity === 'object' && typeof status.activity.generating === 'boolean') {
    return status.activity.generating === false;
  }
  if (typeof status.busy === 'boolean') return status.busy === false;
  return false;
}

export function mapToolStatus(state) {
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

export function isToolPart(part) {
  if (!part || typeof part !== 'object') return false;
  if (part.type === 'dynamic-tool') return true;
  return typeof part.type === 'string' && part.type.startsWith('tool-');
}

export function toolNameOf(part) {
  if (part.type === 'dynamic-tool') return typeof part.toolName === 'string' && part.toolName ? part.toolName : 'tool';
  return part.type.slice(5) || 'tool';
}

export function makeTitle(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, 50) : 'ACP session';
}

export function stripInjectedPrompt(text) {
  let value = typeof text === 'string' ? text : '';
  const marker = value.indexOf('Use the available Lody MCP tools');
  if (marker >= 0) value = value.slice(0, marker);
  value = value.replace(/^\[Lody\] This message was sent by another agent[^\n]*\n/, '');
  return value.replace(/^Source Session:[^\n]*\n/, '').trim();
}

export function isSubagentToolName(name) {
  return name === 'Task' || name === 'Agent';
}

export function toEpochSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value >= 1e11 ? value / 1000 : value);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1000);
  }
  return null;
}

export function mapAlmaGoalSnapshot(goal) {
  if (!goal || typeof goal !== 'object' || typeof goal.condition !== 'string') return null;
  const created = toEpochSeconds(goal.setAt);
  const achieved = toEpochSeconds(goal.achievedAt);
  const paused = toEpochSeconds(goal.pausedAt);
  const updatedCandidates = [created, achieved, paused].filter((value) => value !== null);
  const updated = updatedCandidates.length > 0 ? Math.max(...updatedCandidates) : null;
  let status = 'active';
  if (goal.achievedAt !== undefined && goal.achievedAt !== null) status = 'complete';
  else if (goal.pausedAt !== undefined && goal.pausedAt !== null) status = 'paused';
  const out = { objective: goal.condition, status };
  if (typeof goal.turnsEvaluated === 'number' && Number.isFinite(goal.turnsEvaluated) && goal.turnsEvaluated >= 0) out.iterations = Math.floor(goal.turnsEvaluated);
  if (typeof goal.lastReason === 'string' || goal.lastReason === null) out.lastReason = goal.lastReason;
  if (created !== null) out.createdAtEpochSeconds = created;
  if (updated !== null) out.updatedAtEpochSeconds = updated;
  if (typeof goal.tokensSpent === 'number' && Number.isFinite(goal.tokensSpent) && goal.tokensSpent >= 0) out.tokensUsed = Math.floor(goal.tokensSpent);
  return out;
}
