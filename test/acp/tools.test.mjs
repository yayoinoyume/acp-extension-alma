import test from "node:test";
import assert from "node:assert/strict";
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

test("tool calls request permission per invocation without persisting decisions", async () => {
  const client = spawnAdapter();
  try {
    let decision = "allow";
    const permissionCalls = [];
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      permissionCalls.push(msg);
      if (decision === "allow") return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      return { result: { outcome: { outcome: "selected", optionId: "reject_once" } } };
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/side_effect {}"), "SIDE_EFFECT[A]:1");
    decision = "reject";
    const beforeReject = client.messages.length;
    const rejected = await promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    assert.equal(rejected.stopReason, "end_turn");
    const rejectedUpdates = updatesSince(client, beforeReject, s.sessionId);
    assert.ok(rejectedUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
    assert.ok(!rejectedUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
    decision = "allow";
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/state {}"), "STATE[A]:1");
    assert.equal(permissionCalls.length, 3);
    for (const call of permissionCalls) {
      assert.equal(call.params.sessionId, s.sessionId);
      assert.deepEqual(call.params.options.map((o) => o.kind).sort(), ["allow_once", "reject_once"]);
    }
  } finally {
    await client.dispose();
  }
});

test("permission cancellation and timeout never execute the tool", async () => {
  const client = spawnAdapter({ env: { ACP_TEST_PERMISSION_TIMEOUT_MS: "150" } });
  try {
    let mode = "cancel";
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      if (mode === "cancel") return { result: { outcome: { outcome: "cancelled" } } };
      if (mode === "allow") return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      return null;
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const beforeCancel = client.messages.length;
    const cancelled = await promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    assert.equal(cancelled.stopReason, "cancelled");
    const cancelUpdates = updatesSince(client, beforeCancel, s.sessionId);
    assert.ok(cancelUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
    assert.ok(!cancelUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
    mode = "ignore";
    const beforeTimeout = client.messages.length;
    const timedOut = await promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    assert.equal(timedOut.stopReason, "end_turn");
    const timeoutUpdates = updatesSince(client, beforeTimeout, s.sessionId);
    assert.ok(timeoutUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed" && /timed out/i.test(JSON.stringify(u.content))));
    assert.match(agentTextFrom(timeoutUpdates), /timed out/i);
    mode = "allow";
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/state {}"), "STATE[A]:0");
  } finally {
    await client.dispose();
  }
});

test("cancel while waiting for permission aborts the permission request and does not execute", async () => {
  const client = spawnAdapter({ env: { ACP_TEST_PERMISSION_TIMEOUT_MS: "5000" } });
  try {
    let allow = false;
    const seen = [];
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      seen.push(msg);
      if (allow) return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      return null;
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const promptId = client.nextId;
    const pending = promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    await client.waitFor((msg) => msg.method === "session/request_permission" && msg.params && msg.params.sessionId === s.sessionId);
    client.notify("session/cancel", { sessionId: s.sessionId });
    const res = await pending;
    assert.equal(res.stopReason, "cancelled");
    assert.equal(client.responseCount(promptId), 1);
    const cancelNotif = client.messages.find((msg) => msg.method === "$/cancel_request" && msg.params && msg.params.requestId === seen[0].id);
    assert.ok(cancelNotif);
    allow = true;
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/state {}"), "STATE[A]:0");
  } finally {
    await client.dispose();
  }
});

test("tool timeout fails the call without killing the session or the tool process", async () => {
  const client = spawnAdapter({ env: { ACP_TEST_TOOL_TIMEOUT_MS: "150" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const pid = Number(await toolResult(client, s.sessionId, "/tool fixture-A/pid {}"));
    const before = client.messages.length;
    const timedOut = await promptText(client, s.sessionId, "/tool fixture-A/sleep {\"ms\":5000}");
    assert.equal(timedOut.stopReason, "end_turn");
    const updates = updatesSince(client, before, s.sessionId);
    assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed" && /timed out/i.test(JSON.stringify(u.content))));
    assert.match(agentTextFrom(updates), /timed out/i);
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"still\"}"), "ECHO[A]:still");
    assert.equal(isProcessAlive(pid), true);
    assert.deepEqual(await client.request("session/close", { sessionId: s.sessionId }), {});
    assert.equal(isProcessAlive(pid), false);
  } finally {
    await client.dispose();
  }
});

test("non-stdio transports and malformed server configs are rejected without leaking paths", async () => {
  const client = spawnAdapter();
  try {
    await initialize(client, 1);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [{ type: "http", name: "h", url: "http://127.0.0.1:9/mcp", headers: [] }] }), (err) => err.rpcError && err.rpcError.code === -32602 && /transport/i.test(err.rpcError.message));
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [{ type: "sse", name: "s", url: "http://127.0.0.1:9/sse", headers: [] }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [{ name: "bad", command: process.execPath, args: [1], env: [] }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [{ name: "bad2", command: "/definitely/missing/binary", args: [], env: [] }] }), (err) => err.rpcError && err.rpcError.code === -32603 && !/missing\/binary/.test(err.rpcError.message));
    const s = await newSession(client, []);
    assert.ok(s.sessionId);
  } finally {
    await client.dispose();
  }
});

test("tool child processes get only explicit env and startup config is never printed", async () => {
  const client = spawnAdapter({ env: { PARENT_ONLY_SECRET: "PARENT_SECRET_VALUE" } });
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const server = makeStdioServer("A", {
      extraArgs: ["--private-arg=SECRET_ARG_VALUE"],
      extraEnv: [{ name: "TOOL_SECRET", value: "SECRET_ENV_VALUE" }],
    });
    const s = await newSession(client, [server]);
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/env_keys {}"), "FIXTURE_ID,TOOL_SECRET");
    const output = client.rawLines.join("\n") + "\n" + client.stderr;
    assert.doesNotMatch(output, /SECRET_ENV_VALUE/);
    assert.doesNotMatch(output, /SECRET_ARG_VALUE/);
    assert.doesNotMatch(output, /PARENT_SECRET_VALUE/);
  } finally {
    await client.dispose();
  }
});

