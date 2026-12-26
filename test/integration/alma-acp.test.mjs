import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
  generationErrorFrame,
  generationStoppedFrame,
  titleGeneratedFrame,
  todoUpdateFrame,
  subagentMessageAddedFrame,
  subagentMessageCompletedFrame,
} from "../alma/fixtures/fake-alma.mjs";
import { isProcessAlive } from "../acp/fixtures/client.mjs";
import {
  MODELS,
  makeWorkDir,
  isolatedEnv,
  spawnAlmaAcp,
  initialize,
  waitForPidFile,
  waitForDead,
  updatesSince,
  notificationsSince,
  mcpServerConfig,
  recordName,
} from "./fixtures/harness.mjs";

const NATIVE_TOOLS = [
  'Task',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'Skill',
  'SlashCommand',
  'Bash',
  'BashOutput',
  'KillShell',
  'Glob',
  'Grep',
  'Read',
  'Edit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'ToolSearch',
];

function simpleTurn(server, conn, frame, options = {}) {
  const threadId = frame.data.threadId;
  const mid = options.mid || threadId + "--m" + server.frames.filter((f) => f.type === "generate_response").length;
  const chunks = options.chunks || ["ok"];
  const userParts = frame.data.userMessage && Array.isArray(frame.data.userMessage.parts) ? frame.data.userMessage.parts : [];
  const userText = userParts.filter((p) => p && p.type === "text").map((p) => p.text).join("");
  const userMsg = server.addMessage(threadId, { id: options.userId || mid + "--u", role: "user", parts: [{ type: "text", text: userText }] });
  server.addMessage(threadId, { id: mid, role: "assistant", parts: [{ type: "text", text: chunks.join("") }] });
  const thread = server.threads.find((t) => t.id === threadId);
  if (thread) thread.metadata.activePath = [...(thread.metadata.activePath || []), userMsg.id, mid];
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
  conn.send(messageDeltaFrame(threadId, mid, chunks.map((text, index) => ({ type: "text_append", messageId: mid, threadId, seq: index + 1, partIndex: 0, partType: "text", text }))));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop", ...(options.completed || {}) }));
  return mid;
}

test("v2 probe downgrades to v1 and probe-only session has no persistent side effects", async (t) => {
  const work = await makeWorkDir(t, "int-probe-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  const init = await initialize(client, 2);
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.agentInfo, { name: "alma-acp", version: "0.1.0" });
  assert.equal(init.agentCapabilities.loadSession, true);
  assert.deepEqual(init.agentCapabilities.promptCapabilities, { image: true, audio: false, embeddedContext: true });
  assert.deepEqual(init.agentCapabilities.mcpCapabilities, { http: false, sse: false });
  for (const key of ["close", "list", "resume", "fork", "title", "delete", "status", "options"]) {
    assert.notEqual(init.agentCapabilities.sessionCapabilities[key], undefined, "missing session capability " + key);
  }
  assert.deepEqual(init.agentCapabilities._meta.lody.usage, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionTitle, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.subagentEvents, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.forkAtTurn, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionArchive, { version: 1, mode: "native" });
  assert.deepEqual(init.agentCapabilities._meta.lody.goal, {
    version: 1,
    actions: ["set", "pause", "resume", "clear"],
    controlActions: ["pause", "clear"],
    promptActions: ["set", "resume"],
  });
  assert.deepEqual(init.agentCapabilities._meta.lody.steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  assert.deepEqual(init.agentCapabilities._meta.lody.subagents, { version: 1, lifecycle: true, list: true, cancel: true, output: true });
  assert.deepEqual(init.agentCapabilities._meta.lody.compaction, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionHistory, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionActivity, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.worktreeProject, { version: 1 });
  assert.equal(server.requests.length, 0);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  assert.equal(typeof session.sessionId, "string");
  const modelOption = session.configOptions.find((option) => option.id === "model");
  assert.ok(modelOption);
  assert.equal(modelOption.options.some((option) => option.value === "prov-1:model-a"), true);
  assert.equal(server.threads.length, 0);
  assert.deepEqual(server.requests.map((r) => r.method + " " + r.path), ["GET /api/models"]);
  assert.deepEqual(await fs.readdir(stateDir).catch(() => []), []);
  await client.request("session/close", { sessionId: session.sessionId });
  assert.deepEqual(await fs.readdir(stateDir).catch(() => []), []);
  assert.equal(server.threads.length, 0);
  assert.equal(client.invalidLines.length, 0);
});

test("two streaming turns reuse one Alma thread and deliver ordered chunks", async (t) => {
  const work = await makeWorkDir(t, "int-turns-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const framesSeen = [];
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    framesSeen.push(frame);
    simpleTurn(server, conn, frame, { mid: frame.data.threadId + "--a" + turn, chunks: ["part" + turn + "a", "part" + turn + "b"] });
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  assert.deepEqual(await fs.readdir(stateDir).catch(() => []), []);
  const before1 = client.messages.length;
  const first = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "one" }] }, { timeoutMs: 10000 });
  assert.equal(first.stopReason, "end_turn");
  const updates1 = updatesSince(client, before1, session.sessionId);
  assert.deepEqual(updates1.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["part1a", "part1b"]);
  const stateFiles = await fs.readdir(stateDir);
  assert.equal(stateFiles.length, 1);
  assert.match(stateFiles[0], /^[0-9a-f]{64}\.json$/);
  const rawRecord = await fs.readFile(path.join(stateDir, stateFiles[0]), "utf8");
  assert.equal(rawRecord.includes("one"), false);
  const before2 = client.messages.length;
  const second = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "two" }] }, { timeoutMs: 10000 });
  assert.equal(second.stopReason, "end_turn");
  const updates2 = updatesSince(client, before2, session.sessionId);
  assert.deepEqual(updates2.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["part2a", "part2b"]);
  assert.equal(framesSeen.length, 2);
  assert.equal(framesSeen[0].data.threadId, framesSeen[1].data.threadId);
  assert.deepEqual(framesSeen[0].data.tools, NATIVE_TOOLS);
  assert.equal("noTools" in framesSeen[0].data, false);
  assert.equal("enabledMCPServerIds" in framesSeen[0].data, false);
  assert.equal(server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length, 1);
  assert.equal(server.threads.length, 1);
  assert.equal((await fs.readdir(stateDir)).length, 1);
});

