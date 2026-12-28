import { parsePromptBlocks } from "./blocks.mjs";

const LODY_EXTENSION_METHODS = Object.freeze({
  steer: "_lody/session/steer",
  steerApplied: "_lody/session/steer_applied",
  subagentsCancel: "_lody/subagents/cancel",
  historyRead: "_lody/session/history/read",
  goal: "_lody/session/goal",
});

const LODY_EXTENSION_NAMES = new Set(["steering", "tasks", "subagents", "goal", "sessionHistory"]);
const LODY_SUPPORT_KEYS = new Set(["permissionMode", "planMode", "client", "extensions"]);
const STEER_UPSTREAM_TURNS = new Set(["same", "handoff"]);
const STEER_CONFIG_POLICIES = new Set(["active", "apply"]);
const GOAL_ACTIONS = new Set(["set", "pause", "resume", "clear"]);
const GOAL_CONTROL_ACTIONS = new Set(["pause", "clear"]);
const GOAL_PROMPT_ACTIONS = new Set(["set", "resume"]);
const GOAL_STATUSES = new Set(["active", "paused", "blocked", "limited", "complete"]);
const PERMISSION_OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const TOOL_STATUSES = new Set(["pending", "in_progress", "completed", "failed"]);
const ELICITATION_ACTIONS = new Set(["accept", "decline", "cancel"]);
const MAX_ID_CHARS = 512;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function versionOne(value) {
  return isPlainObject(value) && value.version === 1;
}

function invalidParams(message) {
  const err = new Error(message);
  err.code = "invalid_params";
  return err;
}

function internalError(message) {
  const err = new Error(message);
  err.code = "invalid_result";
  return err;
}

function sessionConflict(message) {
  const err = new Error(message);
  err.code = "session_conflict";
  return err;
}

function readId(value, field) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_CHARS) {
    throw invalidParams("Invalid params: " + field);
  }
  return value;
}

function readOptionalString(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidParams("Invalid params: " + field);
  return value;
}

