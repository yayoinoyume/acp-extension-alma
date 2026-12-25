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
} from "./fixtures/client.mjs";

test("dual-session isolation: A calls its tool and B cannot list or call it", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const serverA = makeStdioServer("A", {
      extraArgs: ["--private-arg=SECRET_ARG_A_456"],
      extraEnv: [{ name: "TOOL_SECRET", value: "SECRET_ENV_A_123" }],
    });
    const serverB = makeStdioServer("B");
    const a = await newSession(client, [serverA]);
    const b = await newSession(client, [serverB]);
    assert.notEqual(a.sessionId, b.sessionId);
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === a.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === b.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");

    const beforeListA = client.messages.length;
    const listA = await promptText(client, a.sessionId, "/tools");
    assert.equal(listA.stopReason, "end_turn");
    const listAText = agentTextFrom(updatesSince(client, beforeListA, a.sessionId));
    assert.match(listAText, /fixture-A\/echo/);
    assert.doesNotMatch(listAText, /fixture-B/);

    const beforeListB = client.messages.length;
    const listB = await promptText(client, b.sessionId, "/tools");
    assert.equal(listB.stopReason, "end_turn");
    const listBText = agentTextFrom(updatesSince(client, beforeListB, b.sessionId));
    assert.match(listBText, /fixture-B\/echo/);
    assert.doesNotMatch(listBText, /fixture-A/);

    const beforeCallA = client.messages.length;
    const permBeforeA = client.serverRequests.length;
    const callA = await promptText(client, a.sessionId, "/tool fixture-A/echo {\"message\":\"hello-A\"}");
    assert.equal(callA.stopReason, "end_turn");
    const updatesA = updatesSince(client, beforeCallA, a.sessionId);
    const toolCallA = updatesA.find((u) => u.sessionUpdate === "tool_call");
    assert.ok(toolCallA);
    assert.equal(toolCallA.status, "pending");
    const completedA = updatesA.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
    assert.ok(completedA);
    assert.match(JSON.stringify(completedA.content), /ECHO\[A\]:hello-A/);
    assert.match(agentTextFrom(updatesA), /ECHO\[A\]:hello-A/);
    const permsA = client.serverRequests.slice(permBeforeA);
    assert.equal(permsA.length, 1);
    assert.equal(permsA[0].method, "session/request_permission");
    assert.equal(permsA[0].params.sessionId, a.sessionId);
    assert.equal(permsA[0].params.toolCall.toolCallId, toolCallA.toolCallId);
    assert.deepEqual(permsA[0].params.options.map((o) => o.kind).sort(), ["allow_once", "reject_once"]);

    const permBeforeB = client.serverRequests.length;
    const beforeBadB = client.messages.length;
    const badB = await promptText(client, b.sessionId, "/tool fixture-A/echo {\"message\":\"hack\"}");
    assert.equal(badB.stopReason, "end_turn");
    assert.equal(client.serverRequests.length, permBeforeB);
    const badBUpdates = updatesSince(client, beforeBadB, b.sessionId);
    assert.equal(badBUpdates.filter((u) => u.sessionUpdate === "tool_call").length, 0);
    assert.match(agentTextFrom(badBUpdates), /Unknown tool/);

    const beforeOwnB = client.messages.length;
    const ownB = await promptText(client, b.sessionId, "/tool echo {\"message\":\"from-B\"}");
    assert.equal(ownB.stopReason, "end_turn");
    const ownBUpdates = updatesSince(client, beforeOwnB, b.sessionId);
    assert.match(JSON.stringify(ownBUpdates), /ECHO\[B\]:from-B/);
    assert.doesNotMatch(JSON.stringify(ownBUpdates), /ECHO\[A\]/);

    const beforeBadA = client.messages.length;
    const badA = await promptText(client, a.sessionId, "/tool fixture-B/echo {\"message\":\"hack\"}");
    assert.equal(badA.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, beforeBadA, a.sessionId)), /Unknown tool/);

    const output = client.rawLines.join("\n") + "\n" + client.stderr;
    assert.doesNotMatch(output, /SECRET_ENV_A_123/);
    assert.doesNotMatch(output, /SECRET_ARG_A_456/);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("rejection, tool errors and cancel stay isolated and do not leak into the next turn", async () => {
  const client = spawnAdapter();
  try {
    let decision = "allow";
    client.onServerRequest = async (msg) => {
      if (msg.method !== "session/request_permission") return { error: { code: -32601, message: "Method not found" } };
      if (decision === "allow") return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      if (decision === "reject") return { result: { outcome: { outcome: "selected", optionId: "reject_once" } } };
      return { result: { outcome: { outcome: "cancelled" } } };
    };
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);

    decision = "reject";
    const beforeReject = client.messages.length;
    const rejected = await promptText(client, s.sessionId, "/tool fixture-A/side_effect {}");
    assert.equal(rejected.stopReason, "end_turn");
    const rejectUpdates = updatesSince(client, beforeReject, s.sessionId);
    assert.ok(rejectUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed" && /Permission denied/.test(JSON.stringify(u.content))));
    assert.ok(!rejectUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));

    decision = "allow";
    const state0 = await toolResult(client, s.sessionId, "/tool fixture-A/state {}");
    assert.equal(state0, "STATE[A]:0");

    const beforeFail = client.messages.length;
    const failed = await promptText(client, s.sessionId, "/tool fixture-A/fail {\"message\":\"bad\"}");
    assert.equal(failed.stopReason, "end_turn");
    const failUpdates = updatesSince(client, beforeFail, s.sessionId);
    assert.ok(failUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed" && /FAIL\[A\]:bad/.test(JSON.stringify(u.content))));
    assert.match(agentTextFrom(failUpdates), /FAIL\[A\]:bad/);

    const echoOk = await toolResult(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"ok\"}");
    assert.equal(echoOk, "ECHO[A]:ok");

    const beforeCancel = client.messages.length;
    const cancelId = client.nextId;
    const cancelPromise = promptText(client, s.sessionId, "/tool fixture-A/sleep {\"ms\":5000}");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === s.sessionId && msg.params.update && msg.params.update.sessionUpdate === "tool_call_update" && msg.params.update.status === "in_progress", 5000, beforeCancel);
    client.notify("session/cancel", { sessionId: s.sessionId });
    const cancelled = await cancelPromise;
    assert.equal(cancelled.stopReason, "cancelled");
    assert.equal(client.responseCount(cancelId), 1);
    const cancelUpdates = updatesSince(client, beforeCancel, s.sessionId);
    assert.ok(cancelUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"));
    assert.ok(!cancelUpdates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));

    const afterCancel = await toolResult(client, s.sessionId, "/tool fixture-A/echo {\"message\":\"after-cancel\"}");
    assert.equal(afterCancel, "ECHO[A]:after-cancel");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.doesNotMatch(JSON.stringify(client.messages.slice(beforeCancel)), /SLEEP_DONE/);
  } finally {
    await client.dispose();
  }
});