test("concurrent sessions keep threads, workspaces and updates isolated", async (t) => {
  const work = await makeWorkDir(t, "int-concurrent-");
  const stateDir = path.join(work, "state");
  const cwdA = path.join(work, "cwd-a");
  const cwdB = path.join(work, "cwd-b");
  await fs.mkdir(cwdA);
  await fs.mkdir(cwdB);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const text = frame.data.userMessage.parts.map((p) => p.text || "").join("");
    const mid = threadId + "--" + text;
    const chunks = text === "alpha" ? ["A1", "A2"] : ["B1", "B2"];
    const delay = text === "alpha" ? 20 : 5;
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    setTimeout(() => {
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: chunks[0] }]));
      setTimeout(() => {
        conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 2, partIndex: 0, partType: "text", text: chunks[1] }]));
        conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
      }, delay);
    }, delay);
  };
  const client = spawnAlmaAcp({ cwd: work, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const sessionA = await client.request("session/new", { cwd: cwdA, mcpServers: [] });
  const sessionB = await client.request("session/new", { cwd: cwdB, mcpServers: [] });
  const beforeA = client.messages.length;
  const promptA = client.request("session/prompt", { sessionId: sessionA.sessionId, prompt: [{ type: "text", text: "alpha" }] }, { timeoutMs: 10000 });
  const promptB = client.request("session/prompt", { sessionId: sessionB.sessionId, prompt: [{ type: "text", text: "beta" }] }, { timeoutMs: 10000 });
  const [resultA, resultB] = await Promise.all([promptA, promptB]);
  assert.equal(resultA.stopReason, "end_turn");
  assert.equal(resultB.stopReason, "end_turn");
  const updatesA = updatesSince(client, beforeA, sessionA.sessionId);
  const updatesB = updatesSince(client, beforeA, sessionB.sessionId);
  assert.deepEqual(updatesA.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["A1", "A2"]);
  assert.deepEqual(updatesB.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["B1", "B2"]);
  assert.equal(JSON.stringify(updatesA).includes("B1"), false);
  assert.equal(JSON.stringify(updatesB).includes("A1"), false);
  assert.equal(server.threads.length, 2);
  assert.notEqual(server.threads[0].workspaceId, server.threads[1].workspaceId);
  assert.equal(server.frames.filter((f) => f.type === "generate_response").length, 2);
  assert.equal((await fs.readdir(stateDir)).length, 2);
  await client.request("session/close", { sessionId: sessionA.sessionId });
  const afterClose = client.messages.length;
  const again = await client.request("session/prompt", { sessionId: sessionB.sessionId, prompt: [{ type: "text", text: "beta" }] }, { timeoutMs: 10000 });
  assert.equal(again.stopReason, "end_turn");
  assert.equal(updatesSince(client, afterClose, sessionB.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").length > 0, true);
});

test("cancel stops the active turn, drops late updates, and the session can send again", async (t) => {
  const work = await makeWorkDir(t, "int-cancel-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let slowMid = null;
  let stopCount = 0;
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const text = frame.data.userMessage.parts.map((p) => p.text || "").join("");
    const mid = threadId + "--" + text;
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    if (text === "slow") {
      slowMid = mid;
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "partial" }]));
    } else {
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "ok" }]));
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
    }
  };
  server.onStop = (frame, conn) => {
    stopCount += 1;
    const threadId = frame.data.threadId;
    conn.send(generationStoppedFrame(threadId));
    setTimeout(() => {
      if (slowMid) conn.send(messageDeltaFrame(threadId, slowMid, [{ type: "text_append", messageId: slowMid, threadId, seq: 2, partIndex: 0, partType: "text", text: "LATE" }]));
    }, 30);
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  const slow = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "slow" }] }, { timeoutMs: 10000 });
  await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId && msg.params.update && msg.params.update.sessionUpdate === "agent_message_chunk" && msg.params.update.content && msg.params.update.content.text === "partial");
  client.notify("session/cancel", { sessionId: session.sessionId });
  const cancelled = await slow;
  assert.equal(cancelled.stopReason, "cancelled");
  const atResponse = client.messages.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(client.messages.slice(atResponse).filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId).length, 0);
  assert.equal(JSON.stringify(client.messages).includes("LATE"), false);
  assert.equal(stopCount, 1);
  const beforeNext = client.messages.length;
  const next = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "again" }] }, { timeoutMs: 10000 });
  assert.equal(next.stopReason, "end_turn");
  assert.deepEqual(updatesSince(client, beforeNext, session.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["ok"]);
  const frames = server.frames.filter((f) => f.type === "generate_response");
  assert.equal(frames.length, 2);
  assert.equal(frames[0].data.threadId, frames[1].data.threadId);
  assert.equal(server.frames.filter((f) => f.type === "stop_generation").length, 1);
});

