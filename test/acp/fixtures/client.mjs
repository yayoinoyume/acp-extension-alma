import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../../..");
export const adapterPath = path.join(here, "adapter.mjs");
export const mcpFixturePath = path.join(here, "mcp-server.mjs");

export function makeStdioServer(id, options = {}) {
  const args = [mcpFixturePath, id];
  if (options.extraArgs) args.push(...options.extraArgs);
  const env = [{ name: "FIXTURE_ID", value: id }];
  if (options.extraEnv) env.push(...options.extraEnv);
  return {
    name: options.name || "fixture-" + id,
    command: process.execPath,
    args,
    env,
  };
}

export function spawnAdapter(options = {}) {
  const child = spawn(process.execPath, [adapterPath], {
    cwd: options.cwd || repoRoot,
    env: { ...(options.env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  return new AdapterClient(child);
}

export const backendAdapterPath = path.join(here, "backend-adapter.mjs");

export function spawnBackendAdapter(options = {}) {
  const child = spawn(process.execPath, [backendAdapterPath], {
    cwd: options.cwd || repoRoot,
    env: { ...(options.env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  return new AdapterClient(child);
}

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function initialize(client, protocolVersion = 1) {
  return await client.request("initialize", {
    protocolVersion,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "acp-test-client", version: "1.0.0" },
  });
}

export async function newSession(client, mcpServers, cwd = repoRoot) {
  return await client.request("session/new", { cwd, mcpServers });
}

export async function promptText(client, sessionId, text, timeoutMs = 10000) {
  return await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, { timeoutMs });
}

export function updatesSince(client, fromIndex, sessionId) {
  return client.messages
    .slice(fromIndex)
    .filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === sessionId)
    .map((msg) => msg.params.update);
}

export function agentTextFrom(updates) {
  return updates
    .filter((update) => update && update.sessionUpdate === "agent_message_chunk" && update.content && update.content.type === "text")
    .map((update) => update.content.text)
    .join("\n");
}

export function toolResultTextFrom(updates) {
  const completed = updates.find((update) => update && update.sessionUpdate === "tool_call_update" && update.status === "completed");
  if (!completed || !Array.isArray(completed.content)) return "";
  return completed.content.map((item) => (item && item.content && item.content.text) || "").join("");
}

export async function toolResult(client, sessionId, command) {
  const before = client.messages.length;
  const result = await promptText(client, sessionId, command);
  if (!result || result.stopReason !== "end_turn") throw new Error("unexpected prompt result");
  const updates = updatesSince(client, before, sessionId);
  const text = toolResultTextFrom(updates);
  if (!text) throw new Error("missing completed tool result");
  return text;
}

export function attachAutoAllow(client) {
  client.onServerRequest = async (msg) => {
    if (msg.method === "session/request_permission") {
      return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
}

export class AdapterClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.rawLines = [];
    this.serverRequests = [];
    this.responses = new Map();
    this.invalidLines = [];
    this.stderr = "";
    this.exit = null;
    this.waiters = new Set();
    this.onServerRequest = null;
    this.decoder = new StringDecoder("utf8");
    this.buffer = "";
    this.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.exit = { code, signal };
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error("adapter exited"));
        }
        this.pending.clear();
        resolve(this.exit);
      });
    });
    child.stdout.on("data", (chunk) => this._onData(chunk));
    child.stdout.on("end", () => {
      this.buffer += this.decoder.end();
      if (this.buffer.trim()) this._onLine(this.buffer.trim());
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
  }
  _onData(chunk) {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let index;
    while ((index = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) this._onLine(line);
    }
  }
  _onLine(line) {
    this.rawLines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.invalidLines.push(line);
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      this.invalidLines.push(line);
      return;
    }
    this.messages.push(msg);
    if (typeof msg.method === "string" && Object.prototype.hasOwnProperty.call(msg, "id")) {
      this.serverRequests.push(msg);
      this._handleServerRequest(msg);
      this._notifyWaiters();
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, "id") && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"))) {
      const list = this.responses.get(msg.id) || [];
      list.push(msg);
      this.responses.set(msg.id, list);
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "JSON-RPC error");
          err.rpcError = msg.error;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
    }
    this._notifyWaiters();
  }
  async _handleServerRequest(msg) {
    if (typeof this.onServerRequest !== "function") return;
    let reply;
    try {
      reply = await this.onServerRequest(msg);
    } catch (err) {
      reply = { error: { code: -32603, message: err && err.message ? err.message : "handler error" } };
    }
    if (reply === undefined || reply === null) return;
    if (reply.error) {
      this._write({ jsonrpc: "2.0", id: msg.id, error: reply.error });
    } else {
      this._write({ jsonrpc: "2.0", id: msg.id, result: reply.result === undefined ? reply : reply.result });
    }
  }
  _notifyWaiters() {
    for (const waiter of Array.from(this.waiters)) waiter.check();
  }
  _write(obj) {
    if (this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }
  sendRaw(line) {
    if (this.child.stdin.destroyed) return;
    this.child.stdin.write(line);
  }
  request(method, params, options = {}) {
    const id = options.id !== undefined ? options.id : this.nextId++;
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 10000;
    return new Promise((resolve, reject) => {
      if (this.exit) {
        reject(new Error("adapter exited"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("request timeout: " + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }
  notify(method, params) {
    this._write({ jsonrpc: "2.0", method, params });
  }
  responseCount(id) {
    return (this.responses.get(id) || []).length;
  }
  waitFor(predicate, timeoutMs = 5000, fromIndex = 0) {
    for (let i = fromIndex; i < this.messages.length; i++) {
      if (predicate(this.messages[i], i)) return Promise.resolve(this.messages[i]);
    }
    return new Promise((resolve, reject) => {
      let timer = null;
      let waiter = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (waiter) this.waiters.delete(waiter);
      };
      waiter = {
        check: () => {
          for (let i = fromIndex; i < this.messages.length; i++) {
            if (predicate(this.messages[i], i)) {
              cleanup();
              resolve(this.messages[i]);
              return;
            }
          }
        },
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error("waitFor timeout"));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }
  closeInput() {
    this.child.stdin.end();
  }
  waitExit(timeoutMs = 5000) {
    if (this.exit) return Promise.resolve(this.exit);
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error("adapter exit timeout"));
      }, timeoutMs);
      this.exitPromise.then((exit) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(exit);
      });
    });
  }
  async dispose() {
    if (!this.exit) {
      try {
        this.child.stdin.end();
      } catch {}
      try {
        this.child.kill("SIGKILL");
      } catch {}
      try {
        await this.waitExit(2000);
      } catch {}
    }
    try {
      this.child.stdout.destroy();
    } catch {}
    try {
      this.child.stderr.destroy();
    } catch {}
  }
}
