import { Buffer } from "node:buffer";
import { McpError, handshake, isObject } from "./mcp.mjs";

export const HTTP_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const HTTP_MAX_EVENT_BYTES = 1024 * 1024;
export const CANCEL_NOTIFY_TIMEOUT_MS = 2000;
const HTTP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_TIMEOUT_MS = 10000;
const CLOSE_TIMEOUT_MS = 2000;
const MAX_URL_LENGTH = 4096;
const MAX_HEADER_NAME = 256;
const MAX_HEADER_VALUE = 8192;
const MAX_SESSION_ID = 1024;
const HEADER_TOKEN = /^[!#$%&'*+\-.^_|~0-9A-Za-z]+$/;
const SESSION_ID_VALUE = /^[\x21-\x7e]+$/;
const RESERVED_HEADERS = new Set([
  "accept",
  "content-type",
  "content-length",
  "host",
  "connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
  "mcp-session-id",
  "mcp-protocol-version",
]);

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function invalid(label, field) {
  return new McpError("Invalid MCP " + field + " for server \"" + label + "\"", "invalid_params");
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  for (let index = 1; index < 4; index += 1) {
    const part = parts[index];
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return false;
  }
  return true;
}

export function validateHttpEntry(raw, label) {
  const server = typeof label === "string" && label ? label : "#";
  if (!isObject(raw)) throw invalid(server, "server entry");
  if (typeof raw.url !== "string" || raw.url.length === 0 || raw.url.length > MAX_URL_LENGTH) {
    throw invalid(server, "URL");
  }
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    throw invalid(server, "URL");
  }
  if (url.username || url.password || url.hash) throw invalid(server, "URL");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw invalid(server, "URL");
  }
  const rawHeaders = raw.headers === undefined || raw.headers === null ? [] : raw.headers;
  if (!Array.isArray(rawHeaders)) throw invalid(server, "headers");
  const headers = [];
  const seen = new Set();
  for (const item of rawHeaders) {
    if (!isObject(item) || typeof item.name !== "string" || typeof item.value !== "string") {
      throw invalid(server, "headers");
    }
    if (item.name.length > MAX_HEADER_NAME || !HEADER_TOKEN.test(item.name)) throw invalid(server, "headers");
    const lower = item.name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || seen.has(lower)) throw invalid(server, "headers");
    if (item.value.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(item.value)) throw invalid(server, "headers");
    seen.add(lower);
    headers.push({ name: item.name, value: item.value });
  }
  return { name: raw.name, url, headers };
}

export function buildHttpHeaders(config, state = {}, extra = {}) {
  const out = {};
  for (const header of config.headers) out[header.name.toLowerCase()] = header.value;
  out.accept = "application/json, text/event-stream";
  if (state && typeof state.sessionId === "string" && state.sessionId) out["mcp-session-id"] = state.sessionId;
  if (state && typeof state.protocolVersion === "string" && state.protocolVersion) {
    out["mcp-protocol-version"] = state.protocolVersion;
  }
  for (const [name, value] of Object.entries(extra)) out[name.toLowerCase()] = value;
  return out;
}

export function sessionIdFromHeaders(headers) {
  const value = headers.get("mcp-session-id");
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SESSION_ID || !SESSION_ID_VALUE.test(value)) {
    throw new McpError("MCP server returned an invalid session id", "protocol");
  }
  return value;
}

export async function readSessionIdOrRelease(response) {
  try {
    return sessionIdFromHeaders(response.headers);
  } catch (err) {
    await discardBody(response);
    throw err;
  }
}

export function handshakeNotifyOptions(signal, handshakeTimeoutMs) {
  return { signal, timeoutMs: handshakeTimeoutMs };
}

function validCancelSession(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_ID && SESSION_ID_VALUE.test(value);
}

function validCancelProtocol(value) {
  return typeof value === "string" && value.length > 0;
}

export function createToolCallCancellation(input = {}) {
  const eligible = isObject(input)
    && input.method === "tools/call"
    && input.expectResponse === true
    && input.isHandshake !== true
    && (typeof input.id === "number" || typeof input.id === "string");
  let started = false;
  let settled = false;
  let closed = false;
  let triggered = false;
  let boundSessionId = null;
  let boundProtocolVersion = null;

  function snapshot(current) {
    const source = isObject(current) ? current : {};
    return {
      sessionId: validCancelSession(source.sessionId) ? source.sessionId : null,
      protocolVersion: validCancelProtocol(source.protocolVersion) ? source.protocolVersion : null,
      closed: source.closed === true,
    };
  }

  function notificationFor(reason, current) {
    if (!eligible || !started || settled || closed) return null;
    if (!boundSessionId || !boundProtocolVersion) return null;
    const view = snapshot(current);
    if (view.closed) return null;
    if (view.sessionId !== boundSessionId || view.protocolVersion !== boundProtocolVersion) return null;
    return {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: input.id, reason },
    };
  }

  return {
    start(current) {
      if (started || settled || closed) return;
      const view = snapshot(current);
      started = true;
      boundSessionId = view.sessionId;
      boundProtocolVersion = view.protocolVersion;
    },
    settle() {
      settled = true;
    },
    close() {
      closed = true;
    },
    trigger(reason, current) {
      if (triggered || settled || closed) return null;
      if (reason !== "cancelled" && reason !== "timeout") return null;
      const notification = notificationFor(reason, current);
      triggered = true;
      return { reason, notification };
    },
  };
}