test("websocket disconnect and generation errors keep the adapter alive and the session recoverable", async (t) => {
  const work = await makeWorkDir(t, "int-errors-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const threadId = frame.data.threadId;
    const text = frame.data.userMessage.parts.map((p) => p.text || "").join("");
    const mid = threadId + "--" + text;
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    if (text === "drop") {
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "before-drop" }]));
      conn.drop();
      return;
    }
    if (text === "err") {
      server.setThreadStatus(threadId, { busy: false, state: "error" });
      conn.send(generationErrorFrame(threadId, "boom"));
      return;
    }
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "recovered" }]));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await assert.rejects(
    () => client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "drop" }] }, { timeoutMs: 10000 }),
    (err) => err.rpcError && err.rpcError.code === -32603 && /(connection closed|WebSocket connection failed)/i.test(err.rpcError.message)
  );
  assert.equal(isProcessAlive(client.child.pid), true);
  await assert.rejects(
    () => client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "err" }] }, { timeoutMs: 10000 }),
    (err) => err.rpcError && err.rpcError.code === -32603 && /boom/.test(err.rpcError.message)
  );
  assert.equal(isProcessAlive(client.child.pid), true);
  const beforeOk = client.messages.length;
  const ok = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "ok" }] }, { timeoutMs: 10000 });
  assert.equal(ok.stopReason, "end_turn");
  assert.deepEqual(updatesSince(client, beforeOk, session.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["recovered"]);
  const frames = server.frames.filter((f) => f.type === "generate_response");
  assert.equal(frames.length, 3);
  assert.equal(new Set(frames.map((f) => f.data.threadId)).size, 1);
  assert.equal(server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length, 1);
  client.closeInput();
  const exit = await client.waitExit(5000);
  assert.equal(exit.code, 0);
});

test("stdio MCP tools require explicit confirmation, stay per session, and are reaped on close and EOF", async (t) => {
  const work = await makeWorkDir(t, "int-mcp-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const pidA = path.join(work, "a.pid");
  const pidB = path.join(work, "b.pid");
  const pidC = path.join(work, "c.pid");
  const pidD = path.join(work, "d.pid");
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  const permissionRequests = [];
  let decision = "allow_once";
  client.onServerRequest = async (msg) => {
    if (msg.method === "session/request_permission") {
      permissionRequests.push(msg);
      return { result: { outcome: { outcome: "selected", optionId: decision } } };
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
  await initialize(client, 2);
  const sessionA = await client.request("session/new", { cwd, mcpServers: [mcpServerConfig("fixture-A", "A", pidA)] });
  const sessionB = await client.request("session/new", { cwd, mcpServers: [mcpServerConfig("fixture-B", "B", pidB)] });
  const childPidA = await waitForPidFile(pidA);
  const childPidB = await waitForPidFile(pidB);
  assert.equal(isProcessAlive(childPidA), true);
  assert.equal(isProcessAlive(childPidB), true);
  const runSlash = async (sessionId, text) => {
    const before = client.messages.length;
    const result = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, { timeoutMs: 10000 });
    assert.equal(result.stopReason, "end_turn");
    return updatesSince(client, before, sessionId);
  };
  const toolsA = await runSlash(sessionA.sessionId, "/tools");
  const toolsAText = toolsA.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.ok(toolsAText.includes("fixture-A/echo"));
  assert.ok(toolsAText.includes("fixture-A/side_effect"));
  assert.equal(toolsAText.includes("fixture-B"), false);
  const toolsB = await runSlash(sessionB.sessionId, "/tools");
  const toolsBText = toolsB.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
  assert.ok(toolsBText.includes("fixture-B/echo"));
  assert.equal(toolsBText.includes("fixture-A"), false);
  const allowOnce = await runSlash(sessionA.sessionId, "/tool fixture-A/side_effect {}");
  assert.equal(allowOnce.some((u) => u.sessionUpdate === "tool_call" && u.title === "Call tool fixture-A/side_effect" && u.status === "pending"), true);
  const completed = allowOnce.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
  assert.ok(completed);
  assert.ok(JSON.stringify(completed.content).includes("SIDE_EFFECT[A]:1"));
  assert.equal(permissionRequests.length, 1);
  assert.equal(permissionRequests[0].params.sessionId, sessionA.sessionId);
  assert.deepEqual(permissionRequests[0].params.options.map((o) => o.optionId), ["allow_once", "reject_once"]);
  const stateA1 = await runSlash(sessionA.sessionId, "/tool fixture-A/state {}");
  assert.ok(stateA1.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("").includes("STATE[A]:1"));
  decision = "reject_once";
  const denied = await runSlash(sessionA.sessionId, "/tool fixture-A/side_effect {}");
  assert.ok(denied.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("").includes("was not executed: permission denied"));
  assert.equal(permissionRequests.length, 3);
  decision = "allow_once";
  const stateA2 = await runSlash(sessionA.sessionId, "/tool fixture-A/state {}");
  assert.ok(stateA2.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("").includes("STATE[A]:1"));
  const stateB = await runSlash(sessionB.sessionId, "/tool fixture-B/state {}");
  assert.ok(stateB.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("").includes("STATE[B]:0"));
  assert.equal(server.threads.length, 0);
  assert.equal(server.frames.filter((f) => f.type === "generate_response").length, 0);
  assert.equal(server.requests.some((r) => /settings|providers|mcp-servers/.test(r.path)), false);
  await client.request("session/close", { sessionId: sessionA.sessionId });
  await waitForDead(childPidA);
  assert.equal(isProcessAlive(childPidB), true);
  await client.request("session/close", { sessionId: sessionB.sessionId });
  await waitForDead(childPidB);

  const client2 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  await client2.request("session/new", { cwd, mcpServers: [mcpServerConfig("fixture-C", "C", pidC)] });
  const childPidC = await waitForPidFile(pidC);
  assert.equal(isProcessAlive(childPidC), true);
  client2.closeInput();
  const exit = await client2.waitExit(5000);
  assert.equal(exit.code, 0);
  await waitForDead(childPidC);

  const client3 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client3.dispose());
  await initialize(client3, 2);
  await client3.request("session/new", { cwd, mcpServers: [mcpServerConfig("fixture-D", "D", pidD)] });
  const childPidD = await waitForPidFile(pidD);
  assert.equal(isProcessAlive(childPidD), true);
  client3.child.kill("SIGTERM");
  const exit3 = await client3.waitExit(5000);
  assert.equal(exit3.code, 0);
  await waitForDead(childPidD);
});

test("images and single frames larger than 64 KiB pass through in both directions", async (t) => {
  const work = await makeWorkDir(t, "int-large-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const bigText = "x".repeat(70000) + "END";
  const bigReply = "y".repeat(70000) + "REPLY";
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
  let receivedParts = null;
  server.onGenerate = (frame, conn) => {
    receivedParts = frame.data.userMessage.parts;
    const threadId = frame.data.threadId;
    const mid = threadId + "--big";
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: bigReply }]));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  const prompt = [
    { type: "text", text: bigText },
    { type: "image", mimeType: "image/png", data: png },
  ];
  assert.ok(JSON.stringify({ sessionId: session.sessionId, prompt }).length > 65536);
  const before = client.messages.length;
  const result = await client.request("session/prompt", { sessionId: session.sessionId, prompt }, { timeoutMs: 15000 });
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(receivedParts, [
    { type: "text", text: bigText },
    { type: "file", mediaType: "image/png", url: "data:image/png;base64," + png },
  ]);
  const updates = updatesSince(client, before, session.sessionId);
  assert.equal(updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""), bigReply);
  assert.ok(client.rawLines.some((line) => line.length > 65536));
  assert.ok(server.frames.some((frame) => frame.type === "generate_response" && JSON.stringify(frame).length > 65536));
  const framesBefore = server.frames.length;
  await assert.rejects(
    () => client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }] }),
    (err) => err.rpcError && err.rpcError.code === -32602
  );
  assert.equal(server.frames.length, framesBefore);
});

