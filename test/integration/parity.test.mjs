import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  threadGenerating,
  generationCompletedFrame,
  subagentMessageAddedFrame,
  subagentMessageDeltaFrame,
  subagentMessageCompletedFrame,
} from "../alma/fixtures/fake-alma.mjs";
import { MODELS, makeWorkDir, isolatedEnv, spawnAlmaAcp, initialize, updatesSince, notificationsSince } from "./fixtures/harness.mjs";

const CAPS = {
  fs: { readTextFile: true, writeTextFile: true },
  terminal: true,
  plan: {},
  session: { configOptions: { boolean: {} } },
  elicitation: { form: {} },
  _meta: { lody: { elicitation: { version: 1 }, subagentEvents: { version: 1 } } },
};

function simpleTurn(server, conn, frame, text) {
  const threadId = frame.data.threadId;
  const mid = threadId + "--m" + server.frames.filter((f) => f.type === "generate_response").length;
  conn.send(threadGenerating(threadId, true));
  conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", text: text || "ok" }] })));
  conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < (timeoutMs || 5000)) {
    let value = null;
    try {
      value = check();
    } catch {
      value = null;
    }
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("timeout waiting for " + (label || "condition"));
}

test("parity: status, options, goal, steer, subagents, history and delete work end to end", async (t) => {
  const work = await makeWorkDir(t, "int-parity-a-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => simpleTurn(server, conn, frame);
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  const init = await initialize(client, 2, CAPS);
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionArchive, { version: 1, mode: "native" });
  assert.deepEqual(init.agentCapabilities._meta.lody.goal, {
    version: 1,
    actions: ["set", "pause", "resume", "clear"],
    controlActions: ["pause", "clear"],
    promptActions: ["set", "resume"],
  });
  assert.deepEqual(init.agentCapabilities._meta.lody.steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  assert.deepEqual(init.agentCapabilities._meta.lody.subagents, { version: 1, lifecycle: true, list: true, cancel: true, output: true });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionHistory, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.sessionActivity, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.worktreeProject, { version: 1 });
  assert.deepEqual(init.agentCapabilities._meta.lody.compaction, { version: 1 });
  assert.equal("tasks" in init.agentCapabilities._meta.lody, false);
  for (const key of ["delete", "status", "options", "title", "close", "list", "resume", "fork"]) {
    assert.notEqual(init.agentCapabilities.sessionCapabilities[key], undefined, "missing " + key);
  }

  const session = await client.request("session/new", {
    cwd,
    mcpServers: [],
    _meta: { lody: { worktreeProject: { version: 1, originProjectPath: cwd } } },
  });
  assert.equal(typeof session.sessionId, "string");
  const initialOptions = Object.fromEntries(session.configOptions.map((option) => [option.id, option]));
  assert.equal(initialOptions.model.currentValue, "prov-1:model-a");
  assert.equal(initialOptions.reasoning_effort.currentValue, "low");
  assert.deepEqual(initialOptions.reasoning_effort.options.map((option) => option.value), ["low", "medium", "high"]);
  const beforeFirstTurn = client.messages.length;
  assert.deepEqual(await client.request("_lody/session/history/read", { sessionId: session.sessionId }), {});
  const replayUpdates = ["user_message_chunk", "agent_message_chunk", "tool_call"];
  const historyReadUpdates = updatesSince(client, beforeFirstTurn, session.sessionId);
  assert.equal(historyReadUpdates.some((update) => replayUpdates.includes(update.sessionUpdate)), false);
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "seed" }] }, { timeoutMs: 10000 });
  const threadId = "thread-1";
  assert.equal(server.threads.find((item) => item.id === threadId).model, initialOptions.model.currentValue);
  const firstCreate = server.requests.find((r) => r.method === "POST" && r.path === "/api/threads");
  assert.equal(firstCreate.body.model, initialOptions.model.currentValue);
  assert.equal(firstCreate.body.reasoningEffort, initialOptions.reasoning_effort.currentValue);
  assert.equal(server.threads.find((item) => item.id === threadId).reasoningEffort, initialOptions.reasoning_effort.currentValue);

  assert.deepEqual(await client.request("session/status", { sessionId: session.sessionId }), { status: "open" });
  const options = await client.request("session/options", { cwd });
  assert.equal(options.configOptions[0].id, "model");
  const optionsForSession = await client.request("session/options", { cwd, sessionId: session.sessionId });
  assert.equal(optionsForSession.configOptions[0].id, "model");

  const beforeGoal = client.messages.length;
  const goal = await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "set", objective: "Ship parity" });
  assert.equal(goal.goal.objective, "Ship parity");
  assert.equal(goal.goal.status, "active");
  const goalPuts = () => server.requests.filter((r) => r.method === "PUT" && r.path === "/api/threads/" + threadId + "/goal");
  assert.deepEqual(goalPuts()[0].body, { condition: "Ship parity" });
  const goalUpdate = await waitFor(
    () => updatesSince(client, beforeGoal, session.sessionId).find((update) => update._meta && update._meta.lody && update._meta.lody.goal),
    4000,
    "goal snapshot update"
  );
  assert.equal(goalUpdate._meta.lody.goal.objective, "Ship parity");
  const paused = await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "pause" });
  assert.equal(paused.goal.status, "paused");
  assert.equal(goalPuts().length, 2);
  assert.deepEqual(goalPuts()[1].body, { condition: "Ship parity", paused: true });
  const cleared = await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "clear" });
  assert.equal(cleared.goal, null);
  assert.equal(server.requests.some((r) => r.method === "DELETE" && r.path === "/api/threads/" + threadId + "/goal"), true);

  const sendsBefore = server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/send")).length;
  assert.deepEqual(await client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "s1", prompt: [{ type: "text", text: "hi" }] }), { outcome: "failed" });
  assert.equal(server.requests.filter((r) => r.method === "POST" && r.path.endsWith("/send")).length, sendsBefore);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(client.messages.some((msg) => msg.method === "_lody/session/steer_applied"), false);
  await assert.rejects(
    () => client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "s2", prompt: [{ type: "text", text: "   " }] }),
    (err) => err.rpcError && err.rpcError.code === -32602
  );

  server.addMessage(threadId, {
    id: "task-part",
    role: "assistant",
    parts: [
      {
        type: "tool-Task",
        toolCallId: "call-task",
        state: "output-available",
        input: { description: "Run tests" },
        output: { taskId: "task-done", status: "completed", result: "green", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:10.000Z" },
      },
    ],
  });
  server.addMessage(threadId, { id: "sub-a", role: "assistant", parentToolCallId: "call-task", metadata: { subagentTaskId: "task-done" }, parts: [{ type: "text", text: "alpha" }] });
  server.addMessage(threadId, { id: "sub-b", role: "assistant", parentToolCallId: "call-task", metadata: { subagentTaskId: "task-done" }, parts: [{ type: "text", text: "beta" }] });
  server.state.subagentsLive.set(threadId, [
    {
      context: { taskId: "task-live", threadId, parentToolCallId: "call-live", subagentMessageId: "sub-live" },
      lastSeq: 1,
      message: { id: "sub-live", role: "assistant", timestamp: "2026-01-01T00:01:00.000Z", parts: [{ type: "text", text: "live" }] },
    },
  ]);
  const listed = await client.request("_lody/subagents/list", { sessionId: session.sessionId });
  assert.equal(listed.tasks.length, 2);
  const doneTask = listed.tasks.find((task) => task.taskId === "task-done");
  assert.equal(doneTask.status, "completed");
  assert.equal(doneTask.description, "alpha");
  assert.equal(server.requests.some((r) => r.method === "GET" && r.path === "/api/threads/" + threadId + "/messages"), false);
  const liveTask = listed.tasks.find((task) => task.taskId === "task-live");
  assert.equal(liveTask.status, "running");
  assert.equal(liveTask.endedAtEpochSeconds, null);
  const activeOnly = await client.request("_lody/subagents/list", { sessionId: session.sessionId, activeOnly: true });
  assert.deepEqual(activeOnly.tasks.map((task) => task.taskId), ["task-live"]);
  assert.deepEqual(await client.request("_lody/subagents/output", { sessionId: session.sessionId, taskId: "task-done" }), { output: "alpha" + String.fromCharCode(10) + "beta" });
  const tail = await client.request("_lody/subagents/output", { sessionId: session.sessionId, taskId: "task-done", tail: 4 });
  assert.equal(tail.output, "beta");
  server.state.subagentTasks.add("task-live");
  assert.deepEqual(await client.request("_lody/subagents/cancel", { sessionId: session.sessionId, taskId: "task-live" }), {});
  assert.deepEqual(await client.request("_lody/subagents/cancel", { sessionId: session.sessionId, taskId: "task-missing" }), {});

  server.addMessage(threadId, { id: "hu", role: "user", parts: [{ type: "text", text: "hist question" }] });
  server.addMessage(threadId, { id: "ha", role: "assistant", parts: [{ type: "text", text: "hist answer" }] });
  server.threads.find((item) => item.id === threadId).metadata.activePath = ["hu", "ha"];
  const beforeHistory = client.messages.length;
  assert.deepEqual(await client.request("_lody/session/history/read", { sessionId: session.sessionId }), {});
  const replay = updatesSince(client, beforeHistory, session.sessionId);
  assert.ok(replay.some((update) => update.sessionUpdate === "user_message_chunk"));
  assert.ok(replay.some((update) => update.sessionUpdate === "agent_message_chunk"));

  assert.deepEqual(await client.request("session/delete", { sessionId: session.sessionId }), {});
  assert.equal(server.state.deletedThreads.includes(threadId), true);
  assert.equal(server.threads.some((item) => item.id === threadId), false);
  await assert.rejects(
    () => client.request("session/delete", { sessionId: session.sessionId }),
    (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === session.sessionId
  );
  assert.deepEqual(await fs.readdir(stateDir), []);
  assert.equal(client.invalidLines.length, 0);
  client.closeInput();
  const exit = await client.waitExit(5000);
  assert.equal(exit.code, 0);
});

