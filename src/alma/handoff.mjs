import { almaError, sanitizeSnippet } from './shared.mjs';

export const HANDOFF_SOCKET_PATHS = Object.freeze({
  approvals: '/ws/handoff/tool-approvals',
  questions: '/ws/handoff/user-questions',
});

export const HANDOFF_POST_PATHS = Object.freeze({
  approvals: '/api/handoff/tool-approvals',
  questions: '/api/handoff/user-questions',
});

export const HANDOFF_TTL_MS = Object.freeze({ approvals: 120000, questions: 600000 });

const SETTLED_LIMIT = 256;
const DENY_TEXT = 'The Lody user denied this request';
const INVALID_TEXT = 'Invalid ACP permission response';
const QUESTION_MESSAGE = 'Alma 需要你的回答';
const CUSTOM_LABEL = '其他';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLoopbackHost(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

function assertKind(kind) {
  if (kind !== 'approvals' && kind !== 'questions') throw almaError('Alma handoff kind must be approvals or questions', 'ALMA_INVALID_PARAMS');
}

export function handoffSocketUrl(baseUrl, kind) {
  assertKind(kind);
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch {
    throw almaError('Alma handoff base URL is invalid', 'ALMA_INVALID_ENDPOINT');
  }
  if (url.protocol !== 'http:') throw almaError('Alma handoff base URL must use http', 'ALMA_INVALID_ENDPOINT');
  if (!isLoopbackHost(url.hostname.toLowerCase())) throw almaError('Alma handoff base URL must point at a loopback address', 'ALMA_INVALID_ENDPOINT');
  url.protocol = 'ws:';
  url.pathname = HANDOFF_SOCKET_PATHS[kind];
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function parseHandoffFrame(raw) {
  if (typeof raw !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.type === 'show') {
    const request = parsed.request;
    if (!isPlainObject(request)) return null;
    if (typeof request.requestId !== 'string' || !request.requestId) return null;
    if (typeof request.threadId !== 'string' || !request.threadId) return null;
    return { type: 'show', request };
  }
  if (parsed.type === 'resolved') {
    const decision = parsed.decision;
    if (!isPlainObject(decision)) return null;
    if (typeof decision.requestId !== 'string' || !decision.requestId) return null;
    return { type: 'resolved', decision };
  }
  return null;
}

export function frameTargetsChannel(frame, threadId) {
  if (typeof threadId !== 'string' || !threadId) return false;
  if (!isPlainObject(frame)) return false;
  if (frame.type === 'show') {
    if (!isPlainObject(frame.request)) return false;
    if (typeof frame.request.requestId !== 'string' || !frame.request.requestId) return false;
    return frame.request.threadId === threadId;
  }
  if (frame.type === 'resolved') {
    if (!isPlainObject(frame.decision)) return false;
    if (typeof frame.decision.requestId !== 'string' || !frame.decision.requestId) return false;
    if (frame.decision.threadId === undefined) return true;
    return frame.decision.threadId === threadId;
  }
  return false;
}

export function createHandoffState(input) {
  if (!isPlainObject(input)) throw almaError('Handoff state input must be an object', 'ALMA_INVALID_PARAMS');
  const kind = input.kind;
  assertKind(kind);
  if (typeof input.threadId !== 'string' || !input.threadId) throw almaError('Handoff state requires a threadId', 'ALMA_INVALID_PARAMS');
  const clock = input.now === undefined ? Date.now : input.now;
  if (typeof clock !== 'function') throw almaError('Handoff state now must be a function', 'ALMA_INVALID_PARAMS');
  const ttl = input.ttlMs === undefined ? HANDOFF_TTL_MS[kind] : input.ttlMs;
  if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) throw almaError('Handoff state ttlMs must be a positive number', 'ALMA_INVALID_PARAMS');
  const pending = new Map();
  const settled = new Map();
  let closed = false;

  function remember(requestId) {
    settled.delete(requestId);
    settled.set(requestId, clock());
  }

  function claim(request) {
    if (closed) return false;
    if (!isPlainObject(request)) return false;
    const requestId = request.requestId;
    const requestThread = request.threadId;
    if (typeof requestId !== 'string' || !requestId) return false;
    if (typeof requestThread !== 'string' || !requestThread) return false;
    if (requestThread !== input.threadId) return false;
    if (pending.has(requestId) || settled.has(requestId)) return false;
    if (settled.size >= SETTLED_LIMIT) return false;
    pending.set(requestId, { deadline: clock() + ttl, responding: false, attempted: false });
    return true;
  }

  function isOwned(requestId) {
    if (closed || typeof requestId !== 'string' || !requestId) return false;
    const entry = pending.get(requestId);
    if (!entry) return false;
    return clock() < entry.deadline;
  }

  function deadlineOf(requestId) {
    const entry = pending.get(requestId);
    return entry ? entry.deadline : null;
  }

  function claimReply(requestId) {
    if (closed) return { ok: false, reason: 'closed' };
    const entry = typeof requestId === 'string' ? pending.get(requestId) : undefined;
    if (!entry) return { ok: false, reason: 'not-owned' };
    if (entry.responding || entry.attempted) return { ok: false, reason: 'duplicate' };
    if (clock() >= entry.deadline) return { ok: false, reason: 'expired' };
    entry.responding = true;
    entry.attempted = true;
    return { ok: true };
  }

  function failReply(requestId) {
    const entry = typeof requestId === 'string' ? pending.get(requestId) : undefined;
    if (!entry || !entry.responding) return false;
    entry.responding = false;
    return true;
  }

  function resolve(requestId) {
    if (typeof requestId !== 'string' || !requestId) return false;
    if (!pending.has(requestId)) return false;
    pending.delete(requestId);
    remember(requestId);
    return true;
  }

  function expire(at) {
    const limit = typeof at === 'number' ? at : clock();
    const expired = [];
    for (const [requestId, entry] of Array.from(pending.entries())) {
      if (entry.deadline > limit || entry.responding) continue;
      pending.delete(requestId);
      remember(requestId);
      expired.push(requestId);
    }
    return expired;
  }

  function close() {
    closed = true;
    pending.clear();
    settled.clear();
  }

  return {
    kind,
    claim,
    claimReply,
    failReply,
    resolve,
    expire,
    isOwned,
    deadlineOf,
    close,
    pendingIds: () => Array.from(pending.keys()),
    get pendingCount() {
      return pending.size;
    },
    get closed() {
      return closed;
    },
  };
}

export function parsePermissionOutcome(raw) {
  if (!isPlainObject(raw) || !isPlainObject(raw.outcome)) return { kind: 'invalid', reason: 'permission response not recognised' };
  const outcome = raw.outcome;
  if (outcome.outcome === 'cancelled') return { kind: 'cancel', reason: null };
  if (outcome.outcome !== 'selected') return { kind: 'invalid', reason: 'permission response not recognised' };
  if (outcome.optionId === 'allow_once') return { kind: 'allow', reason: null };
  if (outcome.optionId === 'reject_once') return { kind: 'deny', reason: null };
  return { kind: 'invalid', reason: 'permission option not accepted' };
}

export function buildApprovalResponse(requestId, outcome) {
  if (typeof requestId !== 'string' || !requestId) throw almaError('Approval response requires a requestId', 'ALMA_INVALID_PARAMS');
  const kind = isPlainObject(outcome) ? outcome.kind : undefined;
  if (kind === 'allow') return { requestId, response: { action: 'allow_once' } };
  if (kind === 'deny') return { requestId, response: { action: 'deny_with_reason', reason: DENY_TEXT } };
  if (kind === 'cancel') return { requestId, response: { action: 'deny' } };
  const reason = isPlainObject(outcome) && typeof outcome.reason === 'string' ? sanitizeSnippet(outcome.reason, 200) : '';
  return { requestId, response: { action: 'deny_with_reason', reason: reason || INVALID_TEXT } };
}

export function buildPermissionRequest(request) {
  if (!isPlainObject(request)) throw almaError('Alma approval request must be an object', 'ALMA_INVALID_PARAMS');
  if (typeof request.requestId !== 'string' || !request.requestId) throw almaError('Alma approval request needs a requestId', 'ALMA_INVALID_PARAMS');
  const rawSource = typeof request.source === 'string' ? request.source : '';
  const kind = rawSource === 'bash' || rawSource === 'ptc' ? 'execute' : 'other';
  const title = typeof request.title === 'string' ? sanitizeSnippet(request.title, 200) || 'Alma tool request' : 'Alma tool request';
  const message = typeof request.message === 'string' ? request.message.slice(0, 2000) : '';
  const confirmLabel = typeof request.confirmLabel === 'string' ? sanitizeSnippet(request.confirmLabel, 60) || 'Allow once' : 'Allow once';
  const cancelLabel = typeof request.cancelLabel === 'string' ? sanitizeSnippet(request.cancelLabel, 60) || 'Deny' : 'Deny';
  return {
    toolCall: {
      toolCallId: request.requestId,
      title,
      kind,
      status: 'pending',
      content: message ? [{ type: 'content', content: { type: 'text', text: message } }] : [],
    },
    options: [
      { optionId: 'allow_once', name: confirmLabel, kind: 'allow_once' },
      { optionId: 'reject_once', name: cancelLabel, kind: 'reject_once' },
    ],
  };
}

function normalizeQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) throw almaError('Alma question request needs questions', 'ALMA_INVALID_PARAMS');
  return rawQuestions.map((entry) => {
    if (!isPlainObject(entry)) throw almaError('Alma question entry must be an object', 'ALMA_INVALID_PARAMS');
    if (typeof entry.question !== 'string' || !entry.question.trim()) throw almaError('Alma question entry needs question text', 'ALMA_INVALID_PARAMS');
    const options = Array.isArray(entry.options) ? entry.options : [];
    const labels = options.map((option) => {
      if (!isPlainObject(option) || typeof option.label !== 'string' || !option.label.trim()) {
        throw almaError('Alma question option needs a label', 'ALMA_INVALID_PARAMS');
      }
      return option.label;
    });
    if (new Set(labels).size !== labels.length) throw almaError('Alma question options must be unique', 'ALMA_INVALID_PARAMS');
    return {
      question: entry.question,
      header: typeof entry.header === 'string' && entry.header.trim() ? entry.header.trim() : '',
      options: options.map((option, index) => ({
        label: labels[index],
        description: typeof option.description === 'string' && option.description ? option.description : null,
      })),
      multiSelect: entry.multiSelect === true,
    };
  });
}