test("only explicit slash commands execute tools, not arbitrary text, resources or model output", async () => {
  const client = spawnAdapter();
  try {
    let permissionCount = 0;
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      permissionCount += 1;
      return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const probes = [
      [{ type: "text", text: "please run /tool fixture-A/echo {\"message\":\"no\"}" }],
      [{ type: "text", text: "before\n/tool fixture-A/echo {\"message\":\"no\"}" }],
      [{ type: "text", text: "/tools" }, { type: "text", text: "extra" }],
      [{ type: "text", text: "/tool fixture-A/echo {\"message\":\"no\"}" }, { type: "resource_link", uri: "file:///x", name: "x" }],
      [{ type: "resource_link", uri: "file:///x", name: "/tool fixture-A/echo" }],
    ];
    for (const prompt of probes) {
      const res = await client.request("session/prompt", { sessionId: s.sessionId, prompt });
      assert.equal(res.stopReason, "end_turn");
    }
    assert.equal(permissionCount, 0);
    assert.equal(client.serverRequests.filter((r) => r.method === "session/request_permission").length, 0);
    const beforeModel = client.messages.length;
    const resModel = await promptText(client, s.sessionId, "REPLY_WITH_COMMAND");
    assert.equal(resModel.stopReason, "end_turn");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(permissionCount, 0);
    const modelUpdates = updatesSince(client, beforeModel, s.sessionId);
    assert.ok(modelUpdates.some((u) => u.sessionUpdate === "agent_message_chunk" && /\/tool fixture\/echo/.test(u.content.text)));
    assert.ok(!modelUpdates.some((u) => u.sessionUpdate === "tool_call"));
  } finally {
    await client.dispose();
  }
});

test("multiple servers in one session are namespaced and ambiguous bare names are rejected", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A"), makeStdioServer("B")]);
    const beforeList = client.messages.length;
    const listRes = await promptText(client, s.sessionId, "/tools");
    assert.equal(listRes.stopReason, "end_turn");
    const listText = agentTextFrom(updatesSince(client, beforeList, s.sessionId));
    assert.match(listText, /fixture-A\/echo/);
    assert.match(listText, /fixture-B\/echo/);
    const beforeBare = client.messages.length;
    const bareRes = await promptText(client, s.sessionId, "/tool echo {\"message\":\"x\"}");
    assert.equal(bareRes.stopReason, "end_turn");
    const bareUpdates = updatesSince(client, beforeBare, s.sessionId);
    assert.match(agentTextFrom(bareUpdates), /ambiguous/i);
    assert.ok(!bareUpdates.some((u) => u.sessionUpdate === "tool_call"));
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"qa\"}"), "ECHO[A]:qa");
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-B/echo {\"message\":\"qb\"}"), "ECHO[B]:qb");
  } finally {
    await client.dispose();
  }
});

test("MCP JSON-RPC tool errors fail the call and leave the session usable", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const before = client.messages.length;
    const res = await promptText(client, s.sessionId, "/tool fixture-A/rpc_fail {}");
    assert.equal(res.stopReason, "end_turn");
    const updates = updatesSince(client, before, s.sessionId);
    assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed" && /RPC_FAIL\[A\]/.test(JSON.stringify(u.content))));
    assert.match(agentTextFrom(updates), /RPC_FAIL\[A\]/);
    assert.equal(await toolResult(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"ok\"}"), "ECHO[A]:ok");
  } finally {
    await client.dispose();
  }
});
