import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { serveAcp } from "../../src/acp/index.mjs";
import {
  spawnAdapter,
  makeStdioServer,
  initialize,
  newSession,
  promptText,
  updatesSince,
  agentTextFrom,
  toolResult,
  attachAutoAllow,
  isProcessAlive,
  repoRoot,
} from "./fixtures/client.mjs";

const ownedTempDirs = new Set();
let createdWorkBase = false;

function makeTempDir() {
  const base = path.join(repoRoot, ".work");
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base);
    createdWorkBase = true;
  }
  const dir = fs.mkdtempSync(path.join(base, "acp-fix-"));
  ownedTempDirs.add(dir);
  return dir;
}

function removeKnownFile(file) {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
}

function cleanupTempDir(dir) {
  if (!ownedTempDirs.has(dir)) throw new Error("temp directory is not owned: " + dir);
  removeKnownFile(path.join(dir, "mcp.pid"));
  removeKnownFile(path.join(dir, "factory.marker"));
  removeKnownFile(path.join(dir, "close.marker"));
  fs.rmdirSync(dir);
  ownedTempDirs.delete(dir);
  if (createdWorkBase && ownedTempDirs.size === 0) {
    fs.rmdirSync(path.join(repoRoot, ".work"));
    createdWorkBase = false;
  }
}

async function waitFor(check, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for " + label);
}

async function waitForPidFile(file, timeoutMs) {
  return await waitFor(() => {
    try {
      const text = fs.readFileSync(file, "utf8").trim();
      const num = Number(text);
      return Number.isInteger(num) && num > 0 ? num : null;
    } catch {
      return null;
    }
  }, timeoutMs, "pid file");
}

async function waitForFile(file, timeoutMs) {
  return await waitFor(() => {
    try {
      return fs.existsSync(file) ? true : null;
    } catch {
      return null;
    }
  }, timeoutMs, "file " + file);
}

async function waitForDead(pid, timeoutMs) {
  await waitFor(() => (isProcessAlive(pid) ? null : true), timeoutMs, "process exit");
}

function killIfAlive(pid) {
  if (!pid) return;
  try {
    if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
  } catch {}
}

async function waitDone(done, timeoutMs) {
  let timer = null;
  try {
    await Promise.race([
      done,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("serveAcp did not settle")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("session cwd is passed to each session MCP child process", async () => {
  const client = spawnAdapter({ cwd: repoRoot });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const cwdA = path.join(repoRoot, "src/acp");
    const cwdB = path.join(repoRoot, "test/acp");
    const a = await newSession(client, [makeStdioServer("A")], cwdA);
    const b = await newSession(client, [makeStdioServer("B")], cwdB);
    const gotA = await toolResult(client, a.sessionId, "/tool fixture-A/cwd {}");
    const gotB = await toolResult(client, b.sessionId, "/tool fixture-B/cwd {}");
    assert.equal(fs.realpathSync(gotA), fs.realpathSync(cwdA));
    assert.equal(fs.realpathSync(gotB), fs.realpathSync(cwdB));
    assert.notEqual(fs.realpathSync(gotA), fs.realpathSync(repoRoot));
    assert.notEqual(fs.realpathSync(gotB), fs.realpathSync(repoRoot));
  } finally {
    await client.dispose();
  }
});

test("stdin end during a paused MCP handshake aborts creation and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_MCP_TIMEOUT_MS: "5000" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", {
      extraEnv: [
        { name: "FIXTURE_PID_FILE", value: pidFile },
        { name: "FIXTURE_HANG_INIT", value: "1" },
      ],
    });
    const pending = client.request("session/new", { cwd: repoRoot, mcpServers: [server] }).catch((err) => err);
    pid = await waitForPidFile(pidFile, 3000);
    assert.equal(isProcessAlive(pid), true);
    client.closeInput();
    const exit = await client.waitExit(2500);
    assert.equal(exit.code, 0);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
    await pending;
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("stdin end during a paused session factory aborts creation and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  const factoryMarker = path.join(dir, "factory.marker");
  let pid = null;
  const client = spawnAdapter({
    env: {
      ACP_TEST_FACTORY_MARKER: factoryMarker,
      ACP_TEST_HANG_FACTORY: "1",
    },
  });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    const pending = client.request("session/new", { cwd: repoRoot, mcpServers: [server] }).catch((err) => err);
    pid = await waitForPidFile(pidFile, 3000);
    await waitForFile(factoryMarker, 3000);
    assert.equal(isProcessAlive(pid), true);
    client.closeInput();
    const exit = await client.waitExit(2500);
    assert.equal(exit.code, 0);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
    await pending;
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("stdin end while session factory is delayed closes the late session and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  const factoryMarker = path.join(dir, "factory.marker");
  const closeMarker = path.join(dir, "close.marker");
  let pid = null;
  const client = spawnAdapter({
    env: {
      ACP_TEST_FACTORY_MARKER: factoryMarker,
      ACP_TEST_DELAY_FACTORY_MS: "120",
      ACP_TEST_CLOSE_MARKER: closeMarker,
    },
  });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    const pending = client.request("session/new", { cwd: repoRoot, mcpServers: [server] }).catch((err) => err);
    pid = await waitForPidFile(pidFile, 3000);
    await waitForFile(factoryMarker, 3000);
    client.closeInput();
    const exit = await client.waitExit(2500);
    assert.equal(exit.code, 0);
    await waitForDead(pid, 1000);
    await waitForFile(closeMarker, 1000);
    await pending;
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("stdout close during a paused MCP handshake exits the adapter bounded and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_MCP_TIMEOUT_MS: "5000" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", {
      extraEnv: [
        { name: "FIXTURE_PID_FILE", value: pidFile },
        { name: "FIXTURE_HANG_INIT", value: "1" },
      ],
    });
    const pending = client.request("session/new", { cwd: repoRoot, mcpServers: [server] }).catch((err) => err);
    pid = await waitForPidFile(pidFile, 3000);
    assert.equal(isProcessAlive(pid), true);
    client.child.stdout.destroy();
    client.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "trigger", method: "initialize", params: { protocolVersion: 1 } }) + "\n");
    const exit = await client.waitExit(2500);
    assert.equal(exit.code, 0);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
    await pending;
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("stdout close during a paused MCP handshake aborts creation and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const input = new PassThrough();
  const output = new PassThrough();
  let outputText = "";
  output.on("data", (chunk) => {
    outputText += chunk.toString("utf8");
  });
  const done = serveAcp({
    stdin: input,
    stdout: output,
    createSession: async () => {
      throw new Error("should not be called");
    },
  });
  try {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
    await waitFor(() => outputText.includes("\"id\":1"), 2000, "initialize response");
    const server = makeStdioServer("A", {
      extraEnv: [
        { name: "FIXTURE_PID_FILE", value: pidFile },
        { name: "FIXTURE_HANG_INIT", value: "1" },
      ],
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repoRoot, mcpServers: [server] } }) + "\n");
    pid = await waitForPidFile(pidFile, 3000);
    assert.equal(isProcessAlive(pid), true);
    output.destroy();
    await waitDone(done, 2500);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    try {
      input.end();
    } catch {}
    try {
      output.destroy();
    } catch {}
    try {
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 500))]);
    } catch {}
    cleanupTempDir(dir);
  }
});