test("parity: activity, compaction, subagent events and elicitation bridge end to end", async (t) => {
  const work = await makeWorkDir(t, "int-parity-b-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const responses = [];
  server.state.onUserQuestionResponse = (request, response) => responses.push({ request, response });
  let threadId = null;
  let finished = null;
  server.onGenerate = (frame, conn) => {
    threadId = frame.data.threadId;
    const mid = threadId + "--m";
    conn.send(threadGenerating(threadId, true));
    server.broadcast({ type: "context_compaction_started", data: { threadId, messageCount: 6 } });
    server.broadcast({ type: "context_compacted", data: { threadId, originalTokens: 900, compactedTokens: 200, compactedMessageCount: 6, success: true } });
    const context = { taskId: "ws-task", threadId, parentToolCallId: "call-1", subagentMessageId: "sub-1" };
    conn.send(subagentMessageAddedFrame(context, { id: "sub-1", role: "assistant", parts: [{ type: "text", text: "sub" }] }));
    conn.send(subagentMessageDeltaFrame(context, [{ type: "part_add", partIndex: 1, part: { type: "tool-Read", toolCallId: "sub-tool", state: "input-available", input: { path: "x" } } }]));
    conn.send(subagentMessageCompletedFrame(context, { id: "sub-1", role: "assistant", parts: [{ type: "text", text: "sub done" }] }));
    conn.send(messageAddedFrame(chatMessage({
      id: mid,
      threadId,
      role: "assistant",
      parts: [
        { type: "tool-Task", toolCallId: "call-1", state: "output-available", input: { description: "Main sub" }, output: { taskId: "task-main", status: "completed", result: "ok" } },
        { type: "text", text: "answer" },
      ],
    })));
    finished = () => {
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
    };
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  const elicitationRequests = [];
  client.onServerRequest = async (msg) => {
    if (msg.method === "elicitation/create") {
      elicitationRequests.push(msg.params);
      return { result: { action: "accept", content: { question_0: "A" } } };
    }
    return { error: { code: -32601, message: "Method not found" } };
  };
  await initialize(client, 2, CAPS);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await waitFor(() => server.sockets.size >= 1, 5000, "resident socket");
  const before = client.messages.length;
  const promptPromise = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] }, { timeoutMs: 15000 });
  await waitFor(() => threadId && finished, 5000, "generation start");
  assert.equal(server.questionSockets.size >= 1, true);
  server.showQuestion({
    requestId: "q-1",
    source: "claude",
    threadId,
    questions: [{ header: "Pick", question: "Which?", multiSelect: false, allowCustomAnswer: true, options: [{ label: "A" }, { label: "B" }] }],
  });
  await waitFor(() => responses.length === 1, 5000, "question response");
  assert.deepEqual(responses[0].response, { action: "accept", answers: [{ selected: ["A"] }] });
  assert.equal(elicitationRequests.length, 1);
  assert.equal(elicitationRequests[0].mode, "form");
  assert.equal(elicitationRequests[0]._meta.lody.elicitation.questions[0].header, "Pick");
  finished();
  const result = await promptPromise;
  assert.equal(result.stopReason, "end_turn");

  await waitFor(() => updatesSince(client, before, session.sessionId).some((update) => update.sessionUpdate === "tool_call_update" && update._meta && update._meta.lody && update._meta.lody.activity && update._meta.lody.activity.kind === "context_compaction"), 5000, "compaction completion");
  const updates = updatesSince(client, before, session.sessionId);
  const compactionCall = updates.find((update) => update.sessionUpdate === "tool_call" && update.name === "context_compaction");
  assert.ok(compactionCall);
  assert.equal(compactionCall._meta.lody.activity.kind, "context_compaction");
  const compactionDone = updates.find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === compactionCall.toolCallId);
  assert.equal(compactionDone.status, "completed");
  assert.equal(compactionDone._meta.lody.activity.usedTokensBefore, 900);
  const taskCall = updates.find((update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call-1");
  assert.deepEqual(taskCall._meta.lody.task, { version: 1, taskId: "task-main", kind: "subagent", status: "completed", description: "Main sub", summary: "ok" });
  const notifications = notificationsSince(client, before, session.sessionId).filter((msg) => msg.method === "_lody/subagents/event");
  assert.ok(notifications.some((msg) => msg.params.type === "snapshot" && msg.params.snapshot.state === "running"));
  assert.ok(notifications.some((msg) => msg.params.type === "progress" && msg.params.progress.lastToolName === "Read"));
  assert.ok(notifications.some((msg) => msg.params.type === "snapshot" && msg.params.snapshot.state === "completed"));
  for (const msg of notifications) {
    assert.equal(msg.params.runId, "ws-task");
    assert.equal(msg.params.sessionId, session.sessionId);
  }
  const activity = notificationsSince(client, before, session.sessionId).filter((msg) => msg.method === "_lody/session/activity_update");
  assert.ok(activity.length >= 1);
  for (const msg of activity) {
    assert.equal(msg.params.version, 1);
    assert.equal(["idle", "running", "requires_action"].includes(msg.params.state), true);
  }
  assert.equal(client.invalidLines.length, 0);
  await client.request("session/close", { sessionId: session.sessionId });
});