test("model switch and multi-model usage stay cumulative, scoped, and replay does not recount", async (t) => {
  const work = await makeWorkDir(t, "int-usage-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let turn = 0;
  const generateFrames = [];
  server.onGenerate = (frame, conn) => {
    turn += 1;
    generateFrames.push(frame);
    const threadId = frame.data.threadId;
    const mid = threadId + "--m" + turn;
    const userText = frame.data.userMessage.parts.map((p) => p.text || "").join("");
    const userMsg = server.addMessage(threadId, { id: threadId + "--u" + turn, role: "user", parts: [{ type: "text", text: userText }] });
    server.addMessage(threadId, { id: mid, role: "assistant", parts: [{ type: "text", text: "answer" + turn }] });
    const thread = server.threads.find((item) => item.id === threadId);
    thread.metadata.activePath = [...(thread.metadata.activePath || []), userMsg.id, mid];
    const modelId = turn === 1 ? "model-a" : "model-b";
    server.setThreadStatus(threadId, { busy: true, state: "running" });
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "answer" + turn }]));
    if (turn === 1) {
      conn.send({ type: "context_usage_update", data: { threadId, usagePercent: 5, totalTokens: 50, contextWindow: 1000 } });
      conn.send(todoUpdateFrame(threadId, [{ content: "step a", status: "pending" }, { content: "step b", status: "completed" }]));
      conn.send(titleGeneratedFrame(threadId, "Alma Title"));
      const context = { taskId: "task-1", threadId, parentToolCallId: "call-1", subagentMessageId: "sub-1", model: "prov-1:model-a", reasoningEffort: "high" };
      conn.send(subagentMessageAddedFrame(context, { id: "sub-1", role: "assistant", parts: [{ type: "text", text: "sub " }] }));
      conn.send(subagentMessageCompletedFrame(context, { id: "sub-1", role: "assistant", parts: [{ type: "text", text: "sub done" }] }));
    }
    const usage =
      turn === 1
        ? { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 5, cachedInputTokens: 10, cacheWriteInputTokens: 2 }
        : turn === 2
          ? { inputTokens: 40, outputTokens: 10, totalTokens: 50, reasoningTokens: 0, cachedInputTokens: 0 }
          : { inputTokens: 10, outputTokens: 2, totalTokens: 12, reasoningTokens: 0, cachedInputTokens: 0 };
    server.setThreadStatus(threadId, { busy: false, state: "done" });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop", model: modelId, providerId: "prov-1", usage }));
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", {
    cwd,
    mcpServers: [],
    _meta: { lody: { sessionConfig: { version: 1, modelId: "prov-1:model-a", configOptionValues: { reasoning_effort: "high" } } } },
  });
  const modelOption = session.configOptions.find((option) => option.id === "model");
  assert.equal(modelOption.currentValue, "prov-1:model-a");
  const reasoningOption = session.configOptions.find((option) => option.id === "reasoning_effort");
  assert.equal(reasoningOption.currentValue, "high");
  assert.deepEqual(reasoningOption.options.map((option) => option.value), ["", "low", "medium", "high"]);
  const before1 = client.messages.length;
  const first = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "first" }] }, { timeoutMs: 10000 });
  assert.equal(first.stopReason, "end_turn");
  const updates1 = updatesSince(client, before1, session.sessionId);
  assert.equal(updates1.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""), "answer1");
  assert.deepEqual(updates1.find((u) => u.sessionUpdate === "usage_update"), { sessionUpdate: "usage_update", used: 50, size: 1000 });
  assert.deepEqual(updates1.find((u) => u.sessionUpdate === "plan").entries, [
    { content: "step a", priority: "medium", status: "pending" },
    { content: "step b", priority: "medium", status: "completed" },
  ]);
  assert.deepEqual(updates1.find((u) => u.sessionUpdate === "session_info_update"), {
    sessionUpdate: "session_info_update",
    title: "Alma Title",
    _meta: { lody: { titleSource: "generated" } },
  });
  const notifications1 = notificationsSince(client, before1, session.sessionId);
  const subEvents = notifications1.filter((msg) => msg.method === "_lody/subagents/event");
  assert.ok(subEvents.length >= 2);
  for (const event of subEvents) assert.equal(event.params.sessionId, session.sessionId);
  const usageEvents1 = notifications1.filter((msg) => msg.method === "_lody/session/usage_update");
  assert.equal(usageEvents1.length, 1);
  const row1 = { inputTokens: 88, outputTokens: 15, cacheReadInputTokens: 10, cacheCreationInputTokens: 2, reasoningOutputTokens: 5 };
  assert.deepEqual(usageEvents1[0].params.usage, row1);
  assert.deepEqual(usageEvents1[0].params.modelUsage, { "prov-1:model-a": row1 });
  assert.deepEqual(usageEvents1[0].params.delta, { usage: row1, modelUsage: { "prov-1:model-a": row1 } });
  const scopeId = usageEvents1[0].params._meta.lody.usageScopeId;
  assert.equal(typeof scopeId, "string");
  assert.equal(generateFrames[0].data.model, "prov-1:model-a");
  assert.equal(generateFrames[0].data.reasoningEffort, "high");
  assert.deepEqual(generateFrames[0].data.tools, NATIVE_TOOLS);
  assert.equal("noTools" in generateFrames[0].data, false);
  assert.equal("enabledMCPServerIds" in generateFrames[0].data, false);
  const switched = await client.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: "prov-1:model-b" });
  assert.equal(switched.configOptions.find((option) => option.id === "model").currentValue, "prov-1:model-b");
  assert.equal(switched.configOptions.some((option) => option.id === "reasoning_effort"), false);
  const before2 = client.messages.length;
  const second = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "second" }] }, { timeoutMs: 10000 });
  assert.equal(second.stopReason, "end_turn");
  const usageEvents2 = notificationsSince(client, before2, session.sessionId).filter((msg) => msg.method === "_lody/session/usage_update");
  assert.equal(usageEvents2.length, 1);
  const row2 = { inputTokens: 40, outputTokens: 10, cacheReadInputTokens: 0 };
  assert.deepEqual(usageEvents2[0].params.usage, row2);
  assert.deepEqual(usageEvents2[0].params.delta, { usage: row2, modelUsage: { "prov-1:model-b": row2 } });
  assert.deepEqual(usageEvents2[0].params.modelUsage, { "prov-1:model-a": row1, "prov-1:model-b": row2 });
  assert.equal(usageEvents2[0].params._meta.lody.usageScopeId, scopeId);
  assert.equal(generateFrames[1].data.model, "prov-1:model-b");
  assert.equal(generateFrames[1].data.reasoningEffort, undefined);
  const activeTitle = await client.request("session/set_title", { sessionId: session.sessionId, title: "  Active   Name  " });
  assert.deepEqual(activeTitle, { title: "Active   Name" });
  const activePuts = server.requests.filter((r) => r.method === "PUT" && r.path === "/api/threads/thread-1");
  assert.equal(activePuts.length, 1);
  assert.deepEqual(activePuts[0].body, { title: "Active   Name" });
  await client.request("session/close", { sessionId: session.sessionId });

  const client2 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  const listed = await client2.request("session/list", { cwd });
  assert.equal(listed.sessions.some((item) => item.sessionId === session.sessionId && item.title === "Active   Name"), true);
  const beforeLoad = client2.messages.length;
  const loaded = await client2.request("session/load", { sessionId: session.sessionId, cwd, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof loaded.sessionId, "undefined");
  assert.ok(Array.isArray(loaded.configOptions));
  const loadUpdates = updatesSince(client2, beforeLoad, session.sessionId);
  assert.equal(loadUpdates.some((u) => u.sessionUpdate === "usage_update"), false);
  assert.deepEqual(loadUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text), ["answer1", "answer2"]);
  const loadNotifications = notificationsSince(client2, beforeLoad, session.sessionId);
  assert.equal(loadNotifications.some((msg) => msg.method === "_lody/session/usage_update"), false);
  assert.equal(server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length, 1);
  await client2.request("session/close", { sessionId: session.sessionId });
  const beforeResume = client2.messages.length;
  const resumed = await client2.request("session/resume", { sessionId: session.sessionId, cwd, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof resumed.sessionId, "undefined");
  assert.ok(Array.isArray(resumed.configOptions));
  const resumeUpdates = updatesSince(client2, beforeResume, session.sessionId);
  assert.equal(resumeUpdates.some((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"), false);
  const before3 = client2.messages.length;
  const third = await client2.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "third" }] }, { timeoutMs: 10000 });
  assert.equal(third.stopReason, "end_turn");
  assert.equal(updatesSince(client2, before3, session.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""), "answer3");
  assert.equal(generateFrames[2].data.threadId, generateFrames[0].data.threadId);
  const usageEvents3 = notificationsSince(client2, before3, session.sessionId).filter((msg) => msg.method === "_lody/session/usage_update");
  assert.equal(usageEvents3.length, 1);
  const row3 = { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0 };
  assert.deepEqual(usageEvents3[0].params.usage, row3);
  assert.deepEqual(usageEvents3[0].params.delta, { usage: row3, modelUsage: { "prov-1:model-b": row3 } });
  assert.notEqual(usageEvents3[0].params._meta.lody.usageScopeId, scopeId);
  await client2.request("session/close", { sessionId: session.sessionId });
});

