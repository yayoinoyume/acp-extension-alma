import { createHash, randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import {
  almaError,
  resolveEndpoint,
  resolveTimeouts,
  requestJson,
  workspacePathMatches,
  mapToolStatus,
  isToolPart,
  toolNameOf,
} from './shared.mjs';
import { createAlmaSession } from './session.mjs';

const RECORD_VERSION = 1;
const PAGE_SIZE = 50;
const KNOWN_REASONING_EFFORTS = new Set(['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const OPEN_SESSION_KEYS = new Set(['action', 'sessionId', 'cwd', 'signal', 'sourceSessionId', 'turnId', 'initialConfig']);
const TURN_POLICY_KEYS = new Set(['requireExplicitSelection']);
const PROMPT_KEYS = new Set(['text', 'blocks', 'signal', 'onUpdate', 'onNotification']);
const CONFIG_KEYS = new Set(['configId', 'value', 'signal']);
const TITLE_KEYS = new Set(['title', 'signal']);
const TITLE_BACKEND_KEYS = new Set(['sessionId', 'title', 'signal']);
const LIST_KEYS = new Set(['cwd', 'cursor', 'signal']);
const ARCHIVE_KEYS = new Set(['sessionId', 'archived', 'signal']);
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

function assertAllowedKeys(value, allowed, label) {
  if (!isPlainObject(value)) throw almaError(label + ' must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw almaError('Unsupported ' + label + ' field: ' + key, 'ALMA_INVALID_PARAMS');
  }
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

function buildConfigOptions(catalog, state, requireExplicitSelection) {
  if (!catalog || catalog.models.length === 0) return [];
  const modelOptions = [{ value: '', name: requireExplicitSelection ? 'No model selected' : 'Alma default' }];
  for (const model of catalog.models) {
    const option = { value: model.value, name: model.name };
    if (model.description) option.description = model.description;
    modelOptions.push(option);
  }
  const currentModel = typeof state.model === 'string' && modelOptions.some((option) => option.value === state.model) ? state.model : '';
  const options = [
    {
      id: 'model',
      name: 'Model',
      description: 'Alma model used for subsequent messages',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: modelOptions,
    },
  ];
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
  return options;
}

function applyInitialConfig(catalog, state, initialConfig, requireExplicitSelection) {
  if (initialConfig === undefined || initialConfig === null) return;
  if (!isPlainObject(initialConfig)) throw almaError('initialConfig must be an object', 'ALMA_INVALID_PARAMS');
  for (const key of Object.keys(initialConfig)) {
    if (key !== 'model' && key !== 'reasoning_effort') throw almaError('Unsupported initial config option: ' + key, 'ALMA_INVALID_PARAMS');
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
      if (value === '') {
        state.reasoningEffort = null;
        return;
      }
      throw almaError('reasoning_effort is not available for the selected model', 'ALMA_INVALID_PARAMS');
    }
    if (!option.options.some((item) => item.value === value)) throw almaError('Invalid reasoning_effort value: ' + value, 'ALMA_INVALID_PARAMS');
    state.reasoningEffort = value === '' ? null : value;
  }
}

function createSelectionState() {
  return { model: null, reasoningEffort: null, verified: true };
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

function getActiveMessages(thread, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const hasActivePath = Boolean(thread.metadata) && Array.isArray(thread.metadata.activePath);
  if (hasActivePath) {
    const pathIds = thread.metadata.activePath.filter((id) => typeof id === 'string' && id);
    if (pathIds.length === 0) return [];
    const byId = new Map();
    for (const message of list) {
      if (!isPlainObject(message) || message.threadId !== thread.id) continue;
      if (typeof message.id !== 'string' || !message.id) continue;
      byId.set(message.id, message);
    }
    const ordered = [];
    for (const id of pathIds) {
      const message = byId.get(id);
      if (!message) throw almaError('Alma thread history is incomplete', 'ALMA_BAD_RESPONSE');
      if (message.parentToolCallId) continue;
      ordered.push(message);
    }
    return ordered;
  }
  return list
    .filter((message) => isPlainObject(message) && message.threadId === thread.id && !message.parentToolCallId)
    .slice()
    .sort((a, b) => {
      const at = typeof a.timestamp === 'string' ? a.timestamp : '';
      const bt = typeof b.timestamp === 'string' ? b.timestamp : '';
      if (at !== bt) return at < bt ? -1 : 1;
      const ai = typeof a.id === 'string' ? a.id : '';
      const bi = typeof b.id === 'string' ? b.id : '';
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    });
}

function buildReplay(thread, messages) {
  const ordered = getActiveMessages(thread, messages);
  const updates = [];
  for (const message of ordered) {
    const id = message.id;
    if (typeof id !== 'string' || !id) continue;
    const body = isPlainObject(message.message) ? message.message : null;
    if (!body || typeof body.role !== 'string' || !Array.isArray(body.parts)) {
      throw almaError('Alma returned an invalid message history', 'ALMA_BAD_RESPONSE');
    }
    if (body.role === 'user') {
      for (const part of body.parts) {
        if (!isPlainObject(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (part.type === 'file' && typeof part.url === 'string' && typeof part.mediaType === 'string') {
          const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(part.url);
          if (match && match[2]) {
            updates.push({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'image', mimeType: match[1], data: match[2] } });
          }
        }
      }
    } else if (body.role === 'assistant') {
      for (let index = 0; index < body.parts.length; index++) {
        const part = body.parts[index];
        if (!isPlainObject(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.length > 0) {
          updates.push({ sessionUpdate: 'agent_thought_chunk', messageId: id, content: { type: 'text', text: part.text } });
        } else if (isToolPart(part)) {
          const toolCallId = typeof part.toolCallId === 'string' && part.toolCallId ? part.toolCallId : id + ':' + index;
          const name = toolNameOf(part);
          const update = { sessionUpdate: 'tool_call', toolCallId, title: name, name, status: mapToolStatus(part.state) };
          if (part.input !== undefined) update.rawInput = part.input;
          updates.push(update);
        }
      }
    }
  }
  return updates;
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

function buildCapabilities(hasStateDir) {
  return {
    loadSession: hasStateDir,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    mcpCapabilities: { http: false, sse: false },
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
        ...(hasStateDir ? { forkAtTurn: { version: 1 }, sessionArchive: { version: 1, mode: 'title-marker' } } : {}),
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

    const ledger = getUsageLedger(sessionId);
    let closed = false;
    let internalSession;
    const session = {
      get configOptions() {
        return buildConfigOptions(catalog, state, turnSelectionPolicy.requireExplicitSelection === true);
      },
      ...(action === 'load' ? { replay } : {}),
      async prompt(promptArgs) {
        const promptOptions = promptArgs === undefined ? {} : promptArgs;
        assertAllowedKeys(promptOptions, PROMPT_KEYS, 'prompt');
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
        return internalSession.prompt({
          ...(parts !== undefined ? { parts, titleText } : { text, titleText }),
          signal: promptOptions.signal,
          onUpdate: promptOptions.onUpdate,
          onNotification: promptOptions.onNotification,
        });
      },
      async cancel() {
        return internalSession.cancel();
      },
      async close() {
        if (closed) return internalSession.close();
        closed = true;
        openSessions.delete(sessionId);
        return internalSession.close();
      },
      async setConfigOption(configArgs) {
        const configOptions = configArgs === undefined ? {} : configArgs;
        assertAllowedKeys(configOptions, CONFIG_KEYS, 'setConfigOption');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        if (configOptions.signal !== undefined) checkAbort(configOptions.signal);
        if (typeof configOptions.configId !== 'string' || typeof configOptions.value !== 'string') {
          throw almaError('setConfigOption requires string configId and value', 'ALMA_INVALID_PARAMS');
        }
        if (!catalog || catalog.models.length === 0) throw almaError('Alma model options are unavailable', 'ALMA_INVALID_PARAMS');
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
        }
        return { configOptions: buildConfigOptions(catalog, state, turnSelectionPolicy.requireExplicitSelection === true) };
      },
      async setTitle(titleArgs) {
        const titleOptions = titleArgs === undefined ? {} : titleArgs;
        assertAllowedKeys(titleOptions, TITLE_KEYS, 'setTitle');
        if (closed) throw almaError('Alma session is closed', 'ALMA_SESSION_CLOSED');
        return internalSession.setTitle({ title: titleOptions.title, signal: titleOptions.signal });
      },
    };
    internalSession = createAlmaSession({
      sessionId,
      cwd,
      baseUrl: baseUrl.toString(),
      timeouts,
      signal,
      ...(threadInfo ? { threadId: threadInfo.threadId, workspaceId: threadInfo.workspaceId, workspacePath: threadInfo.workspacePath } : {}),
      getTurnOptions: () => ({ model: state.model, reasoningEffort: state.reasoningEffort, verified: state.model ? state.verified : true }),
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
      requireExplicitSelection: turnSelectionPolicy.requireExplicitSelection === true,
      initialTitle: threadRow && typeof threadRow.title === 'string' ? threadRow.title : undefined,
      usageLedger: ledger,
    });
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

  return {
    agentCapabilities: buildCapabilities(Boolean(stateDir)),
    openSession,
    listSessions,
    setTitle,
    setArchived,
    setTurnSelectionPolicy,
  };
}
