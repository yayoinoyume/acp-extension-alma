import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { connectMcpServers, McpError } from "./mcp.mjs";
import { parsePromptBlocks } from "./blocks.mjs";
import { createUpdateFilter, normalizeConfigOptions, normalizeGoalSnapshot, readClientCapabilities } from "./updates.mjs";

const PROTOCOL_VERSION = 1;
const DEFAULT_TIMEOUTS = { toolMs: 30000, permissionMs: 60000, mcpMs: 10000, closeMs: 1000 };
const AVAILABLE_COMMANDS = [
  { name: "tools", description: "List tools available in this session" },
  { name: "tool", description: "Call a session tool with JSON arguments", input: { hint: "<tool-name> [json-object-arguments]" } },
];
const STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
const ERROR_CODES = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  cancelled: -32800,
  notFound: -32002,
};

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function abortError() {
  const err = new Error("Cancelled");
  err.name = "AbortError";
  err.code = "cancelled";
  return err;
}

function safeErrorMessage(err, fallback) {
  const raw = err && typeof err.message === "string" ? err.message : "";
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return fallback || "Internal error";
  return oneLine.length > 300 ? oneLine.slice(0, 300) + "..." : oneLine;
}

function waitBounded(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, ms);
    Promise.resolve(promise).then(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    }, () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function isValidId(id) {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isInteger(id));
}

function mapResourceLink(block) {
  const parts = ["name=" + JSON.stringify(block.name), "uri=" + JSON.stringify(block.uri)];
  if (typeof block.mimeType === "string" && block.mimeType) parts.push("mimeType=" + JSON.stringify(block.mimeType));
  if (typeof block.description === "string" && block.description) parts.push("description=" + JSON.stringify(block.description));
  if (typeof block.title === "string" && block.title) parts.push("title=" + JSON.stringify(block.title));
  if (typeof block.size === "number") parts.push("size=" + block.size);
  return "[resource_link " + parts.join(" ") + "]";
}

function parsePrompt(params) {
  if (!isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
  if (typeof params.sessionId !== "string" || !params.sessionId) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
  }
  if (!Array.isArray(params.prompt) || params.prompt.length === 0) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: prompt");
  }
  const parts = [];
  for (const block of params.prompt) {
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: content block");
    }
    if (block.type === "text") {
      if (typeof block.text !== "string") throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: text block");
      parts.push(block.text);
    } else if (block.type === "resource_link") {
      if (typeof block.name !== "string" || typeof block.uri !== "string") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: resource_link block");
      }
      parts.push(mapResourceLink(block));
    } else {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported content block type: " + block.type);
    }
  }
  return { sessionId: params.sessionId, blocks: params.prompt, text: parts.join("\n") };
}

function parseSlashCommand(blocks, text) {
  if (blocks.length !== 1 || blocks[0].type !== "text") return null;
  const trimmed = text.trim();
  if (trimmed === "/tools") return { kind: "list" };
  if (!trimmed.startsWith("/tool")) return null;
  if (trimmed !== "/tool" && !/^\/tool\s/.test(trimmed)) return null;
  const rest = trimmed.slice(5).trim();
  if (!rest) return { kind: "usage" };
  const match = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return { kind: "usage" };
  const toolName = match[1];
  const jsonText = match[2] ? match[2].trim() : "";
  let args = {};
  if (jsonText) {
    try {
      args = JSON.parse(jsonText);
    } catch {
      return { kind: "badArgs", toolName };
    }
    if (!isPlainObject(args)) return { kind: "badArgs", toolName };
  }
  return { kind: "call", toolName, args };
}

function mapMcpContent(result) {
  if (!isPlainObject(result) || !Array.isArray(result.content)) return "";
  const parts = [];
  for (const item of result.content) {
    if (!isPlainObject(item)) continue;
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "resource_link" && typeof item.name === "string" && typeof item.uri === "string") parts.push(mapResourceLink(item));
    else if (item.type === "image") parts.push("[image content omitted]");
    else if (item.type === "audio") parts.push("[audio content omitted]");
    else if (item.type === "resource") parts.push("[embedded resource omitted]");
    else parts.push("[unsupported content]");
  }
  return parts.join("\n");
}

function toolTextContent(text) {
  return { type: "content", content: { type: "text", text } };
}

const KNOWN_REQUEST_METHODS = new Set([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/list",
  "session/delete",
  "session/status",
  "session/options",
  "session/set_config_option",
  "session/set_title",
  "session/set_model",
  "session/archive",
  "session/unarchive",
  "_lody/session/archive",
  "_lody/session/unarchive",
  "_lody/session/goal",
  "_lody/session/steer",
  "_lody/session/history/read",
  "_lody/subagents/list",
  "_lody/subagents/cancel",
  "_lody/subagents/output",
  "session/prompt",
  "session/close",
]);
const ABORTED = Symbol("aborted");
const USAGE_REQUIRED_COUNTERS = ["inputTokens", "outputTokens", "cacheReadInputTokens"];
const USAGE_OPTIONAL_COUNTERS = ["cacheCreationInputTokens", "reasoningOutputTokens", "webSearchRequests", "costUSD", "contextWindow"];

function raceWithAbort(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function normalizeModelUsage(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const field of USAGE_REQUIRED_COUNTERS) {
    const value = raw[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    out[field] = value;
  }
  for (const field of USAGE_OPTIONAL_COUNTERS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    if (field === "contextWindow" && value <= 0) return null;
    out[field] = value;
  }
  return out;
}

function normalizeModelUsageMap(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [model, row] of Object.entries(raw)) {
    const next = normalizeModelUsage(row);
    if (!next) return null;
    out[model] = next;
  }
  return out;
}

function normalizeUsageScopeId(params) {
  const meta = isPlainObject(params._meta) ? params._meta : null;
  if (!meta) return undefined;
  const lody = isPlainObject(meta.lody) ? meta.lody : null;
  if (!lody) return undefined;
  const scopeId = lody.usageScopeId;
  if (typeof scopeId !== "string" || scopeId.length === 0 || scopeId.length > 256) return undefined;
  return scopeId;
}

const LODY_NOTIFICATIONS = new Map([
  ["_lody/session/prompt_suggestion", "promptSuggestions"],
  ["_lody/subagents/event", "subagentEvents"],
  ["_lody/session/usage_update", "usage"],
  ["_lody/session/activity_update", "sessionActivity"],
  ["_lody/rate_limits/update", "rateLimits"],
]);

function legacyCapabilities() {
  return {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: { close: {} },
  };
}

function versionOne(value) {
  return isPlainObject(value) && value.version === 1;
}

function validGoalActions(list) {
  return Array.isArray(list) && list.every((action) => action === "set" || action === "pause" || action === "resume" || action === "clear");
}

function backendLodyCapabilities(backend, client) {
  const meta = isPlainObject(backend.agentCapabilities._meta) ? backend.agentCapabilities._meta : {};
  const declared = isPlainObject(meta.lody) ? meta.lody : {};
  const out = {};
  if (versionOne(declared.promptSuggestions) && client.promptSuggestions) out.promptSuggestions = { version: 1 };
  if (versionOne(declared.subagentEvents) && client.subagentEvents) out.subagentEvents = { version: 1 };
  if (versionOne(declared.usage)) out.usage = { version: 1 };
  if (versionOne(declared.sessionTitle)) out.sessionTitle = { version: 1 };
  if (versionOne(declared.forkAtTurn)) out.forkAtTurn = { version: 1 };
  if (versionOne(declared.sessionActivity)) out.sessionActivity = { version: 1 };
  if (versionOne(declared.sessionArchive) && (declared.sessionArchive.mode === "native" || declared.sessionArchive.mode === "title-marker") && typeof backend.setArchived === "function") {
    out.sessionArchive = { version: 1, mode: declared.sessionArchive.mode };
  }
  if (versionOne(declared.rateLimits)) out.rateLimits = { version: 1 };
  if (versionOne(declared.goal) && validGoalActions(declared.goal.actions) && typeof backend.goalControl === "function") {
    const goal = { version: 1, actions: [...declared.goal.actions] };
    if (validGoalActions(declared.goal.controlActions)) goal.controlActions = [...declared.goal.controlActions];
    if (validGoalActions(declared.goal.promptActions)) goal.promptActions = [...declared.goal.promptActions];
    out.goal = goal;
  }
  if (
    versionOne(declared.steering) &&
    (declared.steering.transport === "request" || declared.steering.transport === "prompt") &&
    (declared.steering.upstreamTurn === "same" || declared.steering.upstreamTurn === "handoff") &&
    (declared.steering.configPolicy === "active" || declared.steering.configPolicy === "apply") &&
    typeof backend.steer === "function"
  ) {
    out.steering = {
      version: 1,
      transport: declared.steering.transport,
      upstreamTurn: declared.steering.upstreamTurn,
      configPolicy: declared.steering.configPolicy,
    };
  }
  if (versionOne(declared.tasks) && declared.tasks.background === true) out.tasks = { version: 1, background: true };
  if (versionOne(declared.subagents) && declared.subagents.lifecycle === true) {
    const subagents = { version: 1, lifecycle: true };
    if (declared.subagents.list === true && typeof backend.listSubagents === "function") subagents.list = true;
    if (declared.subagents.cancel === true && typeof backend.cancelSubagent === "function") subagents.cancel = true;
    if (declared.subagents.output === true && typeof backend.readSubagentOutput === "function") subagents.output = true;
    out.subagents = subagents;
  }
  if (versionOne(declared.compaction)) out.compaction = { version: 1 };
  if (versionOne(declared.sessionHistory) && typeof backend.readSessionHistory === "function") out.sessionHistory = { version: 1 };
  if (versionOne(declared.worktreeProject)) out.worktreeProject = { version: 1 };
  return out;
}

