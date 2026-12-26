import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
  generationStoppedFrame,
} from "../alma/fixtures/fake-alma.mjs";
import {
  MODELS,
  makeWorkDir,
  isolatedEnv,
  spawnAlmaAcp,
  initialize,
  updatesSince,
} from "./fixtures/harness.mjs";

const NATIVE_TOOLS = [
  "Task",
  "TodoWrite",
  "EnterPlanMode",
  "ExitPlanMode",
  "Skill",
  "SlashCommand",
  "Bash",
  "BashOutput",
  "KillShell",
  "Glob",
  "Grep",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function approvalPosts(server) {
  return server.requests.filter((r) => r.method === "POST" && r.path === "/api/handoff/tool-approvals");
}

function approvalPolls(server) {
  return server.requests.filter((r) => r.method === "GET" && r.path === "/api/handoff/tool-approvals");
}

async function setup(t, prefix) {
  const work = await makeWorkDir(t, prefix);
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  return { work, stateDir, cwd, server, client, session };
}

test("native tools, tool deltas and approval round-trip work end to end", async (t) => {
  const { server, client, session } = await setup(t, "int-native-");
  const permissionRequests = [];
  let current = null;
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const threadId = frame.data.threadId;
    const mid = threadId + "--m" + turn;
    const userMsg = server.addMessage(threadId, { id: mid + "--u", role: "user", parts: [{ type: "text", text: "run" }] });
    server.addMessage(threadId, { id: mid, role: "assistant", parts: [] });
    const thread = server.threads.find((item) => item.id === threadId);
    thread.metadata.activePath = [...(thread.metadata.activePath || []), userMsg.id, mid];
    current = { conn, threadId, mid };
    server.setThreadStatus(threadId, { busy: true, state: "running" });
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [] })));
    conn.send(
      messageDeltaFrame(threadId, mid, [
        { type: "part_add", messageId: mid, threadId, seq: 1, partIndex: 0, part: { type: "tool-Bash", toolCallId: "call-1", state: "input-streaming", input: { command: "" } } },
        { type: "tool_input_append", messageId: mid, threadId, seq: 2, partIndex: 0, inputKey: "command", text: "echo hi" },
        { type: "part_update", messageId: mid, threadId, seq: 3, partIndex: 0, toolCallId: "call-1", updates: { state: "approval-requested" } },
      ])
    );
    server.state.approvals.push({
      requestId: "req-1",
      threadId,
      title: "Allow Bash Command?",
      message: "Run echo hi",
      source: "bash",
      metadata: { toolCallId: "call-1", command: "echo hi" },
    });
    server.state.approvals.push({
      requestId: "foreign-1",
      threadId: "other-thread",
      title: "Allow foreign command?",
      metadata: { toolCallId: "foreign-call", command: "rm -rf /" },
    });
  };
  server.state.onApprovalResponse = (request, response) => {
    const { conn, threadId, mid } = current;
    if (request.threadId !== threadId) return;
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "part_update", messageId: mid, threadId, seq: 4, partIndex: 0, toolCallId: "call-1", updates: { state: "approval-responded" } }]));
    if (response.action === "allow_once") {
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "tool_output_set", messageId: mid, threadId, seq: 5, partIndex: 0, output: { stdout: "hi", exitCode: 0 }, state: "output-available" }]));
    } else {
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "tool_output_set", messageId: mid, threadId, seq: 5, partIndex: 0, errorText: "denied", state: "output-error" }]));
    }
    server.setThreadStatus(threadId, { busy: false, state: "done" });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  client.onServerRequest = async (msg) => {
    if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
    permissionRequests.push(msg);
    return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
  };
  const before = client.messages.length;
  const result = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "run" }] }, { timeoutMs: 10000 });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(permissionRequests.length, 1);
  const params = permissionRequests[0].params;
  assert.equal(params.sessionId, session.sessionId);
  assert.deepEqual(params.options, [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
  ]);
  assert.equal(params.toolCall.toolCallId, "call-1");
  assert.equal(params.toolCall.title, "Allow Bash Command?");
  assert.equal(params.toolCall.kind, "other");
  assert.equal(params.toolCall.status, "pending");
  assert.equal(params.toolCall.rawInput.command, "echo hi");
  const posts = approvalPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { requestId: "req-1", response: { action: "allow_once" } });
  assert.equal(server.state.approvals.some((item) => item.requestId === "foreign-1"), true);
  const updates = updatesSince(client, before, session.sessionId);
  const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call");
  assert.deepEqual(toolCalls, [
    { sessionUpdate: "tool_call", toolCallId: "call-1", title: "Bash", name: "Bash", status: "pending", rawInput: { command: "" } },
  ]);
  const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");
  assert.ok(toolUpdates.some((u) => u.toolCallId === "call-1" && u.rawInput && u.rawInput.command === "echo hi"));
  const completed = toolUpdates.find((u) => u.toolCallId === "call-1" && u.status === "completed");
  assert.ok(completed);
  assert.deepEqual(completed.content, [{ type: "content", content: { type: "text", text: JSON.stringify({ stdout: "hi", exitCode: 0 }) } }]);
  const frames = server.frames.filter((f) => f.type === "generate_response");
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].data.tools, NATIVE_TOOLS);
  assert.equal("noTools" in frames[0].data, false);
  assert.equal("enabledMCPServerIds" in frames[0].data, false);
  assert.equal(server.requests.some((r) => /settings|providers|mcp-servers/.test(r.path)), false);
  const handoffOpenIndex = server.events.findIndex((e) => e.type === "handoff_ws_open");
  const generateIndex = server.events.findIndex((e) => e.type === "generate_response");
  assert.ok(handoffOpenIndex >= 0 && handoffOpenIndex < generateIndex);
  await server.waitFor(() => server.handoffSockets.size === 0);
});

