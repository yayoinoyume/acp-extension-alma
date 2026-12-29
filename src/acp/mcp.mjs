import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { isAbsolute } from "node:path";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const MAX_PAGES = 100;

export class McpError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function serverLabel(raw, index) {
  if (isObject(raw) && typeof raw.name === "string" && raw.name.trim()) return raw.name.trim().slice(0, 80);
  return "#" + (index + 1);
}

function validateServer(raw, index, http) {
  const label = serverLabel(raw, index);
  if (!isObject(raw)) throw new McpError("Invalid MCP server entry " + label, "invalid_params");
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new McpError("Invalid MCP server name for entry " + label, "invalid_params");
  }
  if (raw.name.includes("/")) {
    throw new McpError("Invalid MCP server name \"" + label + "\"", "invalid_params");
  }
  const type = typeof raw.type === "string" ? raw.type : "stdio";
  if (type === "http") {
    if (!http) throw new McpError("Unsupported MCP transport for server \"" + label + "\"", "unsupported_transport");
    return { transport: "http", config: http.validate(raw, label) };
  }
  if (type !== "stdio" || typeof raw.url === "string") {
    throw new McpError("Unsupported MCP transport for server \"" + label + "\"", "unsupported_transport");
  }
  if (typeof raw.command !== "string" || !raw.command.trim()) {
    throw new McpError("Invalid MCP command for server \"" + label + "\"", "invalid_params");
  }
  const args = raw.args === undefined || raw.args === null ? [] : raw.args;
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string")) {
    throw new McpError("Invalid MCP args for server \"" + label + "\"", "invalid_params");
  }
  const envList = raw.env === undefined || raw.env === null ? [] : raw.env;
  if (!Array.isArray(envList)) {
    throw new McpError("Invalid MCP env for server \"" + label + "\"", "invalid_params");
  }
  const env = {};
  for (const item of envList) {
    if (!isObject(item) || typeof item.name !== "string" || !item.name || typeof item.value !== "string") {
      throw new McpError("Invalid MCP env for server \"" + label + "\"", "invalid_params");
    }
    env[item.name] = item.value;
  }
  return { transport: "stdio", config: { name: raw.name, command: raw.command, args, env } };
}

export async function handshake(options) {
  const label = options.label;
  const request = options.request;
  const notify = options.notify;
  const signal = options.signal;
  const handshakeTimeoutMs = options.handshakeTimeoutMs === undefined ? 10000 : options.handshakeTimeoutMs;
  const protocolVersion = typeof options.protocolVersion === "string" ? options.protocolVersion : MCP_PROTOCOL_VERSION;
  if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
  const result = await request("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "alma-acp", version: "0.1.0" },
  }, { timeoutMs: handshakeTimeoutMs, signal });
  if (!isObject(result)) {
    throw new McpError("MCP server \"" + label + "\" returned an invalid initialize result", "protocol");
  }
  if (typeof result.protocolVersion !== "string" || !MCP_SUPPORTED_VERSIONS.has(result.protocolVersion)) {
    throw new McpError("MCP server \"" + label + "\" returned an unsupported protocol version", "protocol");
  }
  if (!isObject(result.capabilities)) {
    throw new McpError("MCP server \"" + label + "\" returned invalid capabilities", "protocol");
  }
  const negotiatedVersion = result.protocolVersion;
  if (typeof options.onProtocolVersion === "function") options.onProtocolVersion(negotiatedVersion);
  const supportsTools = isObject(result.capabilities.tools);
  if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
  await notify("notifications/initialized");
  const tools = [];
  if (!supportsTools) return { protocolVersion: negotiatedVersion, tools };
  const seenCursors = new Set();
  let cursor = undefined;
  let pageCount = 0;
  while (true) {
    if (signal && signal.aborted) throw new McpError("Cancelled", "cancelled");
    const res = await request("tools/list", cursor ? { cursor } : {}, { timeoutMs: handshakeTimeoutMs, signal });
    if (!isObject(res) || !Array.isArray(res.tools)) {
      throw new McpError("MCP server \"" + label + "\" returned an invalid tools list", "protocol");
    }
    for (const tool of res.tools) {
      if (!isObject(tool) || typeof tool.name !== "string" || !tool.name) continue;
      if (tools.some((item) => item.name === tool.name)) continue;
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isObject(tool.inputSchema) ? tool.inputSchema : undefined,
      });
    }
    if (typeof res.nextCursor === "string" && res.nextCursor) {
      if (seenCursors.has(res.nextCursor)) {
        throw new McpError("MCP server \"" + label + "\" repeated a pagination cursor", "protocol");
      }
      seenCursors.add(res.nextCursor);
      pageCount += 1;
      if (pageCount >= MAX_PAGES) {
        throw new McpError("MCP server \"" + label + "\" exceeded the pagination limit", "protocol");
      }
      cursor = res.nextCursor;
    } else {
      break;
    }
  }
  return { protocolVersion: negotiatedVersion, tools };
}