test("parity: thread creation carries sessionConfig thinking effort and omits it for non-reasoning models", async (t) => {
  const work = await makeWorkDir(t, "int-reason-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  server.onGenerate = (frame, conn) => simpleTurn(server, conn, frame);
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2, CAPS);
  const creates = () => server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads");

  const seeded = await client.request("session/new", {
    cwd,
    mcpServers: [],
    _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { thinking: "high" } } } },
  });
  const seededEffort = seeded.configOptions.find((option) => option.id === "reasoning_effort");
  assert.equal(seededEffort.currentValue, "high");
  await client.request("session/prompt", { sessionId: seeded.sessionId, prompt: [{ type: "text", text: "seed high" }] }, { timeoutMs: 10000 });
  assert.equal(creates().length, 1);
  assert.equal(creates()[0].body.model, "prov-1:model-a");
  assert.equal(creates()[0].body.reasoningEffort, "high");
  assert.equal(server.threads[0].reasoningEffort, "high");
  const generate = server.frames.filter((frame) => frame.type === "generate_response").pop();
  assert.equal(generate.data.reasoningEffort, seededEffort.currentValue);
  await client.request("session/close", { sessionId: seeded.sessionId });

  const plain = await client.request("session/new", {
    cwd,
    mcpServers: [],
    _meta: { lody: { sessionConfig: { version: 1, modelId: "prov-1:model-b" } } },
  });
  assert.equal(plain.configOptions.find((option) => option.id === "reasoning_effort"), undefined);
  await client.request("session/prompt", { sessionId: plain.sessionId, prompt: [{ type: "text", text: "seed plain" }] }, { timeoutMs: 10000 });
  assert.equal(creates().length, 2);
  assert.equal(creates()[1].body.model, "prov-1:model-b");
  assert.equal("reasoningEffort" in creates()[1].body, false);
  assert.equal(server.threads[1].reasoningEffort, null);
  const plainGenerate = server.frames.filter((frame) => frame.type === "generate_response").pop();
  assert.equal("reasoningEffort" in plainGenerate.data, false);
  assert.equal(client.invalidLines.length, 0);
  await client.request("session/close", { sessionId: plain.sessionId });
});