export function readLodySupport(backend) {
  const empty = { permissionMode: false, planMode: false, client: false, extensions: new Set(), history: false };
  if (!backend || backend.lodySupport === undefined || backend.lodySupport === null) return empty;
  const raw = backend.lodySupport;
  if (!isPlainObject(raw)) throw new TypeError("backend.lodySupport must be an object");
  for (const key of Object.keys(raw)) {
    if (!LODY_SUPPORT_KEYS.has(key)) throw new TypeError("Unsupported backend.lodySupport field: " + key);
  }
  for (const key of ["permissionMode", "planMode", "client"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new TypeError("backend.lodySupport." + key + " must be a boolean");
  }
  const extensions = new Set();
  if (raw.extensions !== undefined) {
    if (!Array.isArray(raw.extensions)) throw new TypeError("backend.lodySupport.extensions must be an array");
    for (const name of raw.extensions) {
      if (typeof name !== "string" || !LODY_EXTENSION_NAMES.has(name)) {
        throw new TypeError("Unsupported backend.lodySupport extension: " + String(name));
      }
      extensions.add(name);
    }
  }
  return {
    permissionMode: raw.permissionMode === true,
    planMode: raw.planMode === true,
    client: raw.client === true,
    extensions,
    history: typeof backend.readHistory === "function",
  };
}

export function projectLodyExtensions(declared, support) {
  const out = {};
  if (support.extensions.has("steering") && versionOne(declared.steering)) {
    const steering = declared.steering;
    if (steering.transport === "request" && STEER_UPSTREAM_TURNS.has(steering.upstreamTurn) && STEER_CONFIG_POLICIES.has(steering.configPolicy)) {
      out.steering = { version: 1, transport: "request", upstreamTurn: steering.upstreamTurn, configPolicy: steering.configPolicy };
    }
  }
  if (support.extensions.has("tasks") && versionOne(declared.tasks)) {
    const tasks = { version: 1 };
    if (declared.tasks.background === true) tasks.background = true;
    if (declared.tasks.scheduled === true) tasks.scheduled = true;
    if (tasks.background || tasks.scheduled) out.tasks = tasks;
  }
  if (
    support.extensions.has("subagents") &&
    versionOne(declared.subagents) &&
    declared.subagents.lifecycle === true &&
    declared.subagents.cancel === true
  ) {
    out.subagents = { version: 1, lifecycle: true, cancel: true };
  }
  if (support.extensions.has("goal") && versionOne(declared.goal)) {
    const actions = Array.isArray(declared.goal.actions) ? declared.goal.actions.filter((action) => GOAL_ACTIONS.has(action)) : [];
    const control = Array.isArray(declared.goal.controlActions)
      ? declared.goal.controlActions.filter((action) => GOAL_CONTROL_ACTIONS.has(action) && actions.includes(action))
      : [];
    const prompt = Array.isArray(declared.goal.promptActions)
      ? declared.goal.promptActions.filter((action) => GOAL_PROMPT_ACTIONS.has(action) && actions.includes(action))
      : [];
    const advertised = actions.filter((action) => control.includes(action) || prompt.includes(action));
    if (advertised.length > 0) {
      out.goal = { version: 1, actions: advertised };
      if (control.length > 0) out.goal.controlActions = control;
      if (prompt.length > 0) out.goal.promptActions = prompt;
    }
  }
  if (support.extensions.has("sessionHistory") && support.history && versionOne(declared.sessionHistory)) {
    out.sessionHistory = { version: 1 };
  }
  return out;
}

export function parseSteerParams(params, capabilities) {
  if (!isPlainObject(params)) throw invalidParams("Invalid params");
  const sessionId = readId(params.sessionId, "sessionId");
  const steerId = readId(params.steerId, "steerId");
  const parsed = parsePromptBlocks(params.prompt, capabilities);
  if (parsed.text.length === 0) throw invalidParams("Invalid params: prompt");
  return { sessionId, steerId, blocks: parsed.blocks };
}

export function normalizeSteerOutcome(raw) {
  if (!isPlainObject(raw)) throw internalError("Invalid steer result from session");
  if (raw.outcome !== "injected" && raw.outcome !== "failed") throw internalError("Invalid steer result from session");
  return { outcome: raw.outcome };
}

export function parseSubagentCancelParams(params) {
  if (!isPlainObject(params)) throw invalidParams("Invalid params");
  const sessionId = readId(params.sessionId, "sessionId");
  const taskId = readId(params.taskId, "taskId");
  const reason = readOptionalString(params.reason, "reason");
  if (reason !== undefined && reason.length > 4096) throw invalidParams("Invalid params: reason");
  const out = { sessionId, taskId };
  if (reason !== undefined) out.reason = reason;
  return out;
}

export function parseHistoryReadParams(params) {
  if (!isPlainObject(params)) throw invalidParams("Invalid params");
  return { sessionId: readId(params.sessionId, "sessionId") };
}

export function normalizeHistoryResult(raw, sessionId) {
  if (!isPlainObject(raw)) throw internalError("Invalid history result from backend");
  if (raw.sessionId !== sessionId) throw internalError("History result does not belong to the requested session");
  if (raw.threadId !== undefined && (typeof raw.threadId !== "string" || !raw.threadId)) throw internalError("Invalid history result from backend");
  if (raw.title !== undefined && typeof raw.title !== "string") throw internalError("Invalid history result from backend");
  if (raw.messageCount !== undefined) {
    if (typeof raw.messageCount !== "number" || !Number.isSafeInteger(raw.messageCount) || raw.messageCount < 0) {
      throw internalError("Invalid history result from backend");
    }
  }
  if (!Array.isArray(raw.updates)) throw internalError("Invalid history result from backend");
  const updates = [];
  for (const update of raw.updates) {
    if (!isPlainObject(update) || typeof update.sessionUpdate !== "string") throw internalError("Invalid history result from backend");
    updates.push(update);
  }
  return { updates };
}

export function createSteerRegistry() {
  const pending = new Set();
  return {
    register(steerId) {
      if (pending.has(steerId)) throw invalidParams("Invalid params: steerId is already pending");
      pending.add(steerId);
    },
    release(steerId) {
      pending.delete(steerId);
    },
    takeApplied(steerId) {
      if (!pending.has(steerId)) return false;
      pending.delete(steerId);
      return true;
    },
    has(steerId) {
      return pending.has(steerId);
    },
    clear() {
      pending.clear();
    },
  };
}

export function parseGoalParams(params) {
  if (!isPlainObject(params)) throw invalidParams("Invalid params");
  const sessionId = readId(params.sessionId, "sessionId");
  if (typeof params.action !== "string" || !GOAL_CONTROL_ACTIONS.has(params.action)) throw invalidParams("Invalid params: action");
  if (params.objective !== undefined && params.objective !== null) throw invalidParams("Invalid params: objective");
  return { sessionId, action: params.action };
}

export function parseGoalControlMeta(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || raw.version !== 1) throw invalidParams("Invalid params: _meta.lody.goalControl");
  if (typeof raw.action !== "string" || !GOAL_ACTIONS.has(raw.action)) throw invalidParams("Invalid params: _meta.lody.goalControl action");
  if (raw.action === "set") {
    if (typeof raw.objective !== "string" || raw.objective.trim().length === 0 || raw.objective.length > 100000) {
      throw invalidParams("Invalid params: _meta.lody.goalControl objective");
    }
    return { action: "set", objective: raw.objective.trim() };
  }
  if (raw.objective !== undefined && raw.objective !== null) throw invalidParams("Invalid params: _meta.lody.goalControl objective");
  return { action: raw.action };
}

