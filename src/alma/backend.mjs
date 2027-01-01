import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  almaError,
  freezeTurnSelection,
  resolveEndpoint,
  resolveTimeouts,
  requestJson,
  workspacePathMatches,
} from './shared.mjs';
import { createAlmaSession } from './session.mjs';
import { orderActiveMessages as getActiveMessages, buildHistoryReplay as buildReplay, buildHistoryResult, buildHistoryResponse } from './history.mjs';
import { distillTitle, shouldForwardTitleUpdate } from './titles.mjs';
import { createSubagentTaskRegistry, hasIndependentTaskText, independentTaskText } from './subagents.mjs';
import {
  AVAILABLE_COMMANDS,
  planLocalCommand,
  formatGoal,
  formatStatus,
  formatSubagentCount,
  goalSnapshot,
  buildStatusContext,
  formatTitleMessage,
  titleRenameRefusal,
} from './commands.mjs';

const RECORD_VERSION = 1;
const PAGE_SIZE = 50;
const KNOWN_REASONING_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const OPEN_SESSION_KEYS = new Set([
  'action',
  'sessionId',
  'cwd',
  'signal',
  'sourceSessionId',
  'turnId',
  'initialConfig',
  'additionalDirectories',
  'systemPrompt',
]);
const TURN_POLICY_KEYS = new Set(['requireExplicitSelection']);
const PROMPT_KEYS = new Set(['text', 'blocks', 'signal', 'onUpdate', 'onNotification', 'client']);
const CLIENT_KEYS = new Set(['requestPermission', 'elicit']);
const TURN_CAPABILITY_KEYS = new Set(['steer', 'cancelSubagent']);
const STEER_KEYS = new Set(['steerId', 'blocks', 'signal']);
const CANCEL_SUBAGENT_KEYS = new Set(['taskId', 'reason', 'signal']);
const CONFIG_KEYS = new Set(['configId', 'value', 'signal']);
const TITLE_KEYS = new Set(['title', 'signal']);
const TITLE_BACKEND_KEYS = new Set(['sessionId', 'title', 'signal']);
const LIST_KEYS = new Set(['cwd', 'cursor', 'signal']);
const ARCHIVE_KEYS = new Set(['sessionId', 'archived', 'signal']);
const HISTORY_KEYS = new Set(['sessionId', 'signal']);
const GOAL_KEYS = new Set(['action', 'objective', 'signal']);
const PERMISSION_MODES = new Set(['ask', 'auto', 'deny']);
const PERMISSION_MODE_DEFAULT = 'ask';
const MAX_ADDITIONAL_DIRECTORIES = 16;
const PERMISSION_MODE_OPTIONS = [
  { value: 'ask', name: 'Ask', description: 'Ask before running a tool in this session' },
  { value: 'auto', name: 'Auto', description: 'Every /tool call asks again; this session never remembers an approval' },
  { value: 'deny', name: 'Deny', description: 'No tools run in this session' },
];
const ARCHIVE_TITLE_MAX = 500;
const USAGE_COUNTERS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'reasoningOutputTokens',
  'webSearchRequests',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED');
}

export function sanitizeSubagentReadError(err) {
  if (isPlainObject(err) && err.code === 'ALMA_ABORTED') return err;
  const code = isPlainObject(err) && typeof err.code === 'string' && err.code ? err.code : 'ALMA_BAD_RESPONSE';
  return almaError('Alma subagent snapshot read failed', code);
}

export function liveSubagentTaskCount(live, threadId) {
  if (!Array.isArray(live)) throw almaError('Alma returned an invalid subagent snapshot list', 'ALMA_BAD_RESPONSE');
  if (typeof threadId !== 'string' || !threadId) throw almaError('Alma thread id is required for subagent snapshots', 'ALMA_INVALID_PARAMS');
  const taskIds = new Set();
  for (const entry of live) {
    const context = isPlainObject(entry) && isPlainObject(entry.context) ? entry.context : null;
    if (!context) throw almaError('Alma returned an invalid subagent snapshot', 'ALMA_BAD_RESPONSE');
    if (context.threadId !== threadId) throw almaError('Alma returned a subagent snapshot for another thread', 'ALMA_BAD_RESPONSE');
    if (typeof context.taskId !== 'string' || !context.taskId.trim()) throw almaError('Alma returned a subagent snapshot without a task id', 'ALMA_BAD_RESPONSE');
    taskIds.add(context.taskId);
  }
  return taskIds.size;
}

function assertAllowedKeys(value, allowed, label) {
  if (!isPlainObject(value)) throw almaError(label + ' must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw almaError('Unsupported ' + label + ' field: ' + key, 'ALMA_INVALID_PARAMS');
  }
}

export function resolvePermissionMode(value) {
  if (value === undefined || value === null) return PERMISSION_MODE_DEFAULT;
  if (typeof value !== 'string') throw almaError('permission mode must be a string', 'ALMA_INVALID_PARAMS');
  const normalized = value.trim().toLowerCase();
  if (!PERMISSION_MODES.has(normalized)) throw almaError('Unsupported permission mode: ' + value, 'ALMA_INVALID_PARAMS');
  return normalized;
}

function buildPermissionOption(state) {
  return {
    id: 'permission_mode',
    name: 'Permission mode',
    description: 'Alma tool permissions for this session',
    category: '_permission',
    type: 'select',
    currentValue: state.permissionMode,
    options: PERMISSION_MODE_OPTIONS.map((option) => ({ ...option })),
  };
}

export { goalSnapshot };

export function shouldForwardPromptUpdate(update, locked) {
  if (!isPlainObject(update) || update.sessionUpdate !== 'session_info_update') return true;
  if (!Object.prototype.hasOwnProperty.call(update, 'title')) return true;
  return shouldForwardTitleUpdate(update, locked);
}

function isDescendant(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedRoot === resolvedCandidate) return true;
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export async function resolveAdditionalDirectories(value, cwd) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw almaError('additionalDirectories must be an array', 'ALMA_INVALID_PARAMS');
  if (value.length > MAX_ADDITIONAL_DIRECTORIES) {
    throw almaError('additionalDirectories supports at most ' + MAX_ADDITIONAL_DIRECTORIES + ' entries', 'ALMA_INVALID_PARAMS');
  }
  let resolvedCwd;
  try {
    resolvedCwd = await fsp.realpath(path.resolve(cwd));
  } catch {
    throw almaError('additionalDirectories requires a readable session directory', 'ALMA_INVALID_PARAMS');
  }
  const directories = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || !path.isAbsolute(entry.trim())) {
      throw almaError('additionalDirectories entries must be absolute paths', 'ALMA_INVALID_PARAMS');
    }
    let resolved;
    try {
      resolved = await fsp.realpath(path.resolve(entry.trim()));
    } catch {
      throw almaError('additionalDirectories entry is not readable: ' + entry.trim(), 'ALMA_INVALID_PARAMS');
    }
    if (!isDescendant(resolvedCwd, resolved) && !workspacePathMatches(resolved, resolvedCwd)) {
      throw almaError('Alma threads share one workspace; directory is outside the session workspace: ' + resolved, 'ALMA_UNSUPPORTED');
    }
    let stat;
    try {
      stat = await fsp.stat(resolved);
    } catch {
      throw almaError('additionalDirectories entry is not readable: ' + resolved, 'ALMA_INVALID_PARAMS');
    }
    if (!stat.isDirectory()) throw almaError('additionalDirectories entry is not a directory: ' + resolved, 'ALMA_INVALID_PARAMS');
    if (!directories.includes(resolved)) directories.push(resolved);
  }
  return directories;
}

function rejectSystemPrompt(value) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') throw almaError('systemPrompt must be a string', 'ALMA_INVALID_PARAMS');
  if (!value.trim()) return;
  throw almaError('Alma threads have no per-session system prompt channel', 'ALMA_UNSUPPORTED');
}

export function resolvePromptClient(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw almaError('prompt client must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(value)) {
    if (!CLIENT_KEYS.has(key)) throw almaError('Unsupported prompt client field: ' + key, 'ALMA_INVALID_PARAMS');
  }
  if (typeof value.requestPermission !== 'function') throw almaError('prompt client requires requestPermission', 'ALMA_INVALID_PARAMS');
  if (value.elicit !== undefined && typeof value.elicit !== 'function') throw almaError('prompt client elicit must be a function', 'ALMA_INVALID_PARAMS');
  return value;
}

export function resolveTurnSupport(requested, session) {
  return {
    steer: requested.steer === true && Boolean(session) && typeof session.steer === 'function',
    cancelSubagent: requested.cancelSubagent === true && Boolean(session) && typeof session.cancelSubagent === 'function',
  };
}

export function resolveSignal(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || typeof value.aborted !== 'boolean') {
    throw almaError(label + ' signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
  }
  return value;
}

function resolveTurnCapabilities(value) {
  if (value === undefined || value === null) return { steer: false, cancelSubagent: false };
  assertAllowedKeys(value, TURN_CAPABILITY_KEYS, 'turnCapabilities');
  const out = { steer: false, cancelSubagent: false };
  for (const key of Object.keys(value)) {
    if (typeof value[key] !== 'boolean') throw almaError('turnCapabilities.' + key + ' must be a boolean', 'ALMA_INVALID_PARAMS');
    out[key] = value[key];
  }
  return out;
}

function probeTurnSupport(baseUrl, timeouts) {
  try {
    const probe = createAlmaSession({
      sessionId: 'capability-probe-' + randomUUID(),
      cwd: process.cwd(),
      baseUrl: baseUrl.toString(),
      timeouts,
    });
    Promise.resolve(probe.close()).catch(() => {});
    return probe;
  } catch {
    return null;
  }
}

