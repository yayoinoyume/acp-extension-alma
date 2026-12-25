import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { connectMcpServers, McpError } from "./mcp.mjs";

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
  constructor(code, message) {
    super(message);
    this.name = "RpcError";
    this.code = code;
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

export function serveAcp(options) {
  const stdin = options?.stdin ?? options?.input;
  const stdout = options?.stdout ?? options?.output;
  const createSession = options?.createSession;
  if (!stdin || typeof stdin.on !== "function") throw new TypeError("serveAcp requires stdin");
  if (!stdout || typeof stdout.write !== "function") throw new TypeError("serveAcp requires stdout");
  if (typeof createSession !== "function") throw new TypeError("serveAcp requires createSession");
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(isPlainObject(options.timeouts) ? options.timeouts : {}) };

  let initialized = false;
  let inputEnded = false;
  let closing = false;
  let cleanupPromise = null;
  const sessions = new Map();
  const pendingCreations = new Set();
  const pendingClientRequests = new Map();
  const pendingServerRequests = new Map();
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

  function sendError(id, code, message) {
    return sendFrame({ jsonrpc: "2.0", id, error: { code, message } }).catch(() => {});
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
    return sendError(id, code, message);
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
    initialized = true;
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { close: {} },
      },
      authMethods: [],
      agentInfo: { name: "alma-acp", version: "0.1.0" },
    };
  }

  async function handleNewSession(params, requestId) {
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
      const entry = pendingServerRequests.get(params.requestId);
      if (entry) {
        entry.reject(abortError());
        return;
      }
      const creation = pendingClientRequests.get(params.requestId);
      if (creation) {
        creation.cancelled = true;
        creation.abort.abort();
        closeCreationResources(creation);
      }
      return;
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

  async function handlePrompt(params) {
    requireInitialized();
    const parsed = parsePrompt(params);
    const session = sessions.get(parsed.sessionId);
    if (!session || session.closed) throw new RpcError(ERROR_CODES.notFound, "Session not found");
    if (session.activePrompt) throw new RpcError(ERROR_CODES.invalidRequest, "Session already has an active prompt");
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
    let stopReason = "end_turn";
    let failure = null;
    try {
      const command = parseSlashCommand(parsed.blocks, parsed.text);
      if (command) {
        stopReason = await runCommand(session, active, emit, command);
      } else {
        active.sessionActive = true;
        let result;
        try {
          result = await session.session.prompt({ text: parsed.text, signal: controller.signal, onUpdate });
        } catch (err) {
          if (active.cancelled || controller.signal.aborted) {
            result = { stopReason: "cancelled" };
          } else {
            throw err;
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
    if (failure) throw failure;
    return { stopReason };
  }

  function dispatchRequest(method, params, id) {
    switch (method) {
      case "initialize":
        return handleInitialize(params);
      case "session/new":
        return handleNewSession(params, id);
      case "session/prompt":
        return handlePrompt(params);
      case "session/close":
        return handleCloseSession(params);
      default:
        throw new RpcError(ERROR_CODES.methodNotFound, "Method not found: " + method);
    }
  }

  function handleRequest(method, params, id) {
    let promise;
    try {
      promise = dispatchRequest(method, params, id);
    } catch (err) {
      respondError(id, err);
      return;
    }
    Promise.resolve(promise).then(async (result) => {
      await sendResult(id, result);
      if (method === "session/new" && result && typeof result.sessionId === "string") {
        const session = sessions.get(result.sessionId);
        if (session && !session.closed) {
          await sendSessionUpdate(session, {
            sessionUpdate: "available_commands_update",
            availableCommands: AVAILABLE_COMMANDS,
          }).catch(() => {});
        }
      }
    }, (err) => {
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