test("rejected approval posts deny once even while polls repeat and maps failure content", async (t) => {
  const { server, client, session } = await setup(t, "int-native-reject-");
  let current = null;
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const mid = threadId + "--reject";
    current = { conn, threadId, mid };
    server.setThreadStatus(threadId, { busy: true, state: "running" });
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [] })));
    conn.send(
      messageDeltaFrame(threadId, mid, [
        { type: "part_add", messageId: mid, threadId, seq: 1, partIndex: 0, part: { type: "tool-Bash", toolCallId: "call-2", state: "approval-requested", input: { command: "rm -rf /" } } },
      ])
    );
    server.state.approvals.push({
      requestId: "req-2",
      threadId,
      title: "Allow Bash Command?",
      message: "Dangerous",
      source: "bash",
      metadata: { toolCallId: "call-2", command: "rm -rf /" },
    });
  };
  server.state.onApprovalResponse = (request, response) => {
    const { conn, threadId, mid } = current;
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "tool_output_set", messageId: mid, threadId, seq: 2, partIndex: 0, errorText: "denied by user", state: "output-error" }]));
    server.setThreadStatus(threadId, { busy: false, state: "done" });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  let permissionCount = 0;
  client.onServerRequest = async (msg) => {
    if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
    permissionCount += 1;
    await wait(650);
    return { result: { outcome: { outcome: "selected", optionId: "reject_once" } } };
  };
  const before = client.messages.length;
  const result = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "reject" }] }, { timeoutMs: 10000 });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(permissionCount, 1);
  assert.ok(approvalPolls(server).length >= 2);
  const posts = approvalPosts(server);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { requestId: "req-2", response: { action: "deny" } });
  const updates = updatesSince(client, before, session.sessionId);
  const failed = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed");
  assert.ok(failed);
  assert.deepEqual(failed.content, [{ type: "content", content: { type: "text", text: "denied by user" } }]);
});

test("cancel aborts a pending approval, posts deny and stops polling", async (t) => {
  const { server, client, session } = await setup(t, "int-native-cancel-");
  let current = null;
  server.onGenerate = (frame, conn) => {
    const threadId = frame.data.threadId;
    const mid = threadId + "--cancel";
    current = { conn, threadId, mid };
    server.setThreadStatus(threadId, { busy: true, state: "running" });
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [] })));
    server.state.approvals.push({
      requestId: "req-3",
      threadId,
      title: "Allow Bash Command?",
      message: "Long running",
      source: "bash",
      metadata: { toolCallId: "call-3", command: "sleep 30" },
    });
  };
  server.onStop = (frame, conn) => {
    const threadId = frame.data.threadId;
    server.setThreadStatus(threadId, { busy: false, state: "stopped" });
    conn.send(threadGenerating(threadId, false));
    conn.send(generationStoppedFrame(threadId));
  };
  client.onServerRequest = async (msg) => {
    if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
    return null;
  };
  const pending = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "cancel" }] }, { timeoutMs: 10000 });
  await client.waitFor((msg) => msg.method === "session/request_permission");
  client.notify("session/cancel", { sessionId: session.sessionId });
  const result = await pending;
  assert.equal(result.stopReason, "cancelled");
  await server.waitFor(() => approvalPosts(server).length === 1);
  assert.deepEqual(approvalPosts(server)[0].body, { requestId: "req-3", response: { action: "deny" } });
  const polls = approvalPolls(server).length;
  await wait(700);
  assert.equal(approvalPolls(server).length, polls);
  assert.equal(current.threadId, "thread-1");
});

test("approval POST 409 and 404 are ignored without failing the turn or reprompting", async (t) => {
  const { server, client, session } = await setup(t, "int-native-status-");
  let current = null;
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const threadId = frame.data.threadId;
    const mid = threadId + "--s" + turn;
    current = { conn, threadId, mid };
    server.setThreadStatus(threadId, { busy: true, state: "running" });
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [] })));
    server.state.approvals.push({
      requestId: "req-s" + turn,
      threadId,
      title: "Allow Bash Command?",
      message: "echo",
      source: "bash",
      metadata: { toolCallId: "call-s" + turn, command: "echo " + turn },
    });
  };
  const permissionRequests = [];
  client.onServerRequest = async (msg) => {
    if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
    permissionRequests.push(msg);
    return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
  };
  for (const status of [409, 404]) {
    server.state.failures["POST /api/handoff/tool-approvals"] = { status, error: "already resolved" };
    const before = approvalPosts(server).length;
    const pending = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "status " + status }] }, { timeoutMs: 10000 });
    await server.waitFor(() => approvalPosts(server).length === before + 1);
    const { conn, threadId, mid } = current;
    server.setThreadStatus(threadId, { busy: false, state: "done" });
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
    const result = await pending;
    assert.equal(result.stopReason, "end_turn");
  }
  delete server.state.failures["POST /api/handoff/tool-approvals"];
  assert.equal(permissionRequests.length, 2);
  assert.deepEqual(permissionRequests.map((msg) => msg.params.toolCall.toolCallId), ["call-s1", "call-s2"]);
  assert.deepEqual(approvalPosts(server).map((r) => r.body), [
    { requestId: "req-s1", response: { action: "allow_once" } },
    { requestId: "req-s2", response: { action: "allow_once" } },
  ]);
});