test("set_title works for closed and listed sessions, rejects unknown and foreign records, and cancels without writes", async (t) => {
  const work = await makeWorkDir(t, "int-title-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => simpleTurn(server, conn, frame);
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "seed" }] }, { timeoutMs: 10000 });
  await client.request("session/close", { sessionId: session.sessionId });
  const threadId = "thread-1";
  const closedRename = await client.request("session/set_title", { sessionId: session.sessionId, title: "  Closed   Name  " });
  assert.deepEqual(closedRename, { title: "Closed   Name" });
  const puts = () => server.requests.filter((r) => r.method === "PUT" && r.path === "/api/threads/" + threadId);
  assert.equal(puts().length, 1);
  assert.deepEqual(puts()[0].body, { title: "Closed   Name" });
  assert.equal(server.threads.find((item) => item.id === threadId).title, "Closed   Name");
  assert.ok(server.requests.filter((r) => r.method === "GET" && r.path === "/api/threads").every((r) => typeof r.query.ids === "string" && r.query.ids.length > 0));
  const putsBeforeUnknown = puts().length;
  await assert.rejects(
    () => client.request("session/set_title", { sessionId: "unknown-title", title: "x" }),
    (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "unknown-title"
  );
  assert.equal(puts().length, putsBeforeUnknown);
  const ws2 = server.ensureWorkspace(path.join(work, "foreign-ws"));
  server.seedThread({ id: "foreign-thread", workspaceId: ws2.id, title: "foreign" });
  await fs.writeFile(
    path.join(stateDir, recordName("foreign-title")),
    JSON.stringify({
      version: 1,
      sessionId: "foreign-title",
      endpoint: server.url,
      cwd,
      workspaceId: ws2.id,
      workspacePath: path.join(work, "foreign-ws"),
      threadId: "foreign-thread",
    })
  );
  const beforeForeign = server.requests.length;
  await assert.rejects(
    () => client.request("session/set_title", { sessionId: "foreign-title", title: "Bad" }),
    (err) => err.rpcError && err.rpcError.code === -32002
  );
  assert.equal(server.requests.length, beforeForeign);
  const gate = server.hold("GET /api/threads");
  const pending = client.request("session/set_title", { sessionId: session.sessionId, title: "Cancelled" }, { id: 700, timeoutMs: 10000 });
  await server.waitFor(() => server.requests.some((r) => r.method === "GET" && r.path === "/api/threads" && r.query.ids === threadId && server.requests.indexOf(r) >= beforeForeign));
  client.notify("$/cancel_request", { requestId: 700 });
  gate.release();
  await assert.rejects(() => pending, (err) => err.rpcError && err.rpcError.code === -32800);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(puts().length, 1);
  assert.equal(server.threads.find((item) => item.id === threadId).title, "Closed   Name");
  server.state.failures["PUT /api/threads/" + threadId] = { status: 500, error: "rename failed" };
  await assert.rejects(() => client.request("session/set_title", { sessionId: session.sessionId, title: "Rejected" }), (err) => err.rpcError && err.rpcError.code === -32603);
  delete server.state.failures["PUT /api/threads/" + threadId];
  assert.equal(server.threads.find((item) => item.id === threadId).title, "Closed   Name");

  const client2 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  const listed1 = await client2.request("session/list", { cwd });
  assert.equal(listed1.sessions.find((item) => item.sessionId === session.sessionId).title, "Closed   Name");
  const listedRename = await client2.request("session/set_title", { sessionId: session.sessionId, title: "Listed   Name" });
  assert.deepEqual(listedRename, { title: "Listed   Name" });
  const listed2 = await client2.request("session/list", { cwd });
  assert.equal(listed2.sessions.find((item) => item.sessionId === session.sessionId).title, "Listed   Name");
  assert.equal(server.threads.find((item) => item.id === threadId).title, "Listed   Name");
  assert.equal(puts().length, 3);
});