export function normalizeGoalSnapshot(raw) {
  if (raw === undefined) return { present: false, valid: false, value: null };
  if (raw === null) return { present: true, valid: true, value: null };
  if (!isPlainObject(raw)) return { present: true, valid: false, value: null };
  if (typeof raw.objective !== "string") return { present: true, valid: false, value: null };
  if (typeof raw.status !== "string" || !GOAL_STATUSES.has(raw.status)) return { present: true, valid: false, value: null };
  const out = { objective: raw.objective, status: raw.status };
  if (raw.tokenBudget !== undefined && raw.tokenBudget !== null) {
    if (typeof raw.tokenBudget !== "number" || !Number.isFinite(raw.tokenBudget) || raw.tokenBudget < 0) {
      return { present: true, valid: false, value: null };
    }
    out.tokenBudget = raw.tokenBudget;
  } else if (raw.tokenBudget === null) {
    out.tokenBudget = null;
  }
  for (const key of ["tokensUsed", "timeUsedSeconds", "createdAtEpochSeconds", "updatedAtEpochSeconds"]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return { present: true, valid: false, value: null };
    }
    out[key] = value;
  }
  return { present: true, valid: true, value: out };
}

export function normalizeGoalResult(raw) {
  if (!isPlainObject(raw)) throw internalError("Invalid goal result from session");
  if (raw.goal === undefined || raw.goal === null) return { goal: null };
  const normalized = normalizeGoalSnapshot(raw.goal);
  if (!normalized.valid) throw internalError("Invalid goal result from session");
  return { goal: normalized.value };
}

export function createSessionOpGate() {
  const reading = new Map();
  const opening = new Map();
  return {
    beginHistory(sessionId) {
      if (reading.has(sessionId) || opening.has(sessionId)) throw sessionConflict("Session is already being read or opened");
      const token = { kind: "history", sessionId };
      reading.set(sessionId, token);
      return token;
    },
    beginOpen(sessionId) {
      if (reading.has(sessionId) || opening.has(sessionId)) throw sessionConflict("Session is already being read or opened");
      const token = { kind: "open", sessionId };
      opening.set(sessionId, token);
      return token;
    },
    end(token) {
      if (!isPlainObject(token) || typeof token.sessionId !== "string") return;
      const map = token.kind === "history" ? reading : token.kind === "open" ? opening : null;
      if (map && map.get(token.sessionId) === token) map.delete(token.sessionId);
    },
    isReading(sessionId) {
      return reading.has(sessionId);
    },
    isOpening(sessionId) {
      return opening.has(sessionId);
    },
  };
}

export function buildOpenInitialConfig(initialConfig, lodySupport) {
  if (!isPlainObject(initialConfig)) throw invalidParams("Invalid params: initialConfig");
  if (initialConfig.plan_mode !== undefined && !lodySupport.planMode) throw invalidParams("Unsupported session parameter: plan_mode");
  const out = {};
  if (initialConfig.model !== undefined) out.model = initialConfig.model;
  if (initialConfig.reasoning_effort !== undefined) out.reasoning_effort = initialConfig.reasoning_effort;
  if (lodySupport.permissionMode) out.permission_mode = initialConfig.permission_mode || "ask";
  if (lodySupport.planMode && initialConfig.plan_mode !== undefined) out.plan_mode = initialConfig.plan_mode;
  return out;
}