test("stdout close during a paused session factory aborts creation and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  const factoryMarker = path.join(dir, "factory.marker");
  let pid = null;
  const input = new PassThrough();
  const output = new PassThrough();
  let outputText = "";
  output.on("data", (chunk) => {
    outputText += chunk.toString("utf8");
  });
  const done = serveAcp({
    stdin: input,
    stdout: output,
    createSession: async () => {
      fs.writeFileSync(factoryMarker, "called");
      return await new Promise(() => {});
    },
  });
  try {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
    await waitFor(() => outputText.includes("\"id\":1"), 2000, "initialize response");
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repoRoot, mcpServers: [server] } }) + "\n");
    pid = await waitForPidFile(pidFile, 3000);
    await waitForFile(factoryMarker, 3000);
    assert.equal(isProcessAlive(pid), true);
    output.destroy();
    await waitDone(done, 2500);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    try {
      input.end();
    } catch {}
    try {
      output.destroy();
    } catch {}
    try {
      await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 500))]);
    } catch {}
    cleanupTempDir(dir);
  }
});

test("session close stays bounded and still reaps MCP child when backend close hangs", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_HANG_CLOSE: "1", ACP_TEST_CLOSE_TIMEOUT_MS: "100" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    const s = await newSession(client, [server]);
    pid = await waitForPidFile(pidFile, 3000);
    assert.equal(isProcessAlive(pid), true);
    const res = await client.request("session/close", { sessionId: s.sessionId }, { timeoutMs: 2500 });
    assert.deepEqual(res, {});
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("session close still reaps MCP child when backend close throws", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_CLOSE_THROW: "1" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    const s = await newSession(client, [server]);
    pid = await waitForPidFile(pidFile, 3000);
    assert.equal(isProcessAlive(pid), true);
    const res = await client.request("session/close", { sessionId: s.sessionId }, { timeoutMs: 2500 });
    assert.deepEqual(res, {});
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("duplicate or slash-containing MCP server names are rejected", async () => {
  const client = spawnAdapter();
  try {
    await initialize(client, 1);
    const server = makeStdioServer("A");
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [server, { ...server }] }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("A", { name: "bad/name" })] }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
  } finally {
    await client.dispose();
  }
});