function resolveOpenNativeTools(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'function') throw almaError('openNativeTools must be a function', 'ALMA_INVALID_PARAMS');
  return value;
}

export function planGoalControl(goal, action) {
  if (action === 'set') {
    return {
      allowed: false,
      code: 'ALMA_UNSUPPORTED',
      message: 'Alma starts a goal turn with its own thread tools and approvals; this adapter cannot constrain it, so goal set is unavailable',
    };
  }
  if (action === 'pause' || action === 'resume') {
    return {
      allowed: false,
      code: 'ALMA_UNSUPPORTED',
      message: 'Alma has no atomic conditional goal update, so pausing or resuming can recreate a goal and start a turn; this adapter only offers showing and clearing the goal',
    };
  }
  return { allowed: true };
}

function resolveStateDir(options) {
  if (options.stateDir === undefined || options.stateDir === null) return null;
  if (typeof options.stateDir !== 'string' || !options.stateDir.trim() || !path.isAbsolute(options.stateDir.trim())) {
    throw almaError('stateDir must be an absolute path', 'ALMA_INVALID_PARAMS');
  }
  return path.resolve(options.stateDir.trim());
}

function recordFileName(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex') + '.json';
}

function recordPath(stateDir, sessionId) {
  const root = path.resolve(stateDir);
  const full = path.resolve(root, recordFileName(sessionId));
  if (path.dirname(full) !== root) throw almaError('Invalid session record path', 'ALMA_STATE_ERROR');
  return full;
}

function validateRecord(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== RECORD_VERSION) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  if (typeof raw.endpoint !== 'string' || !raw.endpoint) return null;
  if (typeof raw.cwd !== 'string' || !path.isAbsolute(raw.cwd)) return null;
  if (typeof raw.workspaceId !== 'string' || !raw.workspaceId) return null;
  if (typeof raw.workspacePath !== 'string' || !path.isAbsolute(raw.workspacePath)) return null;
  if (typeof raw.threadId !== 'string' || !raw.threadId) return null;
  return {
    version: RECORD_VERSION,
    sessionId: raw.sessionId,
    endpoint: raw.endpoint,
    cwd: path.resolve(raw.cwd),
    workspaceId: raw.workspaceId,
    workspacePath: path.resolve(raw.workspacePath),
    threadId: raw.threadId,
  };
}

function makeRecord(input) {
  return {
    version: RECORD_VERSION,
    sessionId: input.sessionId,
    endpoint: input.endpoint,
    cwd: path.resolve(input.cwd),
    workspaceId: input.workspaceId,
    workspacePath: path.resolve(input.workspacePath),
    threadId: input.threadId,
  };
}