test("parity: compaction finishing after turn end completes on the resident socket", async (t) => {
  const work = await makeWorkDir(t, "int-compact-late-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let threadId = null;
  server.onGenerate = (frame, conn) => {
    threadId = frame.data.threadId;
    const mid = threadId + "--late";
    conn.send(threadGenerating(threadId, true));
    server.broadcast({ type: "context_compaction_started", data: { threadId, messageCount: 5 } });
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", text: "ok" }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2, CAPS);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await waitFor(() => server.sockets.size >= 1, 5000, "resident socket");
  const before = client.messages.length;
  const result = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "compact" }] }, { timeoutMs: 10000 });
  assert.equal(result.stopReason, "end_turn");
  const compactionCall = await waitFor(
    () => updatesSince(client, before, session.sessionId).find((update) => update.sessionUpdate === "tool_call" && update.name === "context_compaction"),
    5000,
    "compaction start"
  );
  assert.ok(compactionCall);
  server.broadcast({ type: "context_compacted", data: { threadId, originalTokens: 1200, compactedTokens: 400, compactedMessageCount: 5, success: true } });
  const done = await waitFor(
    () => updatesSince(client, before, session.sessionId).find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === compactionCall.toolCallId),
    4000,
    "late compaction completion"
  );
  assert.equal(done.status, "completed");
  assert.equal(done._meta.lody.activity.usedTokensBefore, 1200);
  assert.equal(done._meta.lody.activity.usedTokensAfter, 400);
  assert.equal(updatesSince(client, before, session.sessionId).some((update) => update.sessionUpdate === "tool_call_update" && update.status === "failed"), false);
  assert.equal(client.invalidLines.length, 0);
  await client.request("session/close", { sessionId: session.sessionId });
});