test("MCP tools/list pagination, duplicate cursors, missing tools capability and bad protocol version are handled", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const paged = await newSession(client, [makeStdioServer("P", { extraEnv: [{ name: "FIXTURE_PAGE_SIZE", value: "2" }] })]);
    const list = await promptText(client, paged.sessionId, "/tools");
    assert.equal(list.stopReason, "end_turn");
    const listText = agentTextFrom(updatesSince(client, 0, paged.sessionId));
    assert.match(listText, /fixture-P\/echo/);
    assert.match(listText, /fixture-P\/env_keys/);
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("L", { extraEnv: [{ name: "FIXTURE_LOOP_CURSOR", value: "1" }] })] }),
      (err) => err.rpcError && err.rpcError.code === -32603
    );
    const noTools = await newSession(client, [makeStdioServer("N", { extraEnv: [{ name: "FIXTURE_NO_TOOLS_CAP", value: "1" }] })]);
    const noToolsList = await promptText(client, noTools.sessionId, "/tools");
    assert.equal(noToolsList.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, 0, noTools.sessionId)), /No tools available in this session\./);
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("V", { extraEnv: [{ name: "FIXTURE_BAD_VERSION", value: "1" }] })] }),
      (err) => err.rpcError && err.rpcError.code === -32603
    );
  } finally {
    await client.dispose();
  }
});

test("session factory failure closes the MCP child and returns a safe error", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_FACTORY_THROW: "1" } });
  try {
    await initialize(client, 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile }] });
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [server] }, { timeoutMs: 2500 }),
      (err) => err.rpcError && err.rpcError.code === -32603 && err.rpcError.message === "FACTORY_BOOM"
    );
    pid = await waitForPidFile(pidFile, 2000);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("MCP handshake timeout fails session/new and reaps the tool process", async () => {
  const dir = makeTempDir();
  const pidFile = path.join(dir, "mcp.pid");
  let pid = null;
  const client = spawnAdapter({ env: { ACP_TEST_MCP_TIMEOUT_MS: "150" } });
  try {
    await initialize(client, 1);
    const server = makeStdioServer("A", {
      extraEnv: [
        { name: "FIXTURE_PID_FILE", value: pidFile },
        { name: "FIXTURE_HANG_INIT", value: "1" },
      ],
    });
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [server] }, { timeoutMs: 2500 }),
      (err) => err.rpcError && err.rpcError.code === -32603
    );
    pid = await waitForPidFile(pidFile, 2000);
    await waitForDead(pid, 1000);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("invalid permission responses never execute the tool", async () => {
  const client = spawnAdapter();
  try {
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      return { result: { outcome: { outcome: "selected", optionId: "not-allowed" } } };
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const before = client.messages.length;
    const res = await promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    assert.equal(res.stopReason, "end_turn");
    const updates = updatesSince(client, before, s.sessionId);
    assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
    assert.ok(!updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
    attachAutoAllow(client);
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/state {}"), "STATE[A]:0");
  } finally {
    await client.dispose();
  }
});

test("cancel right after tool_call pending leaves a terminal tool_call_update", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const before = client.messages.length;
    const id = "cancel-race-1";
    const prompt = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: { sessionId: s.sessionId, prompt: [{ type: "text", text: "/tool fixture-A/echo {\"message\":\"race\"}" }] },
    });
    const cancel = JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: s.sessionId } });
    client.child.stdin.write(prompt + "\n" + cancel + "\n");
    const response = await client.waitFor((msg) => msg.id === id && !msg.method, 5000, before);
    assert.equal(response.result && response.result.stopReason, "cancelled");
    const updates = updatesSince(client, before, s.sessionId);
    const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call");
    for (const call of toolCalls) {
      const terminal = updates.some((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === call.toolCallId && (u.status === "failed" || u.status === "completed"));
      assert.ok(terminal, "tool call must have a terminal update");
    }
  } finally {
    await client.dispose();
  }
});

test("concurrent session/new calls create isolated sessions and tools", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const [a, b] = await Promise.all([
      newSession(client, [makeStdioServer("A")]),
      newSession(client, [makeStdioServer("B")]),
    ]);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(await toolResult(client, a.sessionId, "/tool fixture-A/echo {\"message\":\"ca\"}"), "ECHO[A]:ca");
    assert.equal(await toolResult(client, b.sessionId, "/tool fixture-B/echo {\"message\":\"cb\"}"), "ECHO[B]:cb");
  } finally {
    await client.dispose();
  }
});

test("MCP server exit mid-session fails the tool call without crashing the adapter", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const before = client.messages.length;
    const res = await promptText(client, s.sessionId, "/tool fixture-A/die {}");
    assert.equal(res.stopReason, "end_turn");
    const updates = updatesSince(client, before, s.sessionId);
    assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
    const next = await promptText(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"after\"}");
    assert.equal(next.stopReason, "end_turn");
    const nextUpdates = updatesSince(client, before, s.sessionId);
    assert.ok(nextUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
  } finally {
    await client.dispose();
  }
});