async function readRecord(stateDir, sessionId) {
  if (!stateDir) return null;
  const name = recordFileName(sessionId);
  const full = recordPath(stateDir, sessionId);
  let stat;
  try {
    stat = await fsp.lstat(full);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  let parsed;
  try {
    parsed = JSON.parse(await fsp.readFile(full, 'utf8'));
  } catch {
    return null;
  }
  const record = validateRecord(parsed);
  if (!record) return null;
  if (record.sessionId !== sessionId) return null;
  if (recordFileName(record.sessionId) !== name) return null;
  return record;
}

async function listRecordFiles(stateDir) {
  if (!stateDir) return [];
  let entries;
  try {
    entries = await fsp.readdir(stateDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw almaError('Could not read Alma session records', 'ALMA_STATE_ERROR', err);
  }
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
    const root = path.resolve(stateDir);
    const full = path.resolve(root, entry.name);
    if (path.dirname(full) !== root) continue;
    let stat;
    try {
      stat = await fsp.lstat(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    let parsed;
    try {
      parsed = JSON.parse(await fsp.readFile(full, 'utf8'));
    } catch {
      continue;
    }
    const record = validateRecord(parsed);
    if (!record) continue;
    if (recordFileName(record.sessionId) !== entry.name) continue;
    records.push(record);
  }
  return records;
}

function saveRecord(stateDir, record, chains) {
  if (!stateDir) return Promise.resolve();
  const validated = validateRecord(record);
  if (!validated) return Promise.reject(almaError('Invalid Alma session record', 'ALMA_INVALID_PARAMS'));
  const key = stateDir + '\n' + validated.sessionId;
  const previous = chains.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
    const finalPath = recordPath(stateDir, validated.sessionId);
    const tempPath = path.resolve(stateDir, '.tmp-' + randomUUID());
    if (path.dirname(tempPath) !== path.resolve(stateDir)) throw almaError('Invalid session record path', 'ALMA_STATE_ERROR');
    try {
      await fsp.writeFile(tempPath, JSON.stringify(validated), { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tempPath, finalPath);
    } catch (err) {
      await fsp.unlink(tempPath).catch(() => {});
      throw almaError('Could not persist Alma session record', 'ALMA_STATE_ERROR', err);
    }
  });
  chains.set(key, next.catch(() => {}));
  return next;
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify({ v: 1, updatedAt: value.updatedAt, sessionId: value.sessionId }), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw almaError('Invalid session list cursor', 'ALMA_INVALID_PARAMS');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw almaError('Invalid session list cursor', 'ALMA_INVALID_PARAMS');
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || typeof parsed.updatedAt !== 'string' || typeof parsed.sessionId !== 'string' || !parsed.sessionId) {
    throw almaError('Invalid session list cursor', 'ALMA_INVALID_PARAMS');
  }
  return { updatedAt: parsed.updatedAt, sessionId: parsed.sessionId };
}

function sumUsageRows(rows) {
  const result = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
  for (const row of Object.values(rows)) {
    for (const key of USAGE_COUNTERS) {
      if (row[key] !== undefined) result[key] = (result[key] ?? 0) + row[key];
    }
  }
  return result;
}

function buildUsageDiff(total, previous) {
  const diff = {};
  for (const key of USAGE_COUNTERS) {
    const value = (total[key] ?? 0) - (previous && previous[key] !== undefined ? previous[key] : 0);
    if (key === 'inputTokens' || key === 'outputTokens' || key === 'cacheReadInputTokens') diff[key] = value;
    else if (value !== 0) diff[key] = value;
  }
  return diff;
}

function cloneUsageRows(rows) {
  const out = {};
  for (const [key, row] of Object.entries(rows)) out[key] = { ...row };
  return out;
}

function createUsageLedger() {
  const scopeId = randomUUID();
  const operations = new Map();
  let totals = {};
  return {
    update({ sessionId, operationId, model, usage }) {
      const previous = operations.get(operationId) || {};
      const merged = cloneUsageRows(previous);
      const nextRow = merged[model] ? { ...merged[model] } : { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 };
      for (const key of USAGE_COUNTERS) {
        if (usage[key] !== undefined) nextRow[key] = Math.max(nextRow[key] ?? 0, usage[key]);
      }
      merged[model] = nextRow;
      if (JSON.stringify(previous) === JSON.stringify(merged)) return undefined;
      operations.set(operationId, merged);
      const grouped = {};
      for (const [opId, rows] of operations) {
        for (const [modelKey, row] of Object.entries(rows)) {
          if (!grouped[modelKey]) grouped[modelKey] = {};
          grouped[modelKey][opId] = row;
        }
      }
      const nextTotals = {};
      const deltaRows = {};
      for (const [modelKey, rows] of Object.entries(grouped)) {
        const total = sumUsageRows(rows);
        nextTotals[modelKey] = total;
        const diff = buildUsageDiff(total, totals[modelKey]);
        if (USAGE_COUNTERS.some((key) => (diff[key] ?? 0) !== 0)) deltaRows[modelKey] = diff;
      }
      totals = nextTotals;
      return {
        sessionId,
        usage: sumUsageRows(merged),
        modelUsage: cloneUsageRows(nextTotals),
        delta: { usage: sumUsageRows(deltaRows), modelUsage: cloneUsageRows(deltaRows) },
        _meta: { lody: { usageScopeId: scopeId } },
      };
    },
  };
}

function normalizeSelection(catalog, state) {
  if (!state.model) {
    state.reasoningEffort = null;
    return;
  }
  if (!catalog) return;
  const selected = catalog.byValue.get(state.model);
  const levels = selected && selected.reasoning ? selected.levels : [];
  if (!selected || !state.reasoningEffort || !levels.includes(state.reasoningEffort)) state.reasoningEffort = null;
}

export function buildConfigOptions(catalog, state, requireExplicitSelection) {
  const options = [];
  if (catalog && catalog.models.length > 0) {
    const modelOptions = [{ value: '', name: requireExplicitSelection ? 'No model selected' : 'Alma default' }];
    for (const model of catalog.models) {
      const option = { value: model.value, name: model.name };
      if (model.description) option.description = model.description;
      modelOptions.push(option);
    }
    const currentModel = typeof state.model === 'string' && modelOptions.some((option) => option.value === state.model) ? state.model : '';
    options.push({
      id: 'model',
      name: 'Model',
      description: 'Alma model used for subsequent messages',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: modelOptions,
    });
    const selected = currentModel ? catalog.byValue.get(currentModel) : null;
    const levels = selected && selected.reasoning ? selected.levels : [];
    if (levels.length > 0) {
      const levelOptions = [{ value: '', name: 'Alma default' }];
      for (const level of levels) levelOptions.push({ value: level, name: level });
      const currentEffort =
        typeof state.reasoningEffort === 'string' && levelOptions.some((option) => option.value === state.reasoningEffort)
          ? state.reasoningEffort
          : '';
      options.push({
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        description: 'Reasoning effort for the selected model',
        category: 'thought_level',
        type: 'select',
        currentValue: currentEffort,
        options: levelOptions,
      });
    }
  }
  options.push(buildPermissionOption(state));
  return options;
}

export function applyInitialConfig(catalog, state, initialConfig, requireExplicitSelection) {
  if (initialConfig === undefined || initialConfig === null) return;
  if (!isPlainObject(initialConfig)) throw almaError('initialConfig must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(initialConfig)) {
    if (key === 'plan_mode') {
      if (typeof initialConfig.plan_mode !== 'boolean') throw almaError('initial config value for plan_mode must be a boolean', 'ALMA_INVALID_PARAMS');
      continue;
    }
    if (key !== 'model' && key !== 'reasoning_effort' && key !== 'permission_mode') {
      throw almaError('Unsupported initial config option: ' + key, 'ALMA_INVALID_PARAMS');
    }
    if (typeof initialConfig[key] !== 'string') throw almaError('initial config value for ' + key + ' must be a string', 'ALMA_INVALID_PARAMS');
  }
  if (Object.prototype.hasOwnProperty.call(initialConfig, 'model')) {
    const value = initialConfig.model;
    if (value === '') {
      normalizeSelection(catalog, state);
    } else {
      if (!catalog || catalog.models.length === 0) throw almaError('Alma model options are unavailable', 'ALMA_INVALID_PARAMS');
      if (!catalog.byValue.has(value)) throw almaError('Unknown Alma model option: ' + value, 'ALMA_INVALID_PARAMS');
      state.model = value;
      state.verified = true;
      normalizeSelection(catalog, state);
    }
  }
  if (Object.prototype.hasOwnProperty.call(initialConfig, 'reasoning_effort')) {
    const value = initialConfig.reasoning_effort;
    const option = buildConfigOptions(catalog, state, requireExplicitSelection).find((item) => item.id === 'reasoning_effort');
    if (!option) {
      if (value !== '') throw almaError('reasoning_effort is not available for the selected model', 'ALMA_INVALID_PARAMS');
      state.reasoningEffort = null;
    } else {
      if (!option.options.some((item) => item.value === value)) throw almaError('Invalid reasoning_effort value: ' + value, 'ALMA_INVALID_PARAMS');
      state.reasoningEffort = value === '' ? null : value;
    }
  }
  if (Object.prototype.hasOwnProperty.call(initialConfig, 'permission_mode')) {
    state.permissionMode = resolvePermissionMode(initialConfig.permission_mode);
  }
  if (initialConfig.plan_mode === true) {
    throw almaError('Alma has no controllable read-only plan mode for this session', 'ALMA_UNSUPPORTED');
  }
}

export function createSelectionState() {
  return { model: null, reasoningEffort: null, verified: true, permissionMode: PERMISSION_MODE_DEFAULT, planMode: false };
}

function buildSessionState(catalog, threadRow) {
  const state = createSelectionState();
  if (threadRow && typeof threadRow.model === 'string' && threadRow.model) {
    state.model = threadRow.model;
    const selected = catalog ? catalog.byValue.get(threadRow.model) : null;
    state.verified = Boolean(selected);
    const levels = selected && selected.reasoning ? selected.levels : [];
    if (state.verified && typeof threadRow.reasoningEffort === 'string' && levels.includes(threadRow.reasoningEffort)) {
      state.reasoningEffort = threadRow.reasoningEffort;
    }
  }
  return state;
}

async function fetchModelCatalog(baseUrl, timeouts, signal) {
  let payload;
  try {
    payload = await requestJson(baseUrl, 'GET', '/api/models', undefined, { timeoutMs: timeouts.requestMs, signal });
  } catch (err) {
    if (err && err.code === 'ALMA_ABORTED') throw err;
    if (signal && signal.aborted) throw almaError('Alma request cancelled', 'ALMA_ABORTED', err);
    return null;
  }
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return null;
  const models = [];
  const byValue = new Map();
  for (const item of payload.data) {
    if (!isPlainObject(item)) continue;
    if (typeof item.providerId !== 'string' || !item.providerId.trim()) continue;
    if (typeof item.id !== 'string' || !item.id.trim()) continue;
    const value = item.providerId + ':' + item.id;
    if (byValue.has(value)) continue;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id;
    const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined;
    const capabilities = isPlainObject(item.capabilities) ? item.capabilities : {};
    const reasoning = capabilities.reasoning === true;
    const levels = [];
    if (reasoning && Array.isArray(capabilities.reasoningLevels)) {
      for (const level of capabilities.reasoningLevels) {
        if (typeof level !== 'string') continue;
        const normalizedLevel = level.trim();
        if (!normalizedLevel || !KNOWN_REASONING_EFFORTS.has(normalizedLevel) || levels.includes(normalizedLevel)) continue;
        levels.push(normalizedLevel);
      }
    }
    const model = { value, name, description, reasoning, levels };
    models.push(model);
    byValue.set(value, model);
  }
  if (models.length === 0) return null;
  return { models, byValue };
}

function isValidBase64(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function isValidBase64Loose(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  return /^[A-Za-z0-9+/=\s]+$/.test(value) && /[A-Za-z0-9+/]/.test(value);
}

function mapPromptBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) throw almaError('prompt blocks must be a non-empty array', 'ALMA_INVALID_PARAMS');
  const parts = [];
  let titleText = '';
  for (const block of blocks) {
    if (!isPlainObject(block) || typeof block.type !== 'string') throw almaError('Invalid content block', 'ALMA_INVALID_PARAMS');
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw almaError('Invalid text content block', 'ALMA_INVALID_PARAMS');
      parts.push({ type: 'text', text: block.text });
      if (!titleText && block.text.trim()) titleText = block.text;
      continue;
    }
    if (block.type === 'resource_link') {
      if (typeof block.name !== 'string' || typeof block.uri !== 'string') {
        throw almaError('Invalid resource_link content block', 'ALMA_INVALID_PARAMS');
      }
      const fields = ['name=' + JSON.stringify(block.name), 'uri=' + JSON.stringify(block.uri)];
      if (typeof block.mimeType === 'string' && block.mimeType) fields.push('mimeType=' + JSON.stringify(block.mimeType));
      if (typeof block.description === 'string' && block.description) fields.push('description=' + JSON.stringify(block.description));
      if (typeof block.title === 'string' && block.title) fields.push('title=' + JSON.stringify(block.title));
      if (typeof block.size === 'number') fields.push('size=' + block.size);
      parts.push({ type: 'text', text: '[resource_link ' + fields.join(' ') + ']' });
      if (!titleText) titleText = block.name;
      continue;
    }
    if (block.type === 'resource') {
      const resource = isPlainObject(block.resource) ? block.resource : null;
      if (!resource || typeof resource.uri !== 'string') throw almaError('Invalid resource content block', 'ALMA_INVALID_PARAMS');
      if (typeof resource.text === 'string') {
        const mime = typeof resource.mimeType === 'string' && resource.mimeType ? ' mimeType=' + JSON.stringify(resource.mimeType) : '';
        parts.push({ type: 'text', text: '[resource uri=' + JSON.stringify(resource.uri) + mime + ']\n' + resource.text });
        if (!titleText) titleText = resource.uri;
        continue;
      }
      if (
        typeof resource.blob === 'string' &&
        typeof resource.mimeType === 'string' &&
        /^image\/[a-z0-9.+-]+$/i.test(resource.mimeType) &&
        isValidBase64Loose(resource.blob)
      ) {
        parts.push({ type: 'file', mediaType: resource.mimeType, url: 'data:' + resource.mimeType + ';base64,' + resource.blob.replace(/\s+/g, '') });
        if (!titleText) titleText = resource.uri;
        continue;
      }
      throw almaError('Unsupported embedded resource content', 'ALMA_INVALID_PARAMS');
    }
    if (block.type === 'image') {
      if (typeof block.mimeType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(block.mimeType) || !isValidBase64(block.data)) {
        throw almaError('Invalid image content block', 'ALMA_INVALID_PARAMS');
      }
      parts.push({ type: 'file', mediaType: block.mimeType, url: 'data:' + block.mimeType + ';base64,' + block.data });
      continue;
    }
    if (block.type === 'audio') throw almaError('Unsupported content block type: audio', 'ALMA_INVALID_PARAMS');
    throw almaError('Unsupported content block type: ' + block.type, 'ALMA_INVALID_PARAMS');
  }
  return { parts, titleText: titleText.trim() };
}

function archiveMarker(sessionId) {
  return ' [alma-acp:' + createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 8) + ']';
}