test("fork uses a proven assistant message id and rejects unknown positioning without falling back", async (t) => {
  const work = await makeWorkDir(t, "int-fork-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const mid = frame.data.threadId + "--a" + turn;
    simpleTurn(server, conn, frame, { mid, chunks: ["reply" + turn] });
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  const turnIds = [];
  const collectTurnIds = (from) => {
    for (const msg of client.messages.slice(from)) {
      if (msg.method !== "session/update" || !msg.params || msg.params.sessionId !== session.sessionId) continue;
      const update = msg.params.update;
      const value = update && update._meta && update._meta.lody ? update._meta.lody.turnId : undefined;
      if (typeof value === "string" && value.length > 0 && !turnIds.includes(value)) turnIds.push(value);
    }
  };
  const markOne = client.messages.length;
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "one" }] }, { timeoutMs: 10000 });
  collectTurnIds(markOne);
  const markTwo = client.messages.length;
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "two" }] }, { timeoutMs: 10000 });
  collectTurnIds(markTwo);
  const threadId = "thread-1";
  assert.equal(server.messages.filter((m) => m.threadId === threadId).length, 4);
  const assistantIds = server.messages.filter((m) => m.threadId === threadId && m.message.role === "assistant").map((m) => m.id);
  assert.equal(assistantIds.length, 2);
  assert.deepEqual(turnIds, assistantIds);
  assert.notEqual(turnIds[0], turnIds[1]);
  const userId = server.messages.find((m) => m.threadId === threadId && m.message.role === "user").id;
  const branchRequests = () => server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads/" + threadId + "/branch");
  const fork1 = await client.request("session/fork", {
    sessionId: session.sessionId,
    cwd,
    mcpServers: [],
    _meta: { lody: { forkAtTurn: { version: 1, turnId: turnIds[0] } } },
  });
  assert.equal(typeof fork1.sessionId, "string");
  assert.notEqual(fork1.sessionId, session.sessionId);
  assert.equal(branchRequests().length, 1);
  assert.deepEqual(branchRequests()[0].body, { targetMessageId: assistantIds[0] });
  assert.equal(turnIds[0], assistantIds[0]);
  const branchThread = server.threads[server.threads.length - 1];
  assert.equal(branchThread.metadata.branchOf, threadId);
  assert.equal(server.messages.filter((m) => m.threadId === branchThread.id).length, 2);
  const forkBefore = client.messages.length;
  const forkPrompt = await client.request("session/prompt", { sessionId: fork1.sessionId, prompt: [{ type: "text", text: "branch" }] }, { timeoutMs: 10000 });
  assert.equal(forkPrompt.stopReason, "end_turn");
  const forkFrame = server.frames.filter((f) => f.type === "generate_response").slice(-1)[0];
  assert.equal(forkFrame.data.threadId, branchThread.id);
  assert.ok(updatesSince(client, forkBefore, fork1.sessionId).some((u) => u.sessionUpdate === "agent_message_chunk"));
  const fork2 = await client.request("session/fork", { sessionId: session.sessionId, cwd, mcpServers: [] });
  assert.equal(branchRequests().length, 2);
  assert.deepEqual(branchRequests()[1].body, { targetMessageId: assistantIds[1] });
  const branchThread2 = server.threads[server.threads.length - 1];
  assert.equal(server.messages.filter((m) => m.threadId === branchThread2.id).length, 4);
  server.addMessage(threadId, { id: "sub-1", role: "assistant", parts: [], parentToolCallId: "call-1" });
  const recordsBeforeInvalid = (await fs.readdir(stateDir)).length;
  for (const badId of [userId, "sub-1", "missing-id"]) {
    await assert.rejects(
      () =>
        client.request("session/fork", {
          sessionId: session.sessionId,
          cwd,
          mcpServers: [],
          _meta: { lody: { forkAtTurn: { version: 1, turnId: badId } } },
        }),
      (err) => err.rpcError && err.rpcError.code === -32602,
      "fork must reject turn id " + badId
    );
  }
  assert.equal(branchRequests().length, 2);
  assert.equal((await fs.readdir(stateDir)).length, recordsBeforeInvalid);
  await assert.rejects(
    () => client.request("session/fork", { sessionId: "missing-src", cwd, mcpServers: [] }),
    (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-src"
  );
  assert.equal((await fs.readdir(stateDir)).length, 3);
});