function createConnection(config, handshakeTimeoutMs, cwd) {
  const label = config.name;
  const child = spawn(config.command, config.args, {
    cwd,
    env: config.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  const pending = new Map();
  let nextId = 1;
  let exited = false;
  let exitInfo = null;
  let closed = false;
  let closePromise = null;
  let spawnError = null;
  let broken = false;
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  child.stdin.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stderr.resume();

  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitInfo = { code, signal };
      for (const [, entry] of pending) {
        entry.finish(new McpError("MCP server \"" + label + "\" exited", "exited"));
      }
      resolve(exitInfo);
    });
    child.once("error", () => {
      spawnError = true;
      for (const [, entry] of pending) {
        entry.finish(new McpError("MCP server \"" + label + "\" failed to start", "spawn"));
      }
      if (!exited) {
        exited = true;
        resolve({ code: null, signal: null });
      }
    });
  });

  function writeLine(obj) {
    if (closed || exited || spawnError || broken || !child.stdin || child.stdin.destroyed) {
      return Promise.reject(new McpError("MCP server \"" + label + "\" is not available", "closed"));
    }
    const line = JSON.stringify(obj) + "\n";
    return new Promise((resolve, reject) => {
      try {
        const ok = child.stdin.write(line, (err) => {
          if (err) reject(new McpError("MCP server \"" + label + "\" write failed", "write"));
          else resolve();
        });
        if (ok === false) {
          child.stdin.once("drain", () => resolve());
        }
      } catch {
        reject(new McpError("MCP server \"" + label + "\" write failed", "write"));
      }
    });
  }

  function failAll(err) {
    for (const [, entry] of pending) entry.finish(err);
  }

  function handleMessage(line) {
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      failAll(new McpError("MCP server \"" + label + "\" sent invalid data", "protocol"));
      return;
    }
    if (!isObject(msg)) {
      failAll(new McpError("MCP server \"" + label + "\" sent invalid data", "protocol"));
      return;
    }
    if (typeof msg.method === "string") {
      if (Object.prototype.hasOwnProperty.call(msg, "id")) {
        if (msg.method === "ping") {
          writeLine({ jsonrpc: "2.0", id: msg.id, result: {} }).catch(() => {});
        } else {
          writeLine({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }).catch(() => {});
        }
      }
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(msg, "id")) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    if (Object.prototype.hasOwnProperty.call(msg, "error")) {
      const errMsg = isObject(msg.error) && typeof msg.error.message === "string" ? msg.error.message.slice(0, 500) : "MCP request failed";
      entry.finish(new McpError(errMsg, "rpc"));
    } else {
      entry.finish(null, msg.result);
    }
  }

  child.stdout.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) handleMessage(line);
    }
  });
  child.stdout.on("error", () => {
    broken = true;
    failAll(new McpError("MCP server \"" + label + "\" stream error", "protocol"));
  });
  child.stdout.on("end", () => {
    buffer += decoder.end();
    if (buffer.trim()) handleMessage(buffer.trim());
    if (!exited) {
      broken = true;
      failAll(new McpError("MCP server \"" + label + "\" closed its output", "closed"));
    }
  });

  function request(method, params, options = {}) {
    const timeoutMs = options.timeoutMs === undefined ? 10000 : options.timeoutMs;
    const signal = options.signal;
    if (closed || exited || spawnError || broken) {
      return Promise.reject(new McpError("MCP server \"" + label + "\" is not available", "closed"));
    }
    if (signal && signal.aborted) {
      return Promise.reject(new McpError("Cancelled", "cancelled"));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        pending.delete(id);
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(result);
      };
      const onAbort = () => {
        writeLine({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "cancelled" } }).catch(() => {});
        finish(new McpError("Cancelled", "cancelled"));
      };
      timer = setTimeout(() => {
        writeLine({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "timeout" } }).catch(() => {});
        finish(new McpError("Timed out", "timeout"));
      }, timeoutMs);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      pending.set(id, { finish });
      const message = { jsonrpc: "2.0", id, method };
      if (params !== undefined) message.params = params;
      writeLine(message).catch((err) => finish(err));
    });
  }

  function notify(method, params) {
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    return writeLine(message);
  }

  async function initialize(signal) {
    const { tools } = await handshake({ label, request, notify, signal, handshakeTimeoutMs });
    return tools;
  }

  function waitExit(ms) {
    return new Promise((resolve) => {
      if (exited) {
        resolve(true);
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(false);
      }, ms);
      exitPromise.then(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const [, entry] of pending) {
      entry.finish(new McpError("MCP server \"" + label + "\" closed", "closed"));
    }
    closePromise = (async () => {
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {}
      if (!exited) {
        const graceful = await waitExit(300);
        if (!graceful) {
          try {
            child.kill("SIGTERM");
          } catch {}
          const terminated = await waitExit(300);
          if (!terminated) {
            try {
              child.kill("SIGKILL");
            } catch {}
            let killed = await waitExit(500);
            if (!killed) {
              try {
                child.kill("SIGKILL");
              } catch {}
              killed = await waitExit(500);
            }
            if (!killed) {
              throw new McpError("MCP server \"" + label + "\" did not exit", "close");
            }
          }
        }
      }
    })();
    return closePromise;
  }

  function callTool(toolName, args, options = {}) {
    return request("tools/call", { name: toolName, arguments: args || {} }, options);
  }

  return { name: label, initialize, callTool, close };
}

