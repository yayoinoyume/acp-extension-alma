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

export function workspacePathMatches(workspacePath, cwd) {
  const workspaceResolved = path.resolve(workspacePath);
  const cwdResolved = path.resolve(cwd);
  if (workspaceResolved === cwdResolved) return true;
  const rel = path.relative(workspaceResolved, cwdResolved);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return gitTopLevel(cwdResolved) === workspaceResolved;
}

export function toWebSocketUrl(baseUrl) {
  const url = new URL(baseUrl.toString());
  url.protocol = 'ws:';
  url.pathname = '/ws/threads';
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

function positiveRunCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function isThreadGenerationIdle(status) {
  if (!status || typeof status !== 'object') return false;
  if (status.busy === true) return false;
  const activity = status.activity && typeof status.activity === 'object' && !Array.isArray(status.activity) ? status.activity : null;
  if (activity) {
    if (activity.generating === true) return false;
    if (
      positiveRunCount(activity.sending) ||
      positiveRunCount(activity.queuedSteers) ||
      positiveRunCount(activity.pendingResumes) ||
      positiveRunCount(activity.backgroundShells) ||
      positiveRunCount(activity.backgroundTasks) ||
      activity.goalRunning === true
    ) {
      return false;
    }
  }
  if (activity && typeof activity.generating === 'boolean') return activity.generating === false;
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

export function freezeTurnSelection(raw, policy) {
  const required = policy !== undefined && policy !== null && policy.requireExplicitSelection === true;
  if (raw === undefined || raw === null) {
    if (required) throw almaError('No Alma model has been selected for this session; choose a model and retry', 'ALMA_MODEL_REQUIRED');
    return { model: null, reasoningEffort: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw almaError('Turn selection must be an object', 'ALMA_INVALID_PARAMS');
  const model = raw.model === undefined || raw.model === null || raw.model === '' ? null : raw.model;
  if (model !== null && (typeof model !== 'string' || !model)) throw almaError('Turn selection model must be a non-empty string', 'ALMA_INVALID_PARAMS');
  const reasoningEffort = raw.reasoningEffort === undefined || raw.reasoningEffort === null || raw.reasoningEffort === '' ? null : raw.reasoningEffort;
  if (reasoningEffort !== null && (typeof reasoningEffort !== 'string' || !reasoningEffort)) throw almaError('Turn selection reasoningEffort must be a non-empty string', 'ALMA_INVALID_PARAMS');
  if (reasoningEffort !== null && model === null) throw almaError('reasoningEffort requires an explicit Alma model', 'ALMA_INVALID_PARAMS');
  if (model !== null && raw.verified === false) throw almaError('The selected Alma model is not confirmed by /api/models: ' + model, 'ALMA_MODEL_UNVERIFIED');
  if (model === null && required) throw almaError('No Alma model has been selected for this session; choose a model and retry', 'ALMA_MODEL_REQUIRED');
  return { model, reasoningEffort };
}

export function turnSelectionFields(selection) {
  const fields = {};
  if (selection && typeof selection.model === 'string' && selection.model) fields.model = selection.model;
  if (selection && typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) fields.reasoningEffort = selection.reasoningEffort;
  return fields;
}

export const AUX_MODEL_ENDPOINTS = Object.freeze({
  tool: Object.freeze({ method: 'GET', path: '/api/tool-model' }),
  memory: Object.freeze({ method: 'GET', path: '/api/tool-model/memory' }),
});

function isValidExpectedModel(expectedModel) {
  return typeof expectedModel === 'string' && expectedModel !== '' && !/\s/.test(expectedModel);
}

export function classifyAuxModelPayload(payload, expectedModel) {
  if (!isValidExpectedModel(expectedModel)) throw almaError('Expected model must be a non-empty model id without whitespace', 'ALMA_INVALID_ARGUMENT');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 'unknown', autoSelected: null };
  if (typeof payload.isAutoDetected !== 'boolean') return { status: 'unknown', autoSelected: null };
  if (!Object.prototype.hasOwnProperty.call(payload, 'model')) return { status: 'unknown', autoSelected: null };
  const model = payload.model;
  if (model === null || (typeof model === 'string' && model.trim() === '')) {
    return { status: 'no_model', autoSelected: payload.isAutoDetected };
  }
  if (typeof model !== 'string') return { status: 'unknown', autoSelected: null };
  return { status: model === expectedModel ? 'match' : 'mismatch', autoSelected: payload.isAutoDetected };
}

export function auxModelCheckMatched(results) {
  return Boolean(
    results &&
      results.tool &&
      results.tool.status === 'match' &&
      results.memory &&
      results.memory.status === 'match'
  );
}

export async function checkAuxModels(options = {}) {
  const baseUrl = resolveEndpoint(options);
  if (!isValidExpectedModel(options.expectedModel)) throw almaError('Expected model must be a non-empty model id without whitespace', 'ALMA_INVALID_ARGUMENT');
  const timeouts = resolveTimeouts(options.timeouts);
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : timeouts.requestMs;
  const entries = Object.entries(AUX_MODEL_ENDPOINTS);
  const results = await Promise.all(
    entries.map(async ([name, endpoint]) => {
      try {
        const payload = await requestJson(baseUrl, endpoint.method, endpoint.path, undefined, { timeoutMs, signal: options.signal });
        return [name, classifyAuxModelPayload(payload, options.expectedModel)];
      } catch {
        return [name, { status: 'unknown', autoSelected: null }];
      }
    })
  );
  return Object.fromEntries(results);
}

export function makeTitle(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line ? line.slice(0, 50) : 'ACP session';
}