function utf8ByteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

export function createSseDecoder() {
  let buffer = "";
  let data = [];
  let dataBytes = 0;
  const out = [];
  function overflow() {
    return new McpError("MCP server response exceeded the size limit", "protocol");
  }
  function dispatch() {
    if (data.length === 0) return;
    out.push(data.join("\n"));
    data = [];
    dataBytes = 0;
  }
  function feed(line) {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const index = line.indexOf(":");
    const field = index < 0 ? line : line.slice(0, index);
    let value = index < 0 ? "" : line.slice(index + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field !== "data") return;
    const extra = utf8ByteLength(value) + (data.length > 0 ? 1 : 0);
    if (dataBytes + extra > HTTP_MAX_EVENT_BYTES) throw overflow();
    dataBytes += extra;
    data.push(value);
  }
  function feedLine(line) {
    if (utf8ByteLength(line) > HTTP_MAX_EVENT_BYTES) throw overflow();
    feed(line);
  }
  function drain() {
    while (true) {
      const lf = buffer.indexOf("\n");
      const cr = buffer.indexOf("\r");
      if (lf < 0 && cr < 0) return;
      let end;
      let next;
      if (cr >= 0 && (lf < 0 || cr < lf)) {
        if (cr === buffer.length - 1) return;
        end = cr;
        next = buffer[cr + 1] === "\n" ? cr + 2 : cr + 1;
      } else {
        end = lf;
        next = lf + 1;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(next);
      feedLine(line);
    }
  }
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : String(chunk);
      drain();
      if (utf8ByteLength(buffer) > HTTP_MAX_EVENT_BYTES) throw overflow();
      return out.splice(0);
    },
    end() {
      if (buffer.length > 0) {
        const line = buffer;
        buffer = "";
        feedLine(line);
      }
      if (data.length > 0) dispatch();
      return out.splice(0);
    },
  };
}

function parseMessage(payload) {
  let message;
  try {
    message = JSON.parse(payload);
  } catch {
    throw new McpError("MCP server sent invalid data", "protocol");
  }
  if (!isObject(message) || message.jsonrpc !== "2.0") {
    throw new McpError("MCP server sent invalid data", "protocol");
  }
  return message;
}

function responseOutcome(message) {
  const hasResult = hasOwn(message, "result");
  const hasError = hasOwn(message, "error");
  if (hasResult === hasError) throw new McpError("MCP server sent an invalid response", "protocol");
  if (hasError) {
    const error = message.error;
    if (!isObject(error) || !Number.isInteger(error.code) || typeof error.message !== "string") {
      throw new McpError("MCP server sent an invalid response", "protocol");
    }
    throw new McpError("MCP server returned an error", "rpc");
  }
  return { result: message.result };
}

function messageResult(message, id) {
  if (typeof message.method === "string") return null;
  if (!hasOwn(message, "id") || message.id !== id) return null;
  return responseOutcome(message);
}

export function validateToolCallResult(result) {
  if (!isObject(result) || !Array.isArray(result.content)) {
    throw new McpError("MCP server returned an invalid tool result", "protocol");
  }
  if (hasOwn(result, "isError") && typeof result.isError !== "boolean") {
    throw new McpError("MCP server returned an invalid tool result", "protocol");
  }
  for (const item of result.content) {
    if (!isObject(item) || typeof item.type !== "string" || item.type.length === 0) {
      throw new McpError("MCP server returned an invalid tool result", "protocol");
    }
    if (item.type === "text" && typeof item.text !== "string") {
      throw new McpError("MCP server returned an invalid tool result", "protocol");
    }
    if ((item.type === "image" || item.type === "audio") && (typeof item.data !== "string" || typeof item.mimeType !== "string")) {
      throw new McpError("MCP server returned an invalid tool result", "protocol");
    }
    if (item.type === "resource_link" && (typeof item.name !== "string" || typeof item.uri !== "string")) {
      throw new McpError("MCP server returned an invalid tool result", "protocol");
    }
    if (item.type === "resource" && (!isObject(item.resource) || typeof item.resource.uri !== "string")) {
      throw new McpError("MCP server returned an invalid tool result", "protocol");
    }
  }
  return result;
}