test("session close is idempotent and reaps tool processes without affecting other sessions", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const a = await newSession(client, [makeStdioServer("A")]);
    const b = await newSession(client, [makeStdioServer("B")]);
    const pidA = Number(await toolResult(client, a.sessionId, "/tool fixture-A/pid {}"));
    const pidB = Number(await toolResult(client, b.sessionId, "/tool fixture-B/pid {}"));
    assert.ok(Number.isInteger(pidA) && pidA > 0);
    assert.ok(Number.isInteger(pidB) && pidB > 0);
    assert.notEqual(pidA, pidB);
    assert.equal(isProcessAlive(pidA), true);
    assert.equal(isProcessAlive(pidB), true);
    assert.deepEqual(await client.request("session/close", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId: a.sessionId }), {});
    assert.equal(isProcessAlive(pidA), false);
    let closedError = null;
    try {
      await promptText(client, a.sessionId, "hello");
    } catch (err) {
      closedError = err;
    }
    assert.ok(closedError);
    assert.equal(closedError.rpcError && closedError.rpcError.code, -32002);
    const pidB2 = Number(await toolResult(client, b.sessionId, "/tool fixture-B/pid {}"));
    assert.equal(pidB2, pidB);
    assert.deepEqual(await client.request("session/close", { sessionId: b.sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId: b.sessionId }), {});
    assert.equal(isProcessAlive(pidB), false);
    client.closeInput();
    const exit = await client.waitExit(5000);
    assert.equal(exit.code, 0);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});