export function sanitizeSteerApplied(params, sessionId, registry) {
  if (!isPlainObject(params) || params.sessionId !== sessionId) return null;
  if (typeof params.steerId !== "string" || !params.steerId || params.steerId.length > 512) return null;
  if (!registry || typeof registry.takeApplied !== "function" || !registry.takeApplied(params.steerId)) return null;
  return { sessionId, steerId: params.steerId };
}

function normalizeToolCall(raw) {
  if (!isPlainObject(raw)) throw invalidParams("Invalid params: toolCall");
  const toolCallId = readId(raw.toolCallId, "toolCall.toolCallId");
  if (typeof raw.title !== "string") throw invalidParams("Invalid params: toolCall.title");
  const out = { toolCallId, title: raw.title };
  if (typeof raw.kind === "string" && TOOL_KINDS.has(raw.kind)) out.kind = raw.kind;
  if (typeof raw.status === "string" && TOOL_STATUSES.has(raw.status)) out.status = raw.status;
  if (raw.rawInput !== undefined) out.rawInput = raw.rawInput;
  if (raw.content !== undefined && raw.content !== null) out.content = normalizeToolContentList(raw.content);
  if (raw.locations !== undefined && raw.locations !== null) out.locations = normalizeLocationList(raw.locations);
  if (raw._meta !== undefined && raw._meta !== null) {
    if (!isPlainObject(raw._meta)) throw invalidParams("Invalid params: toolCall._meta");
    out._meta = raw._meta;
  }
  return out;
}

function normalizeToolContentList(raw) {
  if (!Array.isArray(raw) || raw.length > 64) throw invalidParams("Invalid params: toolCall.content");
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.type !== "string") throw invalidParams("Invalid params: toolCall.content");
    if (item.type === "content") {
      if (!isPlainObject(item.content) || typeof item.content.type !== "string") throw invalidParams("Invalid params: toolCall.content");
      const block = item.content;
      if (block.type === "text") {
        if (typeof block.text !== "string") throw invalidParams("Invalid params: toolCall.content");
        out.push({ type: "content", content: { type: "text", text: block.text } });
      } else if (block.type === "resource_link") {
        if (typeof block.name !== "string" || typeof block.uri !== "string") throw invalidParams("Invalid params: toolCall.content");
        out.push({ type: "content", content: { type: "resource_link", name: block.name, uri: block.uri } });
      } else if (block.type === "image") {
        if (typeof block.data !== "string" || !block.data || typeof block.mimeType !== "string") throw invalidParams("Invalid params: toolCall.content");
        out.push({ type: "content", content: { type: "image", data: block.data, mimeType: block.mimeType } });
      } else {
        throw invalidParams("Invalid params: toolCall.content");
      }
      continue;
    }
    if (item.type === "diff") {
      if (typeof item.path !== "string" || typeof item.newText !== "string") throw invalidParams("Invalid params: toolCall.content");
      const diff = { type: "diff", path: item.path, newText: item.newText };
      if (typeof item.oldText === "string") diff.oldText = item.oldText;
      out.push(diff);
      continue;
    }
    if (item.type === "terminal") {
      if (typeof item.terminalId !== "string") throw invalidParams("Invalid params: toolCall.content");
      out.push({ type: "terminal", terminalId: item.terminalId });
      continue;
    }
    throw invalidParams("Invalid params: toolCall.content");
  }
  return out;
}

function normalizeLocationList(raw) {
  if (!Array.isArray(raw) || raw.length > 64) throw invalidParams("Invalid params: toolCall.locations");
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.path !== "string") throw invalidParams("Invalid params: toolCall.locations");
    const next = { path: item.path };
    if (typeof item.line === "number" && Number.isSafeInteger(item.line) && item.line >= 0) next.line = item.line;
    out.push(next);
  }
  return out;
}