async function verifyOwnership({ record, cwd, endpoint, baseUrl, timeouts, signal, needMessages, rejectBusy }) {
  checkAbort(signal);
  if (!record || record.endpoint !== endpoint) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  if (record.cwd !== path.resolve(cwd)) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  const workspace = await requestJson(baseUrl, 'POST', '/api/workspaces/resolve-path', { path: cwd }, { timeoutMs: timeouts.requestMs, signal });
  checkAbort(signal);
  if (!isPlainObject(workspace) || workspace.id !== record.workspaceId || typeof workspace.path !== 'string' || !path.isAbsolute(workspace.path)) {
    throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  }
  if (path.resolve(workspace.path) !== path.resolve(record.workspacePath) || !workspacePathMatches(workspace.path, cwd)) {
    throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  }
  const threads = await requestJson(
    baseUrl,
    'GET',
    '/api/threads?ids=' + encodeURIComponent(record.threadId),
    undefined,
    { timeoutMs: timeouts.requestMs, signal }
  );
  checkAbort(signal);
  if (!Array.isArray(threads)) throw almaError('Alma returned an invalid thread response', 'ALMA_BAD_RESPONSE');
  if (threads.length !== 1) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  const thread = threads[0];
  if (!isPlainObject(thread) || thread.id !== record.threadId || thread.workspaceId !== record.workspaceId) {
    throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
  }
  if (rejectBusy && thread.isGenerating === true) throw almaError('Alma thread is generating', 'ALMA_BUSY');
  let messages = null;
  if (needMessages) {
    messages = await requestJson(
      baseUrl,
      'GET',
      '/api/threads/' + encodeURIComponent(record.threadId) + '/messages',
      undefined,
      { timeoutMs: timeouts.requestMs, signal }
    );
    checkAbort(signal);
    if (!Array.isArray(messages)) throw almaError('Alma returned an invalid message history', 'ALMA_BAD_RESPONSE');
    for (const message of messages) {
      if (!isPlainObject(message) || message.threadId !== record.threadId) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    }
  }
  return { workspace, thread, messages };
}

export function agentTextUpdate(text) {
  if (typeof text !== 'string') throw almaError('Agent text update requires a string', 'ALMA_INVALID_PARAMS');
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
}

export async function settleIndependentSubagentRun(input) {
  const args = isPlainObject(input) ? input : {};
  const registry = args.registry;
  let settled = null;
  try {
    if (typeof args.onFailure === 'function') await args.onFailure();
  } catch {
  } finally {
    if (registry && typeof registry.settle === 'function' && typeof args.runId === 'string' && args.runId) {
      settled = registry.settle(args.runId, args.state, args.reasonCode === undefined ? null : args.reasonCode);
    }
    if (settled && typeof args.announce === 'function') {
      try {
        await args.announce(settled.event);
      } catch {}
    }
  }
  return settled ? settled.event : null;
}

function resolveIndependentSubagent(value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw almaError('independentSubagent must be a boolean', 'ALMA_INVALID_PARAMS');
  return value;
}

export function selectIndependentSubagentSelection(state) {
  const input = state && typeof state === 'object' ? state : {};
  return freezeTurnSelection(
    {
      model: input.model === undefined ? null : input.model,
      reasoningEffort: input.reasoningEffort === undefined ? null : input.reasoningEffort,
      verified: input.verified === true,
    },
    { requireExplicitSelection: true }
  );
}

export function buildIndependentSubagentPlan(input) {
  const args = isPlainObject(input) ? input : {};
  if (typeof args.task !== 'string' || !args.task) throw almaError('Subagent task must be non-empty text', 'ALMA_INVALID_PARAMS');
  if (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd)) throw almaError('Subagent cwd must be an absolute path', 'ALMA_INVALID_PARAMS');
  if (typeof args.baseUrl !== 'string' || !args.baseUrl) throw almaError('Subagent baseUrl must be a string', 'ALMA_INVALID_PARAMS');
  if (typeof args.expectedWorkspaceId !== 'string' || !args.expectedWorkspaceId) {
    throw almaError('Subagent expectedWorkspaceId must be a non-empty string', 'ALMA_INVALID_PARAMS');
  }
  if (typeof args.parentThreadId !== 'string' || !args.parentThreadId) {
    throw almaError('Subagent parentThreadId must be a non-empty string', 'ALMA_INVALID_PARAMS');
  }
  const selection = freezeTurnSelection(
    {
      model: args.selection && args.selection.model,
      reasoningEffort: args.selection && args.selection.reasoningEffort,
      verified: true,
    },
    { requireExplicitSelection: true }
  );
  const session = {
    sessionId: 'subagent-' + randomUUID(),
    cwd: args.cwd,
    baseUrl: args.baseUrl,
    getTurnOptions: () => ({
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
      verified: true,
      permissionMode: 'deny',
      planMode: false,
    }),
    requireExplicitSelection: true,
    expectedWorkspaceId: args.expectedWorkspaceId,
    isolatedParentThreadId: args.parentThreadId,
    openNativeTools: () => cliNativeToolHandoff(),
  };
  if (args.timeouts !== undefined) session.timeouts = args.timeouts;
  return { selection, session, prompt: { text: args.task } };
}

function buildLodyExtensions(hasStateDir, turnSupport, independentSubagent) {
  const names = ['goal'];
  if (hasStateDir) names.push('sessionHistory');
  if (turnSupport.steer) names.push('steering');
  if (turnSupport.cancelSubagent || independentSubagent) names.push('subagents');
  return names;
}

function buildCapabilities(hasStateDir, turnSupport, independentSubagent) {
  const subagents = turnSupport.cancelSubagent || independentSubagent;
  return {
    loadSession: hasStateDir,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    mcpCapabilities: { http: true, sse: false },
    sessionCapabilities: {
      close: {},
      options: {},
      title: {},
      ...(hasStateDir ? { resume: {}, list: {}, fork: {} } : {}),
    },
    _meta: {
      lody: {
        usage: { version: 1 },
        sessionTitle: { version: 1 },
        subagentEvents: { version: 1 },
        goal: { version: 1, actions: ['clear'], controlActions: ['clear'] },
        ...(turnSupport.steer ? { steering: { version: 1, transport: 'request', upstreamTurn: 'same', configPolicy: 'active' } } : {}),
        ...(subagents ? { subagents: { version: 1, lifecycle: true, cancel: true } } : {}),
        ...(hasStateDir ? { forkAtTurn: { version: 1 }, sessionHistory: { version: 1 }, sessionArchive: { version: 1, mode: 'title-marker' } } : {}),
      },
    },
  };
}