function questionMeta(questions) {
  return questions.map((question) => ({
    question: question.question,
    header: question.header,
    options: question.options.map((option) => ({
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    })),
    multiSelect: question.multiSelect,
    allowCustomAnswer: true,
  }));
}

export function buildElicitParams(request) {
  if (!isPlainObject(request)) throw almaError('Alma question request must be an object', 'ALMA_INVALID_PARAMS');
  if (typeof request.requestId !== 'string' || !request.requestId) throw almaError('Alma question request needs a requestId', 'ALMA_INVALID_PARAMS');
  const questions = normalizeQuestions(request.questions);
  const properties = Object.create(null);
  for (const [index, question] of questions.entries()) {
    const key = 'question_' + index;
    const customKey = 'custom_' + index;
    const title = question.header || '问题 ' + (index + 1);
    const description = question.question;
    if (question.options.length === 0) {
      properties[key] = { title, description, type: 'string' };
      continue;
    }
    const choices = question.options.map((option) => ({
      const: option.label,
      title: option.label,
      ...(option.description ? { description: option.description } : {}),
    }));
    properties[key] = question.multiSelect
      ? { title, description, type: 'array', items: { anyOf: choices } }
      : { title, description, type: 'string', oneOf: choices };
    properties[customKey] = {
      type: 'string',
      title: CUSTOM_LABEL,
      description: '也可以直接输入自己的答案。',
      _meta: { lody: { elicitation: { version: 1, customAnswerFor: key } } },
    };
  }
  const message = questions.length === 1 ? questions[0].question : QUESTION_MESSAGE + '（共 ' + questions.length + ' 个问题）';
  return {
    mode: 'form',
    message,
    requestedSchema: { type: 'object', properties },
    _meta: { lody: { elicitation: { version: 1, autoResolveAfterSeconds: null, questions: questionMeta(questions) } } },
  };
}