function backendCapabilities(backend, client) {
  const declared = backend.agentCapabilities;
  const prompt = isPlainObject(declared.promptCapabilities) ? declared.promptCapabilities : {};
  const session = isPlainObject(declared.sessionCapabilities) ? declared.sessionCapabilities : {};
  const sessionCapabilities = { close: {} };
  if (session.list && typeof backend.listSessions === "function") sessionCapabilities.list = {};
  if (session.resume) sessionCapabilities.resume = {};
  if (session.fork) sessionCapabilities.fork = {};
  if (session.archive && typeof backend.setArchived === "function") sessionCapabilities.archive = {};
  if (session.title && typeof backend.setTitle === "function") sessionCapabilities.title = {};
  if (session.delete && typeof backend.deleteSession === "function") sessionCapabilities.delete = {};
  if (session.status && typeof backend.getSessionStatus === "function") sessionCapabilities.status = {};
  if (session.options && typeof backend.getSessionOptions === "function") sessionCapabilities.options = {};
  const capabilities = {
    loadSession: declared.loadSession === true,
    promptCapabilities: { image: prompt.image === true, audio: false, embeddedContext: prompt.embeddedContext === true },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities,
  };
  const lody = backendLodyCapabilities(backend, client);
  if (Object.keys(lody).length > 0) capabilities._meta = { lody };
  return capabilities;
}

function backendErrorOf(err) {
  if (err instanceof RpcError) return err;
  if (err && err.name === "AbortError") return new RpcError(ERROR_CODES.cancelled, "Request cancelled");
  if (err && err.code === "ALMA_NOT_FOUND") return new RpcError(ERROR_CODES.notFound, safeErrorMessage(err, "Session not found"));
  if (err && err.code === "ALMA_ABORTED") return new RpcError(ERROR_CODES.cancelled, "Request cancelled");
  if (err && err.code === "ALMA_BUSY") return new RpcError(ERROR_CODES.invalidRequest, safeErrorMessage(err, "Session is busy"));
  if (err && err.code === "ALMA_SESSION_CLOSED") return new RpcError(ERROR_CODES.notFound, safeErrorMessage(err, "Session not found"));
  if (err && err.code === "ALMA_UNSUPPORTED") return new RpcError(ERROR_CODES.methodNotFound, safeErrorMessage(err, "Method not found"));
  if (err && err.code === "ALMA_INVALID_PARAMS") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params"));
  if (err && err.code === "ALMA_INVALID_ARGUMENT") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params"));
  if (err && err.code === "invalid_params") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params"));
  if (err && err.code === "cancelled") return new RpcError(ERROR_CODES.cancelled, "Request cancelled");
  return err;
}

function normalizeLodySessionConfig(raw) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw) || raw.version !== 1) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.sessionConfig");
  const values = raw.configOptionValues === undefined ? {} : raw.configOptionValues;
  if (!isPlainObject(values)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.sessionConfig.configOptionValues");
  if (raw.modelId !== undefined && (typeof raw.modelId !== "string" || raw.modelId.length === 0)) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.sessionConfig.modelId");
  }
  for (const value of Object.values(values)) {
    if (typeof value !== "string" && typeof value !== "boolean") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.sessionConfig.configOptionValues");
    }
  }
  const initial = {};
  const model = typeof raw.modelId === "string" && raw.modelId ? raw.modelId : undefined;
  const configModel = typeof values.model === "string" && values.model ? values.model : undefined;
  if (model !== undefined) initial.model = model;
  else if (configModel !== undefined) initial.model = configModel;
  if (typeof values.reasoning_effort === "string" && values.reasoning_effort) initial.reasoning_effort = values.reasoning_effort;
  else if (typeof values.thinking === "string" && values.thinking) initial.thinking = values.thinking;
  return initial;
}

function normalizeLodyForkAtTurn(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || raw.version !== 1) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.forkAtTurn");
  if (raw.turnId !== undefined && (typeof raw.turnId !== "string" || raw.turnId.length === 0)) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.forkAtTurn.turnId");
  }
  return typeof raw.turnId === "string" ? raw.turnId : null;
}

function normalizeLodyWorktreeProject(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || raw.version !== 1) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.worktreeProject");
  if (typeof raw.originProjectPath !== "string" || !raw.originProjectPath || !isAbsolute(raw.originProjectPath)) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.worktreeProject.originProjectPath");
  }
  return { version: 1, originProjectPath: raw.originProjectPath };
}

function validateWorktreeProjectPath(project) {
  if (!project) return;
  try {
    const stat = statSync(project.originProjectPath);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.worktreeProject.originProjectPath");
  }
}

function parseGoalPromptMeta(meta) {
  if (meta === undefined || meta === null || !isPlainObject(meta)) return null;
  const lody = isPlainObject(meta.lody) ? meta.lody : null;
  if (!lody || lody.goalControl === undefined) return null;
  const raw = lody.goalControl;
  if (!isPlainObject(raw) || raw.version !== 1) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.goalControl");
  if (raw.action !== "set" && raw.action !== "pause" && raw.action !== "resume" && raw.action !== "clear") {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.goalControl.action");
  }
  if (raw.action === "set") {
    if (typeof raw.objective !== "string" || !raw.objective.trim()) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.goalControl.objective");
    }
    return { action: "set", objective: raw.objective };
  }
  return { action: raw.action };
}

function buildElicitationParams(sessionId, request) {
  if (!isPlainObject(request)) return null;
  if (typeof request.threadId !== "string" || !request.threadId) return null;
  if (typeof request.requestId !== "string" || !request.requestId) return null;
  if (!Array.isArray(request.questions) || request.questions.length === 0) return null;
  const properties = {};
  const required = [];
  const lodyQuestions = [];
  for (let index = 0; index < request.questions.length; index++) {
    const q = request.questions[index];
    if (!isPlainObject(q) || typeof q.question !== "string" || !q.question.trim()) return null;
    const options = Array.isArray(q.options)
      ? q.options
          .filter((option) => isPlainObject(option) && typeof option.label === "string" && option.label)
          .map((option) => ({ label: option.label, ...(typeof option.description === "string" && option.description ? { description: option.description } : {}) }))
      : [];
    const header = typeof q.header === "string" && q.header.trim() ? q.header.trim() : "Question " + (index + 1);
    const multiSelect = q.multiSelect === true;
    const allowCustom = q.allowCustomAnswer === true;
    const key = "question_" + index;
    const optionEntries = options.map((option) => ({ const: option.label, title: option.label, ...(option.description ? { description: option.description } : {}) }));
    if (multiSelect) {
      properties[key] = {
        type: "array",
        title: header,
        description: q.question,
        ...(optionEntries.length > 0 ? { items: { anyOf: optionEntries } } : { items: { type: "string" } }),
      };
    } else if (optionEntries.length > 0) {
      properties[key] = { type: "string", title: header, description: q.question, oneOf: optionEntries };
    } else {
      properties[key] = { type: "string", title: header, description: q.question };
    }
    required.push(key);
    if (allowCustom && optionEntries.length > 0) {
      properties[key + "__custom"] = {
        type: "string",
        title: header + " (custom)",
        description: "Custom answer",
        _meta: { lody: { elicitation: { version: 1, customAnswerFor: key } } },
      };
    }
    lodyQuestions.push({ id: key, header, question: q.question, multiSelect, options, allowCustomAnswer: allowCustom });
  }
  const message = request.questions.length === 1 ? request.questions[0].question : "Alma needs your answers to continue.";
  const params = {
    mode: "form",
    sessionId,
    message,
    requestedSchema: { type: "object", properties, required },
    _meta: { lody: { elicitation: { version: 1, questions: lodyQuestions } } },
  };
  if (isPlainObject(request.metadata) && typeof request.metadata.toolCallId === "string" && request.metadata.toolCallId) {
    params.toolCallId = request.metadata.toolCallId;
  }
  return params;
}

function normalizeSubagentTask(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.taskId !== "string" || !raw.taskId) return null;
  if (typeof raw.description !== "string") return null;
  if (!["running", "completed", "failed", "timed_out", "killed", "lost"].includes(raw.status)) return null;
  if (typeof raw.startedAtEpochSeconds !== "number" || !Number.isFinite(raw.startedAtEpochSeconds) || raw.startedAtEpochSeconds < 0) return null;
  const ended = raw.endedAtEpochSeconds === undefined ? null : raw.endedAtEpochSeconds;
  if (ended !== null && (typeof ended !== "number" || !Number.isFinite(ended) || ended < 0)) return null;
  const out = {
    taskId: raw.taskId,
    description: raw.description,
    status: raw.status,
    startedAtEpochSeconds: raw.startedAtEpochSeconds,
    endedAtEpochSeconds: ended,
  };
  for (const field of ["agentId", "subagentType", "modelId", "thinkingEffort", "stopReason"]) {
    if (raw[field] !== undefined) {
      if (typeof raw[field] !== "string") return null;
      out[field] = raw[field];
    }
  }
  return out;
}

