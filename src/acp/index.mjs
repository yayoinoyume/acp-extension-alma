import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { connectMcpServers, McpError, summarizeMcpConnections } from "./mcp.mjs";
import { validateHttpEntry, createHttpConnection } from "./mcp-http.mjs";
import { parsePromptBlocks } from "./blocks.mjs";
import { createUpdateFilter, normalizeLodySessionConfig, normalizeConfigOptions, readClientCapabilities, PERMISSION_MODES } from "./updates.mjs";
import {
  LODY_EXTENSION_METHODS,
  projectLodyExtensions,
  parseSteerParams,
  normalizeSteerOutcome,
  parseSubagentCancelParams,
  parseHistoryReadParams,
  parseGoalParams,
  normalizeGoalResult,
  normalizePermissionRequest,
  normalizePermissionResponse,
  normalizeElicitationParams,
  normalizeElicitationResponse,
  projectAvailableCommands,
  readLodySupport,
  normalizeHistoryResult,
  createSteerRegistry,
  parseGoalControlMeta,
  createSessionOpGate,
  buildOpenInitialConfig,
  sanitizeSteerApplied,
} from "./extensions.mjs";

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

const LODY_AGENT_SENDER_FIRST_LINE = "[Lody] This message was sent by another agent, not by a human.";
const LODY_CROSS_MACHINE_LINE = "Requester Machine: different machine (local file:// paths on this machine are not reachable by the requester).";
const LODY_DELEGATED_READ_ONLY_COMMANDS = new Set(["/tools", "/status", "/goal", "/goal show"]);
const LODY_FIRST_TURN_TOOLS_REMINDER = "\n\nUse the available Lody MCP tools when relevant. Before first using lody_session_create or lody_automation in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:\"full\" for the complete signature.";

function isLodySourceSessionLine(value) {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const match = /^(?:"[^"]+" \([^\s()"]+\)|[^\s,()"]+)(?:, (.+))?$/.exec(value);
  if (!match) return false;
  if (match[1] === undefined) return true;
  const agent = match[1];
  if (!agent) return false;
  if (!agent.includes("\"")) return true;
  if (agent.startsWith("Agent Role ")) return /^Agent Role "[^"]+"$/.test(agent);
  const marker = " · ";
  const index = agent.lastIndexOf(marker);
  if (index === -1) return false;
  const name = agent.slice(0, index);
  const role = agent.slice(index + marker.length);
  return name.length > 0 && !name.includes("\"") && /^Agent Role "[^"]+"$/.test(role);
}

export function planLodyDelegatedCommand(input) {
  if (!isPlainObject(input) || input.isLodyHost !== true) return null;
  if (!Array.isArray(input.blocks) || input.blocks.length !== 1) return null;
  const block = input.blocks[0];
  if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") return null;
  if (typeof input.text !== "string" || input.text !== block.text) return null;
  const body = block.text.endsWith(LODY_FIRST_TURN_TOOLS_REMINDER)
    ? block.text.slice(0, block.text.length - LODY_FIRST_TURN_TOOLS_REMINDER.length)
    : block.text;
  const lines = body.split("\n");
  if (lines.length !== 4 && lines.length !== 5) return null;
  if (lines[0] !== LODY_AGENT_SENDER_FIRST_LINE) return null;
  if (!lines[1].startsWith("Source Session: ")) return null;
  if (!isLodySourceSessionLine(lines[1].slice("Source Session: ".length))) return null;
  let bodyIndex;
  if (lines.length === 5) {
    if (lines[2] !== LODY_CROSS_MACHINE_LINE) return null;
    if (lines[3] !== "") return null;
    bodyIndex = 4;
  } else {
    if (lines[2] !== "") return null;
    bodyIndex = 3;
  }
  const command = lines[bodyIndex];
  if (!LODY_DELEGATED_READ_ONLY_COMMANDS.has(command)) return null;
  return { text: command, blocks: [{ type: "text", text: command }] };
}

