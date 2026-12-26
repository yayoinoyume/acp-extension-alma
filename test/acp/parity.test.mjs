import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnBackendAdapter, initialize, promptText, updatesSince, agentTextFrom, repoRoot } from "./fixtures/client.mjs";
import { createUpdateFilter, readClientCapabilities } from "../../src/acp/updates.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "acp-parity-"));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function readRecord(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function lodyCaps(options = {}) {
  const caps = {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
    plan: {},
    session: { configOptions: { boolean: {} } },
    elicitation: { form: {} },
    _meta: {
      lody: {
        elicitation: { version: 1, answerNotes: true },
        subagentEvents: { version: 1 },
        promptSuggestions: { version: 1 },
      },
    },
  };
  if (options.noElicitation) delete caps.elicitation;
  return caps;
}

async function init(client, caps, protocolVersion = 1) {
  return await client.request("initialize", {
    protocolVersion,
    clientCapabilities: caps,
    clientInfo: { name: "lody", title: "Lody", version: "1" },
  });
}

test("standard delete, status, options and set_model forward to the backend and validate params", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    assert.deepEqual(await client.request("session/status", { sessionId: session.sessionId }), { status: "open" });
    await assert.rejects(
      () => client.request("session/status", { sessionId: "missing-status" }),
      (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-status"
    );
    await assert.rejects(() => client.request("session/status", {}), (err) => err.rpcError && err.rpcError.code === -32602);

    const options = await client.request("session/options", { cwd: repoRoot });
    assert.equal(options.configOptions[0].id, "model");
    assert.equal(options.configOptions[0].currentValue, "model-1");
    const noCwd = await client.request("session/options", {});
    assert.equal(noCwd.configOptions[0].id, "model");
    await assert.rejects(() => client.request("session/options", { cwd: "relative/path" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(
      () => client.request("session/options", { cwd: repoRoot, additionalDirectories: ["/extra"] }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    await assert.rejects(
      () => client.request("session/options", { sessionId: "missing-options" }),
      (err) => err.rpcError && err.rpcError.code === -32002
    );

    assert.deepEqual(await client.request("session/set_model", { sessionId: session.sessionId, modelId: "model-2" }), {});
    assert.ok(readRecord(recordFile).some((event) => event.event === "setConfigOption" && event.sessionId === session.sessionId && event.configId === "model" && event.value === "model-2"));
    await assert.rejects(() => client.request("session/set_model", { sessionId: session.sessionId, modelId: "" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(
      () => client.request("session/set_model", { sessionId: "missing-model", modelId: "model-2" }),
      (err) => err.rpcError && err.rpcError.code === -32002
    );

    assert.deepEqual(await client.request("session/delete", { sessionId: session.sessionId }), {});
    assert.ok(readRecord(recordFile).some((event) => event.event === "deleteSession" && event.sessionId === session.sessionId));
    await assert.rejects(
      () => client.request("session/delete", { sessionId: session.sessionId }),
      (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === session.sessionId
    );
    await assert.rejects(() => client.request("session/delete", {}), (err) => err.rpcError && err.rpcError.code === -32602);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("goal, steering, subagents and history requests map to the backend with errors and notifications", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });

    const setGoal = await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "set", objective: "Do it" });
    assert.deepEqual(setGoal, { goal: { objective: "Do it", status: "active", iterations: 1 } });
    const paused = await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "pause" });
    assert.equal(paused.goal.status, "paused");
    assert.deepEqual(await client.request("_lody/session/goal", { sessionId: session.sessionId, action: "clear" }), { goal: null });
    await assert.rejects(() => client.request("_lody/session/goal", { sessionId: session.sessionId, action: "set" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("_lody/session/goal", { sessionId: session.sessionId, action: "bogus" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(
      () => client.request("_lody/session/goal", { sessionId: "missing-goal", action: "clear" }),
      (err) => err.rpcError && err.rpcError.code === -32002
    );

    const beforePromptMeta = client.messages.length;
    const promptGoal = await client.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "/goal fallback" }],
      _meta: { lody: { goalControl: { version: 1, action: "set", objective: "Prompt goal" } } },
    });
    assert.deepEqual(promptGoal, { stopReason: "end_turn" });
    assert.ok(readRecord(recordFile).some((event) => event.event === "goalControlSession" && event.action === "set" && event.objective === "Prompt goal"));
    assert.ok(readRecord(recordFile).some((event) => event.event === "adoptGoalTurn" && event.sessionId === session.sessionId));
    const goalChunk = client.messages
      .slice(beforePromptMeta)
      .find((msg) => msg.method === "session/update" && msg.params && msg.params.update && msg.params.update.sessionUpdate === "agent_message_chunk");
    assert.equal(goalChunk.params.update.content.text, "goal turn adopted");
    await assert.rejects(
      () => client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "x" }], _meta: { lody: { goalControl: { version: 2, action: "clear" } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    await assert.rejects(
      () => client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "x" }], _meta: { lody: { goalControl: { version: 1, action: "set" } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );

    const steer = await client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "steer-1", prompt: [{ type: "text", text: "hello" }, { type: "text", text: "world" }] }, { id: 501 });
    assert.deepEqual(steer, { outcome: "injected" });
    const steerApplied = await client.waitFor((msg) => msg.method === "_lody/session/steer_applied" && msg.params && msg.params.steerId === "steer-1");
    assert.deepEqual(steerApplied.params, { sessionId: session.sessionId, steerId: "steer-1" });
    const steerResponseIndex = client.messages.findIndex((msg) => msg.id === 501 && !msg.method);
    const steerAppliedIndex = client.messages.findIndex((msg) => msg.method === "_lody/session/steer_applied" && msg.params && msg.params.steerId === "steer-1");
    assert.ok(steerResponseIndex >= 0 && steerAppliedIndex > steerResponseIndex);
    assert.ok(readRecord(recordFile).some((event) => event.event === "steer" && event.text === "hello\nworld"));

    const steerFailed = await client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "steer-fail", prompt: [{ type: "text", text: "FAIL" }] });
    assert.deepEqual(steerFailed, { outcome: "failed" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.messages.some((msg) => msg.method === "_lody/session/steer_applied" && msg.params && msg.params.steerId === "steer-fail"), false);
    await assert.rejects(() => client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "x", prompt: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "x", prompt: [{ type: "text", text: "   " }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("_lody/session/steer", { sessionId: session.sessionId, steerId: "", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32602);

    const listed = await client.request("_lody/subagents/list", { sessionId: session.sessionId });
    assert.equal(listed.tasks.length, 2);
    const active = await client.request("_lody/subagents/list", { sessionId: session.sessionId, activeOnly: true });
    assert.deepEqual(active.tasks.map((task) => task.taskId), ["task-run"]);
    assert.equal(active.tasks[0].endedAtEpochSeconds, null);
    await assert.rejects(() => client.request("_lody/subagents/list", { sessionId: session.sessionId, activeOnly: "yes" }), (err) => err.rpcError && err.rpcError.code === -32602);
    assert.deepEqual(await client.request("_lody/subagents/cancel", { sessionId: session.sessionId, taskId: "task-run", reason: "stop" }), {});
    assert.deepEqual(await client.request("_lody/subagents/output", { sessionId: session.sessionId, taskId: "task-run" }), { output: "output for task-run" });
    assert.deepEqual(await client.request("_lody/subagents/output", { sessionId: session.sessionId, taskId: "task-run", tail: 4 }), { output: "-run" });
    await assert.rejects(() => client.request("_lody/subagents/output", { sessionId: session.sessionId, taskId: "task-run", tail: 0 }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(
      () => client.request("_lody/subagents/list", { sessionId: "missing-subagents" }),
      (err) => err.rpcError && err.rpcError.code === -32002
    );

    const beforeHistory = client.messages.length;
    assert.deepEqual(await client.request("_lody/session/history/read", { sessionId: "history-session" }), {});
    const historyUpdates = updatesSince(client, beforeHistory, "history-session");
    assert.deepEqual(historyUpdates.map((update) => update.sessionUpdate), ["user_message_chunk", "agent_message_chunk"]);
    assert.equal(agentTextFrom(historyUpdates).includes("history agent history-session"), true);
    await assert.rejects(
      () => client.request("_lody/session/history/read", { sessionId: "missing-history" }),
      (err) => err.rpcError && err.rpcError.code === -32002
    );
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("worktreeProject is validated on session setup without changing cwd", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const ok = await client.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { worktreeProject: { version: 1, originProjectPath: repoRoot } } },
    });
    assert.equal(typeof ok.sessionId, "string");
    const opened = readRecord(recordFile).find((event) => event.event === "openSession");
    assert.equal(opened.cwd, repoRoot);
    assert.equal("worktreeProject" in opened, false);
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { worktreeProject: { version: 2, originProjectPath: repoRoot } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { worktreeProject: { version: 1, originProjectPath: "relative" } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    await assert.rejects(
      () => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { worktreeProject: { version: 1, originProjectPath: path.join(dir, "missing-dir") } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    const loaded = await client.request("session/load", {
      sessionId: "load-wt",
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { worktreeProject: { version: 1, originProjectPath: repoRoot } } },
    });
    assert.equal(typeof loaded, "object");
    await assert.rejects(
      () => client.request("session/load", { sessionId: "load-wt-bad", cwd: repoRoot, mcpServers: [], _meta: { lody: { worktreeProject: { version: 1, originProjectPath: "/no/such/project" } } } }),
      (err) => err.rpcError && err.rpcError.code === -32602
    );
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("update filter preserves only valid Lody task, activity and goal metadata", () => {
  const filter = createUpdateFilter({ clientCapabilities: readClientCapabilities(undefined) });
  const toolCall = filter({
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    title: "Task",
    status: "in_progress",
    _meta: {
      lody: {
        task: {
          version: 1,
          taskId: "task-1",
          kind: "subagent",
          status: "in_progress",
          description: "sub",
          startedAtEpochSeconds: 100,
          evil: "drop",
        },
        activity: { version: 1, kind: "context_compaction", automatic: true, usedTokensBefore: 10, usedTokensAfter: 5, durationMs: 3 },
        toolName: "Task",
        extra: "drop",
      },
    },
  });
  assert.deepEqual(toolCall._meta, {
    lody: {
      task: { version: 1, taskId: "task-1", kind: "subagent", status: "in_progress", description: "sub", startedAtEpochSeconds: 100 },
      activity: { version: 1, kind: "context_compaction", automatic: true, usedTokensBefore: 10, usedTokensAfter: 5, durationMs: 3 },
      toolName: "Task",
    },
  });
  const badTool = filter({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-1",
    _meta: { lody: { task: { version: 1, taskId: "x", kind: "nope", status: "completed" }, activity: { version: 1, kind: "nope" } } },
  });
  assert.equal("_meta" in badTool, false);

  const info = filter({
    sessionUpdate: "session_info_update",
    _meta: {
      lody: {
        titleSource: "generated",
        goal: { objective: "Ship", status: "active", iterations: 2, lastReason: null, createdAtEpochSeconds: 10, updatedAtEpochSeconds: 20, tokensUsed: 30 },
        extra: "drop",
      },
    },
  });
  assert.deepEqual(info._meta, {
    lody: {
      titleSource: "generated",
      goal: { objective: "Ship", status: "active", iterations: 2, lastReason: null, createdAtEpochSeconds: 10, updatedAtEpochSeconds: 20, tokensUsed: 30 },
    },
  });
  const cleared = filter({ sessionUpdate: "session_info_update", _meta: { lody: { goal: null } } });
  assert.deepEqual(cleared._meta, { lody: { goal: null } });
  const invalid = filter({ sessionUpdate: "session_info_update", _meta: { lody: { goal: { objective: 5, status: "active" } } } });
  assert.equal("_meta" in invalid, false);
  const turnChunk = filter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" }, _meta: { lody: { turnId: "t-1" } } });
  assert.deepEqual(turnChunk._meta, { lody: { turnId: "t-1" } });
});