export function createAlmaBackend(options = {}) {
  if (!isPlainObject(options)) throw almaError('createAlmaBackend options must be an object', 'ALMA_INVALID_PARAMS');
  const baseUrl = resolveEndpoint(options);
  const timeouts = resolveTimeouts(options.timeouts);
  const stateDir = resolveStateDir(options);
  const endpointKey = baseUrl.origin;
  const turnCapabilities = resolveTurnCapabilities(options.turnCapabilities);
  const independentSubagent = resolveIndependentSubagent(options.independentSubagent);
  const factoryTurnSupport = turnCapabilities.steer || turnCapabilities.cancelSubagent
    ? resolveTurnSupport(turnCapabilities, probeTurnSupport(baseUrl, timeouts))
    : { steer: false, cancelSubagent: false };
  const openNativeTools = resolveOpenNativeTools(options.openNativeTools);
  let turnSelectionPolicy = { requireExplicitSelection: false };
  const openSessions = new Map();
  const recordChains = new Map();
  const usageLedgers = new Map();

  function getUsageLedger(sessionId) {
    let ledger = usageLedgers.get(sessionId);
    if (!ledger) {
      ledger = createUsageLedger();
      usageLedgers.set(sessionId, ledger);
    }
    return ledger;
  }

  function setTurnSelectionPolicy(rawPolicy) {
    assertAllowedKeys(rawPolicy, TURN_POLICY_KEYS, 'setTurnSelectionPolicy');
    if (typeof rawPolicy.requireExplicitSelection !== 'boolean') {
      throw almaError('setTurnSelectionPolicy requires a boolean requireExplicitSelection', 'ALMA_INVALID_PARAMS');
    }
    turnSelectionPolicy = { requireExplicitSelection: rawPolicy.requireExplicitSelection };
    return {};
  }

  async function openSession(rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    assertAllowedKeys(args, OPEN_SESSION_KEYS, 'openSession');
    const action = args.action;
    if (action !== 'new' && action !== 'load' && action !== 'resume' && action !== 'fork') {
      throw almaError('openSession action must be new, load, resume or fork', 'ALMA_INVALID_PARAMS');
    }
    if (typeof args.sessionId !== 'string' || !args.sessionId) throw almaError('openSession requires sessionId', 'ALMA_INVALID_PARAMS');
    if (typeof args.cwd !== 'string' || !args.cwd || !path.isAbsolute(args.cwd)) throw almaError('openSession requires an absolute cwd', 'ALMA_INVALID_PARAMS');
    const sessionId = args.sessionId;
    const cwd = path.resolve(args.cwd);
    const signal = args.signal;
    if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean')) {
      throw almaError('openSession signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
    }
    await resolveAdditionalDirectories(args.additionalDirectories, cwd);
    rejectSystemPrompt(args.systemPrompt);
    checkAbort(signal);
    if (action === 'fork') {
      if (typeof args.sourceSessionId !== 'string' || !args.sourceSessionId) throw almaError('fork requires sourceSessionId', 'ALMA_INVALID_PARAMS');
      if (args.turnId !== undefined && (typeof args.turnId !== 'string' || !args.turnId)) throw almaError('fork turnId must be a non-empty string', 'ALMA_INVALID_PARAMS');
    } else if (args.sourceSessionId !== undefined || args.turnId !== undefined) {
      throw almaError('sourceSessionId and turnId are only valid for fork', 'ALMA_INVALID_PARAMS');
    }
    if (openSessions.has(sessionId)) throw almaError('Session is already open', 'ALMA_INVALID_PARAMS');
    if (action !== 'new' && !stateDir) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    checkAbort(signal);

    let catalog = null;
    let threadRow = null;
    let threadInfo = null;
    let replay;
    let state;
    const titleState = { applied: null, explicit: false };
    let sessionTurnSupport = { steer: false, cancelSubagent: false };

    if (action === 'new') {
      if (stateDir) {
        const existing = await readRecord(stateDir, sessionId);
        if (existing) throw almaError('Session id already has a persisted record', 'ALMA_INVALID_PARAMS');
      }
      checkAbort(signal);
      catalog = await fetchModelCatalog(baseUrl, timeouts, signal);
      checkAbort(signal);
      state = createSelectionState();
      applyInitialConfig(catalog, state, args.initialConfig, turnSelectionPolicy.requireExplicitSelection === true);
    } else if (action === 'load' || action === 'resume') {
      const record = await readRecord(stateDir, sessionId);
      if (!record) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
      if (record.endpoint !== endpointKey || record.cwd !== cwd) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
      checkAbort(signal);
      const verified = await verifyOwnership({
        record,
        cwd,
        endpoint: endpointKey,
        baseUrl,
        timeouts,
        signal,
        needMessages: action === 'load',
        rejectBusy: true,
      });
      if (action === 'load') replay = buildReplay(verified.thread, verified.messages);
      threadRow = verified.thread;
      threadInfo = { threadId: record.threadId, workspaceId: record.workspaceId, workspacePath: record.workspacePath };
      checkAbort(signal);
      catalog = await fetchModelCatalog(baseUrl, timeouts, signal);
      checkAbort(signal);
      state = buildSessionState(catalog, threadRow);
      applyInitialConfig(catalog, state, args.initialConfig, turnSelectionPolicy.requireExplicitSelection === true);
    } else {
      const sourceRecord = await readRecord(stateDir, args.sourceSessionId);
      if (!sourceRecord) throw almaError('Source Alma session was not found', 'ALMA_NOT_FOUND');
      if (sourceRecord.endpoint !== endpointKey || sourceRecord.cwd !== cwd) throw almaError('Source Alma session was not found', 'ALMA_NOT_FOUND');
      if (args.sourceSessionId === sessionId) throw almaError('Fork requires a new session id', 'ALMA_INVALID_PARAMS');
      const existingNew = await readRecord(stateDir, sessionId);
      if (existingNew) throw almaError('Session id already has a persisted record', 'ALMA_INVALID_PARAMS');
      checkAbort(signal);
      const verifiedSource = await verifyOwnership({
        record: sourceRecord,
        cwd,
        endpoint: endpointKey,
        baseUrl,
        timeouts,
        signal,
        needMessages: true,
        rejectBusy: true,
      });
      const activeMessages = getActiveMessages(verifiedSource.thread, verifiedSource.messages);
      let forkTarget;
      if (args.turnId !== undefined) {
        const target = activeMessages.find(
          (message) =>
            isPlainObject(message.message) &&
            message.message.role === 'assistant' &&
            (message.id === args.turnId || message.message.id === args.turnId)
        );
        if (!target) throw almaError('Fork turn was not found in the source session history', 'ALMA_INVALID_PARAMS');
        forkTarget = target.id;
      } else {
        if (activeMessages.length === 0) throw almaError('Source session has no messages to fork', 'ALMA_INVALID_PARAMS');
        forkTarget = activeMessages[activeMessages.length - 1].id;
      }
      checkAbort(signal);
      catalog = await fetchModelCatalog(baseUrl, timeouts, signal);
      checkAbort(signal);
      const probeState = buildSessionState(catalog, verifiedSource.thread);
      applyInitialConfig(catalog, probeState, args.initialConfig, turnSelectionPolicy.requireExplicitSelection === true);
      const branchResult = await requestJson(
        baseUrl,
        'POST',
        '/api/threads/' + encodeURIComponent(sourceRecord.threadId) + '/branch',
        { targetMessageId: forkTarget },
        { timeoutMs: timeouts.requestMs, signal }
      );
      checkAbort(signal);
      if (!isPlainObject(branchResult) || typeof branchResult.id !== 'string' || !branchResult.id) {
        throw almaError('Alma did not return a branched thread id', 'ALMA_THREAD');
      }
      if (branchResult.workspaceId !== sourceRecord.workspaceId) {
        throw almaError('Alma created the branch in a different workspace', 'ALMA_WORKSPACE');
      }
      threadRow = branchResult;
      threadInfo = { threadId: branchResult.id, workspaceId: sourceRecord.workspaceId, workspacePath: sourceRecord.workspacePath };
      const newRecord = makeRecord({
        sessionId,
        endpoint: endpointKey,
        cwd,
        workspaceId: sourceRecord.workspaceId,
        workspacePath: sourceRecord.workspacePath,
        threadId: branchResult.id,
      });
      await saveRecord(stateDir, newRecord, recordChains);
      state = probeState;
    }
    checkAbort(signal);

    async function currentThread(threadSignal) {
      checkAbort(threadSignal);
      const info = internalSession.getThreadInfo();
      if (!info || typeof info.threadId !== 'string' || !info.threadId || typeof info.workspaceId !== 'string' || !info.workspaceId) {
        throw almaError('This Alma session has no thread yet; send a message first', 'ALMA_INVALID_PARAMS');
      }
      const threads = await requestJson(
        baseUrl,
        'GET',
        '/api/threads?ids=' + encodeURIComponent(info.threadId),
        undefined,
        { timeoutMs: timeouts.requestMs, signal: threadSignal }
      );
      checkAbort(threadSignal);
      if (!Array.isArray(threads) || threads.length !== 1) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
      const thread = threads[0];
      if (!isPlainObject(thread) || thread.id !== info.threadId || thread.workspaceId !== info.workspaceId) {
        throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
      }
      return thread;
    }

    async function readLiveSubagentCount(subagentSignal) {
      try {
        const thread = await currentThread(subagentSignal);
        const live = await requestJson(
          baseUrl,
          'GET',
          '/api/threads/' + encodeURIComponent(thread.id) + '/subagents/live',
          undefined,
          { timeoutMs: timeouts.requestMs, signal: subagentSignal }
        );
        checkAbort(subagentSignal);
        return liveSubagentTaskCount(live, thread.id);
      } catch (err) {
        throw sanitizeSubagentReadError(err);
      }
    }

    async function readGoalState(goalSignal) {
      const thread = await currentThread(goalSignal);
      const payload = await requestJson(
        baseUrl,
        'GET',
        '/api/threads/' + encodeURIComponent(thread.id) + '/goal',
        undefined,
        { timeoutMs: timeouts.requestMs, signal: goalSignal }
      );
      checkAbort(goalSignal);
      if (!isPlainObject(payload)) throw almaError('Alma returned an invalid goal response', 'ALMA_BAD_RESPONSE');
      return goalSnapshot(payload.goal);
    }

    async function applyGoal(action, goalSignal) {
      const denied = planGoalControl(null, action);
      if (!denied.allowed) throw almaError(denied.message, denied.code);
      if (action !== 'clear') throw almaError('Unsupported goal action: ' + action, 'ALMA_INVALID_PARAMS');
      const thread = await currentThread(goalSignal);
      const cleared = await requestJson(
        baseUrl,
        'DELETE',
        '/api/threads/' + encodeURIComponent(thread.id) + '/goal',
        undefined,
        { timeoutMs: timeouts.requestMs, signal: goalSignal }
      );
      checkAbort(goalSignal);
      if (!isPlainObject(cleared)) throw almaError('Alma returned an invalid goal response', 'ALMA_BAD_RESPONSE');
      return { goal: null, cleared: typeof cleared.cleared === 'string' && cleared.cleared ? cleared.cleared : null };
    }

    async function readRunStatus(statusSignal) {
      const thread = await currentThread(statusSignal);
      const status = await requestJson(
        baseUrl,
        'GET',
        '/api/threads/' + encodeURIComponent(thread.id) + '/run-status',
        undefined,
        { timeoutMs: timeouts.requestMs, signal: statusSignal }
      );
      checkAbort(statusSignal);
      if (!isPlainObject(status)) throw almaError('Alma returned an invalid run status', 'ALMA_BAD_RESPONSE');
      return status;
    }

    const taskRegistry = independentSubagent ? createSubagentTaskRegistry({ sessionId }) : null;
    let activeIndependentTask = null;

    async function runIndependentSubagentCommand(command, promptOptions, emit) {
      if (command.action === 'invalid') {
        await emit('子任务命令未执行：用 /subagent 任务内容，任务必须是单行纯文本且非空。');
        return { stopReason: 'end_turn' };
      }
      if (!independentSubagent || !taskRegistry) throw almaError('Subagent tasks are not enabled on this backend entry', 'ALMA_UNSUPPORTED');
      const commandSignal = promptOptions.signal;
      const info = internalSession.getThreadInfo();
      const hasThread = Boolean(info) && typeof info.threadId === 'string' && info.threadId.length > 0;
      if (!hasThread) {
        await emit('当前还没有 Alma 线程，先发送一条普通消息，再启动子任务。');
        return { stopReason: 'end_turn' };
      }
      const selection = selectIndependentSubagentSelection(state);
      const parentThread = await currentThread(commandSignal);
      if (typeof parentThread.workspaceId !== 'string' || !parentThread.workspaceId) {
        throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
      }
      if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
      const run = taskRegistry.start({ modelId: selection.model, reasoningEffort: selection.reasoningEffort });
      if (!run) {
        await emit('当前已经有一个子任务在运行，请等待它结束或先取消它。');
        return { stopReason: 'end_turn' };
      }
      let resolveTaskDone;
      const taskDone = new Promise((resolve) => {
        resolveTaskDone = resolve;
      });
      const activeTask = { runId: run.runId, child: null, done: taskDone };
      activeIndependentTask = activeTask;
      const announce = async (params) => {
        if (closed || typeof promptOptions.onNotification !== 'function') return;
        try {
          await promptOptions.onNotification('_lody/subagents/event', params);
        } catch {}
      };
      const onParentAbort = () => {
        taskRegistry.cancel(run.runId);
      };
      if (commandSignal) commandSignal.addEventListener('abort', onParentAbort, { once: true });
      let child = null;
      let visibleText = false;
      let failure = null;
      let stopReason = null;
      try {
        const running = taskRegistry.runningEvent(run.runId);
        if (running) await announce(running);
        if (run.cancelRequested) {
          stopReason = 'cancelled';
        } else if (closed) {
          throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        } else {
          const plan = buildIndependentSubagentPlan({
            task: command.task,
            cwd,
            baseUrl: baseUrl.toString(),
            timeouts,
            selection,
            expectedWorkspaceId: parentThread.workspaceId,
            parentThreadId: parentThread.id,
          });
          child = createAlmaSession(plan.session);
          activeTask.child = child;
          const result = await child.prompt({
            text: plan.prompt.text,
            signal: run.abort.signal,
            onUpdate: (update) => {
              if (closed || run.cancelRequested || run.state !== 'running') return;
              const text = independentTaskText(update);
              if (text === null) return;
              if (hasIndependentTaskText(text)) visibleText = true;
              return emit(text);
            },
          });
          stopReason = result && typeof result.stopReason === 'string' ? result.stopReason : 'invalid';
        }
      } catch (err) {
        if (!run.cancelRequested && !(commandSignal && commandSignal.aborted) && !closed) failure = err;
      } finally {
        if (commandSignal) commandSignal.removeEventListener('abort', onParentAbort);
      }
      let terminalState = 'failed';
      try {
        if (child) {
          try {
            await child.close();
          } catch {}
        }
        const cancelled = run.cancelRequested || stopReason === 'cancelled' || closed;
        if (cancelled) terminalState = 'cancelled';
        else if (failure || (stopReason !== 'end_turn' && stopReason !== 'max_tokens' && stopReason !== 'refusal')) terminalState = 'failed';
        else if (!visibleText) terminalState = 'failed';
        else terminalState = 'completed';
      } finally {
        try {
          await settleIndependentSubagentRun({
            registry: taskRegistry,
            runId: run.runId,
            state: terminalState,
            reasonCode: failure || terminalState === 'failed' ? 'error' : null,
            onFailure: terminalState === 'failed' && !closed
              ? () => emit(visibleText ? '子任务没有完成。' : '子任务没有返回可见回答。')
              : null,
            announce: (event) => announce(event),
          });
        } finally {
          if (activeIndependentTask === activeTask) activeIndependentTask = null;
          resolveTaskDone();
        }
      }
      return { stopReason: terminalState === 'cancelled' ? 'cancelled' : 'end_turn' };
    }

    async function runLocalCommand(command, promptOptions) {
      const commandSignal = promptOptions.signal;
      const emit = async (line) => {
        if (typeof promptOptions.onUpdate !== 'function') return;
        await promptOptions.onUpdate(agentTextUpdate(line));
      };
      if (command.name === 'subagent' && !independentSubagent) {
        throw almaError('Subagent tasks are not enabled on this backend entry', 'ALMA_UNSUPPORTED');
      }
      if (command.name === 'subagent') {
        return runIndependentSubagentCommand(command, promptOptions, emit);
      }
      if (command.name === 'title') {
        if (command.action === 'invalid') {
          await emit(formatTitleMessage(command.reason));
          return { stopReason: 'end_turn' };
        }
        const info = internalSession.getThreadInfo();
        const hasThread = Boolean(info) && typeof info.threadId === 'string' && info.threadId.length > 0;
        if (!hasThread) {
          await emit(command.action === 'show'
            ? '当前还没有 Alma 线程，先发送一条普通消息，再查看标题。'
            : '当前还没有 Alma 线程，先发送一条普通消息，再设置标题。');
          return { stopReason: 'end_turn' };
        }
        const thread = await currentThread(commandSignal);
        const currentTitle = typeof thread.title === 'string' ? thread.title.trim() : '';
        if (command.action === 'show') {
          await emit(currentTitle ? '当前线程标题: ' + currentTitle : '当前线程还没有标题。');
          return { stopReason: 'end_turn' };
        }
        const refusal = titleRenameRefusal({ workspaceMatches: thread.workspaceId === info.workspaceId, currentTitle });
        if (refusal) {
          await emit(formatTitleMessage(refusal));
          return { stopReason: 'end_turn' };
        }
        const renamed = await session.setTitle({ title: command.title, signal: commandSignal });
        const confirmed = await currentThread(commandSignal);
        const saved = typeof confirmed.title === 'string' ? confirmed.title.trim() : '';
        if (!isPlainObject(renamed) || renamed.title !== saved || saved !== command.title) {
          throw almaError('Alma did not apply the new thread title', 'ALMA_THREAD_STATE');
        }
        await emit('已保存标题到 Alma: ' + saved);
        if (typeof promptOptions.onUpdate === 'function') {
          await promptOptions.onUpdate({ sessionUpdate: 'session_info_update', title: saved, _meta: { lody: { titleSource: 'explicit' } } });
        }
        return { stopReason: 'end_turn' };
      }
      if (action === 'new' && internalSession.getThreadInfo().threadId === null) {
        if (command.name === 'status') {
          await emit('当前还没有 Alma 线程，先发送一条普通消息，再查看状态。');
          return { stopReason: 'end_turn' };
        }
        if (command.name === 'goal' && command.action === 'show') {
          await emit('当前尚无目标：还没有 Alma 线程，先发送一条普通消息。');
          return { stopReason: 'end_turn' };
        }
      }
      if (command.name === 'subagents') {
        if (command.action === 'invalid') {
          await emit('/subagents 只接受单独一条无参数指令：带参数、换行或附加内容时这次不执行，也不会发送给模型。');
          return { stopReason: 'end_turn' };
        }
        const subagentInfo = internalSession.getThreadInfo();
        const hasSubagentThread = Boolean(subagentInfo) && typeof subagentInfo.threadId === 'string' && subagentInfo.threadId.length > 0;
        if (!hasSubagentThread) {
          await emit('当前还没有 Alma 线程，先发送一条普通消息，再查看子任务快照。');
          return { stopReason: 'end_turn' };
        }
        await emit(formatSubagentCount(await readLiveSubagentCount(commandSignal)));
        return { stopReason: 'end_turn' };
      }
      if (command.name === 'status') {
        const context = buildStatusContext({ action, permissionMode: state.permissionMode, replay: session.replay });
        await emit(formatStatus(await readRunStatus(commandSignal), context));
        return { stopReason: 'end_turn' };
      }
      if (command.name === 'compact') {
        throw almaError('Alma picks its own summary model for compaction and this adapter cannot bind it, so /compact is unavailable', 'ALMA_UNSUPPORTED');
      }
      if (command.action === 'show') {
        await emit(formatGoal(await readGoalState(commandSignal)));
        return { stopReason: 'end_turn' };
      }
      if (command.action === 'clear') {
        const applied = await applyGoal('clear', commandSignal);
        await emit(applied.cleared ? '目标已清除: ' + applied.cleared : '当前线程本来就没有目标。');
        return { stopReason: 'end_turn' };
      }
      const denied = planGoalControl(null, command.action);
      throw almaError(denied.message, denied.code);
    }

    async function announceFirstTitle(args) {
      if (!args.title || titleState.explicit || titleState.applied !== null) return;
      if (typeof args.onUpdate !== 'function') return;
      let thread;
      try {
        thread = await currentThread(args.signal);
      } catch {
        return;
      }
      const current = typeof thread.title === 'string' ? thread.title.trim() : '';
      if (!current) return;
      titleState.applied = current;
      if (current !== args.title) return;
      try {
        await args.onUpdate({ sessionUpdate: 'session_info_update', title: current, _meta: { lody: { titleSource: 'generated' } } });
      } catch {}
    }

    titleState.applied = threadRow && typeof threadRow.title === 'string' && threadRow.title ? threadRow.title : null;

    const ledger = getUsageLedger(sessionId);
    let permissionRevision = 0;
    let closed = false;
    let internalSession;
    const session = {
      get permissionRevision() {
        return permissionRevision;
      },
      get configOptions() {
        return buildConfigOptions(catalog, state, turnSelectionPolicy.requireExplicitSelection === true);
      },
      get availableCommands() {
        return AVAILABLE_COMMANDS.filter((command) => independentSubagent || command.name !== 'subagent').map((command) => ({
          ...command,
          ...(command.input ? { input: { ...command.input } } : {}),
        }));
      },
      ...(action === 'load' ? { replay } : {}),
      async prompt(promptArgs) {
        const promptOptions = promptArgs === undefined ? {} : promptArgs;
        assertAllowedKeys(promptOptions, PROMPT_KEYS, 'prompt');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        if (promptOptions.signal !== undefined) checkAbort(promptOptions.signal);
        const client = resolvePromptClient(promptOptions.client);
        const command = planLocalCommand({ text: promptOptions.text, blocks: promptOptions.blocks });
        if (command) return runLocalCommand(command, promptOptions);
        let parts;
        let text;
        let titleText;
        if (promptOptions.blocks !== undefined) {
          const mapped = mapPromptBlocks(promptOptions.blocks);
          parts = mapped.parts;
          titleText = mapped.titleText;
          if (typeof promptOptions.text === 'string') text = promptOptions.text;
        } else {
          if (typeof promptOptions.text !== 'string') throw almaError('prompt text must be a string', 'ALMA_INVALID_PARAMS');
          text = promptOptions.text;
          titleText = promptOptions.text;
        }
        const distilledTitle = distillTitle(titleText);
        const onUpdate = promptOptions.onUpdate === undefined
          ? undefined
          : (update) => (shouldForwardPromptUpdate(update, titleState.explicit) ? promptOptions.onUpdate(update) : Promise.resolve());
        const result = await internalSession.prompt({
          ...(parts !== undefined ? { parts, titleText: distilledTitle } : { text, titleText: distilledTitle }),
          ...(client ? { client } : {}),
          signal: promptOptions.signal,
          onUpdate,
          onNotification: promptOptions.onNotification,
        });
        await announceFirstTitle({ title: distilledTitle, onUpdate, signal: promptOptions.signal });
        return result;
      },
      async cancel() {
        if (taskRegistry) {
          const active = taskRegistry.active();
          if (active) taskRegistry.cancel(active.runId);
        }
        return internalSession.cancel();
      },
      async close() {
        if (closed) return internalSession.close();
        closed = true;
        openSessions.delete(sessionId);
        if (taskRegistry) {
          const active = taskRegistry.active();
          if (active) taskRegistry.cancel(active.runId);
        }
        const task = activeIndependentTask;
        if (task) {
          if (task.child) {
            try {
              await task.child.close();
            } catch {}
          }
          await task.done.catch(() => {});
        }
        return internalSession.close();
      },
      async setConfigOption(configArgs) {
        const configOptions = configArgs === undefined ? {} : configArgs;
        assertAllowedKeys(configOptions, CONFIG_KEYS, 'setConfigOption');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        if (configOptions.signal !== undefined) checkAbort(configOptions.signal);
        if (typeof configOptions.configId !== 'string' || !configOptions.configId) {
          throw almaError('setConfigOption requires a configId', 'ALMA_INVALID_PARAMS');
        }
        if (configOptions.configId === 'plan_mode') {
          if (typeof configOptions.value !== 'boolean') {
            throw almaError('setConfigOption requires a boolean plan_mode value', 'ALMA_INVALID_PARAMS');
          }
          throw almaError('Alma has no controllable read-only plan mode for this session', 'ALMA_UNSUPPORTED');
        }
        if (typeof configOptions.value !== 'string') {
          throw almaError('setConfigOption requires a string value for ' + configOptions.configId, 'ALMA_INVALID_PARAMS');
        }
        const options = buildConfigOptions(catalog, state, turnSelectionPolicy.requireExplicitSelection === true);
        const option = options.find((item) => item.id === configOptions.configId);
        if (!option) throw almaError('Unknown config option: ' + configOptions.configId, 'ALMA_INVALID_PARAMS');
        if (!option.options.some((item) => item.value === configOptions.value)) {
          throw almaError('Invalid value for ' + configOptions.configId, 'ALMA_INVALID_PARAMS');
        }
        if (configOptions.configId === 'model') {
          state.model = configOptions.value === '' ? null : configOptions.value;
          state.verified = true;
          normalizeSelection(catalog, state);
        } else if (configOptions.configId === 'reasoning_effort') {
          state.reasoningEffort = configOptions.value === '' ? null : configOptions.value;
        } else if (configOptions.configId === 'permission_mode') {
          if (state.permissionMode !== configOptions.value) permissionRevision += 1;
          state.permissionMode = configOptions.value;
        }
        return { configOptions: buildConfigOptions(catalog, state, turnSelectionPolicy.requireExplicitSelection === true) };
      },
      async steer(steerArgs) {
        const args = steerArgs === undefined ? {} : steerArgs;
        assertAllowedKeys(args, STEER_KEYS, 'steer');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        if (!sessionTurnSupport.steer) throw almaError('Alma steering is not wired into this backend', 'ALMA_UNSUPPORTED');
        if (typeof args.steerId !== 'string' || !args.steerId || args.steerId.length > 512) {
          throw almaError('steer requires a non-empty steerId', 'ALMA_INVALID_PARAMS');
        }
        const signal = resolveSignal(args.signal, 'steer');
        const mapped = mapPromptBlocks(args.blocks);
        const result = await internalSession.steer({ steerId: args.steerId, parts: mapped.parts, signal });
        if (!isPlainObject(result) || (result.outcome !== 'injected' && result.outcome !== 'failed')) {
          throw almaError('Alma steering returned an invalid outcome', 'ALMA_BAD_RESPONSE');
        }
        return { outcome: result.outcome };
      },
      async cancelSubagent(cancelArgs) {
        const args = cancelArgs === undefined ? {} : cancelArgs;
        assertAllowedKeys(args, CANCEL_SUBAGENT_KEYS, 'cancelSubagent');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        if (!independentSubagent && !sessionTurnSupport.cancelSubagent) {
          throw almaError('Alma subagent cancellation is not wired into this backend', 'ALMA_UNSUPPORTED');
        }
        if (typeof args.taskId !== 'string' || !args.taskId || args.taskId.length > 512) {
          throw almaError('cancelSubagent requires a non-empty taskId', 'ALMA_INVALID_PARAMS');
        }
        if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 500)) {
          throw almaError('cancelSubagent reason must be a string of at most 500 characters', 'ALMA_INVALID_PARAMS');
        }
        const signal = resolveSignal(args.signal, 'cancelSubagent');
        if (independentSubagent) {
          checkAbort(signal);
          const cancelled = taskRegistry ? taskRegistry.cancel(args.taskId) : null;
          if (!cancelled) throw almaError('Subagent task is not running on this session', 'ALMA_NOT_FOUND');
          return {};
        }
        await internalSession.cancelSubagent({
          taskId: args.taskId,
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
          signal,
        });
        return {};
      },
      async goal(goalArgs) {
        const args = goalArgs === undefined ? {} : goalArgs;
        assertAllowedKeys(args, GOAL_KEYS, 'goal');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        const action = args.action;
        if (action !== 'set' && action !== 'pause' && action !== 'resume' && action !== 'clear') {
          throw almaError('goal action must be set, pause, resume or clear', 'ALMA_INVALID_PARAMS');
        }
        const signal = args.signal;
        if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean')) {
          throw almaError('goal signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
        }
        const denied = planGoalControl(null, action);
        if (!denied.allowed) throw almaError(denied.message, denied.code);
        if (args.objective !== undefined) throw almaError('objective is only valid for goal set', 'ALMA_INVALID_PARAMS');
        await applyGoal(action, signal);
        return { goal: null };
      },
      async setTitle(titleArgs) {
        const titleOptions = titleArgs === undefined ? {} : titleArgs;
        assertAllowedKeys(titleOptions, TITLE_KEYS, 'setTitle');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        const renamed = await internalSession.setTitle({ title: titleOptions.title, signal: titleOptions.signal });
        titleState.explicit = true;
        if (renamed && typeof renamed.title === 'string' && renamed.title) titleState.applied = renamed.title;
        return renamed;
      },
    };
    internalSession = createAlmaSession({
      sessionId,
      cwd,
      baseUrl: baseUrl.toString(),
      timeouts,
      signal,
      ...(threadInfo ? { threadId: threadInfo.threadId, workspaceId: threadInfo.workspaceId, workspacePath: threadInfo.workspacePath } : {}),
      getTurnOptions: () => ({
        model: state.model,
        reasoningEffort: state.reasoningEffort,
        verified: state.model ? state.verified : true,
        permissionMode: state.permissionMode,
        planMode: state.planMode,
      }),
      ...(stateDir && action === 'new'
        ? {
            ensureRecord: async (info) => {
              const record = makeRecord({
                sessionId,
                endpoint: endpointKey,
                cwd,
                workspaceId: info.workspaceId,
                workspacePath: info.workspacePath,
                threadId: info.threadId,
              });
              await saveRecord(stateDir, record, recordChains);
            },
          }
        : {}),
      ...(openNativeTools ? { openNativeTools } : {}),
      requireExplicitSelection: turnSelectionPolicy.requireExplicitSelection === true,
      initialTitle: threadRow && typeof threadRow.title === 'string' ? threadRow.title : undefined,
      usageLedger: ledger,
    });
    sessionTurnSupport = resolveTurnSupport(turnCapabilities, internalSession);
    if (independentSubagent) sessionTurnSupport = { steer: sessionTurnSupport.steer, cancelSubagent: true };
    openSessions.set(sessionId, session);
    return session;
  }

  async function listSessions(rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    assertAllowedKeys(args, LIST_KEYS, 'listSessions');
    if (!stateDir) throw almaError('Alma session persistence is not enabled', 'ALMA_UNSUPPORTED');
    const signal = args.signal;
    checkAbort(signal);
    if (args.cwd !== undefined && args.cwd !== null && (typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd))) {
      throw almaError('listSessions cwd must be an absolute path', 'ALMA_INVALID_PARAMS');
    }
    const filterCwd = typeof args.cwd === 'string' ? path.resolve(args.cwd) : null;
    const after = args.cursor === undefined || args.cursor === null ? null : decodeCursor(args.cursor);
    const records = (await listRecordFiles(stateDir)).filter(
      (record) => record.endpoint === endpointKey && (filterCwd === null || record.cwd === filterCwd)
    );
    const threadById = new Map();
    const ids = [...new Set(records.map((record) => record.threadId))];
    for (let index = 0; index < ids.length; index += 50) {
      checkAbort(signal);
      const batch = ids.slice(index, index + 50);
      const threads = await requestJson(
        baseUrl,
        'GET',
        '/api/threads?ids=' + encodeURIComponent(batch.join(',')),
        undefined,
        { timeoutMs: timeouts.requestMs, signal }
      );
      checkAbort(signal);
      if (!Array.isArray(threads)) throw almaError('Alma returned an invalid thread response', 'ALMA_BAD_RESPONSE');
      for (const thread of threads) {
        if (!isPlainObject(thread) || typeof thread.id !== 'string') continue;
        if (!batch.includes(thread.id)) continue;
        threadById.set(thread.id, thread);
      }
    }
    const sessions = [];
    for (const record of records) {
      const thread = threadById.get(record.threadId);
      if (!thread || thread.workspaceId !== record.workspaceId) continue;
      const item = { sessionId: record.sessionId, cwd: record.cwd };
      if (typeof thread.title === 'string') item.title = thread.title;
      else if (thread.title === null) item.title = null;
      if (typeof thread.updatedAt === 'string') item.updatedAt = thread.updatedAt;
      sessions.push(item);
    }
    sessions.sort((a, b) => {
      const au = typeof a.updatedAt === 'string' ? a.updatedAt : '';
      const bu = typeof b.updatedAt === 'string' ? b.updatedAt : '';
      if (au !== bu) return au < bu ? 1 : -1;
      return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
    });
    let start = 0;
    if (after) {
      const found = sessions.findIndex((item) => {
        const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : '';
        if (updatedAt < after.updatedAt) return true;
        if (updatedAt > after.updatedAt) return false;
        return item.sessionId > after.sessionId;
      });
      start = found === -1 ? sessions.length : found;
    }
    const page = sessions.slice(start, start + PAGE_SIZE);
    const result = { sessions: page };
    if (start + PAGE_SIZE < sessions.length && page.length > 0) {
      const last = page[page.length - 1];
      result.nextCursor = encodeCursor({ updatedAt: typeof last.updatedAt === 'string' ? last.updatedAt : '', sessionId: last.sessionId });
    }
    return result;
  }

  async function setTitle(rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    assertAllowedKeys(args, TITLE_BACKEND_KEYS, 'setTitle');
    if (typeof args.sessionId !== 'string' || !args.sessionId) throw almaError('setTitle requires sessionId', 'ALMA_INVALID_PARAMS');
    if (typeof args.title !== 'string') throw almaError('title must be a string', 'ALMA_INVALID_PARAMS');
    const normalized = args.title.trim();
    if (!normalized) throw almaError('title must not be empty', 'ALMA_INVALID_PARAMS');
    const signal = args.signal;
    if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean')) {
      throw almaError('setTitle signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
    }
    checkAbort(signal);
    if (!stateDir) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const record = await readRecord(stateDir, args.sessionId);
    if (!record) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (record.endpoint !== endpointKey) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (!workspacePathMatches(record.workspacePath, record.cwd)) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    checkAbort(signal);
    const threads = await requestJson(
      baseUrl,
      'GET',
      '/api/threads?ids=' + encodeURIComponent(record.threadId),
      undefined,
      { timeoutMs: timeouts.requestMs, signal }
    );
    checkAbort(signal);
    if (!Array.isArray(threads)) throw almaError('Alma returned an invalid thread response', 'ALMA_BAD_RESPONSE');
    if (threads.length !== 1) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const thread = threads[0];
    if (!isPlainObject(thread) || thread.id !== record.threadId || thread.workspaceId !== record.workspaceId) {
      throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    }
    const workspace = await requestJson(baseUrl, 'POST', '/api/workspaces/resolve-path', { path: record.cwd }, { timeoutMs: timeouts.requestMs, signal });
    checkAbort(signal);
    if (!isPlainObject(workspace) || workspace.id !== record.workspaceId || typeof workspace.path !== 'string' || !path.isAbsolute(workspace.path)) {
      throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    }
    if (path.resolve(workspace.path) !== path.resolve(record.workspacePath) || !workspacePathMatches(workspace.path, record.cwd)) {
      throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    }
    const updated = await requestJson(
      baseUrl,
      'PUT',
      '/api/threads/' + encodeURIComponent(record.threadId),
      { title: normalized },
      { timeoutMs: timeouts.requestMs, signal }
    );
    checkAbort(signal);
    if (!isPlainObject(updated) || typeof updated.title !== 'string' || !updated.title) {
      throw almaError('Alma returned an invalid title response', 'ALMA_BAD_RESPONSE');
    }
    if (updated.id !== undefined && updated.id !== record.threadId) throw almaError('Alma returned an unexpected thread', 'ALMA_BAD_RESPONSE');
    if (updated.workspaceId !== undefined && updated.workspaceId !== record.workspaceId) throw almaError('Alma returned an unexpected thread', 'ALMA_BAD_RESPONSE');
    return { title: updated.title };
  }

  async function readOwnedThread(record, signal) {
    const threads = await requestJson(
      baseUrl,
      'GET',
      '/api/threads?ids=' + encodeURIComponent(record.threadId),
      undefined,
      { timeoutMs: timeouts.requestMs, signal }
    );
    checkAbort(signal);
    if (!Array.isArray(threads)) throw almaError('Alma returned an invalid thread response', 'ALMA_BAD_RESPONSE');
    if (threads.length !== 1) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const thread = threads[0];
    if (!isPlainObject(thread) || thread.id !== record.threadId || thread.workspaceId !== record.workspaceId) {
      throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    }
    return thread;
  }

  async function setArchived(rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    assertAllowedKeys(args, ARCHIVE_KEYS, 'setArchived');
    if (!stateDir) throw almaError('Alma session persistence is not enabled', 'ALMA_UNSUPPORTED');
    if (typeof args.sessionId !== 'string' || !args.sessionId) throw almaError('setArchived requires sessionId', 'ALMA_INVALID_PARAMS');
    if (typeof args.archived !== 'boolean') throw almaError('setArchived requires a boolean archived flag', 'ALMA_INVALID_PARAMS');
    const signal = args.signal;
    checkAbort(signal);
    const record = await readRecord(stateDir, args.sessionId);
    if (!record) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (record.endpoint !== endpointKey) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (!workspacePathMatches(record.workspacePath, record.cwd)) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const marker = archiveMarker(args.sessionId);
    const thread = await readOwnedThread(record, signal);
    const title = typeof thread.title === 'string' ? thread.title : '';
    if (!title.trim()) throw almaError('Alma thread has no title to mark', 'ALMA_BAD_RESPONSE');
    const marked = title.endsWith(marker);
    if (args.archived === marked) return {};
    if (args.archived && title.length + marker.length > ARCHIVE_TITLE_MAX) {
      throw almaError('Alma thread title is too long to mark safely', 'ALMA_INVALID_PARAMS');
    }
    const next = args.archived ? title + marker : title.slice(0, -marker.length);
    checkAbort(signal);
    await requestJson(baseUrl, 'PUT', '/api/threads/' + encodeURIComponent(record.threadId), { title: next }, { timeoutMs: timeouts.requestMs, signal });
    checkAbort(signal);
    const confirmed = await readOwnedThread(record, signal);
    if (typeof confirmed.title !== 'string' || confirmed.title !== next) {
      throw almaError('Alma did not apply the title marker change', 'ALMA_THREAD_STATE');
    }
    return {};
  }

  async function readHistory(rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    assertAllowedKeys(args, HISTORY_KEYS, 'readHistory');
    if (!stateDir) throw almaError('Alma session persistence is not enabled', 'ALMA_UNSUPPORTED');
    if (typeof args.sessionId !== 'string' || !args.sessionId) throw almaError('readHistory requires sessionId', 'ALMA_INVALID_PARAMS');
    const signal = args.signal;
    if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean')) {
      throw almaError('readHistory signal must be an AbortSignal', 'ALMA_INVALID_PARAMS');
    }
    checkAbort(signal);
    if (openSessions.has(args.sessionId)) {
      throw almaError('Session is already open; its history is replayed by load', 'ALMA_INVALID_PARAMS');
    }
    const record = await readRecord(stateDir, args.sessionId);
    if (!record) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (record.endpoint !== endpointKey) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    if (!workspacePathMatches(record.workspacePath, record.cwd)) throw almaError('Alma session was not found', 'ALMA_NOT_FOUND');
    const verified = await verifyOwnership({
      record,
      cwd: record.cwd,
      endpoint: endpointKey,
      baseUrl,
      timeouts,
      signal,
      needMessages: true,
      rejectBusy: false,
    });
    const result = buildHistoryResult(verified.thread, verified.messages);
    return buildHistoryResponse({
      sessionId: record.sessionId,
      threadId: record.threadId,
      title: verified.thread.title,
      updates: result.updates,
      messageCount: result.messageCount,
    });
  }

  return {
    agentCapabilities: buildCapabilities(Boolean(stateDir), factoryTurnSupport, independentSubagent),
    lodySupport: {
      permissionMode: true,
      planMode: false,
      client: true,
      extensions: buildLodyExtensions(Boolean(stateDir), factoryTurnSupport, independentSubagent),
    },
    readHistory,
    openSession,
    listSessions,
    setTitle,
    setArchived,
    setTurnSelectionPolicy,
  };
}

export function cliNativeToolHandoff() {
  return Promise.resolve({ fields: { noTools: true, tools: [], enabledMCPServerIds: [] }, close: async () => {} });
}

export function cliBackendOptions(options = {}) {
  resolveOpenNativeTools(options.openNativeTools);
  return {
    host: options.host,
    port: options.port,
    stateDir: options.stateDir,
    openNativeTools: cliNativeToolHandoff,
    independentSubagent: true,
  };
}

export function createCliBackend(options = {}) {
  return createAlmaBackend(cliBackendOptions(options));
}