export function planLodyFirstTurnReadOnlyCommand(input) {
  if (!isPlainObject(input) || input.isLodyHost !== true) return null;
  if (!Array.isArray(input.blocks) || input.blocks.length !== 1) return null;
  const block = input.blocks[0];
  if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") return null;
  if (typeof input.text !== "string" || input.text !== block.text) return null;
  if (!block.text.endsWith(LODY_FIRST_TURN_TOOLS_REMINDER)) return null;
  const command = block.text.slice(0, block.text.length - LODY_FIRST_TURN_TOOLS_REMINDER.length);
  if (!LODY_DELEGATED_READ_ONLY_COMMANDS.has(command)) return null;
  return { text: command, blocks: [{ type: "text", text: command }] };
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
  LODY_EXTENSION_METHODS.steer,
  LODY_EXTENSION_METHODS.subagentsCancel,
  LODY_EXTENSION_METHODS.historyRead,
  LODY_EXTENSION_METHODS.goal,
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/list",
  "session/set_config_option",
  "session/set_title",
  "session/archive",
  "session/unarchive",
  "_lody/session/archive",
  "_lody/session/unarchive",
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
  [LODY_EXTENSION_METHODS.steerApplied, "steering"],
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

function backendLodyCapabilities(backend, client, lodySupport) {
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
  Object.assign(out, projectLodyExtensions(declared, lodySupport));
  return out;
}

export function permissionRevisionOf(sessionObject) {
  const value = sessionObject && typeof sessionObject.permissionRevision === "number" ? sessionObject.permissionRevision : 0;
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function manualToolGate(input) {
  if (!isPlainObject(input)) throw new TypeError("manualToolGate requires an object");
  if (input.cancelled === true || input.closed === true) return { allowed: false, reason: "cancelled" };
  const mode = typeof input.mode === "string" ? input.mode : "ask";
  if (mode === "deny") return { allowed: false, reason: "deny" };
  const requested = Number.isSafeInteger(input.revisionAtRequest) ? input.revisionAtRequest : 0;
  const now = Number.isSafeInteger(input.revisionNow) ? input.revisionNow : 0;
  if (now !== requested) return { allowed: false, reason: "permission-changed" };
  return { allowed: true, reason: null };
}

export function toolCallStopNotice(reason, lodyHost) {
  const label = reason === "timeout" ? "Tool call timed out" : "Tool call cancelled";
  if (!lodyHost) return label;
  return label + ": stopped waiting locally; the MCP server may still be executing the tool.";
}

export function sessionEventAllowed(input) {
  if (!isPlainObject(input)) throw new TypeError("sessionEventAllowed requires an object");
  const record = input.record;
  if (record === undefined || record === null) return true;
  if (input.current !== record || record.closed === true) return false;
  const prompt = input.prompt;
  if (prompt && (prompt.finished === true || record.activePrompt !== prompt)) return false;
  return true;
}

export function effectivePermissionMode(sessionObject) {
  const options = sessionObject && Array.isArray(sessionObject.configOptions) ? sessionObject.configOptions : null;
  if (!options) return "ask";
  for (const option of options) {
    if (!isPlainObject(option) || option.id !== "permission_mode") continue;
    if (typeof option.currentValue === "string" && PERMISSION_MODES.has(option.currentValue)) return option.currentValue;
  }
  return "ask";
}

export function backendCapabilities(backend, client, lodySupport, httpMcp) {
  const declared = backend.agentCapabilities;
  const prompt = isPlainObject(declared.promptCapabilities) ? declared.promptCapabilities : {};
  const session = isPlainObject(declared.sessionCapabilities) ? declared.sessionCapabilities : {};
  const sessionCapabilities = { close: {} };
  if (session.list && typeof backend.listSessions === "function") sessionCapabilities.list = {};
  if (session.resume) sessionCapabilities.resume = {};
  if (session.fork) sessionCapabilities.fork = {};
  if (session.archive && typeof backend.setArchived === "function") sessionCapabilities.archive = {};
  if (session.title && typeof backend.setTitle === "function") sessionCapabilities.title = {};
  const r3Wired = lodySupport.permissionMode || lodySupport.planMode || lodySupport.client || lodySupport.extensions.size > 0;
  if (r3Wired && isPlainObject(session.additionalDirectories)) sessionCapabilities.additionalDirectories = {};
  if (r3Wired && isPlainObject(session.systemPrompt)) {
    const systemPrompt = {};
    if (isPlainObject(session.systemPrompt.mode)) {
      systemPrompt.mode = {};
      if (isPlainObject(session.systemPrompt.mode.override)) systemPrompt.mode.override = {};
    }
    sessionCapabilities.systemPrompt = systemPrompt;
  }
  const mcp = isPlainObject(declared.mcpCapabilities) ? declared.mcpCapabilities : {};
  const capabilities = {
    loadSession: declared.loadSession === true,
    promptCapabilities: { image: prompt.image === true, audio: false, embeddedContext: prompt.embeddedContext === true },
    mcpCapabilities: { http: mcp.http === true && httpMcp === true, sse: false },
    sessionCapabilities,
  };
  const lody = backendLodyCapabilities(backend, client, lodySupport);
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
  if (err && err.code === "ALMA_MODEL_REQUIRED") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "No Alma model has been selected"));
  if (err && err.code === "ALMA_MODEL_UNVERIFIED") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "The selected Alma model is not confirmed"));
  if (err && err.code === "ALMA_INVALID_ARGUMENT") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params"));
  if (err && err.code === "invalid_params") return new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params"));
  if (err && err.code === "invalid_result") return new RpcError(ERROR_CODES.internal, safeErrorMessage(err, "Invalid result"));
  if (err && err.code === "session_conflict") return new RpcError(ERROR_CODES.invalidRequest, safeErrorMessage(err, "Session is busy"));
  if (err && err.code === "cancelled") return new RpcError(ERROR_CODES.cancelled, "Request cancelled");
  return err;
}

