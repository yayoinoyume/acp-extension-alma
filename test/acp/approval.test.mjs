import test from "node:test";
import assert from "node:assert/strict";
import {
  spawnBackendAdapter,
  initialize,
  updatesSince,
  agentTextFrom,
  repoRoot,
} from "./fixtures/client.mjs";

test("approval sends session/request_permission with allow_once and reject_once only", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    const requests = [];
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      requests.push(msg);
      return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
    };
    await initialize(client, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const before = client.messages.length;
    const res = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "APPROVAL" }] });
    assert.equal(res.stopReason, "end_turn");
    assert.equal(requests.length, 1);
    const params = requests[0].params;
    assert.equal(params.sessionId, session.sessionId);
    assert.deepEqual(params.toolCall, {
      toolCallId: "call-1",
      title: "Allow Bash Command?",
      kind: "other",
      status: "pending",
      rawInput: { toolCallId: "call-1", command: "echo hi" },
    });
    assert.deepEqual(params.options, [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
    ]);
    assert.equal(agentTextFrom(updatesSince(client, before, session.sessionId)), "APPROVAL:true");
  } finally {
    await client.dispose();
  }
});

test("approval falls back to a stable id, default title and empty rawInput", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    const requests = [];
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      requests.push(msg);
      return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
    };
    await initialize(client, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const res = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "APPROVAL_MIN" }] });
    assert.equal(res.stopReason, "end_turn");
    assert.deepEqual(requests[0].params.toolCall, {
      toolCallId: "alma-approval-req-2",
      title: "Tool approval",
      kind: "other",
      status: "pending",
      rawInput: {},
    });
  } finally {
    await client.dispose();
  }
});

test("reject, cancelled, allow_always, malformed, error and timeout all resolve to deny", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_TEST_PERMISSION_TIMEOUT_MS: "150" } });
  try {
    let mode = "reject";
    const permissionIds = [];
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      permissionIds.push(msg.id);
      if (mode === "reject") return { result: { outcome: { outcome: "selected", optionId: "reject_once" } } };
      if (mode === "cancelled") return { result: { outcome: { outcome: "cancelled" } } };
      if (mode === "allow_always") return { result: { outcome: { outcome: "selected", optionId: "allow_always" } } };
      if (mode === "malformed") return { result: { outcome: "selected" } };
      if (mode === "error") return { error: { code: -32603, message: "boom" } };
      return null;
    };
    await initialize(client, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    for (const next of ["reject", "cancelled", "allow_always", "malformed", "error", "timeout"]) {
      mode = next;
      const before = client.messages.length;
      const res = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "APPROVAL" }] }, { timeoutMs: 10000 });
      assert.equal(res.stopReason, "end_turn");
      assert.equal(agentTextFrom(updatesSince(client, before, session.sessionId)), "APPROVAL:false", next);
    }
    assert.equal(permissionIds.length, 6);
    const lastId = permissionIds[permissionIds.length - 1];
    assert.ok(client.messages.some((msg) => msg.method === "$/cancel_request" && msg.params && msg.params.requestId === lastId));
  } finally {
    await client.dispose();
  }
});

test("session/cancel aborts a pending approval permission request", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_TEST_PERMISSION_TIMEOUT_MS: "5000" } });
  try {
    let held = null;
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      held = msg;
      return null;
    };
    await initialize(client, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const pending = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "APPROVAL_WAIT" }] }, { timeoutMs: 10000 });
    await client.waitFor((msg) => msg.method === "session/request_permission");
    client.notify("session/cancel", { sessionId: session.sessionId });
    const res = await pending;
    assert.equal(res.stopReason, "cancelled");
    assert.ok(held);
    assert.ok(client.messages.some((msg) => msg.method === "$/cancel_request" && msg.params && msg.params.requestId === held.id));
  } finally {
    await client.dispose();
  }
});

test("tool_call and tool_call_update frames preserve rawInput, status and content", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await initialize(client, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const before = client.messages.length;
    const res = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "TOOL_EVENTS" }] });
    assert.equal(res.stopReason, "end_turn");
    const updates = updatesSince(client, before, session.sessionId);
    const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].toolCallId, "call-9");
    assert.deepEqual(toolCalls[0].rawInput, { command: "" });
    assert.equal(toolCalls[0].status, "pending");
    const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");
    assert.deepEqual(toolUpdates, [
      { sessionUpdate: "tool_call_update", toolCallId: "call-9", rawInput: { command: "ls -la" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-9", status: "in_progress" },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-9",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "{\"exitCode\":0}" } }],
      },
    ]);
  } finally {
    await client.dispose();
  }
});