export async function connectMcpServers(rawServers, options = {}) {
  if (!Array.isArray(rawServers)) throw new McpError("mcpServers must be an array", "invalid_params");
  if (typeof options.cwd !== "string" || !isAbsolute(options.cwd)) {
    throw new McpError("Invalid MCP working directory", "invalid_params");
  }
  const http = options.http === undefined || options.http === null ? null : options.http;
  if (http && (typeof http.validate !== "function" || typeof http.connect !== "function")) {
    throw new TypeError("Invalid HTTP MCP connector");
  }
  const entries = rawServers.map((raw, index) => validateServer(raw, index, http));
  const names = new Set();
  for (const entry of entries) {
    if (names.has(entry.config.name)) {
      throw new McpError("Duplicate MCP server name \"" + entry.config.name + "\"", "invalid_params");
    }
    names.add(entry.config.name);
  }
  const handshakeTimeoutMs = options.handshakeTimeoutMs === undefined ? 10000 : options.handshakeTimeoutMs;
  const signal = options.signal;
  const connections = [];
  const established = [];
  try {
    const results = await Promise.all(entries.map(async (entry) => {
      const httpTransport = entry.transport === "http";
      const connection = httpTransport
        ? http.connect(entry.config, { handshakeTimeoutMs, cwd: options.cwd })
        : createConnection(entry.config, handshakeTimeoutMs, options.cwd);
      connections.push(connection);
      const tools = await connection.initialize(signal);
      if (httpTransport) established.push("http");
      else established.push("stdio");
      return { connection, tools };
    }));
    const allTools = [];
    for (const result of results) {
      for (const tool of result.tools) {
        const qualifiedName = result.connection.name + "/" + tool.name;
        if (allTools.some((item) => item.qualifiedName === qualifiedName)) continue;
        allTools.push({
          serverName: result.connection.name,
          name: tool.name,
          qualifiedName,
          description: tool.description,
          inputSchema: tool.inputSchema,
          connection: result.connection,
        });
      }
    }
    let closePromise = null;
    function closeAll() {
      if (!closePromise) closePromise = Promise.allSettled(connections.map((connection) => connection.close())).then(() => undefined);
      return closePromise;
    }
    return {
      tools: allTools,
      establishedTransports() {
        return established.slice();
      },
      resolveTool(name) {
        if (typeof name !== "string" || !name) return { error: "invalid" };
        const exact = allTools.find((tool) => tool.qualifiedName === name);
        if (exact) return { tool: exact };
        const matches = allTools.filter((tool) => tool.name === name);
        if (matches.length === 1) return { tool: matches[0] };
        if (matches.length > 1) return { error: "ambiguous" };
        return { error: "not_found" };
      },
      async callTool(tool, args, callOptions = {}) {
        return await tool.connection.callTool(tool.name, args, callOptions);
      },
      close: closeAll,
    };
  } catch (err) {
    await Promise.allSettled(connections.map((connection) => connection.close()));
    throw err;
  }
}

export function summarizeMcpConnections(transports) {
  const counts = { http: 0, stdio: 0 };
  if (!Array.isArray(transports)) return counts;
  for (const transport of transports) {
    if (transport === "http") counts.http += 1;
    else if (transport === "stdio") counts.stdio += 1;
  }
  return counts;
}