function normalizeLodyForkAtTurn(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw) || raw.version !== 1) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.forkAtTurn");
  if (raw.turnId !== undefined && (typeof raw.turnId !== "string" || raw.turnId.length === 0)) {
    throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta.lody.forkAtTurn.turnId");
  }
  return typeof raw.turnId === "string" ? raw.turnId : null;
}

export function sanitizeSubagentEvent(params, sessionId) {
  if (!isPlainObject(params) || typeof sessionId !== "string" || !sessionId) return null;
  if (params.sessionId !== sessionId) return null;
  if (params.version !== 1 || typeof params.runId !== "string" || !params.runId) return null;
  if (params.type !== "snapshot" && params.type !== "progress" && params.type !== "output") return null;
  const key = params.type === "output" ? "update" : params.type;
  if (!isPlainObject(params[key])) return null;
  const sanitized = { version: 1, sessionId, runId: params.runId, type: params.type };
  sanitized[key] = params[key];
  return sanitized;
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
  const lodySupport = useBackend ? readLodySupport(backend) : { permissionMode: false, planMode: false, client: false, extensions: new Set(), history: false };
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(isPlainObject(options.timeouts) ? options.timeouts : {}) };

  let initialized = false;
  let lodyHost = false;
  let httpMcpSupport = false;
  let inputEnded = false;
  let closing = false;
  let cleanupPromise = null;
  const sessions = new Map();
  const pendingCreations = new Set();
  const pendingClientRequests = new Map();
  const pendingServerRequests = new Map();
  const pendingOps = new Map();
  const sessionOps = createSessionOpGate();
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
        if (item.owner && !sessionOutputAllowed(item.owner)) {
          outputQueue.shift();
          resolveQueueItem(item);
          continue;
        }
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

  function sessionOutputAllowed(owner) {
    return sessionEventAllowed({
      record: owner.record,
      current: sessions.get(owner.record.id),
      prompt: owner.prompt,
    });
  }

  function sendFrame(obj, owner = null) {
    if (owner && !sessionOutputAllowed(owner)) return Promise.resolve();
    if (outputClosed) return Promise.reject(new Error("Output closed"));
    let line;
    try {
      line = JSON.stringify(obj) + "\n";
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      outputQueue.push({ line, resolve, reject, settled: false, owner });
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

  function sendSessionUpdate(session, update, prompt = null) {
    return sendFrame(
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: session.id, update } },
      { record: session, prompt }
    );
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
    const clientInfo = isPlainObject(params.clientInfo) ? params.clientInfo : {};
    const clientInfoName = typeof clientInfo.name === "string" ? clientInfo.name.trim().toLowerCase() : "";
    lodyHost = clientInfoName === "lody";
    httpMcpSupport = useBackend && lodyHost;
    if (useBackend && typeof backend.setTurnSelectionPolicy === "function") {
      backend.setTurnSelectionPolicy({ requireExplicitSelection: clientInfoName === "lody" });
    }
    initialized = true;
    const capabilities = useBackend ? backendCapabilities(backend, clientCapabilities, lodySupport, httpMcpSupport) : legacyCapabilities();
    negotiated = { capabilities, promptCapabilities: capabilities.promptCapabilities, lody: capabilities._meta ? capabilities._meta.lody : undefined };
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: capabilities,
      authMethods: [],
      agentInfo: { name: "alma-acp", version: "0.1.0" },
    };
  }

  function mcpSessionOptions(cwd, signal) {
    const mcp = negotiated && isPlainObject(negotiated.capabilities) && isPlainObject(negotiated.capabilities.mcpCapabilities)
      ? negotiated.capabilities.mcpCapabilities
      : null;
    return {
      cwd,
      handshakeTimeoutMs: timeouts.mcpMs,
      signal,
      http: mcp && mcp.http === true ? { validate: validateHttpEntry, connect: createHttpConnection } : null,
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
        creation.connectPromise = connectMcpServers(rawServers, mcpSessionOptions(params.cwd, abort.signal));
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
    if (session.steers) session.steers.clear();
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



  function availableCommandsFor(record) {
    const backendCommands = record && record.session && Array.isArray(record.session.availableCommands) ? record.session.availableCommands : null;
    return projectAvailableCommands(AVAILABLE_COMMANDS, backendCommands);
  }

  function sessionRecordFor(sessionId) {
    const session = sessions.get(sessionId);
    if (!session || session.closed) throw new RpcError(ERROR_CODES.notFound, "Session not found", { sessionId });
    return session;
  }

  function combineSignals(a, b) {
    if (!a) return b;
    if (!b || a === b) return a;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
    const controller = new AbortController();
    const abort = () => controller.abort();
    for (const signal of [a, b]) {
      if (signal.aborted) {
        abort();
        break;
      }
      signal.addEventListener("abort", abort, { once: true });
    }
    return controller.signal;
  }

  function createClientBridge(session, active) {
    const turnSignal = active.controller.signal;
    const bridge = {
      async requestPermission(input) {
        if (active.finished || active.cancelled) throw abortError();
        const requestParams = normalizePermissionRequest(input, session.id);
        const callerSignal = isPlainObject(input) && input.signal ? input.signal : null;
        if (callerSignal !== null && (typeof callerSignal !== "object" || typeof callerSignal.aborted !== "boolean" || typeof callerSignal.addEventListener !== "function")) {
          throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: signal");
        }
        const response = await requestClient("session/request_permission", requestParams, {
          signal: combineSignals(callerSignal, turnSignal),
          timeoutMs: timeouts.permissionMs,
        });
        return normalizePermissionResponse(response, new Set(requestParams.options.map((option) => option.optionId)));
      },
    };
    if (clientCapabilities.elicitation) {
      bridge.elicit = async (input) => {
        if (active.finished || active.cancelled) throw abortError();
        const requestParams = normalizeElicitationParams(input, session.id);
        const callerSignal = isPlainObject(input) && input.signal ? input.signal : null;
        if (callerSignal !== null && (typeof callerSignal !== "object" || typeof callerSignal.aborted !== "boolean" || typeof callerSignal.addEventListener !== "function")) {
          throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: signal");
        }
        const response = await requestClient("elicitation/create", requestParams, {
          signal: combineSignals(callerSignal, turnSignal),
          timeoutMs: timeouts.permissionMs,
        });
        return normalizeElicitationResponse(response);
      };
    }
    return bridge;
  }


  function sendGoalSnapshot(session, goal) {
    return sendSessionUpdate(session, { sessionUpdate: "session_info_update", _meta: { lody: { goal } } });
  }

  async function runGoalControl(session, active, emit, control) {
    const goal = negotiated && negotiated.lody ? negotiated.lody.goal : null;
    if (!isPlainObject(goal) || !Array.isArray(goal.promptActions) || !goal.promptActions.includes(control.action)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported goal action");
    }
    if (typeof session.session.goal !== "function") throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.goal);
    const args = { action: control.action, signal: active.controller.signal };
    if (control.objective !== undefined) args.objective = control.objective;
    let result;
    try {
      result = await session.session.goal(args);
    } catch (err) {
      throw backendErrorOf(err);
    }
    let normalized;
    try {
      normalized = normalizeGoalResult(result);
    } catch (err) {
      throw backendErrorOf(err);
    }
    await emit({ sessionUpdate: "session_info_update", _meta: { lody: { goal: normalized.goal } } });
    return active.cancelled ? "cancelled" : "end_turn";
  }

  async function handleSteer(params, id, op) {
    let parsed;
    try {
      parsed = parseSteerParams(params, negotiated.promptCapabilities);
    } catch (err) {
      throw backendErrorOf(err);
    }
    const session = sessionRecordFor(parsed.sessionId);
    const active = session.activePrompt;
    if (!active || active.finished) throw new RpcError(ERROR_CODES.invalidRequest, "No active prompt to steer");
    if (typeof session.session.steer !== "function") throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.steer);
    try {
      session.steers.register(parsed.steerId);
    } catch (err) {
      throw backendErrorOf(err);
    }
    let result;
    try {
      result = await session.session.steer({ steerId: parsed.steerId, blocks: parsed.blocks, signal: op ? op.abort.signal : undefined });
    } catch (err) {
      session.steers.release(parsed.steerId);
      throw backendErrorOf(err);
    }
    let outcome;
    try {
      outcome = normalizeSteerOutcome(result);
    } catch (err) {
      session.steers.release(parsed.steerId);
      throw backendErrorOf(err);
    }
    if (outcome.outcome !== "injected" || (op && op.abort.signal.aborted)) session.steers.release(parsed.steerId);
    return outcome;
  }

  async function handleCancelSubagent(params, id, op) {
    let parsed;
    try {
      parsed = parseSubagentCancelParams(params);
    } catch (err) {
      throw backendErrorOf(err);
    }
    const session = sessionRecordFor(parsed.sessionId);
    if (typeof session.session.cancelSubagent !== "function") throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.subagentsCancel);
    const args = { taskId: parsed.taskId, signal: op ? op.abort.signal : undefined };
    if (parsed.reason !== undefined) args.reason = parsed.reason;
    try {
      const result = await session.session.cancelSubagent(args);
      if (result !== undefined && result !== null && !isPlainObject(result)) throw new RpcError(ERROR_CODES.internal, "Invalid subagent cancel result from session");
    } catch (err) {
      throw backendErrorOf(err);
    }
    return {};
  }

  async function handleHistoryRead(params, id, op) {
    let parsed;
    try {
      parsed = parseHistoryReadParams(params);
    } catch (err) {
      throw backendErrorOf(err);
    }
    if (typeof backend.readHistory !== "function") throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.historyRead);
    const sessionId = parsed.sessionId;
    if (sessions.has(sessionId)) {
      throw new RpcError(ERROR_CODES.invalidRequest, "history reader cannot replay an activated session");
    }
    let readToken;
    try {
      readToken = sessionOps.beginHistory(sessionId);
    } catch (err) {
      throw backendErrorOf(err);
    }
    const filter = createUpdateFilter({ clientCapabilities });
    try {
      let result;
      try {
        result = await backend.readHistory({ sessionId, signal: op ? op.abort.signal : undefined });
      } catch (err) {
        const mapped = backendErrorOf(err);
        if (mapped instanceof RpcError && mapped.code === ERROR_CODES.notFound) {
          throw new RpcError(mapped.code, mapped.message, { sessionId });
        }
        throw mapped;
      }
      let updates;
      try {
        updates = normalizeHistoryResult(result, sessionId).updates;
      } catch (err) {
        throw backendErrorOf(err);
      }
      for (const update of updates) {
        if (closing || inputEnded) throw new RpcError(ERROR_CODES.cancelled, "Server is closing");
        if (op && op.abort.signal.aborted) throw new RpcError(ERROR_CODES.cancelled, "Request cancelled");
        const clean = filter(update);
        if (!clean) continue;
        await sendFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: clean } });
      }
      return {};
    } finally {
      sessionOps.end(readToken);
    }
  }

  async function handleGoal(params, id, op) {
    let parsed;
    try {
      parsed = parseGoalParams(params);
    } catch (err) {
      throw backendErrorOf(err);
    }
    const goal = negotiated && negotiated.lody ? negotiated.lody.goal : null;
    if (!isPlainObject(goal) || !Array.isArray(goal.controlActions) || !goal.controlActions.includes(parsed.action)) {
      throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.goal);
    }
    const session = sessionRecordFor(parsed.sessionId);
    if (typeof session.session.goal !== "function") throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + LODY_EXTENSION_METHODS.goal);
    const args = { action: parsed.action, signal: op ? op.abort.signal : undefined };
    if (parsed.objective !== undefined) args.objective = parsed.objective;
    let result;
    try {
      result = await session.session.goal(args);
    } catch (err) {
      throw backendErrorOf(err);
    }
    let normalized;
    try {
      normalized = normalizeGoalResult(result);
    } catch (err) {
      throw backendErrorOf(err);
    }
    await sendGoalSnapshot(session, normalized.goal).catch(() => {});
    return normalized;
  }

  function cancelActivePrompt(session) {
    const active = session.activePrompt;
    if (!active || active.finished || active.cancelled) return;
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

  async function refuseDeniedTool(session, active, emit, toolCallId, tool) {
    const message = "Tool " + tool.qualifiedName + " was not executed: this session denies tools.";
    await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(message)] });
    await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } });
    return active.cancelled ? "cancelled" : "end_turn";
  }

  async function refuseChangedPermission(session, active, emit, toolCallId, tool) {
    const message = "Tool " + tool.qualifiedName + " was not executed: the permission for this session changed while the approval was pending.";
    await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(message)] });
    await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } });
    return active.cancelled ? "cancelled" : "end_turn";
  }

  async function executeToolCommand(session, active, emit, tool, args) {
    const toolCallId = "tool-" + randomUUID();
    const title = "Call tool " + tool.qualifiedName;
    const toolCall = { toolCallId, title, kind: "other", status: "pending", rawInput: args };
    await emit({ sessionUpdate: "tool_call", ...toolCall });
    if (effectivePermissionMode(session.session) === "deny") return await refuseDeniedTool(session, active, emit, toolCallId, tool);
    if (active.cancelled) {
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
      return "cancelled";
    }
    const revisionAtRequest = permissionRevisionOf(session.session);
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
    const gate = manualToolGate({
      mode: effectivePermissionMode(session.session),
      revisionAtRequest,
      revisionNow: permissionRevisionOf(session.session),
      cancelled: active.cancelled,
      closed: session.closed === true,
    });
    if (!gate.allowed) {
      if (gate.reason === "deny") return await refuseDeniedTool(session, active, emit, toolCallId, tool);
      if (gate.reason === "permission-changed") return await refuseChangedPermission(session, active, emit, toolCallId, tool);
      await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent("Tool call cancelled")] });
      return "cancelled";
    }
    let result;
    try {
      result = await session.mcp.callTool(tool, args, { timeoutMs: timeouts.toolMs, signal: active.controller.signal });
    } catch (err) {
      if (active.cancelled || active.controller.signal.aborted || (err && (err.name === "AbortError" || err.code === "cancelled" || err.rpcCode === ERROR_CODES.cancelled))) {
        await emit({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [toolTextContent(toolCallStopNotice("cancelled", lodyHost))] });
        return "cancelled";
      }
      const message = err && err.code === "timeout" ? toolCallStopNotice("timeout", lodyHost) : safeErrorMessage(err, "Tool call failed");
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
      const text = renderMcpToolListing({ lody: lodyHost, transports: session.mcp.establishedTransports(), tools: session.mcp.tools });
      await emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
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
    if (op) op.cancel = () => cancelActivePrompt(session);
    let parsed;
    try {
      parsed = session.backend
        ? Object.assign({ sessionId: params.sessionId }, parsePromptBlocks(params.prompt, negotiated.promptCapabilities))
        : parsePrompt(params);
    } catch (err) {
      throw backendErrorOf(err);
    }
    let goalControl = null;
    try {
      const lodyMeta = isPlainObject(params._meta) && isPlainObject(params._meta.lody) ? params._meta.lody : {};
      goalControl = parseGoalControlMeta(lodyMeta.goalControl);
    } catch (err) {
      throw backendErrorOf(err);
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
        await sendSessionUpdate(session, update, active);
      });
      active.updateChain.catch(() => {});
      return active.updateChain;
    };
    const onUpdate = (update) => emit(update);
    let stopReason = "end_turn";
    let failure = null;
    try {
      const delegated = planLodyDelegatedCommand({ isLodyHost: lodyHost, blocks: parsed.blocks, text: parsed.text })
        || planLodyFirstTurnReadOnlyCommand({ isLodyHost: lodyHost, blocks: parsed.blocks, text: parsed.text });
      const delegatedCommand = delegated && (session.backend || delegated.text === "/tools") ? delegated : null;
      const promptBlocks = delegatedCommand ? delegatedCommand.blocks : parsed.blocks;
      const promptText = delegatedCommand ? delegatedCommand.text : parsed.text;
      const command = parseSlashCommand(promptBlocks, promptText);
      if (goalControl !== null) {
        stopReason = await runGoalControl(session, active, emit, goalControl);
      } else if (command) {
        stopReason = await runCommand(session, active, emit, command);
      } else {
        active.sessionActive = true;
        let result;
        try {
          if (session.backend) {
            const filter = session.updateFilter;
            const promptArgs = {
              text: promptText,
              blocks: promptBlocks,
              signal: controller.signal,
              onUpdate: (update) => {
                const clean = filter(update);
                return clean ? emit(clean) : Promise.resolve();
              },
              onNotification: (method, notifyParams) => sendLodyNotification(session, method, notifyParams, active),
            };
            if (lodySupport.client) promptArgs.client = createClientBridge(session, active);
            result = await session.session.prompt(promptArgs);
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
    if (session.steers) session.steers.clear();
    if (failure) throw failure;
    return { stopReason };
  }

  function sendLodyNotification(session, method, params, prompt = null) {
    if (!sessionOutputAllowed({ record: session, prompt })) return Promise.resolve();
    if (!session.backend || !isPlainObject(params) || params.sessionId !== session.id) return Promise.resolve();
    const capability = LODY_NOTIFICATIONS.get(method);
    if (!capability) return Promise.resolve();
    if (!negotiated || !negotiated.lody || !negotiated.lody[capability]) return Promise.resolve();
    let sanitized;
    if (method === LODY_EXTENSION_METHODS.steerApplied) {
      const applied = sanitizeSteerApplied(params, session.id, session.steers);
      if (!applied) return Promise.resolve();
      sanitized = applied;
    } else if (method === "_lody/session/prompt_suggestion") {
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
      const event = sanitizeSubagentEvent(params, session.id);
      if (!event) return Promise.resolve();
      sanitized = event;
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
    return sendFrame({ jsonrpc: "2.0", method, params: sanitized }, { record: session, prompt }).catch(() => {});
  }

  async function handleOpenSession(action, params, requestId, op) {
    requireInitialized();
    if (!isPlainObject(params)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params");
    const advertisedSessionCapabilities = negotiated && isPlainObject(negotiated.capabilities) && isPlainObject(negotiated.capabilities.sessionCapabilities)
      ? negotiated.capabilities.sessionCapabilities
      : {};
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
    let additionalDirectories = null;
    if (params.additionalDirectories !== undefined && params.additionalDirectories !== null) {
      if (!Array.isArray(params.additionalDirectories)) {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: additionalDirectories");
      }
      if (params.additionalDirectories.length > 0) {
        if (advertisedSessionCapabilities.additionalDirectories === undefined) {
          throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: additionalDirectories");
        }
        if (params.additionalDirectories.length > 64) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: additionalDirectories");
        for (const dir of params.additionalDirectories) {
          if (typeof dir !== "string" || !dir || dir.length > 4096 || !isAbsolute(dir)) {
            throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: additionalDirectories");
          }
        }
      }
      additionalDirectories = params.additionalDirectories;
    }
    let systemPrompt = null;
    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
      if (!isPlainObject(advertisedSessionCapabilities.systemPrompt)) {
        throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: systemPrompt");
      }
      if (!isPlainObject(params.systemPrompt)) throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: systemPrompt");
      if (params.systemPrompt.mode !== "append" && params.systemPrompt.mode !== "override") {
        throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: systemPrompt mode");
      }
      const promptModeCaps = advertisedSessionCapabilities.systemPrompt.mode;
      if (params.systemPrompt.mode === "override" && !(isPlainObject(promptModeCaps) && promptModeCaps.override !== undefined)) {
        throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: systemPrompt override");
      }
      let parsedSystem;
      try {
        parsedSystem = parsePromptBlocks(params.systemPrompt.content, negotiated ? negotiated.promptCapabilities : { image: false, audio: false, embeddedContext: false });
      } catch (err) {
        throw backendErrorOf(err);
      }
      systemPrompt = { mode: params.systemPrompt.mode, content: parsedSystem.blocks };
    }
    if (params.configOptions !== undefined && params.configOptions !== null && (!Array.isArray(params.configOptions) || params.configOptions.length > 0)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Unsupported session parameter: configOptions");
    }
    if (params._meta !== undefined && params._meta !== null && !isPlainObject(params._meta)) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: _meta");
    }
    const lodyMeta = isPlainObject(params._meta) && isPlainObject(params._meta.lody) ? params._meta.lody : {};
    let initialConfig;
    try {
      initialConfig = normalizeLodySessionConfig(lodyMeta.sessionConfig);
    } catch (err) {
      throw new RpcError(ERROR_CODES.invalidParams, safeErrorMessage(err, "Invalid params: _meta.lody.sessionConfig"));
    }
    let openInitialConfig;
    try {
      openInitialConfig = buildOpenInitialConfig(initialConfig, lodySupport);
    } catch (err) {
      throw backendErrorOf(err);
    }
    const requestedTurnId = action === "fork" ? normalizeLodyForkAtTurn(lodyMeta.forkAtTurn) : null;
    const turnId = requestedTurnId && negotiated.lody && negotiated.lody.forkAtTurn ? requestedTurnId : null;
    if (closing || inputEnded) throw new RpcError(ERROR_CODES.cancelled, "Server is closing");
    if (action === "load" || action === "resume") {
      if (sessions.has(params.sessionId)) throw new RpcError(ERROR_CODES.invalidRequest, "Session is already active");
      if (sessionOps.isOpening(params.sessionId)) throw new RpcError(ERROR_CODES.invalidRequest, "Session is already being opened");
      if (sessionOps.isReading(params.sessionId)) throw new RpcError(ERROR_CODES.invalidRequest, "Session is being read");
    }
    const sessionId = action === "new" || action === "fork" ? randomUUID() : params.sessionId;
    const tracksPendingOpen = action === "load" || action === "resume";
    let openToken = null;
    if (tracksPendingOpen) {
      try {
        openToken = sessionOps.beginOpen(params.sessionId);
      } catch (err) {
        throw backendErrorOf(err);
      }
    }
    const abort = new AbortController();
    const creation = { abort, closed: false, cancelled: false, mcp: null, connectPromise: null, resourceClose: null, record: null };
    pendingCreations.add(creation);
    const releasePendingOpen = () => {
      sessionOps.end(openToken);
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
        creation.connectPromise = connectMcpServers(rawServers, mcpSessionOptions(params.cwd, abort.signal));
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
      if (Object.keys(openInitialConfig).length > 0) openArgs.initialConfig = openInitialConfig;
      if (additionalDirectories !== null && additionalDirectories.length > 0) openArgs.additionalDirectories = [...additionalDirectories];
      if (systemPrompt !== null) openArgs.systemPrompt = systemPrompt;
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
        steers: createSteerRegistry(),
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
    if (params.configId === "permission_mode" && (typeof params.value !== "string" || !PERMISSION_MODES.has(params.value))) {
      throw new RpcError(ERROR_CODES.invalidParams, "Invalid params: permission_mode must be ask, auto or deny");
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
      case "session/set_config_option":
        requireCapability(useBackend, method);
        return handleSetConfigOption(params, id, op);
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
      case "session/prompt":
        return handlePrompt(params, op);
      case "session/close":
        return handleCloseSession(params);
      case LODY_EXTENSION_METHODS.steer:
        requireCapability(useBackend && Boolean(state.lody && state.lody.steering), method);
        return handleSteer(params, id, op);
      case LODY_EXTENSION_METHODS.subagentsCancel:
        requireCapability(useBackend && Boolean(state.lody && state.lody.subagents && state.lody.subagents.cancel === true), method);
        return handleCancelSubagent(params, id, op);
      case LODY_EXTENSION_METHODS.historyRead:
        requireCapability(useBackend && Boolean(state.lody && state.lody.sessionHistory), method);
        return handleHistoryRead(params, id, op);
      case LODY_EXTENSION_METHODS.goal:
        requireCapability(useBackend && Boolean(state.lody && state.lody.goal), method);
        return handleGoal(params, id, op);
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
      const opensSession = method === "session/new" || method === "session/load" || method === "session/resume" || method === "session/fork";
      let sessionId = result && typeof result.sessionId === "string" ? result.sessionId : null;
      if (!sessionId && opensSession && isPlainObject(params) && typeof params.sessionId === "string") sessionId = params.sessionId;
      if (opensSession && sessionId) {
        const session = sessions.get(sessionId);
        if (session && !session.closed) {
          await sendSessionUpdate(session, {
            sessionUpdate: "available_commands_update",
            availableCommands: availableCommandsFor(session),
          }).catch(() => {});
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

export function renderMcpToolListing(input) {
  const args = isPlainObject(input) ? input : {};
  const tools = Array.isArray(args.tools) ? args.tools : [];
  const lines = tools.length === 0
    ? "No tools available in this session."
    : tools.map((tool) => "- " + tool.qualifiedName + (tool.description ? ": " + tool.description : "")).join("\n");
  if (args.lody !== true) return lines;
  const counts = summarizeMcpConnections(args.transports);
  if (counts.http === 0 && counts.stdio === 0) return "本会话没有已连接的 MCP 服务\n" + lines;
  return "本会话已连接的 MCP 服务　HTTP " + counts.http + " 个，stdio " + counts.stdio + " 个\n" + lines;
}
