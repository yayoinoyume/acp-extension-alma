import { StringDecoder } from "node:string_decoder";
import { writeFileSync } from "node:fs";

const serverId = process.argv[2] || "S";
const decoder = new StringDecoder("utf8");
let buffer = "";
let sideEffects = 0;
const pendingTimers = new Map();
let shuttingDown = false;

const pidFile = process.env.FIXTURE_PID_FILE;
if (pidFile) {
  try {
    writeFileSync(pidFile, String(process.pid));
  } catch {}
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text, isError) {
  const result = { content: [{ type: "text", text }] };
  if (isError) result.isError = true;
  return result;
}

const tools = [
  { name: "echo", description: "Echo text with server marker", inputSchema: { type: "object", properties: { message: { type: "string" } } } },
  { name: "pid", description: "Return the MCP server process id", inputSchema: { type: "object" } },
  { name: "cwd", description: "Return the MCP server working directory", inputSchema: { type: "object" } },
  { name: "fail", description: "Return an MCP tool error", inputSchema: { type: "object", properties: { message: { type: "string" } } } },
  { name: "rpc_fail", description: "Return a JSON-RPC error", inputSchema: { type: "object" } },
  { name: "sleep", description: "Wait before returning", inputSchema: { type: "object", properties: { ms: { type: "number" } } } },
  { name: "side_effect", description: "Increment an in-memory counter", inputSchema: { type: "object" } },
  { name: "state", description: "Read the in-memory counter", inputSchema: { type: "object" } },
  { name: "env_keys", description: "List environment variable names", inputSchema: { type: "object" } },
  { name: "die", description: "Exit the MCP server process", inputSchema: { type: "object" } },
];

function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (typeof msg.method !== "string") return;
  const isRequest = Object.prototype.hasOwnProperty.call(msg, "id");
  const id = msg.id;
  if (msg.method === "initialize") {
    if (!isRequest) return;
    if (process.env.FIXTURE_HANG_INIT === "1") return;
    const badVersion = process.env.FIXTURE_BAD_VERSION === "1";
    const noTools = process.env.FIXTURE_NO_TOOLS_CAP === "1";
    sendResult(id, {
      protocolVersion: badVersion ? "9999-01-01" : (typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05"),
      capabilities: noTools ? {} : { tools: {} },
      serverInfo: { name: "fixture-mcp", version: "1.0.0" },
    });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "notifications/cancelled") {
    const requestId = msg.params?.requestId;
    const timer = pendingTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(requestId);
    }
    return;
  }
  if (msg.method === "ping") {
    if (isRequest) sendResult(id, {});
    return;
  }
  if (msg.method === "tools/list") {
    if (!isRequest) return;
    if (process.env.FIXTURE_LOOP_CURSOR === "1") {
      sendResult(id, { tools: tools.slice(0, 2), nextCursor: "same" });
      return;
    }
    const pageSize = Number(process.env.FIXTURE_PAGE_SIZE || "0");
    if (Number.isInteger(pageSize) && pageSize > 0) {
      const start = msg.params?.cursor ? Number(msg.params.cursor) : 0;
      const safeStart = Number.isInteger(start) && start >= 0 ? start : 0;
      const slice = tools.slice(safeStart, safeStart + pageSize);
      const result = { tools: slice };
      if (safeStart + pageSize < tools.length) result.nextCursor = String(safeStart + pageSize);
      sendResult(id, result);
      return;
    }
    sendResult(id, { tools });
    return;
  }
  if (msg.method === "tools/call") {
    if (!isRequest) return;
    const name = msg.params?.name;
    const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments : {};
    if (name === "echo") {
      sendResult(id, textResult("ECHO[" + serverId + "]:" + String(args.message ?? "")));
      return;
    }
    if (name === "pid") {
      sendResult(id, textResult(String(process.pid)));
      return;
    }
    if (name === "cwd") {
      sendResult(id, textResult(process.cwd()));
      return;
    }
    if (name === "fail") {
      sendResult(id, textResult("FAIL[" + serverId + "]:" + String(args.message ?? "boom"), true));
      return;
    }
    if (name === "rpc_fail") {
      sendError(id, -32603, "RPC_FAIL[" + serverId + "]");
      return;
    }
    if (name === "side_effect") {
      sideEffects += 1;
      sendResult(id, textResult("SIDE_EFFECT[" + serverId + "]:" + sideEffects));
      return;
    }
    if (name === "state") {
      sendResult(id, textResult("STATE[" + serverId + "]:" + sideEffects));
      return;
    }
    if (name === "env_keys") {
      sendResult(id, textResult(Object.keys(process.env).sort().join(",")));
      return;
    }
    if (name === "die") {
      process.exit(0);
    }
    if (name === "sleep") {
      const ms = Number(args.ms ?? 1000);
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 1000;
      const timer = setTimeout(() => {
        pendingTimers.delete(id);
        sendResult(id, textResult("SLEEP_DONE[" + serverId + "]:" + delay));
      }, delay);
      pendingTimers.set(id, timer);
      return;
    }
    sendError(id, -32602, "Unknown tool");
    return;
  }
  if (isRequest) sendError(id, -32601, "Method not found");
}

process.stdin.on("data", (chunk) => {
  buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
  let index;
  while ((index = buffer.indexOf("\n")) !== -1) {
    let line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleMessage(msg);
  }
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const timer of pendingTimers.values()) clearTimeout(timer);
  pendingTimers.clear();
  process.exit(0);
}

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