export function serveAcp(options) {
  const stdin = options?.stdin ?? options?.input;
  const stdout = options?.stdout ?? options?.output;
  const createSession = options?.createSession;
  const backend = options?.backend;
  const useBackend = isPlainObject(backend) && typeof backend.openSession === "function";
  if (!stdin || typeof stdin.on !== "function") throw new TypeError("serveAcp requires stdin");
  if (!stdout || typeof stdout.write !== "function") throw new TypeError("serveAcp requires stdout");
  if (useBackend) {
    if (!isPlainObject(backend.agentCapabilities)) throw new TypeError("serveAcp backend requires agentCapabilities");
  } else if (typeof createSession !== "function") {
    throw new TypeError("serveAcp requires createSession");
  }
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(isPlainObject(options.timeouts) ? options.timeouts : {}) };

  let initialized = false;
  let inputEnded = false;
  let closing = false;
  let cleanupPromise = null;
  const sessions = new Map();
  const pendingCreations = new Set();
  const pendingClientRequests = new Map();
  const pendingServerRequests = new Map();
  const pendingOps = new Map();
  const pendingOpens = new Map();
  const inFlightRequests = new Map();
  let clientCapabilities = readClientCapabilities(undefined);
  let negotiated = null;
  let nextServerRequestId = 1;

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const outputQueue = [];
  const drainWaiters = new Set();
  let outputPumping = false;
  let outputClosed = false;
  let inputPaused = false;

  const stdoutEvents = typeof stdout.on === "function";
  function waitForDrain() {
    return new Promise((resolve) => {
      if (!stdoutEvents) {
        resolve();
        return;
      }
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        drainWaiters.delete(finish);
        stdout.off("drain", finish);
        stdout.off("error", finish);
        stdout.off("close", finish);
        resolve();
      };
      drainWaiters.add(finish);
      stdout.once("drain", finish);
      stdout.once("error", finish);
      stdout.once("close", finish);
    });
  }

  function rejectQueueItem(item, err) {
    if (!item || item.settled) return;
    item.settled = true;
    item.reject(err);
  }

  function resolveQueueItem(item) {
    if (!item || item.settled) return;
    item.settled = true;
    item.resolve();
  }

  function forceOutputClose() {
    outputClosed = true;
    for (const finish of Array.from(drainWaiters)) finish();
    while (outputQueue.length > 0) {
      rejectQueueItem(outputQueue.shift(), new Error("Output closed"));
    }
  }

  function pauseInput() {
    if (inputPaused || inputEnded) return;
    if (typeof stdin.pause === "function") {
      inputPaused = true;
      stdin.pause();
    }
  }

  function resumeInput() {
    if (!inputPaused || inputEnded) return;
    if (typeof stdin.resume === "function") {
      inputPaused = false;
      stdin.resume();
    }
  }

  async function pumpOutput() {
    if (outputPumping) return;
    outputPumping = true;
    try {
      while (outputQueue.length > 0) {
        const item = outputQueue[0];
        if (outputClosed) {
          outputQueue.shift();
          rejectQueueItem(item, new Error("Output closed"));
          continue;
        }
        let ok;
        try {
          ok = stdout.write(item.line);
        } catch (err) {
          outputQueue.shift();
          rejectQueueItem(item, err);
          continue;
        }
        if (ok === false) {
          pauseInput();
          await waitForDrain();
          resumeInput();
          if (outputClosed) {
            if (outputQueue[0] === item) outputQueue.shift();
            rejectQueueItem(item, new Error("Output closed"));
            continue;
          }
        }
        if (outputQueue[0] === item) outputQueue.shift();
        resolveQueueItem(item);
      }
    } finally {
      outputPumping = false;
    }
  }

  function sendFrame(obj) {
    if (outputClosed) return Promise.reject(new Error("Output closed"));
    let line;
    try {
      line = JSON.stringify(obj) + "\n";
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      outputQueue.push({ line, resolve, reject, settled: false });
      pumpOutput().catch(() => {});
    });
  }

  function sendResult(id, result) {
    return sendFrame({ jsonrpc: "2.0", id, result }).catch(() => {});
  }

  function sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return sendFrame({ jsonrpc: "2.0", id, error }).catch(() => {});
  }

  function sendSessionUpdate(session, update) {
    return sendFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: session.id, update } });
  }

  function respondError(id, err) {
    let code = ERROR_CODES.internal;
    let message = "Internal error";
    if (err instanceof RpcError) {
      code = err.code;
      message = err.message;
    } else if (err instanceof McpError) {
      if (err.code === "unsupported_transport" || err.code === "invalid_params") {
        code = ERROR_CODES.invalidParams;
        message = err.message;
      } else if (err.code === "cancelled") {
        code = ERROR_CODES.cancelled;
        message = "Request cancelled";
      } else {
        code = ERROR_CODES.internal;
        message = err.message;
      }
    } else if (err && err.name === "AbortError") {
      code = ERROR_CODES.cancelled;
      message = "Request cancelled";
    } else {
      code = ERROR_CODES.internal;
      message = safeErrorMessage(err);
    }
    return sendError(id, code, message, err instanceof RpcError ? err.data : undefined);
  }

  function requireInitialized() {
    if (!initialized) throw new RpcError(ERROR_CODES.invalidRequest, "Agent not initialized");
  }

  function handleInitialize(params) {
    if (!isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    const version = params.protocolVersion;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0 || version > 65535) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: protocolVersion");
    }
    clientCapabilities = readClientCapabilities(params.clientCapabilities);
    initialized = true;
    const capabilities = useBackend ? backendCapabilities(backend, clientCapabilities) : legacyCapabilities();
    negotiated = { capabilities, promptCapabilities: capabilities.promptCapabilities, lody: capabilities._meta ? capabilities._meta.lody : undefined };
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: capabilities,
      authMethods: [],
      agentInfo: { name: "alma-acp", version: "0.1.0" },
    };
  }

  async function handleNewSession(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    if (typeof params.cwd !== "string" || !params.cwd || !isAbsolute(params.cwd)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: cwd must be an absolute path");
    }
    if (params.additionalDirectories !== undefined && params.additionalDirectories !== null && (!Array.isArray(params.additionalDirectories) || params.additionalDirectories.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: additionalDirectories");
    }
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: systemPrompt");
    }
    if (params.configOptions !== undefined && params.configOptions !== null && (!Array.isArray(params.configOptions) || params.configOptions.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: configOptions");
    }
    const rawServers = params.mcpServers === null ? [] : params.mcpServers;
    if (!Array.isArray(rawServers)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: mcpServers");
    if (closing || inputEnded) throw new RpcError(ERROR_CODES.cancelled, "Server is closing");
    const sessionId = randomUUID();
    const abort = new AbortController();
    const creation = {
      abort,
      closed: false,
      cancelled: false,
      mcp: null,
      connectPromise: null,
      resourceClose: null,
    };
    pendingCreations.add(creation);
    if (requestId !== undefined && requestId !== null) pendingClientRequests.set(requestId, creation);
    if (op) {
      op.cancel = () => {
        creation.cancelled = true;
        creation.abort.abort();
        closeCreationResources(creation);
      };
    }
    try {
      let mcp;
      try {
        creation.connectPromise = connectMcpServers(rawServers, {
          cwd: params.cwd,
          handshakeTimeoutMs: timeouts.mcpMs,
          signal: abort.signal,
        });
        mcp = await creation.connectPromise;
      } catch (err) {
        if (creation.cancelled || creation.closed || closing || inputEnded) {
          throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
        }
        if (err instanceof McpError && (err.code === "unsupported_transport" || err.code === "invalid_params")) {
          throw new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid MCP server"));
        }
        throw new RpcError(ERROR_CODES.internal, safeErrorMessage(err, "Failed to start MCP servers"));
      }
      creation.mcp = mcp;
      if (creation.cancelled || creation.closed || closing || inputEnded) {
        await closeCreationResources(creation);
        throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
      }
      let session;
      try {
        session = await createSession({ sessionId, cwd: params.cwd, signal: abort.signal });
      } catch (err) {
        if (creation.cancelled || creation.closed || closing || inputEnded) {
          await closeResources(null, mcp);
          throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
        }
        await closeResources(null, mcp);
        throw new RpcError(ERROR_CODES.internal, safeErrorMessage(err, "Failed to create session"));
      }
      if (creation.cancelled || creation.closed || closing || inputEnded) {
        await closeResources(session, mcp);
        throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
      }
      if (!session || typeof session.prompt !== "function" || typeof session.cancel !== "function" || typeof session.close !== "function") {
        await closeResources(session && typeof session.close === "function" ? session : null, mcp);
        throw new RpcError(ERROR_CODES.internal, "Invalid session object");
      }
      const record = {
        id: sessionId,
        cwd: params.cwd,
        session,
        mcp,
        abort,
        activePrompt: null,
        closed: false,
        closePromise: null,
      };
      sessions.set(sessionId, record);
      return { sessionId };
    } finally {
      pendingCreations.delete(creation);
      if (requestId !== undefined && requestId !== null && pendingClientRequests.get(requestId) === creation) {
        pendingClientRequests.delete(requestId);
      }
    }
  }

  function closeResources(sessionObj, mcp) {
    const sessionClose = Promise.resolve().then(() => {
      if (sessionObj && typeof sessionObj.close === "function") return sessionObj.close();
      return undefined;
    }).catch(() => {});
    const mcpClose = Promise.resolve().then(() => (mcp ? mcp.close() : undefined)).catch(() => {});
    return Promise.allSettled([mcpClose, waitBounded(sessionClose, timeouts.closeMs)]).then(() => undefined);
  }

  function closeCreationResources(creation) {
    creation.closed = true;
    creation.abort.abort();
    if (creation.resourceClose) return creation.resourceClose;
    if (creation.mcp) {
      creation.resourceClose = closeResources(null, creation.mcp);
      return creation.resourceClose;
    }
    if (creation.connectPromise) {
      creation.resourceClose = Promise.resolve(creation.connectPromise).then((mcp) => {
        creation.mcp = mcp;
        return closeResources(null, mcp);
      }, () => undefined).then(() => undefined);
      return creation.resourceClose;
    }
    creation.resourceClose = Promise.resolve();
    return creation.resourceClose;
  }

  function closeSession(session) {
    if (session.closePromise) return session.closePromise;
    session.closed = true;
    const active = session.activePrompt;
    if (active && !active.finished) {
      active.cancelled = true;
      active.controller.abort();
    }
    if (active && active.sessionActive) {
      try {
        const result = session.session.cancel();
        if (result && typeof result.then === "function") result.catch(() => {});
      } catch {}
    }
    session.abort.abort();
    session.closePromise = closeResources(session.session, session.mcp);
    return session.closePromise;
  }

  async function handleCloseSession(params) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    const session = sessions.get(params.sessionId);
    if (!session) return {};
    await closeSession(session);
    if (sessions.get(params.sessionId) === session) sessions.delete(params.sessionId);
    return {};
  }

  function cancelActivePrompt(session) {
    const active = session.activePrompt;
    if (!active || active.finished || active.cancelled) {
      if (typeof session.session.cancel === "function") {
        try {
          const result = session.session.cancel();
          if (result && typeof result.then === "function") result.catch(() => {});
        } catch {}
      }
      return;
    }
    active.cancelled = true;
    active.controller.abort();
    if (active.sessionActive) {
      try {
        const result = session.session.cancel();
        if (result && typeof result.then === "function") result.catch(() => {});
      } catch {}
    }
  }

  function requestClient(method, params, requestOptions = {}) {
    const id = "acp-" + nextServerRequestId++;
    const signal = requestOptions.signal;
    const timeoutMs = requestOptions.timeoutMs === undefined ? timeouts.permissionMs : requestOptions.timeoutMs;
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(abortError());
        return;
      }
      let settled = false;
      let timer = null;
      const cleanup = () => {
        pendingServerRequests.delete(id);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value);
      };
      const onAbort = () => {
        finish(abortError());
        sendFrame({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } }).catch(() => {});
      };
      timer = setTimeout(() => {
        sendFrame({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } }).catch(() => {});
        const err = new Error("Request timed out");
        err.code = "timeout";
        finish(err);
      }, timeoutMs);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      pendingServerRequests.set(id, {
        resolve: (value) => finish(null, value),
        reject: (err) => finish(err),
      });
      sendFrame({ jsonrpc: "2.0", id, method, params }).catch((err) => finish(err));
    });
  }

  function handleClientResponse(msg) {
    const entry = pendingServerRequests.get(msg.id);
    if (!entry) return;
    if (Object.prototype.hasOwnProperty.call(msg, "error")) {
      const rpcCode = isPlainObject(msg.error) && typeof msg.error.code === "number" ? msg.error.code : null;
      if (rpcCode === ERROR_CODES.cancelled) {
        entry.reject(abortError());
        return;
      }
      const message = isPlainObject(msg.error) ? safeErrorMessage(msg.error, "Client error") : "Client error";
      const err = new Error(message);
      err.rpcCode = rpcCode;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  }

  function handleNotification(method, params) {
    if (method === "session/cancel") {
      if (!isPlainObject(params) || typeof params.sessionId !== "string") return;
      const session = sessions.get(params.sessionId);
      if (session) cancelActivePrompt(session);
      return;
    }
    if (method === "$/cancel_request") {
      if (!isPlainObject(params)) return;
      const op = pendingOps.get(params.requestId);
      if (op) {
        if (op.cancelled) return;
        op.cancelled = true;
        if (pendingOps.get(params.requestId) === op) pendingOps.delete(params.requestId);
        if (inFlightRequests.get(params.requestId) === op) inFlightRequests.delete(params.requestId);
        if (typeof op.cancel === "function") {
          try {
            op.cancel();
          } catch {}
        }
        op.abort.abort();
        sendError(params.requestId, ERROR_CODES.cancelled, "Request cancelled");
        return;
      }
      const creation = pendingClientRequests.get(params.requestId);
      if (creation && !creation.cancelled) {
        creation.cancelled = true;
        creation.abort.abort();
        closeCreationResources(creation);
        return;
      }
      const entry = pendingServerRequests.get(params.requestId);
      if (entry) entry.reject(abortError());
      return;
    }
  }

  function approvalToolCall(request) {
    const metadata = isPlainObject(request.metadata) ? request.metadata : {};
    const requestId = typeof request.requestId === "string" ? request.requestId : "";
    const toolCallId =
      typeof metadata.toolCallId === "string" && metadata.toolCallId
        ? metadata.toolCallId
        : "alma-approval-" + requestId;
    const command = typeof metadata.command === "string" && metadata.command.trim() ? metadata.command : null;
    const title =
      typeof request.title === "string" && request.title.trim()
        ? request.title
        : command || "Tool approval";
    const rawInput = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (value !== undefined) rawInput[key] = value;
    }
    if (command && !Object.prototype.hasOwnProperty.call(rawInput, "command")) rawInput.command = command;
    return { toolCallId, title, kind: "other", status: "pending", rawInput };
  }

  async function requestToolPermission(session, active, request, turnSignal) {
    if (active.cancelled || active.finished || active.controller.signal.aborted) return false;
    if (!isPlainObject(request)) return false;
    const toolCall = approvalToolCall(request);
    const signals = [active.controller.signal];
    if (turnSignal && typeof turnSignal.addEventListener === "function" && turnSignal !== active.controller.signal) signals.push(turnSignal);
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    try {
      const permission = await requestClient(
        "session/request_permission",
        {
          sessionId: session.id,
          toolCall,
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        },
        { signal, timeoutMs: timeouts.permissionMs }
      );
      if (active.cancelled || active.finished || active.controller.signal.aborted) return false;
      const outcome = isPlainObject(permission) ? permission.outcome : null;
      const decision = isPlainObject(outcome) ? outcome : {};
      return decision.outcome === "selected" && decision.optionId === "allow_once";
    } catch {
      return false;
    }
  }

  async function requestClientElicitation(session, active, request, turnSignal) {
    if (active.cancelled || active.finished || active.controller.signal.aborted) return { action: "cancel" };
    const params = buildElicitationParams(session.id, request);
    if (!params) return { action: "decline" };
    const signals = [active.controller.signal];
    if (turnSignal && typeof turnSignal.addEventListener === "function" && turnSignal !== active.controller.signal) signals.push(turnSignal);
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    try {
      const result = await requestClient("elicitation/create", params, { signal, timeoutMs: timeouts.permissionMs });
      if (active.cancelled || active.finished || active.controller.signal.aborted) return { action: "cancel" };
      if (!isPlainObject(result) || typeof result.action !== "string") return { action: "decline" };
      if (result.action === "accept") {
        let content = null;
        if (isPlainObject(result.content)) content = result.content;
        else if (isPlainObject(result.answers)) content = result.answers;
        else if (isPlainObject(result._meta) && isPlainObject(result._meta.lody) && isPlainObject(result._meta.lody.answers)) content = result._meta.lody.answers;
        return { action: "accept", ...(content ? { content } : {}) };
      }
      if (result.action === "decline" || result.action === "cancel") return { action: result.action };
      return { action: "decline" };
    } catch {
      return { action: "decline" };
    }
  }

  async function executeToolCommand(session, active, emit, tool, args) {
    const toolCallId = "tool-" + randomUUID();
    const title = "Call tool " + tool.qualifiedName;
    const toolCall = { toolCallId, title, kind: "other", status: "pending", rawInput: args };
    await emit({ sessionUpdate: "tool_call", ...toolCall });
    if (active.cancelled) {
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
      return "cancelled";
    }
    let permission;
    try {
      permission = await requestClient("session/request_permission", {
        sessionId: session.id,
        toolCall: { toolCallId, title, kind: "other", status: "pending", rawInput: args },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      }, { signal: active.controller.signal, timeoutMs: timeouts.permissionMs });
    } catch (err) {
      if (active.cancelled || active.controller.signal.aborted || (err && (err.name === "AbortError" || err.code === "cancelled" || err.rpcCode === ERROR_CODES.cancelled))) {
        await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
        return "cancelled";
      }
      if (err && err.code === "timeout") {
        await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Permission request timed out")] });
        await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " was not executed: permission request timed out." } });
        return active.cancelled ? "cancelled" : "end_turn";
      }
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Permission request failed")] });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " was not executed: permission request failed." } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    const outcome = isPlainObject(permission) ? permission.outcome : null;
    const decision = isPlainObject(outcome) ? outcome : {};
    if (decision.outcome === "cancelled") {
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Permission cancelled")] });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " was not executed: permission cancelled." } });
      return "cancelled";
    }
    if (decision.outcome !== "selected" || decision.optionId !== "allow_once") {
      const reason = decision.outcome === "selected" ? "permission denied" : "invalid permission response";
      const label = decision.outcome === "selected" ? "Permission denied" : "Invalid permission response";
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(label)] });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " was not executed: " + reason + "." } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    if (active.cancelled) {
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
      return "cancelled";
    }
    await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
    let result;
    try {
      result = await session.mcp.callTool(tool, args, { timeoutMs: timeouts.toolMs, signal: active.controller.signal });
    } catch (err) {
      if (active.cancelled || active.controller.signal.aborted || (err && (err.name === "AbortError" || err.code === "cancelled" || err.rpcCode === ERROR_CODES.cancelled))) {
        await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
        return "cancelled";
      }
      const message = err && err.code === "timeout" ? "Tool call timed out" : safeErrorMessage(err, "Tool call failed");
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(message)] });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " failed: " + message } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    if (active.cancelled) {
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
      return "cancelled";
    }
    const output = mapMcpContent(result);
    if (isPlainObject(result) && result.isError) {
      const message = output || "Tool returned an error";
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(message)] });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " failed: " + message } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    const text = output || "Tool completed with no output";
    await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [toolTextContent(text)] });
    await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tool " + tool.qualifiedName + " result:\n" + text } });
    return active.cancelled ? "cancelled" : "end_turn";
  }

  async function runCommand(session, active, emit, command) {
    if (active.cancelled) return "cancelled";
    if (command.kind === "list") {
      const lines = session.mcp.tools.length === 0
        ? "No tools available in this session."
        : session.mcp.tools.map((tool) => "- " + tool.qualifiedName + (tool.description ? ": " + tool.description : "")).join("\n");
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: lines } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    if (command.kind === "usage") {
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Usage: /tools or /tool <tool-name> [json-object-arguments]" } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    if (command.kind === "badArgs") {
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Invalid JSON arguments for /tool " + command.toolName + ". Usage: /tool <tool-name> [json-object-arguments]" } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    const resolved = session.mcp.resolveTool(command.toolName);
    if (resolved.error) {
      const message = resolved.error === "ambiguous"
        ? "Tool name \"" + command.toolName + "\" is ambiguous. Use a qualified name from /tools."
        : "Unknown tool: " + command.toolName + ". Use /tools to list available tools.";
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } });
      return active.cancelled ? "cancelled" : "end_turn";
    }
    return await executeToolCommand(session, active, emit, resolved.tool, command.args);
  }

  async function handlePrompt(params, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    const session = sessions.get(params.sessionId);
    if (!session || session.closed) throw new RpcError(ERROR_CODES.notFound, "Session not found", { sessionId: params.sessionId });
    if (session.activePrompt) throw new RpcError(ERROR_CODES.invalidRequest, "Session already has an active prompt");
    const goalControl = parseGoalPromptMeta(params._meta);
    let goalAdopt = false;
    if (goalControl) {
      if (typeof session.session.goalControl !== "function") {
        throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/session/goal");
      }
      let applied;
      try {
        applied = await session.session.goalControl({
          action: goalControl.action,
          ...(goalControl.objective !== undefined ? { objective: goalControl.objective } : {}),
          signal: op ? op.abort.signal : undefined,
        });
      } catch (err) {
        const mapped = backendErrorOf(err);
        if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
          throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
        }
        throw mapped;
      }
      goalAdopt = isPlainObject(applied) && applied.started === true && typeof session.session.adoptGoalTurn === "function";
      if (!goalAdopt) return { stopReason: "end_turn" };
    }
    if (op) op.cancel = () => cancelActivePrompt(session);
    let parsed = null;
    if (!goalAdopt) {
      try {
        parsed = session.backend
          ? Object.assign({ sessionId: params.sessionId }, parsePromptBlocks(params.prompt, negotiated.promptCapabilities))
          : parsePrompt(params);
      } catch (err) {
        throw backendErrorOf(err);
      }
    }
    const controller = new AbortController();
    const active = {
      controller,
      cancelled: false,
      finished: false,
      sessionActive: false,
      updateChain: Promise.resolve(),
    };
    session.activePrompt = active;
    const emit = (update) => {
      if (active.finished) return Promise.resolve();
      active.updateChain = active.updateChain.then(async () => {
        if (active.finished) return;
        if (!isPlainObject(update) || typeof update.sessionUpdate !== "string") {
          throw new TypeError("Invalid session update");
        }
        await sendSessionUpdate(session, update);
      });
      active.updateChain.catch(() => {});
      return active.updateChain;
    };
    const onUpdate = (update) => emit(update);
    const requestElicitation = clientCapabilities.elicitationForm
      ? (request, turnSignal) => requestClientElicitation(session, active, request, turnSignal)
      : undefined;
    let stopReason = "end_turn";
    let failure = null;
    let result;
    try {
      if (goalAdopt) {
        active.sessionActive = true;
        result = await session.session.adoptGoalTurn({
          signal: controller.signal,
          onUpdate: (update) => {
            const clean = session.updateFilter(update);
            return clean ? emit(clean) : Promise.resolve();
          },
          onNotification: (method, notifyParams) => sendLodyNotification(session, method, notifyParams),
          requestPermission: (request, turnSignal) => requestToolPermission(session, active, request, turnSignal),
          ...(requestElicitation ? { requestElicitation } : {}),
        });
      } else {
        const command = parseSlashCommand(parsed.blocks, parsed.text);
        if (command) {
          stopReason = await runCommand(session, active, emit, command);
        } else {
          active.sessionActive = true;
          try {
            if (session.backend) {
              const filter = session.updateFilter;
              result = await session.session.prompt({
                text: parsed.text,
                blocks: parsed.blocks,
                signal: controller.signal,
                onUpdate: (update) => {
                  const clean = filter(update);
                  return clean ? emit(clean) : Promise.resolve();
                },
                onNotification: (method, notifyParams) => sendLodyNotification(session, method, notifyParams),
                requestPermission: (request, turnSignal) => requestToolPermission(session, active, request, turnSignal),
                ...(requestElicitation ? { requestElicitation } : {}),
              });
            } else {
              result = await session.session.prompt({ text: parsed.text, signal: controller.signal, onUpdate });
            }
          } catch (err) {
            if (active.cancelled || controller.signal.aborted) {
              result = { stopReason: "cancelled" };
            } else {
              throw backendErrorOf(err);
            }
          }
        }
      }
      if (result !== undefined) {
        if (active.cancelled) {
          stopReason = "cancelled";
        } else if (!isPlainObject(result) || typeof result.stopReason !== "string") {
          throw new RpcError(ERROR_CODES.internal, "Invalid prompt result from session");
        } else if (!STOP_REASONS.has(result.stopReason)) {
          throw new RpcError(ERROR_CODES.internal, "Invalid stop reason from session");
        } else {
          stopReason = result.stopReason;
        }
      }
    } catch (err) {
      if (active.cancelled || controller.signal.aborted) {
        stopReason = "cancelled";
      } else {
        failure = err;
      }
    }
    await active.updateChain.catch(() => {});
    if (active.cancelled) stopReason = "cancelled";
    active.finished = true;
    if (session.activePrompt === active) session.activePrompt = null;
    if (failure) throw failure;
    return { stopReason };
  }

  function sendLodyNotification(session, method, params) {
    if (!session.backend || !isPlainObject(params) || params.sessionId !== session.id) return Promise.resolve();
    const capability = LODY_NOTIFICATIONS.get(method);
    if (!capability) return Promise.resolve();
    if (!negotiated || !negotiated.lody || !negotiated.lody[capability]) return Promise.resolve();
    let sanitized;
    if (method === "_lody/session/prompt_suggestion") {
      const result = params.result;
      if (!isPlainObject(result)) return Promise.resolve();
      if (result.type !== "completed" && result.type !== "failed") return Promise.resolve();
      sanitized = { sessionId: session.id, result: { type: result.type } };
      if (result.type === "completed") {
        if (result.text !== null && typeof result.text !== "string") return Promise.resolve();
        sanitized.result.text = result.text;
      }
      if (typeof params.suggestionId === "string") sanitized.suggestionId = params.suggestionId;
      if (typeof params.sourceTurnId === "string") sanitized.sourceTurnId = params.sourceTurnId;
    } else if (method === "_lody/subagents/event") {
      if (params.version !== 1 || typeof params.runId !== "string" || !params.runId) return Promise.resolve();
      if (params.type !== "snapshot" && params.type !== "progress" && params.type !== "output") return Promise.resolve();
      if (params.type === "snapshot") {
        const snapshot = params.snapshot;
        if (!isPlainObject(snapshot)) return Promise.resolve();
        if (!["pending", "running", "completed", "failed", "cancelled", "unknown"].includes(snapshot.state)) return Promise.resolve();
        const support = snapshot.support;
        if (
          !isPlainObject(support) ||
          !Array.isArray(support.stream) ||
          !support.stream.every((item) => item === "text" || item === "thought" || item === "tool" || item === "plan") ||
          typeof support.progress !== "boolean" ||
          typeof support.cancel !== "boolean" ||
          (support.outputRead !== "none" && support.outputRead !== "live_tail" && support.outputRead !== "final_tail")
        ) {
          return Promise.resolve();
        }
        sanitized = { version: 1, sessionId: session.id, runId: params.runId, type: "snapshot", snapshot };
      } else if (params.type === "progress") {
        if (!isPlainObject(params.progress)) return Promise.resolve();
        sanitized = { version: 1, sessionId: session.id, runId: params.runId, type: "progress", progress: params.progress };
      } else {
        if (!isPlainObject(params.update) || typeof params.update.sessionUpdate !== "string") return Promise.resolve();
        sanitized = { version: 1, sessionId: session.id, runId: params.runId, type: "output", update: params.update };
        if (typeof params.nativeTurnId === "string") sanitized.nativeTurnId = params.nativeTurnId;
        if (typeof params.messageId === "string") sanitized.messageId = params.messageId;
      }
    } else if (method === "_lody/session/usage_update") {
      const usage = normalizeModelUsage(params.usage);
      if (!usage) return Promise.resolve();
      sanitized = { sessionId: session.id, usage };
      if (params.modelUsage !== undefined) {
        const modelUsage = normalizeModelUsageMap(params.modelUsage);
        if (!modelUsage) return Promise.resolve();
        sanitized.modelUsage = modelUsage;
      }
      if (params.delta !== undefined) {
        if (!isPlainObject(params.delta)) return Promise.resolve();
        const deltaUsage = normalizeModelUsage(params.delta.usage);
        const deltaModelUsage = normalizeModelUsageMap(params.delta.modelUsage);
        if (!deltaUsage || !deltaModelUsage) return Promise.resolve();
        sanitized.delta = { usage: deltaUsage, modelUsage: deltaModelUsage };
      }
      const scopeId = normalizeUsageScopeId(params);
      if (scopeId !== undefined) sanitized._meta = { lody: { usageScopeId: scopeId } };
    } else if (method === "_lody/session/activity_update") {
      if (params.version !== 1) return Promise.resolve();
      if (params.state !== "idle" && params.state !== "running" && params.state !== "requires_action") return Promise.resolve();
      if (typeof params.backgroundTaskCount !== "number" || !Number.isSafeInteger(params.backgroundTaskCount) || params.backgroundTaskCount < 0) return Promise.resolve();
      sanitized = { version: 1, sessionId: session.id, state: params.state, backgroundTaskCount: params.backgroundTaskCount };
    } else {
      if (!Array.isArray(params.rateLimits)) return Promise.resolve();
      sanitized = { sessionId: session.id, rateLimits: params.rateLimits };
    }
    return sendFrame({ jsonrpc: "2.0", method, params: sanitized }).catch(() => {});
  }

  function attachSessionSink(session) {
    if (!session || session.closed || session.sinkAttached) return;
    if (typeof session.session.setEventSink !== "function") return;
    session.sinkAttached = true;
    try {
      session.session.setEventSink({
        update: (update) => {
          if (session.closed || sessions.get(session.id) !== session) return;
          if (!isPlainObject(update) || typeof update.sessionUpdate !== "string") return;
          const clean = session.updateFilter(update);
          if (!clean) return;
          sendSessionUpdate(session, clean).catch(() => {});
        },
        notification: (method, notifyParams) => {
          if (session.closed || sessions.get(session.id) !== session) return;
          sendLodyNotification(session, method, notifyParams);
        },
      });
    } catch {}
  }

  async function handleOpenSession(action, params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    if (typeof params.cwd !== "string" || !params.cwd || !isAbsolute(params.cwd)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: cwd must be an absolute path");
    }
    if (action !== "new" && (typeof params.sessionId !== "string" || !params.sessionId)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if ((action === "new" || action === "load") && !Array.isArray(params.mcpServers)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: mcpServers");
    }
    const rawServers = params.mcpServers === undefined || params.mcpServers === null ? [] : params.mcpServers;
    if (!Array.isArray(rawServers)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: mcpServers");
    if (params.additionalDirectories !== undefined && params.additionalDirectories !== null && (!Array.isArray(params.additionalDirectories) || params.additionalDirectories.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: additionalDirectories");
    }
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: systemPrompt");
    }
    if (params.configOptions !== undefined && params.configOptions !== null && (!Array.isArray(params.configOptions) || params.configOptions.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: configOptions");
    }
    if (params._meta !== undefined && params._meta !== null && !isPlainObject(params._meta)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta");
    }
    const lodyMeta = isPlainObject(params._meta) && isPlainObject(params._meta.lody) ? params._meta.lody : {};
    const initialConfig = normalizeLodySessionConfig(lodyMeta.sessionConfig);
    const requestedTurnId = action === "fork" ? normalizeLodyForkAtTurn(lodyMeta.forkAtTurn) : null;
    const worktreeProject = normalizeLodyWorktreeProject(lodyMeta.worktreeProject);
    validateWorktreeProjectPath(worktreeProject);
    const turnId = requestedTurnId && negotiated.lody && negotiated.lody.forkAtTurn ? requestedTurnId : null;
    if (closing || inputEnded) throw new RpcError(ERROR_CODES.cancelled, "Server is closing");
    if (action === "load" || action === "resume") {
      if (sessions.has(params.sessionId)) throw new RpcError(ERROR_CODES.invalidRequest, "Session is already active");
      if (pendingOpens.has(params.sessionId)) throw new RpcError(ERROR_CODES.invalidRequest, "Session is already being opened");
    }
    const sessionId = action === "new" || action === "fork" ? randomUUID() : params.sessionId;
    const openToken = {};
    const tracksPendingOpen = action === "load" || action === "resume";
    if (tracksPendingOpen) pendingOpens.set(params.sessionId, openToken);
    const abort = new AbortController();
    const creation = { abort, closed: false, cancelled: false, mcp: null, connectPromise: null, resourceClose: null, record: null };
    pendingCreations.add(creation);
    const releasePendingOpen = () => {
      if (tracksPendingOpen && pendingOpens.get(params.sessionId) === openToken) pendingOpens.delete(params.sessionId);
    };
    const discardRecord = (record) => {
      if (!record) return Promise.resolve();
      if (sessions.get(record.id) === record) sessions.delete(record.id);
      return closeSession(record).catch(() => {});
    };
    if (op) {
      op.cancel = () => {
        creation.cancelled = true;
        releasePendingOpen();
        abort.abort();
        closeCreationResources(creation);
        discardRecord(creation.record);
      };
    }
    try {
      let mcp;
      try {
        creation.connectPromise = connectMcpServers(rawServers, {
          cwd: params.cwd,
          handshakeTimeoutMs: timeouts.mcpMs,
          signal: abort.signal,
        });
        mcp = await creation.connectPromise;
      } catch (err) {
        if (creation.cancelled || closing || inputEnded) {
          throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
        }
        if (err instanceof McpError && (err.code === "unsupported_transport" || err.code === "invalid_params")) {
          throw new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid MCP server"));
        }
        throw new RpcError(ERROR_CODES.internal, safeErrorMessage(err, "Failed to start MCP servers"));
      }
      creation.mcp = mcp;
      if (creation.cancelled || closing || inputEnded) {
        await closeCreationResources(creation);
        throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
      }
      const openArgs = { action, sessionId, cwd: params.cwd, signal: abort.signal };
      if (Object.keys(initialConfig).length > 0) openArgs.initialConfig = initialConfig;
      if (action === "fork") {
        openArgs.sourceSessionId = params.sessionId;
      }
      if (turnId) openArgs.turnId = turnId;
      let session;
      const openPromise = Promise.resolve().then(() => backend.openSession(openArgs));
      try {
        session = await raceWithAbort(openPromise, abort.signal);
      } catch (err) {
        if (err === ABORTED) {
          openPromise.then((late) => {
            if (late && typeof late === "object") closeResources(late, null).catch(() => {});
          }, () => {});
          await closeCreationResources(creation);
          throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
        }
        await closeResources(null, mcp);
        if (creation.cancelled || closing || inputEnded) throw new RpcError(ERROR_CODES.cancelled, "Request cancelled");
        const mapped = backendErrorOf(err);
        if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound && action !== "new") {
          throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
        }
        throw mapped;
      }
      if (creation.cancelled || closing || inputEnded || abort.signal.aborted) {
        await closeResources(session, mcp);
        throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
      }
      if (!session || typeof session.prompt !== "function" || typeof session.cancel !== "function" || typeof session.close !== "function") {
        await closeResources(session && typeof session.close === "function" ? session : null, mcp);
        throw new RpcError(ERROR_CODES.internal, "Invalid session object");
      }
      const configOptions = normalizeConfigOptions(session.configOptions, clientCapabilities.booleanConfigOptions);
      const record = {
        id: sessionId,
        cwd: params.cwd,
        session,
        mcp,
        abort,
        activePrompt: null,
        closed: false,
        closePromise: null,
        backend: true,
        configOptionsSupported: configOptions.length > 0,
        updateFilter: createUpdateFilter({ clientCapabilities }),
      };
      sessions.set(sessionId, record);
      creation.record = record;
      if (action === "load" && Array.isArray(session.replay)) {
        for (const update of session.replay) {
          if (creation.cancelled || abort.signal.aborted || closing || inputEnded || record.closed) break;
          if (isPlainObject(update) && update.sessionUpdate === "notice") continue;
          const clean = record.updateFilter(update);
          if (!clean) continue;
          try {
            await raceWithAbort(sendSessionUpdate(record, clean), abort.signal);
          } catch (err) {
            if (err === ABORTED) break;
            throw err;
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      if (creation.cancelled || abort.signal.aborted || closing || inputEnded) {
        await discardRecord(record);
        throw new RpcError(ERROR_CODES.cancelled, creation.cancelled ? "Request cancelled" : "Server is closing");
      }
      const result = action === "new" || action === "fork" ? { sessionId } : {};
      if (configOptions.length > 0) result.configOptions = configOptions;
      return result;
    } finally {
      pendingCreations.delete(creation);
      releasePendingOpen();
    }
  }

  async function handleListSessions(params, requestId, op) {
    requireInitialized();
    if (params !== undefined && params !== null && !isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    const input = isPlainObject(params) ? params : {};
    const args = {};
    if (input.cwd !== undefined && input.cwd !== null) {
      if (typeof input.cwd !== "string" || !isAbsolute(input.cwd)) {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: cwd must be an absolute path");
      }
      args.cwd = input.cwd;
    }
    if (input.cursor !== undefined && input.cursor !== null) {
      if (typeof input.cursor !== "string" || !input.cursor) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: cursor");
      args.cursor = input.cursor;
    }
    if (op) args.signal = op.abort.signal;
    let listed;
    try {
      listed = await backend.listSessions(args);
    } catch (err) {
      throw backendErrorOf(err);
    }

    if (!isPlainObject(listed) || !Array.isArray(listed.sessions)) {
      throw new RpcError(ERROR_CODES.internal, "Invalid session list from backend");
    }
    const list = [];
    for (const item of listed.sessions) {
      if (!isPlainObject(item)) continue;
      if (typeof item.sessionId !== "string" || !item.sessionId) continue;
      if (typeof item.cwd !== "string" || !isAbsolute(item.cwd)) continue;
      const next = { sessionId: item.sessionId, cwd: item.cwd };
      if (typeof item.title === "string") next.title = item.title;
      if (typeof item.updatedAt === "string") next.updatedAt = item.updatedAt;
      list.push(next);
    }
    const result = { sessions: list };
    if (typeof listed.nextCursor === "string" && listed.nextCursor) result.nextCursor = listed.nextCursor;
    return result;
  }

  async function handleSetConfigOption(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.configId !== "string" || !params.configId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: configId");
    }
    const record = sessions.get(params.sessionId);
    if (!record || record.closed) throw new RpcError(ERROR_CODES.notFound, "Session not found", { sessionId: params.sessionId });
    if (!record.configOptionsSupported) {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/set_config_option");
    }
    if (typeof record.session.setConfigOption !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/set_config_option");
    }
    let value;
    if (params.type === "boolean") {
      if (!clientCapabilities.booleanConfigOptions || typeof params.value !== "boolean") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: boolean config option value");
      }
      value = params.value;
    } else {
      if (params.type !== undefined && params.type !== null && typeof params.type !== "string") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: config option type");
      }
      if (typeof params.value !== "string") throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: config option value");
      value = params.value;
    }
    let result;
    try {
      result = await record.session.setConfigOption({ configId: params.configId, value, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result) || !Array.isArray(result.configOptions)) {
      throw new RpcError(ERROR_CODES.internal, "Invalid config options result from session");
    }
    return { configOptions: normalizeConfigOptions(result.configOptions, clientCapabilities.booleanConfigOptions) };
  }

  async function handleSetTitle(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.title !== "string" || params.title.trim().length === 0) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: title");
    }
    const record = sessions.get(params.sessionId);
    let result;
    if (record && !record.closed) {
      if (typeof record.session.setTitle !== "function") {
        throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/set_title");
      }
      try {
        result = await record.session.setTitle({ title: params.title, signal: op ? op.abort.signal : undefined });
      } catch (err) {
        const mapped = backendErrorOf(err);
        if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
          throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
        }
        throw mapped;
      }
    } else {
      if (typeof backend.setTitle !== "function") {
        throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/set_title");
      }
      try {
        result = await backend.setTitle({ sessionId: params.sessionId, title: params.title, signal: op ? op.abort.signal : undefined });
      } catch (err) {
        const mapped = backendErrorOf(err);
        if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
          throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
        }
        throw mapped;
      }
    }
    if (!isPlainObject(result) || typeof result.title !== "string") {
      throw new RpcError(ERROR_CODES.internal, "Invalid title result from session");
    }
    return { title: result.title };
  }

  function requireClosedForArchive(params, action) {
    const session = isPlainObject(params) && typeof params.sessionId === "string" ? sessions.get(params.sessionId) : null;
    if (session && !session.closed) {
      throw new RpcError(ERROR_CODES.invalidRequest, "Session is still active on this connection; close it before " + action);
    }
  }

  async function handleArchive(params, archived, requestId, op, closeActive) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof backend.setArchived !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/archive");
    }
    if (closeActive && archived) {
      const record = sessions.get(params.sessionId);
      if (record) {
        if (sessions.get(params.sessionId) === record) sessions.delete(params.sessionId);
        await closeSession(record).catch(() => {});
      }
    }
    try {
      await backend.setArchived({ sessionId: params.sessionId, archived, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    return {};
  }

  async function handleDeleteSession(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof backend.deleteSession !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/delete");
    }
    const record = sessions.get(params.sessionId);
    try {
      await backend.deleteSession({ sessionId: params.sessionId, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (record) {
      if (sessions.get(params.sessionId) === record) sessions.delete(params.sessionId);
      await closeSession(record).catch(() => {});
    }
    return {};
  }

  async function handleSessionStatus(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof backend.getSessionStatus !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/status");
    }
    let result;
    try {
      result = await backend.getSessionStatus({ sessionId: params.sessionId, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result) || typeof result.status !== "string" || !result.status) {
      throw new RpcError(ERROR_CODES.internal, "Invalid session status from backend");
    }
    return { status: result.status };
  }

  async function handleSessionOptions(params, requestId, op) {
    requireInitialized();
    if (params !== undefined && params !== null && !isPlainObject(params)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    }
    const input = isPlainObject(params) ? params : {};
    if (input.cwd !== undefined && input.cwd !== null && (typeof input.cwd !== "string" || !isAbsolute(input.cwd))) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: cwd must be an absolute path");
    }
    if (input.additionalDirectories !== undefined && input.additionalDirectories !== null && (!Array.isArray(input.additionalDirectories) || input.additionalDirectories.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: additionalDirectories");
    }
    if (input.sessionId !== undefined && input.sessionId !== null && (typeof input.sessionId !== "string" || !input.sessionId)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof backend.getSessionOptions !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/options");
    }
    let result;
    try {
      result = await backend.getSessionOptions({
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
        ...(typeof input.sessionId === "string" ? { sessionId: input.sessionId } : {}),
        signal: op ? op.abort.signal : undefined,
      });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, typeof input.sessionId === "string" ? { sessionId: input.sessionId } : undefined);
      }
      throw mapped;
    }
    if (!isPlainObject(result) || !Array.isArray(result.configOptions)) {
      throw new RpcError(ERROR_CODES.internal, "Invalid session options from backend");
    }
    return { configOptions: normalizeConfigOptions(result.configOptions, clientCapabilities.booleanConfigOptions) };
  }

  async function handleSetModel(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.modelId !== "string" || !params.modelId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: modelId");
    }
    const record = sessions.get(params.sessionId);
    if (!record || record.closed) throw new RpcError(ERROR_CODES.notFound, "Session not found", { sessionId: params.sessionId });
    if (typeof record.session.setConfigOption !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: session/set_model");
    }
    try {
      await record.session.setConfigOption({ configId: "model", value: params.modelId, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    return {};
  }

  async function handleGoal(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    const action = params.action;
    if (action !== "set" && action !== "pause" && action !== "resume" && action !== "clear") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: action");
    }
    if (params.objective !== undefined && typeof params.objective !== "string") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: objective");
    }
    if (action === "set" && (typeof params.objective !== "string" || !params.objective.trim())) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: objective");
    }
    if (typeof backend.goalControl !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/session/goal");
    }
    let result;
    try {
      result = await backend.goalControl({
        sessionId: params.sessionId,
        action,
        ...(params.objective !== undefined ? { objective: params.objective } : {}),
        signal: op ? op.abort.signal : undefined,
      });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result)) throw new RpcError(ERROR_CODES.internal, "Invalid goal result from backend");
    let goal = null;
    if (result.goal !== null && result.goal !== undefined) {
      goal = normalizeGoalSnapshot(result.goal);
      if (goal === undefined) throw new RpcError(ERROR_CODES.internal, "Invalid goal snapshot from backend");
    }
    return { goal };
  }

  async function handleSteer(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.steerId !== "string" || !params.steerId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: steerId");
    }
    if (!Array.isArray(params.prompt) || params.prompt.length === 0) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: prompt");
    }
    const texts = [];
    for (const block of params.prompt) {
      if (!isPlainObject(block) || typeof block.type !== "string") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: content block");
      }
      if (block.type !== "text" || typeof block.text !== "string") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: text block");
      }
      texts.push(block.text);
    }
    const text = texts.join("\n");
    if (!text.trim()) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: prompt");
    if (typeof backend.steer !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/session/steer");
    }
    let result;
    try {
      result = await backend.steer({ sessionId: params.sessionId, text, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result) || (result.outcome !== "injected" && result.outcome !== "failed")) {
      throw new RpcError(ERROR_CODES.internal, "Invalid steer result from backend");
    }
    return { outcome: result.outcome };
  }

  async function handleHistoryRead(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof backend.readSessionHistory !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/session/history/read");
    }
    let history;
    try {
      history = await backend.readSessionHistory({ sessionId: params.sessionId, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(history) || !Array.isArray(history.updates)) {
      throw new RpcError(ERROR_CODES.internal, "Invalid session history from backend");
    }
    const filter = createUpdateFilter({ clientCapabilities });
    for (const raw of history.updates) {
      if (op && op.abort.signal.aborted) throw new RpcError(ERROR_CODES.cancelled, "Request cancelled");
      const clean = filter(raw);
      if (!clean) continue;
      await sendFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: clean } });
    }
    return {};
  }

  async function handleSubagentsList(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (params.activeOnly !== undefined && typeof params.activeOnly !== "boolean") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: activeOnly");
    }
    if (typeof backend.listSubagents !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/subagents/list");
    }
    let result;
    try {
      result = await backend.listSubagents({
        sessionId: params.sessionId,
        ...(params.activeOnly !== undefined ? { activeOnly: params.activeOnly } : {}),
        signal: op ? op.abort.signal : undefined,
      });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result) || !Array.isArray(result.tasks)) {
      throw new RpcError(ERROR_CODES.internal, "Invalid subagent list from backend");
    }
    const tasks = [];
    for (const raw of result.tasks) {
      const task = normalizeSubagentTask(raw);
      if (task) tasks.push(task);
    }
    return { tasks };
  }

  async function handleSubagentsCancel(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.taskId !== "string" || !params.taskId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: taskId");
    }
    if (params.reason !== undefined && typeof params.reason !== "string") {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: reason");
    }
    if (typeof backend.cancelSubagent !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/subagents/cancel");
    }
    try {
      await backend.cancelSubagent({
        sessionId: params.sessionId,
        taskId: params.taskId,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        signal: op ? op.abort.signal : undefined,
      });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    return {};
  }

  async function handleSubagentsOutput(params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params) || typeof params.sessionId !== "string" || !params.sessionId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: sessionId");
    }
    if (typeof params.taskId !== "string" || !params.taskId) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: taskId");
    }
    if (params.tail !== undefined && (typeof params.tail !== "number" || !Number.isSafeInteger(params.tail) || params.tail <= 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: tail");
    }
    if (typeof backend.readSubagentOutput !== "function") {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: _lody/subagents/output");
    }
    let result;
    try {
      result = await backend.readSubagentOutput({
        sessionId: params.sessionId,
        taskId: params.taskId,
        ...(params.tail !== undefined ? { tail: params.tail } : {}),
        signal: op ? op.abort.signal : undefined,
      });
    } catch (err) {
      const mapped = backendErrorOf(err);
      if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
        throw new RpcError(mapped.code, mapped.message, { sessionId: params.sessionId });
      }
      throw mapped;
    }
    if (!isPlainObject(result) || typeof result.output !== "string") {
      throw new RpcError(ERROR_CODES.internal, "Invalid subagent output from backend");
    }
    return { output: result.output };
  }

  function requireCapability(enabled, method) {
    if (!enabled) throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + method);
  }

  function capabilityState() {
    return negotiated ? negotiated : { capabilities: legacyCapabilities() };
  }

  function dispatchRequest(method, params, id, op) {
    if (method === "initialize") return handleInitialize(params);
    if (!KNOWN_REQUEST_METHODS.has(method)) throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + method);
    requireInitialized();
    const state = capabilityState();
    const capabilities = state.capabilities ? state.capabilities : legacyCapabilities();
    switch (method) {
      case "session/new":
        return useBackend ? handleOpenSession("new", params, id, op) : handleNewSession(params, id, op);
      case "session/load":
        requireCapability(useBackend && capabilities.loadSession === true, method);
        return handleOpenSession("load", params, id, op);
      case "session/resume":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.resume), method);
        return handleOpenSession("resume", params, id, op);
      case "session/fork":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.fork), method);
        return handleOpenSession("fork", params, id, op);
      case "session/list":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.list), method);
        return handleListSessions(params, id, op);
      case "session/delete":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.delete), method);
        return handleDeleteSession(params, id, op);
      case "session/status":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.status), method);
        return handleSessionStatus(params, id, op);
      case "session/options":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.options), method);
        return handleSessionOptions(params, id, op);
      case "session/set_config_option":
        requireCapability(useBackend, method);
        return handleSetConfigOption(params, id, op);
      case "session/set_model":
        requireCapability(useBackend, method);
        return handleSetModel(params, id, op);
      case "session/set_title":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.title), method);
        return handleSetTitle(params, id, op);
      case "session/archive":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.archive), method);
        return handleArchive(params, true, id, op, true);
      case "session/unarchive":
        requireCapability(useBackend && Boolean(capabilities.sessionCapabilities && capabilities.sessionCapabilities.archive), method);
        return handleArchive(params, false, id, op, false);
      case "_lody/session/archive":
        requireCapability(useBackend && Boolean(state.lody && state.lody.sessionArchive), method);
        requireClosedForArchive(params, "archiving");
        return handleArchive(params, true, id, op);
      case "_lody/session/unarchive":
        requireCapability(useBackend && Boolean(state.lody && state.lody.sessionArchive), method);
        requireClosedForArchive(params, "restoring");
        return handleArchive(params, false, id, op);
      case "_lody/session/goal":
        requireCapability(useBackend && Boolean(state.lody && state.lody.goal), method);
        return handleGoal(params, id, op);
      case "_lody/session/steer":
        requireCapability(useBackend && Boolean(state.lody && state.lody.steering && state.lody.steering.transport === "request"), method);
        return handleSteer(params, id, op);
      case "_lody/session/history/read":
        requireCapability(useBackend && Boolean(state.lody && state.lody.sessionHistory), method);
        return handleHistoryRead(params, id, op);
      case "_lody/subagents/list":
        requireCapability(useBackend && Boolean(state.lody && state.lody.subagents && state.lody.subagents.list), method);
        return handleSubagentsList(params, id, op);
      case "_lody/subagents/cancel":
        requireCapability(useBackend && Boolean(state.lody && state.lody.subagents && state.lody.subagents.cancel), method);
        return handleSubagentsCancel(params, id, op);
      case "_lody/subagents/output":
        requireCapability(useBackend && Boolean(state.lody && state.lody.subagents && state.lody.subagents.output), method);
        return handleSubagentsOutput(params, id, op);
      case "session/prompt":
        return handlePrompt(params, op);
      case "session/close":
        return handleCloseSession(params);
      default:
        throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + method);
    }
  }

  function handleRequest(method, params, id) {
    if (inFlightRequests.has(id)) {
      sendError(id, ERROR_CODES.invalidRequest, "Invalid Request: duplicate request id");
      return;
    }
    const op = { cancelled: false, abort: new AbortController(), cancel: null };
    inFlightRequests.set(id, op);
    pendingOps.set(id, op);
    const finish = () => {
      if (inFlightRequests.get(id) === op) inFlightRequests.delete(id);
      if (pendingOps.get(id) === op) pendingOps.delete(id);
    };
    let promise;
    try {
      promise = dispatchRequest(method, params, id, op);
    } catch (err) {
      finish();
      respondError(id, err);
      return;
    }
    Promise.resolve(promise).then(async (result) => {
      if (op.cancelled) {
        finish();
        return;
      }
      await sendResult(id, result);
      finish();
      if (
        method === "_lody/session/steer" &&
        isPlainObject(result) &&
        result.outcome === "injected" &&
        isPlainObject(params) &&
        typeof params.sessionId === "string" &&
        typeof params.steerId === "string"
      ) {
        await sendFrame({
          jsonrpc: "2.0",
          method: "_lody/session/steer_applied",
          params: { sessionId: params.sessionId, steerId: params.steerId },
        }).catch(() => {});
      }
      const opensSession = method === "session/new" || method === "session/load" || method === "session/resume" || method === "session/fork";
      let sessionId = result && typeof result.sessionId === "string" ? result.sessionId : null;
      if (!sessionId && opensSession && isPlainObject(params) && typeof params.sessionId === "string") sessionId = params.sessionId;
      if (opensSession && sessionId) {
        const session = sessions.get(sessionId);
        if (session && !session.closed) {
          await sendSessionUpdate(session, {
            sessionUpdate: "available_commands_update",
            availableCommands: AVAILABLE_COMMANDS,
          }).catch(() => {});
          attachSessionSink(session);
        }
      }
    }, (err) => {
      finish();
      if (op.cancelled) return;
      respondError(id, err);
    });
  }

  function processLine(line) {
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, ERROR_CODES.parse, "Parse error");
      return;
    }
    if (!isPlainObject(msg)) {
      sendError(null, ERROR_CODES.invalidRequest, "Invalid Request");
      return;
    }
    if (msg.jsonrpc !== "2.0") {
      sendError(isValidId(msg.id) ? msg.id : null, ERROR_CODES.invalidRequest, "Invalid Request");
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    if (typeof msg.method !== "string") {
      if (hasId && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"))) {
        handleClientResponse(msg);
        return;
      }
      sendError(hasId && isValidId(msg.id) ? msg.id : null, ERROR_CODES.invalidRequest, "Invalid Request");
      return;
    }
    if (hasId && !isValidId(msg.id)) {
      sendError(null, ERROR_CODES.invalidRequest, "Invalid Request");
      return;
    }
    if (!hasId) {
      handleNotification(msg.method, msg.params);
      return;
    }
    handleRequest(msg.method, msg.params, msg.id);
  }

  function cleanup(reason) {
    if (cleanupPromise) return cleanupPromise;
    closing = true;
    cleanupPromise = (async () => {
      const creations = Array.from(pendingCreations);
      const sessionList = Array.from(sessions.values());
      if (reason === "output") forceOutputClose();
      for (const entry of Array.from(pendingServerRequests.values())) entry.reject(abortError());
      const closePromises = [];
      for (const creation of creations) closePromises.push(closeCreationResources(creation));
      for (const session of sessionList) closePromises.push(closeSession(session));
      await Promise.allSettled(closePromises);
      sessions.clear();
      if (reason === "input") {
        const deadline = Date.now() + Math.max(0, timeouts.closeMs);
        while ((outputQueue.length > 0 || outputPumping) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      forceOutputClose();
      resolveDone();
    })();
    return cleanupPromise;
  }

  const decoder = new StringDecoder("utf8");
  let lineBuffer = "";

  stdin.on("data", (chunk) => {
    if (inputEnded) return;
    lineBuffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index;
    while ((index = lineBuffer.indexOf("\n")) !== -1) {
      let line = lineBuffer.slice(0, index);
      lineBuffer = lineBuffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length > 0) processLine(line);
    }
  });
  stdin.on("end", () => {
    if (inputEnded) return;
    inputEnded = true;
    lineBuffer += decoder.end();
    const remainder = lineBuffer.trim();
    lineBuffer = "";
    if (remainder.length > 0) processLine(remainder);
    cleanup("input");
  });
  stdin.on("error", () => {
    if (inputEnded) return;
    inputEnded = true;
    cleanup("input");
  });
  stdin.on("close", () => {
    if (inputEnded) return;
    inputEnded = true;
    cleanup("input");
  });
  if (stdoutEvents) {
    stdout.on("error", () => {
      forceOutputClose();
      inputEnded = true;
      cleanup("output");
    });
    stdout.on("close", () => {
      forceOutputClose();
      inputEnded = true;
      cleanup("output");
    });
  }

  return done;
}