test("parity: session/cancel settles an open compaction with a terminal failure", async (t) => {
  const work = await makeWorkDir(t, "int-compact-cancel-");
  const stateDir = path.join(work, "state");
  const cwd = path.join(work, "cwd");
  await fs.mkdir(cwd);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let threadId = null;
  server.onGenerate = (frame, conn) => {
    threadId = frame.data.threadId;
    const mid = threadId + "--cancel";
    conn.send(threadGenerating(threadId, true));
    server.broadcast({ type: "context_compaction_started", data: { threadId, messageCount: 4 } });
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", text: "ok" }] })));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  const client = spawnAlmaAcp({ cwd, env: isolatedEnv(work), args: ["--port", String(server.port), "--state-dir", stateDir] });
  t.after(() => client.dispose());
  await initialize(client, 2, CAPS);
  const session = await client.request("session/new", { cwd, mcpServers: [] });
  await waitFor(() => server.sockets.size >= 1, 5000, "resident socket");
  const before = client.messages.length;
  const result = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "compact" }] }, { timeoutMs: 10000 });
  assert.equal(result.stopReason, "end_turn");
  const compactionCall = await waitFor(
    () => updatesSince(client, before, session.sessionId).find((update) => update.sessionUpdate === "tool_call" && update.name === "context_compaction"),
    5000,
    "compaction start"
  );
  assert.ok(compactionCall);
  client.notify("session/cancel", { sessionId: session.sessionId });
  const done = await waitFor(
    () => updatesSince(client, before, session.sessionId).find((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === compactionCall.toolCallId),
    4000,
    "compaction cancel settlement"
  );
  assert.equal(done.status, "failed");
  assert.equal(done._meta.lody.activity.failureReason, "compaction cancelled");
  assert.equal(updatesSince(client, before, session.sessionId).some((update) => update.sessionUpdate === "tool_call_update" && update.toolCallId === compactionCall.toolCallId && update.status === "in_progress"), false);
  assert.equal(client.invalidLines.length, 0);
  await client.request("session/close", { sessionId: session.sessionId });
});
