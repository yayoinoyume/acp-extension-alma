import { almaError } from './shared.mjs';

const STEER_ROW_PREFIX = 'user-steer-';
const SETTLED_STATES = new Set(['applied', 'failed']);
const REPLAY_TOLERANCE_MS = 1000;

export function normalizeServerSteerId(threadId, rawId) {
  if (typeof rawId !== 'string' || rawId.length === 0) return null;
  const bare = rawId.startsWith(STEER_ROW_PREFIX) ? rawId : rawId.includes('--' + STEER_ROW_PREFIX) ? rawId.slice(rawId.indexOf('--' + STEER_ROW_PREFIX) + 2) : null;
  if (!bare) return null;
  if (rawId === bare) {
    return typeof threadId === 'string' && threadId ? threadId + '--' + bare : null;
  }
  if (typeof threadId !== 'string' || !threadId) return null;
  return rawId === threadId + '--' + bare ? rawId : null;
}

export function parseServerSteerTime(serverId) {
  if (typeof serverId !== 'string') return null;
  const index = serverId.lastIndexOf(STEER_ROW_PREFIX);
  if (index === -1) return null;
  const value = serverId.slice(index + STEER_ROW_PREFIX.length);
  if (!/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function steeringMetadata(frame) {
  const metadata = frame && typeof frame.metadata === 'object' && frame.metadata !== null ? frame.metadata : null;
  if (!metadata || metadata.steering !== true) return null;
  if (typeof metadata.steeringState !== 'string') return null;
  return metadata.steeringState;
}

export function createSteerRegistry(options = {}) {
  const entries = new Map();
  const matchedRows = new Map();
  let threadId = typeof options.threadId === 'string' && options.threadId ? options.threadId : null;

  function setThread(value) {
    if (typeof value === 'string' && value) threadId = value;
    return threadId;
  }

  function entryFor(steerId) {
    if (typeof steerId !== 'string' || !steerId) throw almaError('steerId must be a non-empty string', 'ALMA_INVALID_ARGUMENT');
    return entries.get(steerId) || null;
  }

  function register(steerId) {
    if (typeof steerId !== 'string' || !steerId) throw almaError('steerId must be a non-empty string', 'ALMA_INVALID_ARGUMENT');
    if (entries.has(steerId)) throw almaError('steerId is already registered: ' + steerId, 'ALMA_INVALID_ARGUMENT');
    entries.set(steerId, { steerId, state: 'pending', serverId: null, reason: null, sentAt: null });
    return { steerId, state: 'pending' };
  }

  function markSent(steerId, sentAt) {
    const entry = entryFor(steerId);
    if (!entry) throw almaError('steerId was not registered: ' + steerId, 'ALMA_INVALID_ARGUMENT');
    if (entry.state !== 'pending') return false;
    entry.state = 'sent';
    entry.sentAt = typeof sentAt === 'number' && Number.isFinite(sentAt) ? sentAt : Date.now();
    return true;
  }

  function settle(entry, state, reason) {
    entry.state = state;
    entry.reason = reason;
    return { steerId: entry.steerId, state };
  }

  function resolveThread(frame) {
    if (typeof threadId === 'string' && threadId) return threadId;
    if (frame && typeof frame.threadId === 'string' && frame.threadId) threadId = frame.threadId;
    return threadId;
  }

  function observeRow(frame) {
    const state = steeringMetadata(frame);
    if (state === null || state === 'delivered' || state === 'dropped') return null;
    const normalized = normalizeServerSteerId(resolveThread(frame), frame && frame.id);
    if (!normalized || matchedRows.has(normalized)) return null;
    const rowTime = parseServerSteerTime(normalized);
    for (const entry of entries.values()) {
      if (entry.state !== 'sent') continue;
      if (rowTime !== null && entry.sentAt !== null && rowTime < entry.sentAt - REPLAY_TOLERANCE_MS) continue;
      entry.state = 'queued';
      entry.serverId = normalized;
      matchedRows.set(normalized, entry.steerId);
      return { steerId: entry.steerId, serverId: normalized, state: 'queued' };
    }
    return null;
  }

  function observeState(frame) {
    const state = steeringMetadata(frame);
    if (state !== 'delivered' && state !== 'dropped') return null;
    const normalized = normalizeServerSteerId(resolveThread(frame), frame && frame.id);
    if (!normalized) return null;
    const steerId = matchedRows.get(normalized);
    if (!steerId) return null;
    const entry = entries.get(steerId);
    if (!entry || SETTLED_STATES.has(entry.state)) return null;
    if (state === 'delivered') return settle(entry, 'applied', null);
    return settle(entry, 'failed', 'dropped');
  }

  function fail(steerId, reason) {
    const entry = entryFor(steerId);
    if (!entry || SETTLED_STATES.has(entry.state)) return null;
    return settle(entry, 'failed', typeof reason === 'string' && reason ? reason : 'failed');
  }

  function failAll(reason) {
    const failed = [];
    for (const entry of entries.values()) {
      if (SETTLED_STATES.has(entry.state)) continue;
      settle(entry, 'failed', typeof reason === 'string' && reason ? reason : 'failed');
      failed.push(entry.steerId);
    }
    return failed;
  }

  function get(steerId) {
    const entry = entries.get(steerId);
    return entry ? { ...entry } : null;
  }

  function summary() {
    const counts = { pending: 0, sent: 0, queued: 0, applied: 0, failed: 0 };
    for (const entry of entries.values()) counts[entry.state] += 1;
    return counts;
  }

  return { setThread, register, markSent, observeRow, observeState, fail, failAll, get, summary };
}