function validateMethodResult(result, method) {
  if (method !== "tools/call") return result;
  return validateToolCallResult(result);
}

function mediaTypeOf(value) {
  if (typeof value !== "string") return "";
  const index = value.indexOf(";");
  return (index >= 0 ? value.slice(0, index) : value).trim().toLowerCase();
}

async function releaseReader(reader, cancel) {
  if (cancel) {
    try {
      await reader.cancel();
    } catch {}
  }
  try {
    reader.releaseLock();
  } catch {}
}

async function discardBody(response) {
  try {
    if (response.body && typeof response.body.cancel === "function") await response.body.cancel();
  } catch {}
}

async function readTextBody(response, signal, maxBytes) {
  if (!response.body) throw new McpError("MCP server sent an unexpected message", "protocol");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  let finished = false;
  try {
    while (true) {
      if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new McpError("MCP server response exceeded the size limit", "protocol");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    if (err instanceof McpError) throw err;
    if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
    throw new McpError("MCP server response stream failed", "protocol");
  } finally {
    await releaseReader(reader, !finished);
  }
}

async function readSseResult(response, id, signal, maxBytes) {
  if (!response.body) throw new McpError("MCP server sent an unexpected message", "protocol");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const sse = createSseDecoder();
  let bytes = 0;
  let matched = null;
  let finished = false;
  let streamFailed = false;
  try {
    while (!matched) {
      if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new McpError("MCP server response exceeded the size limit", "protocol");
      for (const payload of sse.push(decoder.decode(value, { stream: true }))) {
        matched = messageResult(parseMessage(payload), id);
        if (matched) break;
      }
    }
    if (!matched) {
      for (const payload of sse.end()) {
        matched = messageResult(parseMessage(payload), id);
        if (matched) break;
      }
    }
    if (!matched) throw new McpError("MCP server ended the response without a result", "protocol");
    return matched;
  } catch (err) {
    if (err instanceof McpError) throw err;
    if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
    streamFailed = true;
    throw new McpError("MCP server response stream failed", "protocol");
  } finally {
    await releaseReader(reader, !finished && !streamFailed);
  }
}

export async function readHttpMcpResponse(response, options = {}) {
  const id = options.id;
  const method = options.method;
  const signal = options.signal;
  const maxBytes = options.maxBytes === undefined ? HTTP_MAX_RESPONSE_BYTES : options.maxBytes;
  if (signal && signal.aborted) {
    await discardBody(response);
    throw new McpError("Cancelled", "cancelled");
  }
  const contentType = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-type") : null;
  const mediaType = mediaTypeOf(contentType);
  if (mediaType === "text/event-stream") {
    const outcome = await readSseResult(response, id, signal, maxBytes);
    return validateMethodResult(outcome.result, method);
  }
  if (mediaType === "application/json") {
    const text = await readTextBody(response, signal, maxBytes);
    const message = parseMessage(text);
    if (typeof message.method === "string") throw new McpError("MCP server sent an unexpected message", "protocol");
    if (!hasOwn(message, "id") || message.id !== id) {
      throw new McpError("MCP server answered a different request", "protocol");
    }
    const outcome = responseOutcome(message);
    return validateMethodResult(outcome.result, method);
  }
  await discardBody(response);
  throw new McpError("MCP server returned an unsupported response", "protocol");
}

export function createHttpConnection(config, options = {}) {
  const label = config.name;
  const url = config.url;
  const handshakeTimeoutMs = options.handshakeTimeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.handshakeTimeoutMs;
  const state = { sessionId: null, protocolVersion: null };
  const inflight = new Set();
  let nextId = 1;
  let closed = false;
  let closePromise = null;

  function unavailable(code) {
    return new McpError("MCP server \"" + label + "\" is not available", code || "closed");
  }

  function send(message, sendOptions) {
    const controller = new AbortController();
    const external = sendOptions.signal;
    const cancellation = createToolCallCancellation({
      id: message.id,
      method: message.method,
      expectResponse: sendOptions.expectResponse,
      isHandshake: sendOptions.isHandshake,
    });
    let timer = null;
    let reason = null;
    const current = () => ({
      sessionId: state.sessionId,
      protocolVersion: state.protocolVersion,
      closed,
    });
    const sendCancellation = (notification) => {
      if (!notification) return;
      notify(notification.method, notification.params, { timeoutMs: CANCEL_NOTIFY_TIMEOUT_MS }).catch(() => {});
    };
    const trigger = (nextReason) => {
      const outcome = cancellation.trigger(nextReason, current());
      if (!outcome) return null;
      reason = outcome.reason;
      return outcome;
    };
    const onExternalAbort = () => {
      const outcome = trigger("cancelled");
      if (!outcome) return;
      controller.abort();
      sendCancellation(outcome.notification);
    };
    const cancel = () => {
      cancellation.close();
      if (reason === null) reason = "closed";
      controller.abort();
    };
    if (external) {
      if (external.aborted) return Promise.reject(new McpError("Cancelled", "cancelled"));
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
    inflight.add(cancel);
    cancellation.start(current());
    const exec = async () => {
      let response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: Object.assign(buildHttpHeaders(config, state), { "content-type": "application/json" }),
          body: JSON.stringify(message),
          redirect: "error",
          signal: controller.signal,
        });
      } catch {
        if (reason === "closed") throw unavailable();
        if (reason === "cancelled") throw new McpError("Cancelled", "cancelled");
        if (reason === "timeout") throw new McpError("Timed out", "timeout");
        throw new McpError("MCP server \"" + label + "\" request failed", "http");
      }
      try {
        if (closed || reason === "closed") {
          await discardBody(response);
          throw unavailable();
        }
        if (reason === "cancelled") {
          await discardBody(response);
          throw new McpError("Cancelled", "cancelled");
        }
        if (reason === "timeout") {
          await discardBody(response);
          throw new McpError("Timed out", "timeout");
        }
        if (!response.ok) {
          await discardBody(response);
          throw new McpError("MCP server \"" + label + "\" returned HTTP status " + response.status, "http");
        }
        if (sendOptions.isHandshake) {
          const sessionId = await readSessionIdOrRelease(response);
          if (sessionId !== null) state.sessionId = sessionId;
        }
        if (!sendOptions.expectResponse) {
          await discardBody(response);
          return undefined;
        }
        return await readHttpMcpResponse(response, {
          id: message.id,
          method: message.method,
          signal: controller.signal,
          maxBytes: HTTP_MAX_RESPONSE_BYTES,
        });
      } catch (err) {
        if (reason === "closed") throw unavailable();
        if (reason === "cancelled") throw new McpError("Cancelled", "cancelled");
        if (reason === "timeout") throw new McpError("Timed out", "timeout");
        throw err;
      }
    };
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const outcome = trigger("timeout");
        if (!outcome) return;
        controller.abort();
        reject(new McpError("Timed out", "timeout"));
        sendCancellation(outcome.notification);
      }, sendOptions.timeoutMs);
    });
    return Promise.race([exec(), timeout]).finally(() => {
      cancellation.settle();
      if (timer) clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
      inflight.delete(cancel);
    });
  }

  function request(method, params, requestOptions = {}) {
    if (closed) return Promise.reject(unavailable());
    const signal = requestOptions.signal;
    if (signal && signal.aborted) return Promise.reject(new McpError("Cancelled", "cancelled"));
    const id = nextId++;
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    return send(message, {
      timeoutMs: requestOptions.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : requestOptions.timeoutMs,
      signal,
      expectResponse: true,
      isHandshake: method === "initialize",
    });
  }

  function notify(method, params, notifyOptions = {}) {
    if (closed) return Promise.reject(unavailable());
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    return send(message, {
      timeoutMs: notifyOptions.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : notifyOptions.timeoutMs,
      signal: notifyOptions.signal,
      expectResponse: false,
      isHandshake: false,
    });
  }

  async function initialize(signal) {
    const { tools } = await handshake({
      label,
      request,
      notify: (method, params) => notify(method, params, handshakeNotifyOptions(signal, handshakeTimeoutMs)),
      signal,
      handshakeTimeoutMs,
      protocolVersion: HTTP_PROTOCOL_VERSION,
      onProtocolVersion(version) {
        state.protocolVersion = version;
      },
    });
    return tools;
  }

  function callTool(toolName, args, callOptions = {}) {
    return request("tools/call", { name: toolName, arguments: args || {} }, callOptions);
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    const sessionId = typeof state.sessionId === "string" ? state.sessionId : null;
    for (const cancel of Array.from(inflight)) cancel();
    closePromise = (async () => {
      if (!sessionId) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CLOSE_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          method: "DELETE",
          headers: buildHttpHeaders(config, state),
          redirect: "error",
          signal: controller.signal,
        });
        await discardBody(response);
      } catch {
      } finally {
        clearTimeout(timer);
      }
    })();
    return closePromise;
  }

  return { name: label, initialize, callTool, close };
}