function buildAnswers(content, questions) {
  if (!isPlainObject(content)) return null;
  const answers = [];
  for (const [index, question] of questions.entries()) {
    const raw = content['question_' + index];
    const custom = content['custom_' + index];
    if (custom !== undefined && typeof custom !== 'string') return null;
    if (question.options.length === 0) {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      answers.push({ selected: [], custom: raw });
      continue;
    }
    const labels = question.options.map((option) => option.label);
    const customField = typeof custom === 'string' && custom.trim().length > 0 ? custom : null;
    if (!question.multiSelect) {
      if (customField) {
        if (raw !== undefined) return null;
        answers.push({ selected: [], custom: customField });
        continue;
      }
      if (typeof raw !== 'string' || !labels.includes(raw)) return null;
      answers.push({ selected: [raw] });
      continue;
    }
    const values = raw === undefined ? [] : raw;
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) return null;
    const selected = values.filter((value) => labels.includes(value));
    const unknown = values.filter((value) => !labels.includes(value));
    if (new Set(selected).size !== selected.length) return null;
    if (new Set(unknown).size !== unknown.length) return null;
    if (unknown.length > 1) return null;
    if (customField && unknown.length > 0) return null;
    const customText = customField || (unknown.length === 1 ? unknown[0] : null);
    if (customText !== null && !customText.trim()) return null;
    if (selected.length === 0 && customText === null) return null;
    answers.push({ selected, ...(customText !== null ? { custom: customText } : {}) });
  }
  return answers;
}

export function buildQuestionResponse(requestId, raw, rawQuestions) {
  if (typeof requestId !== 'string' || !requestId) throw almaError('Question response requires a requestId', 'ALMA_INVALID_PARAMS');
  const declined = { requestId, response: { action: 'decline', answers: [] } };
  if (!isPlainObject(raw)) return { ...declined, problem: 'the host returned no answer object' };
  if (raw.action === 'decline') return declined;
  if (raw.action === 'cancel') return { requestId, response: { action: 'cancel', answers: [] } };
  if (raw.action !== 'accept') return { ...declined, problem: 'the host answer was not recognised' };
  let questions;
  try {
    questions = normalizeQuestions(rawQuestions);
  } catch (err) {
    return { ...declined, problem: err && typeof err.message === 'string' ? sanitizeSnippet(err.message, 200) : 'Alma sent an unusable question form' };
  }
  const answers = buildAnswers(raw.content, questions);
  if (!answers) return { ...declined, problem: 'the host answer did not match the question form' };
  return { requestId, response: { action: 'accept', answers } };
}