test("archive uses native gtdStatus metadata, is idempotent, and rejects active or unknown sessions", async (t) => {
  const work = await makeWorkDir(t, "int-archive-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    simpleTurn(server, conn, frame, { mid: frame.data.threadId + "--a" + turn, chunks: ["ok" + turn] });
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  const init = await initialize(client, 2);
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionArchive, { version: 1, mode: "native" });
  assert.notEqual(init.agentCapabilities.sessionCapabilities.delete, undefined);
  assert.notEqual(init.agentCapabilities.sessionCapabilities.status, undefined);
  assert.notEqual(init.agentCapabilities.sessionCapabilities.options, undefined);
  const session1 = await client.request("session/new", { cwd, mcpServers: [] });
  const session2 = await client.request("session/new", { cwd, mcpServers: [] });
  await client.request("session/prompt", { sessionId: session1.sessionId, prompt: [{ type: "text", text: "seed1" }] }, { timeoutMs: 10000 });
  await client.request("session/prompt", { sessionId: session2.sessionId, prompt: [{ type: "text", text: "seed2" }] }, { timeoutMs: 10000 });
  const thread1 = "thread-1";
  const thread2 = "thread-2";
  const parent = server.threads.find((item) => item.id === thread1);
  const workspaceId = parent.workspaceId;
  const originalTitle = parent.title;
  const child = server.seedThread({ id: "lead-child", workspaceId, title: "lead child", metadata: { leadParentId: thread1, gtdStatus: "todo" } });
  const putsFor = (id) => server.requests.filter((r) => r.method === "PUT" && r.path === "/api/threads/" + id);

  await assert.rejects(
    () => client.request("_lody/session/archive", { sessionId: session1.sessionId }),
    (err) => err.rpcError && err.rpcError.code === -32600 && /active/i.test(err.rpcError.message)
  );
  await assert.rejects(
    () => client.request("_lody/session/unarchive", { sessionId: session1.sessionId }),
    (err) => err.rpcError && err.rpcError.code === -32600
  );
  assert.equal(putsFor(thread1).length, 0);
  await client.request("session/close", { sessionId: session1.sessionId });

  assert.deepEqual(await client.request("_lody/session/archive", { sessionId: session1.sessionId }), {});
  const archivePuts = putsFor(thread1);
  assert.equal(archivePuts.length, 1);
  assert.deepEqual(archivePuts[0].body, { metadata: { gtdStatus: "archived" } });
  assert.equal(parent.title, originalTitle);
  assert.equal(parent.metadata.gtdStatus, "archived");
  assert.equal(child.metadata.gtdStatus, "archived");
  assert.equal(child.metadata.leadStatusCascade.to, "archived");
  assert.equal(server.requests.some((r) => r.method === "DELETE"), false);
  assert.equal(putsFor(thread2).length, 0);
  assert.equal(server.threads.find((item) => item.id === thread2).metadata.gtdStatus, undefined);
  await client.request("session/close", { sessionId: session2.sessionId });

  assert.deepEqual(await client.request("_lody/session/archive", { sessionId: session1.sessionId }), {});
  assert.equal(putsFor(thread1).length, 1);

  const client2 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  const listed = await client2.request("session/list", { cwd });
  assert.equal(listed.sessions.find((item) => item.sessionId === session1.sessionId).title, originalTitle);
  assert.deepEqual(await client2.request("_lody/session/unarchive", { sessionId: session1.sessionId }), {});
  assert.equal(putsFor(thread1).length, 2);
  assert.deepEqual(putsFor(thread1)[1].body, { metadata: { gtdStatus: "inbox" } });
  assert.equal(parent.title, originalTitle);
  assert.equal(parent.metadata.gtdStatus, "inbox");
  assert.equal(child.metadata.gtdStatus, "inbox");
  assert.equal(child.metadata.leadStatusCascade.to, "inbox");
  assert.deepEqual(await client2.request("_lody/session/unarchive", { sessionId: session1.sessionId }), {});
  assert.equal(putsFor(thread1).length, 2);

  assert.deepEqual(await client2.request("_lody/session/archive", { sessionId: session1.sessionId }), {});
  assert.equal(putsFor(thread1).length, 3);
  parent.title = "User Renamed";
  parent.metadata = { ...parent.metadata, titleByUser: true };
  assert.deepEqual(await client2.request("_lody/session/unarchive", { sessionId: session1.sessionId }), {});
  assert.equal(putsFor(thread1).length, 4);
  assert.equal(parent.title, "User Renamed");
  assert.equal(parent.metadata.gtdStatus, "inbox");

  const beforeUnknown = server.requests.length;
  await assert.rejects(
    () => client2.request("_lody/session/archive", { sessionId: "unknown-archive" }),
    (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "unknown-archive"
  );
  assert.equal(server.requests.length, beforeUnknown);

  await fs.writeFile(
    path.join(stateDir, recordName("foreign-archive")),
    JSON.stringify({
      version: 1,
      sessionId: "foreign-archive",
      endpoint: server.url,
      cwd,
      workspaceId: "ws-other",
      workspacePath: path.join(work, "other-path"),
      threadId: thread2,
    })
  );
  const beforeForeign = server.requests.length;
  await assert.rejects(
    () => client2.request("_lody/session/archive", { sessionId: "foreign-archive" }),
    (err) => err.rpcError && err.rpcError.code === -32002
  );
  assert.equal(server.requests.length, beforeForeign);
  assert.equal(putsFor(thread2).length, 0);

  const missingThread = server.seedThread({ id: "missing-thread", workspaceId, title: "missing" });
  server.threads.splice(server.threads.indexOf(missingThread), 1);
  await fs.writeFile(
    path.join(stateDir, recordName("missing-archive")),
    JSON.stringify({ version: 1, sessionId: "missing-archive", endpoint: server.url, cwd, workspaceId, workspacePath: cwd, threadId: "missing-thread" })
  );
  await assert.rejects(
    () => client2.request("_lody/session/archive", { sessionId: "missing-archive" }),
    (err) => err.rpcError && err.rpcError.code === -32002
  );

  server.state.failures["PUT /api/threads/" + thread1] = { status: 200, error: "noop" };
  await assert.rejects(
    () => client2.request("_lody/session/archive", { sessionId: session1.sessionId }),
    (err) => err.rpcError && err.rpcError.code === -32603
  );
  delete server.state.failures["PUT /api/threads/" + thread1];
  assert.equal(parent.title, "User Renamed");
  assert.equal(parent.metadata.gtdStatus, "inbox");

  await client.request("session/close", { sessionId: session1.sessionId });
  assert.deepEqual(await client2.request("session/archive", { sessionId: session1.sessionId }), {});
  assert.deepEqual(await client2.request("session/unarchive", { sessionId: session1.sessionId }), {});
  assert.deepEqual(
    putsFor(thread1).slice(-2).map((put) => put.body),
    [{ metadata: { gtdStatus: "archived" } }, { metadata: { gtdStatus: "inbox" } }]
  );
  const resumed = await client.request("session/resume", { sessionId: session1.sessionId, cwd, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof resumed.sessionId, "undefined");
  assert.ok(Array.isArray(resumed.configOptions));
  const resumedPrompt = await client.request("session/prompt", { sessionId: session1.sessionId, prompt: [{ type: "text", text: "resumed" }] }, { timeoutMs: 10000 });
  assert.equal(resumedPrompt.stopReason, "end_turn");
  await client.request("session/close", { sessionId: session1.sessionId });
  const emptyThread = server.seedThread({ id: "empty-path-thread", workspaceId, title: "empty", metadata: { activePath: [] } });
  server.addMessage(emptyThread.id, { id: "abandoned-u", role: "user", parts: [{ type: "text", text: "abandoned user" }] });
  server.addMessage(emptyThread.id, { id: "abandoned-a", role: "assistant", parts: [{ type: "text", text: "ABANDONED" }] });
  await fs.writeFile(
    path.join(stateDir, recordName("empty-path")),
    JSON.stringify({
      version: 1,
      sessionId: "empty-path",
      endpoint: server.url,
      cwd,
      workspaceId,
      workspacePath: cwd,
      threadId: emptyThread.id,
    })
  );
  const beforeLoad = client.messages.length;
  const loaded = await client.request("session/load", { sessionId: "empty-path", cwd, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof loaded.sessionId, "undefined");
  assert.ok(Array.isArray(loaded.configOptions));
  const loadUpdates = updatesSince(client, beforeLoad, "empty-path");
  assert.equal(loadUpdates.some((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk"), false);
  assert.equal(JSON.stringify(loadUpdates).includes("ABANDONED"), false);
  await assert.rejects(
    () => client.request("session/load", { sessionId: session1.sessionId, cwd: path.join(work, "wrong-cwd"), mcpServers: [] }),
    (err) => err.rpcError && err.rpcError.code === -32002
  );
});

test("cancelling a load during replay stops updates and reaps its MCP child", async (t) => {
  const work = await makeWorkDir(t, "int-replay-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const pidFile = path.join(work, "replay-mcp.pid");
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => simpleTurn(server, conn, frame);
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "seed" }] }, { timeoutMs: 10000 });
  await client.request("session/close", { sessionId: session.sessionId });
  const thread = server.threads.find((item) => item.id === "thread-1");
  const ids = [];
  for (let index = 0; index < 60; index++) {
    const role = index % 2 === 0 ? "user" : "assistant";
    const id = "replay-" + index;
    server.addMessage(thread.id, { id, role, parts: [{ type: "text", text: "r" + index + ":" + "x".repeat(2048) }] });
    ids.push(id);
  }
  thread.metadata.activePath = ids;
  const client2 = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  const loadPromise = client2.request(
    "session/load",
    { sessionId: session.sessionId, cwd, mcpServers: [mcpServerConfig("fixture-M", "M", pidFile)] },
    { id: 900, timeoutMs: 10000 }
  );
  await client2.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId && msg.params.update && msg.params.update.sessionUpdate === "user_message_chunk");
  const childPid = await waitForPidFile(pidFile);
  assert.equal(isProcessAlive(childPid), true);
  client2.notify("$/cancel_request", { requestId: 900 });
  await assert.rejects(() => loadPromise, (err) => err.rpcError && err.rpcError.code === -32800);
  const atResponse = client2.messages.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(client2.messages.slice(atResponse).filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId).length, 0);
  await waitForDead(childPid);
  const beforeReload = client2.messages.length;
  const reloaded = await client2.request("session/load", { sessionId: session.sessionId, cwd, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof reloaded.sessionId, "undefined");
  assert.ok(Array.isArray(reloaded.configOptions));
  const replayChunks = updatesSince(client2, beforeReload, session.sessionId).filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk");
  assert.ok(replayChunks.length >= 60);
  await client2.request("session/close", { sessionId: session.sessionId });
});