function normalizePermissionOptions(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) throw invalidParams("Invalid params: options");
  const out = [];
  const ids = new Set();
  for (const option of raw) {
    if (!isPlainObject(option)) throw invalidParams("Invalid params: options");
    const optionId = readId(option.optionId, "options.optionId");
    if (ids.has(optionId)) throw invalidParams("Invalid params: options");
    if (typeof option.name !== "string") throw invalidParams("Invalid params: options");
    if (typeof option.kind !== "string" || !PERMISSION_OPTION_KINDS.has(option.kind)) throw invalidParams("Invalid params: options");
    ids.add(optionId);
    out.push({ optionId, name: option.name, kind: option.kind });
  }
  return out;
}

export function normalizePermissionRequest(input, sessionId) {
  if (!isPlainObject(input)) throw invalidParams("Invalid params");
  return {
    sessionId,
    toolCall: normalizeToolCall(input.toolCall),
    options: normalizePermissionOptions(input.options),
  };
}

export function normalizePermissionResponse(raw, optionIds) {
  if (!isPlainObject(raw) || !isPlainObject(raw.outcome)) throw internalError("Invalid permission response from client");
  const outcome = raw.outcome;
  if (outcome.outcome === "cancelled") return { outcome: { outcome: "cancelled" } };
  if (outcome.outcome !== "selected") throw internalError("Invalid permission response from client");
  if (typeof outcome.optionId !== "string" || !optionIds.has(outcome.optionId)) throw internalError("Invalid permission response from client");
  return { outcome: { outcome: "selected", optionId: outcome.optionId } };
}

export function normalizeElicitationParams(input, sessionId) {
  if (!isPlainObject(input)) throw invalidParams("Invalid params");
  const params = input.params === undefined ? input : input.params;
  if (!isPlainObject(params)) throw invalidParams("Invalid params: elicitation");
  const mode = params.mode === undefined ? "form" : params.mode;
  if (mode !== "form") throw invalidParams("Invalid params: elicitation mode");
  if (typeof params.message !== "string" || params.message.length === 0 || params.message.length > 100000) throw invalidParams("Invalid params: message");
  if (!isPlainObject(params.requestedSchema)) throw invalidParams("Invalid params: requestedSchema");
  if (params.requestedSchema.type !== undefined && params.requestedSchema.type !== "object") throw invalidParams("Invalid params: requestedSchema");
  if (params.requestedSchema.properties !== undefined && !isPlainObject(params.requestedSchema.properties)) throw invalidParams("Invalid params: requestedSchema");
  const out = { sessionId, mode: "form", message: params.message, requestedSchema: params.requestedSchema };
  if (params.toolCallId !== undefined && params.toolCallId !== null) out.toolCallId = readId(params.toolCallId, "toolCallId");
  if (params._meta !== undefined && params._meta !== null) {
    if (!isPlainObject(params._meta)) throw invalidParams("Invalid params: _meta");
    out._meta = params._meta;
  }
  return out;
}

export function normalizeElicitationResponse(raw) {
  if (!isPlainObject(raw) || typeof raw.action !== "string" || !ELICITATION_ACTIONS.has(raw.action)) {
    throw internalError("Invalid elicitation response from client");
  }
  if (raw.action !== "accept") return { action: raw.action };
  if (raw.content === undefined || raw.content === null) return { action: "accept" };
  if (!isPlainObject(raw.content)) throw internalError("Invalid elicitation response from client");
  const content = {};
  for (const [key, value] of Object.entries(raw.content)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") content[key] = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) content[key] = value;
    else throw internalError("Invalid elicitation response from client");
  }
  return { action: "accept", content };
}

export function projectAvailableCommands(base, backendCommands) {
  const out = base.map((command) => ({ ...command }));
  if (!Array.isArray(backendCommands)) return out;
  const names = new Set(out.map((command) => command.name));
  for (const command of backendCommands) {
    if (!isPlainObject(command)) continue;
    if (typeof command.name !== "string" || !command.name) continue;
    if (typeof command.description !== "string") continue;
    if (names.has(command.name)) continue;
    const next = { name: command.name, description: command.description };
    if (isPlainObject(command.input) && typeof command.input.hint === "string") next.input = { hint: command.input.hint };
    names.add(command.name);
    out.push(next);
  }
  return out;
}

export { LODY_EXTENSION_METHODS };
