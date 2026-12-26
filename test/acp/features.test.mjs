import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  spawnBackendAdapter,
  attachAutoAllow,
  makeStdioServer,
  promptText,
  updatesSince,
  agentTextFrom,
  toolResult,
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
  const dir = fs.mkdtempSync(path.join(base, "acp-feat-"));
  ownedTempDirs.add(dir);
  return dir;
}

function cleanupTempDir(dir) {
  if (!ownedTempDirs.has(dir)) throw new Error("temp directory is not owned: " + dir);
  for (const entry of fs.readdirSync(dir)) {
    try {
      fs.unlinkSync(path.join(dir, entry));
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }
  fs.rmdirSync(dir);
  ownedTempDirs.delete(dir);
  if (createdWorkBase && ownedTempDirs.size === 0) {
    try {
      fs.rmdirSync(path.join(repoRoot, ".work"));
    } catch {}
    createdWorkBase = false;
  }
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

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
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
      const value = Number(fs.readFileSync(file, "utf8").trim());
      return Number.isInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }, timeoutMs, "pid file");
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

function lodyCaps(options = {}) {
  const session = { configOptions: { boolean: {} } };
  if (options.notices) session.notices = {};
  if (options.compaction) session.compaction = {};
  const caps = {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
    plan: {},
    auth: { terminal: true },
    session,
    elicitation: { form: {} },
    _meta: {
      lody: {
        elicitation: { version: 1, answerNotes: true },
        subagentEvents: { version: 1 },
        promptSuggestions: { version: 1 },
      },
    },
  };
  if (options.subagents) caps.subagents = {};
  return caps;
}

const minimalCaps = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };

async function init(client, caps, protocolVersion = 1) {
  return await client.request("initialize", {
    protocolVersion,
    clientCapabilities: caps,
    clientInfo: { name: "lody", title: "Lody", version: "1" },
  });
}

function promptBlocks(client, sessionId, blocks, timeoutMs = 10000) {
  return client.request("session/prompt", { sessionId, prompt: blocks }, { timeoutMs });
}

test("v2 probe negotiates v1 with intersected capabilities and no session side effects", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const first = await init(client, lodyCaps(), 2);
    assert.equal(first.protocolVersion, 1);
    assert.equal(first.agentInfo.name, "alma-acp");
    assert.deepEqual(first.authMethods, []);
    assert.deepEqual(first.agentCapabilities, {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { close: {}, list: {}, resume: {}, fork: {}, archive: {}, title: {}, delete: {}, status: {}, options: {} },
      _meta: {
        lody: {
          promptSuggestions: { version: 1 },
          subagentEvents: { version: 1 },
          usage: { version: 1 },
          sessionTitle: { version: 1 },
          forkAtTurn: { version: 1 },
          sessionActivity: { version: 1 },
          sessionArchive: { version: 1, mode: "native" },
          rateLimits: { version: 1 },
          goal: { version: 1, actions: ["set", "pause", "resume", "clear"] },
          steering: { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" },
          tasks: { version: 1, background: true },
          subagents: { version: 1, lifecycle: true, list: true, cancel: true, output: true },
          compaction: { version: 1 },
          sessionHistory: { version: 1 },
          worktreeProject: { version: 1 },
        },
      },
    });
    const second = await init(client, lodyCaps(), 1);
    assert.deepEqual(second.agentCapabilities, first.agentCapabilities);
    assert.deepEqual(readRecord(recordFile), []);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("capability degradation keeps unadvertised methods and blocks closed", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "minimal", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const result = await init(client, minimalCaps, 1);
    assert.deepEqual(result.agentCapabilities, {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { close: {} },
    });
    assert.equal("_meta" in result.agentCapabilities, false);
    for (const method of [
      "session/load",
      "session/resume",
      "session/fork",
      "session/list",
      "session/set_title",
      "session/archive",
      "session/unarchive",
      "_lody/session/archive",
      "_lody/session/unarchive",
      "session/options",
      "session/delete",
      "session/status",
      "_lody/session/goal",
      "_lody/session/steer",
      "_lody/session/history/read",
      "_lody/subagents/list",
      "_lody/subagents/cancel",
      "_lody/subagents/output",
      "unknown/method",
    ]) {
      await assert.rejects(
        () => client.request(method, { sessionId: "x", cwd: repoRoot, mcpServers: [] }),
        (err) => err.rpcError && err.rpcError.code === -32601,
        method
      );
    }
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], additionalDirectories: ["/x"] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], systemPrompt: { mode: "append", content: [{ type: "text", text: "x" }] } }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], configOptions: [{ configId: "model", value: "m" }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    assert.equal(typeof session.sessionId, "string");
    assert.equal("configOptions" in session, false);
    await assert.rejects(() => promptBlocks(client, session.sessionId, [{ type: "image", data: "AA==", mimeType: "image/png" }]), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => promptBlocks(client, session.sessionId, [{ type: "resource", resource: { uri: "file:///x.txt", text: "x" } }]), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: "m" }), (err) => err.rpcError && err.rpcError.code === -32601);
    const before = client.messages.length;
    const reply = await promptText(client, session.sessionId, "hello");
    assert.equal(reply.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, before, session.sessionId)), /FAKE\[.*\]: hello/);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("Lody startup config seeds model and reasoning effort and switching returns the full latest options", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const first = await client.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, modelId: "model-2", configOptionValues: { reasoning_effort: "high", fast_mode: true, unknown: "x" } } } },
    });
    const byId = Object.fromEntries(first.configOptions.map((option) => [option.id, option]));
    assert.equal(byId.model.currentValue, "model-2");
    assert.equal(byId.reasoning_effort.currentValue, "high");
    assert.equal(byId.fast_mode.type, "boolean");
    assert.equal(byId.fast_mode.currentValue, false);
    assert.deepEqual(byId.reasoning_effort.options, [{ value: "high", name: "High" }]);
    const opened = readRecord(recordFile).find((event) => event.event === "openSession");
    assert.equal(opened.action, "new");
    assert.deepEqual(opened.keys, ["action", "cwd", "initialConfig", "sessionId", "signal"]);
    assert.deepEqual(opened.initialConfig, { model: "model-2", reasoning_effort: "high" });

    await client.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { thinking: "low" } } } },
    });
    const thinkingOpened = readRecord(recordFile).filter((event) => event.event === "openSession").pop();
    assert.deepEqual(thinkingOpened.initialConfig, { thinking: "low" });

    const second = await client.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { model: "model-1", reasoning_effort: "low" } } } },
    });
    const byId2 = Object.fromEntries(second.configOptions.map((option) => [option.id, option]));
    assert.equal(byId2.model.currentValue, "model-1");
    assert.equal(byId2.reasoning_effort.currentValue, "low");
    assert.equal(byId2.reasoning_effort.options.length, 3);

    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { sessionConfig: { version: 2 } } } }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { sessionConfig: { version: 1, modelId: 7 } } } }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], _meta: { lody: { sessionConfig: { version: 1, configOptionValues: "bad" } } } }), (err) => err.rpcError && err.rpcError.code === -32602);

    const switched = await client.request("session/set_config_option", { sessionId: first.sessionId, configId: "reasoning_effort", value: "high" });
    assert.deepEqual(switched.configOptions.map((option) => option.id), ["model", "reasoning_effort", "fast_mode"]);
    assert.equal(switched.configOptions.find((option) => option.id === "reasoning_effort").currentValue, "high");

    const back = await client.request("session/set_config_option", { sessionId: first.sessionId, configId: "model", value: "model-1" });
    const backById = Object.fromEntries(back.configOptions.map((option) => [option.id, option]));
    assert.equal(backById.model.currentValue, "model-1");
    assert.deepEqual(backById.reasoning_effort.options.map((option) => option.value), ["low", "medium", "high"]);

    const again = await client.request("session/set_config_option", { sessionId: first.sessionId, configId: "model", value: "model-2" });
    const againById = Object.fromEntries(again.configOptions.map((option) => [option.id, option]));
    assert.equal(againById.reasoning_effort.currentValue, "high");
    assert.deepEqual(againById.reasoning_effort.options, [{ value: "high", name: "High" }]);

    const fast = await client.request("session/set_config_option", { sessionId: first.sessionId, configId: "fast_mode", type: "boolean", value: true });
    assert.equal(fast.configOptions.find((option) => option.id === "fast_mode").currentValue, true);

    await assert.rejects(() => client.request("session/set_config_option", { sessionId: first.sessionId, configId: "nope", value: "x" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: first.sessionId, configId: "broken_result", value: "x" }), (err) => err.rpcError && err.rpcError.code === -32603);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: first.sessionId, configId: "model", value: "model-9" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: first.sessionId, configId: "fast_mode", value: true }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: first.sessionId, configId: "model", type: "boolean", value: "model-1" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: "missing-session", configId: "model", value: "model-1" }), (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-session");
    assert.ok(readRecord(recordFile).some((event) => event.event === "setConfigOption" && event.configId === "reasoning_effort" && event.value === "high"));
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("boolean config options are only exposed and accepted when the client advertises support", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const caps = lodyCaps();
    caps.session = {};
    await init(client, caps, 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    assert.deepEqual(session.configOptions.map((option) => option.id), ["model", "reasoning_effort"]);
    await assert.rejects(() => client.request("session/set_config_option", { sessionId: session.sessionId, configId: "fast_mode", type: "boolean", value: true }), (err) => err.rpcError && err.rpcError.code === -32602);
    const updated = await client.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: "model-2" });
    assert.deepEqual(updated.configOptions.map((option) => option.id), ["model", "reasoning_effort"]);
    const before = client.messages.length;
    const reply = await promptText(client, session.sessionId, "UPDATES");
    assert.equal(reply.stopReason, "end_turn");
    const configUpdate = updatesSince(client, before, session.sessionId).find((update) => update.sessionUpdate === "config_option_update");
    assert.ok(configUpdate);
    assert.deepEqual(configUpdate.configOptions.map((option) => option.id), ["model", "reasoning_effort"]);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("set_title stores normalized titles and rejects empty or unknown sessions", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const result = await client.request("session/set_title", { sessionId: session.sessionId, title: "  My   Title  " });
    assert.deepEqual(result, { title: "My Title" });
    assert.ok(readRecord(recordFile).some((event) => event.event === "setTitle" && event.sessionId === session.sessionId && event.title === "  My   Title  "));
    await assert.rejects(() => client.request("session/set_title", { sessionId: session.sessionId, title: "   " }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_title", { sessionId: session.sessionId, title: null }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_title", { sessionId: session.sessionId }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/set_title", { sessionId: "missing-title", title: "x" }), (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-title");
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("load replays ordered updates before responding while resume never replays", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps({ notices: true, compaction: true, subagents: true }), 1);
    const beforeLoad = client.messages.length;
    const loadId = client.nextId;
    const loaded = await client.request("session/load", { sessionId: "load-1", cwd: repoRoot, mcpServers: [] });
    assert.deepEqual(loaded.configOptions.map((option) => option.id), ["model", "reasoning_effort", "fast_mode"]);
    const loadResponseIndex = client.messages.findIndex((msg) => msg.id === loadId && !msg.method);
    const replay = client.messages
      .slice(beforeLoad, loadResponseIndex)
      .filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-1")
      .map((msg) => msg.params.update);
    assert.deepEqual(replay.map((update) => update.sessionUpdate), [
      "user_message_chunk",
      "user_message_chunk",
      "agent_message_chunk",
      "plan",
      "usage_update",
      "session_info_update",
      "plan_update",
    ]);
    assert.equal(replay.some((update) => update.sessionUpdate === "notice"), false);
    assert.equal(replay[0].content.text, "replayed user");
    assert.equal(replay[1].content.text, "/tool fixture-A/side_effect {}");
    assert.equal(replay[2].content.text, "replayed agent");
    assert.equal(replay[5].title, "Loaded title");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-1" && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const responseIndex = loadResponseIndex;
    const planUpdateIndex = client.messages.findIndex((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-1" && msg.params.update && msg.params.update.sessionUpdate === "plan_update");
    assert.ok(responseIndex > planUpdateIndex);
    assert.equal(client.messages.some((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-1" && msg.params.update && msg.params.update.sessionUpdate === "notice"), false);
    assert.equal(client.messages.some((msg) => msg.method === "_lody/session/usage_update"), false);
    assert.equal(client.serverRequests.filter((msg) => msg.method === "session/request_permission").length, 0);
    const commandsIndex = client.messages.findIndex((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-1" && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    assert.ok(commandsIndex > responseIndex);
    const afterLoad = await promptText(client, "load-1", "after-load");
    assert.equal(afterLoad.stopReason, "end_turn");
    await assert.rejects(() => client.request("session/load", { sessionId: "load-1", cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32600);

    const resumeId = client.nextId;
    const resumed = await client.request("session/resume", { sessionId: "resume-1", cwd: repoRoot, mcpServers: [] });
    assert.ok(Array.isArray(resumed.configOptions));
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "resume-1" && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const resumeResponseIndex = client.messages.findIndex((msg) => msg.id === resumeId && !msg.method);
    const resumeUpdates = client.messages.filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "resume-1");
    assert.deepEqual(resumeUpdates.map((msg) => msg.params.update.sessionUpdate), ["available_commands_update"]);
    assert.ok(client.messages.indexOf(resumeUpdates[0]) > resumeResponseIndex);
    const resumeRecord = readRecord(recordFile).filter((event) => event.event === "openSession" && event.sessionId === "resume-1");
    assert.equal(resumeRecord.length, 1);
    assert.equal(resumeRecord[0].action, "resume");
    assert.deepEqual(resumeRecord[0].keys, ["action", "cwd", "sessionId", "signal"]);
    const afterResume = await promptText(client, "resume-1", "after-resume");
    assert.equal(afterResume.stopReason, "end_turn");

    await assert.rejects(() => client.request("session/load", { sessionId: "missing-load", cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-load");
    await assert.rejects(() => client.request("session/load", { sessionId: "load-2", cwd: repoRoot }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/load", { sessionId: "load-2", cwd: "relative", mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/resume", { sessionId: "resume-2", mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("load replay respects client capability gating", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await init(client, minimalCaps, 1);
    const before = client.messages.length;
    const loadId = client.nextId;
    await client.request("session/load", { sessionId: "load-min", cwd: repoRoot, mcpServers: [] });
    const responseIndex = client.messages.findIndex((msg) => msg.id === loadId && !msg.method);
    const replay = client.messages
      .slice(before, responseIndex)
      .filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "load-min")
      .map((msg) => msg.params.update);
    assert.deepEqual(replay.map((update) => update.sessionUpdate), [
      "user_message_chunk",
      "user_message_chunk",
      "agent_message_chunk",
      "plan",
      "usage_update",
      "session_info_update",
    ]);
  } finally {
    await client.dispose();
  }
});

test("list paginates sessions, filters by cwd, rejects bad cursors and sanitizes entries", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, minimalCaps, 1);
    const page1 = await client.request("session/list", {});
    assert.deepEqual(page1.sessions.map((session) => session.sessionId), ["sess-1", "sess-2"]);
    assert.equal(page1.nextCursor, "cursor-2");
    for (const item of page1.sessions) {
      assert.deepEqual(Object.keys(item).sort().filter((key) => key !== "title" && key !== "updatedAt"), ["cwd", "sessionId"]);
      assert.equal("evil" in item, false);
      assert.equal("_meta" in item, false);
    }
    const page2 = await client.request("session/list", { cursor: page1.nextCursor });
    assert.deepEqual(page2.sessions.map((session) => session.sessionId), ["sess-3", "sess-4"]);
    assert.equal(page2.nextCursor, "cursor-4");
    const page3 = await client.request("session/list", { cursor: page2.nextCursor });
    assert.deepEqual(page3.sessions.map((session) => session.sessionId), ["sess-5"]);
    assert.equal("nextCursor" in page3, false);
    const alpha = await client.request("session/list", { cwd: "/work/alpha" });
    assert.deepEqual(alpha.sessions.map((session) => session.sessionId), ["sess-1", "sess-2"]);
    const none = await client.request("session/list", { cwd: "/work/none" });
    assert.deepEqual(none.sessions, []);
    await assert.rejects(() => client.request("session/list", { cwd: "relative" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/list", { cursor: 123 }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/list", { cursor: "bad-cursor" }), (err) => err.rpcError && err.rpcError.code === -32602);
    const events = readRecord(recordFile);
    assert.equal(events.filter((event) => event.event === "openSession").length, 0);
    assert.ok(events.some((event) => event.event === "listSessions" && event.cwd === "/work/alpha" && event.cursor === null));
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("fork creates a new identifier without touching the source session", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const source = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const sourceBefore = client.messages.length;
    const sourcePrompt = await promptText(client, source.sessionId, "source-hello");
    assert.equal(sourcePrompt.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, sourceBefore, source.sessionId)), /source-hello/);

    const forked = await client.request("session/fork", {
      sessionId: source.sessionId,
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { forkAtTurn: { version: 1, turnId: "turn-7" }, sessionConfig: { version: 1, modelId: "model-2" } } },
    });
    assert.equal(typeof forked.sessionId, "string");
    assert.notEqual(forked.sessionId, source.sessionId);
    const forkedById = Object.fromEntries(forked.configOptions.map((option) => [option.id, option]));
    assert.equal(forkedById.model.currentValue, "model-2");
    const forkRecord = readRecord(recordFile).filter((event) => event.event === "openSession" && event.action === "fork");
    assert.equal(forkRecord.length, 1);
    assert.equal(forkRecord[0].sessionId, forked.sessionId);
    assert.equal(forkRecord[0].sourceSessionId, source.sessionId);
    assert.equal(forkRecord[0].turnId, "turn-7");
    assert.deepEqual(forkRecord[0].initialConfig, { model: "model-2" });
    assert.deepEqual(forkRecord[0].keys, ["action", "cwd", "initialConfig", "sessionId", "signal", "sourceSessionId", "turnId"]);

    const forkBefore = client.messages.length;
    const forkPrompt = await promptText(client, forked.sessionId, "fork-hello");
    assert.equal(forkPrompt.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, forkBefore, forked.sessionId)), /fork-hello/);
    const sourceAgain = await promptText(client, source.sessionId, "source-again");
    assert.equal(sourceAgain.stopReason, "end_turn");
    assert.deepEqual(await client.request("session/close", { sessionId: forked.sessionId }), {});
    const sourceAfterClose = await promptText(client, source.sessionId, "source-after-fork-close");
    assert.equal(sourceAfterClose.stopReason, "end_turn");
    await assert.rejects(() => promptText(client, forked.sessionId, "closed"), (err) => err.rpcError && err.rpcError.code === -32002);

    await assert.rejects(() => client.request("session/fork", { sessionId: "missing-src", cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-src");
    await assert.rejects(() => client.request("session/fork", { cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/fork", { sessionId: source.sessionId, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/fork", { sessionId: source.sessionId, cwd: repoRoot, mcpServers: [], _meta: { lody: { forkAtTurn: { version: 2 } } } }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/fork", { sessionId: source.sessionId, cwd: repoRoot, mcpServers: [], _meta: { lody: { forkAtTurn: { version: 1, turnId: 5 } } } }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("fork without the forkAtTurn capability ignores turn positioning", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "no-fork-turn", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const result = await init(client, lodyCaps(), 1);
    assert.deepEqual(result.agentCapabilities.sessionCapabilities.fork, {});
    assert.equal("forkAtTurn" in result.agentCapabilities._meta.lody, false);
    const forked = await client.request("session/fork", {
      sessionId: "fork-source",
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { forkAtTurn: { version: 1, turnId: "turn-9" } } },
    });
    assert.equal(typeof forked.sessionId, "string");
    const record = readRecord(recordFile).filter((event) => event.event === "openSession" && event.action === "fork");
    assert.equal(record.length, 1);
    assert.equal(record[0].turnId, null);
    assert.deepEqual(record[0].keys, ["action", "cwd", "sessionId", "signal", "sourceSessionId"]);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("rich prompt blocks follow capabilities and keep mixed content order without reading links", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const secretFile = path.join(dir, "secret.txt");
  fs.writeFileSync(secretFile, "SECRET_FILE_CONTENT_123");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    const imageData = Buffer.from("fake-image-bytes").toString("base64");
    const before = client.messages.length;
    const result = await promptBlocks(client, session.sessionId, [
      { type: "text", text: "ECHO" },
      { type: "resource_link", uri: pathToFileURL(secretFile).href, name: "secret.txt", mimeType: "text/plain", description: "desc", title: "Title", size: 24 },
      { type: "image", data: imageData, mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:///embedded.txt", mimeType: "text/plain", text: "embedded body" } },
      { type: "text", text: "FINAL-TEXT" },
    ]);
    assert.equal(result.stopReason, "end_turn");
    const payload = JSON.parse(agentTextFrom(updatesSince(client, before, session.sessionId)));
    assert.deepEqual(payload.blocks.map((block) => block.type), ["text", "resource_link", "image", "resource", "text"]);
    assert.equal(payload.blocks[1].name, "secret.txt");
    assert.equal(payload.blocks[1].title, "Title");
    assert.equal(payload.blocks[1].description, "desc");
    assert.equal(payload.blocks[1].size, 24);
    assert.equal(payload.blocks[2].data, imageData);
    assert.equal(payload.blocks[2].mimeType, "image/png");
    assert.equal(payload.blocks[3].resource.text, "embedded body");
    assert.deepEqual(payload.promptKeys, ["blocks", "onNotification", "onUpdate", "requestElicitation", "requestPermission", "signal", "text"]);
    const positions = ["ECHO", "[resource_link ", "[image ", "[resource ", "FINAL-TEXT"].map((token) => payload.text.indexOf(token));
    for (const position of positions) assert.ok(position >= 0);
    for (let i = 1; i < positions.length; i++) assert.ok(positions[i] > positions[i - 1]);
    assert.equal(payload.text.includes(imageData), false);
    assert.equal(payload.text.includes("embedded body"), false);
    assert.equal(payload.text.includes("SECRET_FILE_CONTENT_123"), false);
    const raw = client.rawLines.join("\n") + "\n" + client.stderr;
    assert.equal(raw.includes("SECRET_FILE_CONTENT_123"), false);

    const invalidCases = [
      [{ type: "text", text: 5 }],
      [{ type: "video", data: "AA==" }],
      [{ type: "image", data: "not base64!!", mimeType: "image/png" }],
      [{ type: "image", data: imageData, mimeType: "text/plain" }],
      [{ type: "image", data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64"), mimeType: "image/png" }],
      [{ type: "resource", resource: { uri: "file:///x.txt" } }],
      [{ type: "resource", resource: { uri: "file:///x.txt", text: "a", blob: "AA==" } }],
      [{ type: "resource", resource: { uri: "file:///x.txt", blob: "!!!" } }],
      [{ type: "resource", resource: { uri: "file:///x.txt", text: "a".repeat(1000001) } }],
      [{ type: "resource_link", uri: "file:///x", name: 5 }],
      [{ type: "resource_link", uri: "file:///x", name: "x", size: 1.5 }],
      [{ type: "text", text: "a".repeat(1000001) }],
      [],
      Array.from({ length: 257 }, () => ({ type: "text", text: "x" })),
    ];
    for (const blocks of invalidCases) {
      await assert.rejects(() => promptBlocks(client, session.sessionId, blocks), (err) => err.rpcError && err.rpcError.code === -32602);
    }

    const permissionBefore = client.serverRequests.filter((msg) => msg.method === "session/request_permission").length;
    const mixed = await promptBlocks(client, session.sessionId, [
      { type: "text", text: "/tool fixture-A/side_effect {}" },
      { type: "text", text: "extra" },
    ]);
    assert.equal(mixed.stopReason, "end_turn");
    const mixedImage = await promptBlocks(client, session.sessionId, [
      { type: "text", text: "/tool fixture-A/side_effect {}" },
      { type: "image", data: imageData, mimeType: "image/png" },
    ]);
    assert.equal(mixedImage.stopReason, "end_turn");
    const linkOnly = await promptBlocks(client, session.sessionId, [
      { type: "resource_link", uri: "file:///x", name: "/tool fixture-A/side_effect {}" },
    ]);
    assert.equal(linkOnly.stopReason, "end_turn");
    const reply = await promptText(client, session.sessionId, "REPLY_WITH_COMMAND");
    assert.equal(reply.stopReason, "end_turn");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(client.serverRequests.filter((msg) => msg.method === "session/request_permission").length, permissionBefore);
    assert.equal(updatesSince(client, before, session.sessionId).some((update) => update.sessionUpdate === "tool_call"), false);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("standard and Lody updates require capability agreement, valid shapes and session ownership", async () => {
  const clientA = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  const clientB = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  const clientC = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await init(clientA, lodyCaps(), 1);
    const sessionA = await clientA.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await clientA.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === sessionA.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const beforeA = clientA.messages.length;
    const resA = await promptText(clientA, sessionA.sessionId, "UPDATES");
    assert.equal(resA.stopReason, "end_turn");
    const updatesA = updatesSince(clientA, beforeA, sessionA.sessionId);
    assert.deepEqual(updatesA.map((update) => update.sessionUpdate), [
      "agent_thought_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "plan",
      "plan_update",
      "plan_removed",
      "available_commands_update",
      "current_mode_update",
      "config_option_update",
      "session_info_update",
      "usage_update",
    ]);
    const infoA = updatesA.find((update) => update.sessionUpdate === "session_info_update");
    assert.equal(infoA.title, "Updated title");
    assert.deepEqual(infoA._meta, { lody: { titleSource: "generated" } });
    const usageA = updatesA.find((update) => update.sessionUpdate === "usage_update");
    assert.equal(usageA.used, 10);
    assert.equal(usageA.size, 100);
    assert.deepEqual(usageA.cost, { amount: 0.01, currency: "USD" });
    assert.equal(updatesA.find((update) => update.sessionUpdate === "tool_call").name, "echo");
    assert.equal(updatesA.find((update) => update.sessionUpdate === "tool_call_update").name, "echo");
    const beforeNotifA = clientA.messages.length;
    const lodyA = await promptText(clientA, sessionA.sessionId, "LODY");
    assert.equal(lodyA.stopReason, "end_turn");
    const notifsA = clientA.messages.slice(beforeNotifA).filter((msg) => typeof msg.method === "string" && msg.method.startsWith("_lody/"));
    assert.deepEqual(notifsA.map((msg) => msg.method), [
      "_lody/session/prompt_suggestion",
      "_lody/subagents/event",
      "_lody/session/usage_update",
      "_lody/session/activity_update",
      "_lody/rate_limits/update",
    ]);
    for (const msg of notifsA) assert.equal(msg.params.sessionId, sessionA.sessionId);
    assert.equal(clientA.messages.some((msg) => msg.method === "_lody/unknown/thing"), false);
    assert.equal(clientA.messages.some((msg) => msg.method === "_lody/session/steer_applied"), false);
    assert.equal(clientA.invalidLines.length, 0);

    await init(clientB, lodyCaps({ notices: true, compaction: true, subagents: true }), 1);
    const sessionB = await clientB.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await clientB.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === sessionB.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const beforeB = clientB.messages.length;
    const resB = await promptText(clientB, sessionB.sessionId, "UPDATES");
    assert.equal(resB.stopReason, "end_turn");
    const updatesB = updatesSince(clientB, beforeB, sessionB.sessionId);
    assert.equal(updatesB.length, 18);
    assert.ok(updatesB.some((update) => update.sessionUpdate === "subagent_update" && update.sessionId === "child-1"));
    assert.ok(updatesB.some((update) => update.sessionUpdate === "notice" && update.title === "Notice"));
    assert.ok(updatesB.some((update) => update.sessionUpdate === "compaction_update" && update.compactionId === "c-1"));
    assert.ok(updatesB.some((update) => update.sessionUpdate === "session_message" && update.messageId === "m-1"));

    await init(clientC, minimalCaps, 1);
    const sessionC = await clientC.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await clientC.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === sessionC.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const beforeC = clientC.messages.length;
    const resC = await promptText(clientC, sessionC.sessionId, "UPDATES");
    assert.equal(resC.stopReason, "end_turn");
    const updatesC = updatesSince(clientC, beforeC, sessionC.sessionId);
    assert.deepEqual(updatesC.map((update) => update.sessionUpdate), [
      "agent_thought_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call_update",
      "plan",
      "available_commands_update",
      "current_mode_update",
      "config_option_update",
      "session_info_update",
      "usage_update",
    ]);
    const beforeNotifC = clientC.messages.length;
    const lodyC = await promptText(clientC, sessionC.sessionId, "LODY");
    assert.equal(lodyC.stopReason, "end_turn");
    const notifsC = clientC.messages.slice(beforeNotifC).filter((msg) => typeof msg.method === "string" && msg.method.startsWith("_lody/"));
    assert.deepEqual(notifsC.map((msg) => msg.method), [
      "_lody/session/usage_update",
      "_lody/session/activity_update",
      "_lody/rate_limits/update",
    ]);
    for (const msg of notifsC) assert.equal(msg.params.sessionId, sessionC.sessionId);
  } finally {
    await clientA.dispose();
    await clientB.dispose();
    await clientC.dispose();
  }
});

test("sessions isolate tools and Lody notifications and archive and close stay per session", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  let pidA = null;
  let pidB = null;
  try {
    client.onServerRequest = async (msg) => {
      if (msg.method === "session/request_permission") {
        return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      }
      return { error: { code: -32601, message: "Method not found" } };
    };
    await init(client, lodyCaps(), 1);
    const a = await client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    const b = await client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("B")] });
    assert.notEqual(a.sessionId, b.sessionId);
    const listBeforeA = client.messages.length;
    await promptText(client, a.sessionId, "/tools");
    const listA = agentTextFrom(updatesSince(client, listBeforeA, a.sessionId));
    assert.match(listA, /fixture-A\/echo/);
    assert.doesNotMatch(listA, /fixture-B/);
    const listBeforeB = client.messages.length;
    await promptText(client, b.sessionId, "/tools");
    const listB = agentTextFrom(updatesSince(client, listBeforeB, b.sessionId));
    assert.match(listB, /fixture-B\/echo/);
    assert.doesNotMatch(listB, /fixture-A/);
    assert.equal(await toolResult(client, a.sessionId, "/tool fixture-A/echo {\"message\":\"ca\"}"), "ECHO[A]:ca");
    const beforeCross = client.messages.length;
    const permissionsBefore = client.serverRequests.filter((msg) => msg.method === "session/request_permission").length;
    await promptText(client, b.sessionId, "/tool fixture-A/echo {\"message\":\"hack\"}");
    assert.match(agentTextFrom(updatesSince(client, beforeCross, b.sessionId)), /Unknown tool/);
    assert.equal(client.serverRequests.filter((msg) => msg.method === "session/request_permission").length, permissionsBefore);
    assert.equal(await toolResult(client, b.sessionId, "/tool fixture-B/echo {\"message\":\"cb\"}"), "ECHO[B]:cb");

    const notifBeforeA = client.messages.length;
    await promptText(client, a.sessionId, "LODY");
    const notifsA = client.messages.slice(notifBeforeA).filter((msg) => typeof msg.method === "string" && msg.method.startsWith("_lody/"));
    assert.equal(notifsA.length, 5);
    for (const msg of notifsA) assert.equal(msg.params.sessionId, a.sessionId);

    pidA = Number(await toolResult(client, a.sessionId, "/tool fixture-A/pid {}"));
    pidB = Number(await toolResult(client, b.sessionId, "/tool fixture-B/pid {}"));
    assert.equal(isProcessAlive(pidA), true);
    assert.equal(isProcessAlive(pidB), true);

    for (const method of ["_lody/session/archive", "_lody/session/unarchive"]) {
      await assert.rejects(
        () => client.request(method, { sessionId: a.sessionId }),
        (err) => err.rpcError && err.rpcError.code === -32600 && /active/i.test(err.rpcError.message),
        method
      );
    }
    assert.equal(readRecord(recordFile).filter((event) => event.event === "setArchived").length, 0);

    assert.deepEqual(await client.request("session/archive", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("session/archive", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("session/unarchive", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("_lody/session/archive", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("_lody/session/unarchive", { sessionId: a.sessionId }), {});
    const archived = readRecord(recordFile).filter((event) => event.event === "setArchived");
    assert.deepEqual(archived.map((event) => [event.sessionId, event.archived]), [
      [a.sessionId, true],
      [a.sessionId, true],
      [a.sessionId, false],
      [a.sessionId, true],
      [a.sessionId, false],
    ]);
    await assert.rejects(() => client.request("session/archive", { sessionId: "missing-archive" }), (err) => err.rpcError && err.rpcError.code === -32002);
    const stillThere = await promptText(client, b.sessionId, "still-here");
    assert.equal(stillThere.stopReason, "end_turn");

    assert.deepEqual(await client.request("session/close", { sessionId: a.sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId: a.sessionId }), {});
    await waitForDead(pidA, 2000);
    assert.equal(isProcessAlive(pidA), false);
    assert.equal(isProcessAlive(pidB), true);
    await assert.rejects(() => promptText(client, a.sessionId, "closed"), (err) => err.rpcError && err.rpcError.code === -32002);
    assert.equal(await toolResult(client, b.sessionId, "/tool fixture-B/echo {\"message\":\"after-close\"}"), "ECHO[B]:after-close");
    assert.deepEqual(await client.request("session/close", { sessionId: b.sessionId }), {});
    await waitForDead(pidB, 2000);
    assert.equal(isProcessAlive(pidB), false);
    assert.ok(readRecord(recordFile).some((event) => event.event === "closeSession" && event.sessionId === a.sessionId));
    assert.ok(readRecord(recordFile).some((event) => event.event === "closeSession" && event.sessionId === b.sessionId));

    const loaded = await client.request("session/load", { sessionId: "load-tools", cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    assert.equal(typeof loaded, "object");
    const loadList = client.messages.length;
    await promptText(client, "load-tools", "/tools");
    assert.match(agentTextFrom(updatesSince(client, loadList, "load-tools")), /fixture-A\/echo/);
    const resumed = await client.request("session/resume", { sessionId: "resume-tools", cwd: repoRoot, mcpServers: [makeStdioServer("B")] });
    assert.equal(typeof resumed, "object");
    const resumeList = client.messages.length;
    await promptText(client, "resume-tools", "/tools");
    assert.match(agentTextFrom(updatesSince(client, resumeList, "resume-tools")), /fixture-B\/echo/);
    const forked = await client.request("session/fork", { sessionId: "resume-tools", cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    const forkList = client.messages.length;
    await promptText(client, forked.sessionId, "/tools");
    const forkText = agentTextFrom(updatesSince(client, forkList, forked.sessionId));
    assert.match(forkText, /fixture-A\/echo/);
    assert.doesNotMatch(forkText, /fixture-B/);
    client.closeInput();
    const exit = await client.waitExit(5000);
    assert.equal(exit.code, 0);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    killIfAlive(pidA);
    killIfAlive(pidB);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("no-archive capability keeps standard and Lody archive closed", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "no-archive", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const result = await init(client, lodyCaps(), 1);
    assert.equal("archive" in result.agentCapabilities.sessionCapabilities, false);
    assert.equal("sessionArchive" in result.agentCapabilities._meta.lody, false);
    for (const method of ["session/archive", "session/unarchive", "_lody/session/archive", "_lody/session/unarchive"]) {
      await assert.rejects(() => client.request(method, { sessionId: "x" }), (err) => err.rpcError && err.rpcError.code === -32601, method);
    }
    assert.equal(readRecord(recordFile).filter((event) => event.event === "setArchived").length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("cancellation during creation answers once, aborts backend work and reaps children", async () => {
  const dir = makeTempDir();
  const pidFile1 = path.join(dir, "mcp1.pid");
  let pid1 = null;
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_TEST_MCP_TIMEOUT_MS: "5000" } });
  try {
    await init(client, lodyCaps(), 1);
    const server = makeStdioServer("A", {
      extraEnv: [
        { name: "FIXTURE_PID_FILE", value: pidFile1 },
        { name: "FIXTURE_HANG_INIT", value: "1" },
      ],
    });
    const before = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/new", params: { cwd: repoRoot, mcpServers: [server] } }) + "\n");
    pid1 = await waitForPidFile(pidFile1, 3000);
    assert.equal(isProcessAlive(pid1), true);
    client.notify("$/cancel_request", { requestId: 10 });
    client.notify("$/cancel_request", { requestId: 10 });
    const cancelledByHandshake = await client.waitFor((msg) => msg.id === 10 && !msg.method && ("result" in msg || "error" in msg), 3000, before);
    assert.equal(cancelledByHandshake.error && cancelledByHandshake.error.code, -32800);
    await waitForDead(pid1, 1500);
    assert.equal(isProcessAlive(pid1), false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(client.responseCount(10), 1);
    const healthy = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    assert.equal(typeof healthy.sessionId, "string");

    const beforeImmediate = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/new", params: { cwd: repoRoot, mcpServers: [] } }) + "\n" + JSON.stringify({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 11 } }) + "\n");
    const immediateResponse = await client.waitFor((msg) => msg.id === 11 && !msg.method, 3000, beforeImmediate);
    assert.equal(immediateResponse.error.code, -32800);
    assert.equal(client.responseCount(11), 1);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    killIfAlive(pid1);
    await client.dispose();
  }

  const pidFile2 = path.join(dir, "mcp2.pid");
  const recordFile = path.join(dir, "record.jsonl");
  const closeMarker = path.join(dir, "close.marker");
  let pid2 = null;
  const delayed = spawnBackendAdapter({
    env: {
      ACP_BACKEND_PROFILE: "full",
      ACP_BACKEND_RECORD_FILE: recordFile,
      ACP_BACKEND_DELAY_OPEN_MS: "300",
      ACP_BACKEND_CLOSE_MARKER: closeMarker,
    },
  });
  try {
    await init(delayed, lodyCaps(), 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile2 }] });
    const before = delayed.messages.length;
    const pending = delayed.request("session/new", { cwd: repoRoot, mcpServers: [server] }, { id: 21 });
    const opened = await waitFor(() => readRecord(recordFile).find((event) => event.event === "openSession"), 2000, "open record");
    pid2 = await waitForPidFile(pidFile2, 3000);
    delayed.notify("$/cancel_request", { requestId: 21 });
    await assert.rejects(() => pending, (err) => err.rpcError && err.rpcError.code === -32800);
    const cancelled = await delayed.waitFor((msg) => msg.id === 21 && !msg.method, 3000, before);
    assert.equal(cancelled.error.code, -32800);
    const closedLate = await waitFor(() => (readLines(closeMarker).includes(opened.sessionId) ? opened.sessionId : null), 2000, "late close marker");
    assert.equal(closedLate, opened.sessionId);
    await waitForDead(pid2, 2000);
    assert.equal(isProcessAlive(pid2), false);
    assert.equal(delayed.responseCount(21), 1);
    assert.equal(delayed.invalidLines.length, 0);
  } finally {
    killIfAlive(pid2);
    await delayed.dispose();
  }

  const pidFile3 = path.join(dir, "mcp3.pid");
  let pid3 = null;
  const hanging = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_HANG_OPEN: "1", ACP_TEST_MCP_TIMEOUT_MS: "5000" } });
  try {
    await init(hanging, lodyCaps(), 1);
    const server = makeStdioServer("A", { extraEnv: [{ name: "FIXTURE_PID_FILE", value: pidFile3 }] });
    const before = hanging.messages.length;
    const pending = hanging.request("session/new", { cwd: repoRoot, mcpServers: [server] }, { id: 31 });
    pid3 = await waitForPidFile(pidFile3, 3000);
    assert.equal(isProcessAlive(pid3), true);
    hanging.notify("$/cancel_request", { requestId: 31 });
    await assert.rejects(() => pending, (err) => err.rpcError && err.rpcError.code === -32800);
    const cancelled = await hanging.waitFor((msg) => msg.id === 31 && !msg.method, 3000, before);
    assert.equal(cancelled.error.code, -32800);
    await waitForDead(pid3, 1500);
    assert.equal(isProcessAlive(pid3), false);
    hanging.closeInput();
    const exit = await hanging.waitExit(3000);
    assert.equal(exit.code, 0);
    assert.equal(hanging.invalidLines.length, 0);
  } finally {
    killIfAlive(pid3);
    await hanging.dispose();
    cleanupTempDir(dir);
  }
});

test("duplicate request ids and peer ids colliding with local permission ids stay deterministic", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    let heldPermission = null;
    let autoAllow = false;
    client.onServerRequest = async (msg) => {
      if (msg.method === "session/request_permission") {
        if (autoAllow) return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
        heldPermission = msg;
        return null;
      }
      return { error: { code: -32601, message: "Method not found" } };
    };
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    const promptPromise = promptText(client, session.sessionId, "/tool fixture-A/side_effect {}");
    await client.waitFor((msg) => msg.method === "session/request_permission");
    assert.equal(heldPermission.id, "acp-1");
    const listPromise = client.request("session/list", { cursor: "slow-cursor" }, { id: "acp-1" });
    client.notify("$/cancel_request", { requestId: "acp-1" });
    await assert.rejects(() => listPromise, (err) => err.rpcError && err.rpcError.code === -32800);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(client.messages.some((msg) => msg.method === "$/cancel_request" && msg.params && msg.params.requestId === "acp-1"), false);
    client._write({ jsonrpc: "2.0", id: heldPermission.id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    autoAllow = true;
    const promptResult = await promptPromise;
    assert.equal(promptResult.stopReason, "end_turn");
    assert.equal(await toolResult(client, session.sessionId, "/tool fixture-A/state {}"), "STATE[A]:1");

    const beforeDuplicate = client.messages.length;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 77, method: "session/new", params: { cwd: repoRoot, mcpServers: [] } });
    client.sendRaw(body + "\n" + body + "\n");
    const duplicateResponses = await waitFor(() => {
      const found = client.messages.slice(beforeDuplicate).filter((msg) => msg.id === 77 && !msg.method && ("result" in msg || "error" in msg));
      return found.length >= 2 ? found : null;
    }, 5000, "duplicate responses");
    assert.equal(duplicateResponses.length, 2);
    const ok = duplicateResponses.find((msg) => msg.result && typeof msg.result.sessionId === "string");
    const duplicateError = duplicateResponses.find((msg) => msg.error && msg.error.code === -32600);
    assert.ok(ok);
    assert.ok(duplicateError);
    assert.equal(readRecord(recordFile).filter((event) => event.event === "openSession" && event.action === "new").length, 2);
    const afterDuplicate = await promptText(client, ok.result.sessionId, "after-dup");
    assert.equal(afterDuplicate.stopReason, "end_turn");

    const results = await Promise.allSettled([
      client.request("session/load", { sessionId: "load-par", cwd: repoRoot, mcpServers: [] }),
      client.request("session/load", { sessionId: "load-par", cwd: repoRoot, mcpServers: [] }),
    ]);
    assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
    const rejected = results.filter((entry) => entry.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.rpcError && rejected[0].reason.rpcError.code, -32600);
    assert.equal(readRecord(recordFile).filter((event) => event.event === "openSession" && event.sessionId === "load-par").length, 1);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});


test("usage notifications preserve modelUsage, delta and usageScopeId with field validation", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const collect = async () => {
      const before = client.messages.length;
      const result = await promptText(client, session.sessionId, "USAGE");
      assert.equal(result.stopReason, "end_turn");
      return client.messages.slice(before).filter((msg) => msg.method === "_lody/session/usage_update").map((msg) => msg.params);
    };
    const modelRows = {
      "model-1": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, reasoningOutputTokens: 3, webSearchRequests: 0, costUSD: 0.01, contextWindow: 200000 },
      "model-2": { inputTokens: 20, outputTokens: 7, cacheReadInputTokens: 4 },
    };
    const first = await collect();
    assert.equal(first.length, 6);
    assert.deepEqual(first[0], {
      sessionId: session.sessionId,
      usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, reasoningOutputTokens: 5, webSearchRequests: 6, costUSD: 0.5, contextWindow: 200000 },
      modelUsage: modelRows,
      delta: {
        usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3 },
        modelUsage: { "model-2": { inputTokens: 20, outputTokens: 7, cacheReadInputTokens: 4 } },
      },
      _meta: { lody: { usageScopeId: "scope-1" } },
    });
    assert.deepEqual(first[1], {
      sessionId: session.sessionId,
      usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 },
      modelUsage: modelRows,
      _meta: { lody: { usageScopeId: "scope-1" } },
    });
    assert.deepEqual(first[2], { sessionId: session.sessionId, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 } });
    assert.deepEqual(first[3], { sessionId: session.sessionId, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: {} });
    assert.deepEqual(first[4], { sessionId: session.sessionId, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, _meta: { lody: { usageScopeId: "scope-ok" } } });
    assert.deepEqual(first[5], { sessionId: session.sessionId, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 } });
    const second = await collect();
    assert.equal(second.length, 6);
    assert.equal(second[0].modelUsage["model-1"].inputTokens, 20);
    assert.equal(second[0].modelUsage["model-2"].inputTokens, 40);
    assert.deepEqual(second[0]._meta, { lody: { usageScopeId: "scope-2" } });
    assert.equal(second[0].usage.inputTokens, 1);
    const raw = JSON.stringify(first) + JSON.stringify(second);
    assert.equal(raw.includes("leak"), false);
    assert.equal(raw.includes("evil"), false);
    assert.equal(raw.includes("extra"), false);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("set_title works for listed and closed sessions through the backend hook", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    const initResult = await init(client, lodyCaps(), 1);
    assert.deepEqual(initResult.agentCapabilities.sessionCapabilities.title, {});
    const listed = await client.request("session/list", {});
    const listedId = listed.sessions[0].sessionId;
    const renamed = await client.request("session/set_title", { sessionId: listedId, title: "  Listed   Name  " });
    assert.deepEqual(renamed, { title: "Listed Name" });
    assert.ok(readRecord(recordFile).some((event) => event.event === "setTitleBackend" && event.sessionId === listedId && event.title === "  Listed   Name  "));
    assert.equal(readRecord(recordFile).some((event) => event.event === "openSession"), false);
    const opened = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const active = await client.request("session/set_title", { sessionId: opened.sessionId, title: "Active Name" });
    assert.deepEqual(active, { title: "Active Name" });
    assert.ok(readRecord(recordFile).some((event) => event.event === "setTitle" && event.sessionId === opened.sessionId));
    assert.equal(readRecord(recordFile).some((event) => event.event === "setTitleBackend" && event.sessionId === opened.sessionId), false);
    await client.request("session/load", { sessionId: "load-title", cwd: repoRoot, mcpServers: [] });
    assert.deepEqual(await client.request("session/close", { sessionId: "load-title" }), {});
    const closedRename = await client.request("session/set_title", { sessionId: "load-title", title: "Closed Name" });
    assert.deepEqual(closedRename, { title: "Closed Name" });
    assert.ok(readRecord(recordFile).some((event) => event.event === "setTitleBackend" && event.sessionId === "load-title"));
    await assert.rejects(() => client.request("session/set_title", { sessionId: "missing-any", title: "x" }), (err) => err.rpcError && err.rpcError.code === -32002 && err.rpcError.data && err.rpcError.data.sessionId === "missing-any");
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("title capability stays closed when the backend has no non-active title hook", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "no-title-hook" } });
  try {
    const result = await init(client, lodyCaps(), 1);
    assert.equal("title" in result.agentCapabilities.sessionCapabilities, false);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await assert.rejects(() => client.request("session/set_title", { sessionId: session.sessionId, title: "x" }), (err) => err.rpcError && err.rpcError.code === -32601);
  } finally {
    await client.dispose();
  }
});

test("cancelling a hanging open releases request id and session id for retry", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_HANG_FIRST_OPEN: "1", ACP_BACKEND_RECORD_FILE: recordFile } });
  try {
    await init(client, lodyCaps(), 1);
    const before = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 40, method: "session/load", params: { sessionId: "hang-1", cwd: repoRoot, mcpServers: [] } }) + "\n");
    await waitFor(() => readRecord(recordFile).some((event) => event.event === "openSession" && event.sessionId === "hang-1"), 2000, "open record");
    client.notify("$/cancel_request", { requestId: 40 });
    const cancelled = await client.waitFor((msg) => msg.id === 40 && !msg.method, 3000, before);
    assert.equal(cancelled.error.code, -32800);
    const retried = await client.request("session/load", { sessionId: "hang-1", cwd: repoRoot, mcpServers: [] }, { id: 40 });
    assert.ok(Array.isArray(retried.configOptions));
    assert.equal(client.responseCount(40), 2);
    const prompt = await promptText(client, "hang-1", "after-retry");
    assert.equal(prompt.stopReason, "end_turn");
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("cancelling a load during replay stops replay and releases the session", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const closeMarker = path.join(dir, "close.marker");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile, ACP_BACKEND_CLOSE_MARKER: closeMarker, ACP_BACKEND_REPLAY_ITEMS: "400" } });
  try {
    await init(client, lodyCaps(), 1);
    const before = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "big-1", cwd: repoRoot, mcpServers: [] } }) + "\n");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "big-1", 5000, before);
    client.notify("$/cancel_request", { requestId: 2 });
    const cancelled = await client.waitFor((msg) => msg.id === 2 && !msg.method && (msg.result || msg.error), 5000, before);
    assert.equal(cancelled.error && cancelled.error.code, -32800);
    await waitFor(() => readLines(closeMarker).includes("big-1"), 2000, "close marker");
    await new Promise((resolve) => setTimeout(resolve, 150));
    const replayFrames = client.messages.slice(before).filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "big-1");
    assert.ok(replayFrames.length > 0);
    assert.ok(replayFrames.length < 400, "replay should stop early, got " + replayFrames.length);
    const responseIndex = client.messages.indexOf(cancelled);
    const after = client.messages.slice(responseIndex + 1).filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === "big-1");
    assert.equal(after.length, 0);
    assert.equal(client.responseCount(2), 1);
    await assert.rejects(() => promptText(client, "big-1", "after-cancel"), (err) => err.rpcError && err.rpcError.code === -32002);
    const reloaded = await client.request("session/load", { sessionId: "big-1", cwd: repoRoot, mcpServers: [] }, { timeoutMs: 20000 });
    assert.ok(Array.isArray(reloaded.configOptions));
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("stale completion does not release a newer request with the same id", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const closeMarker = path.join(dir, "close.marker");
  const client = spawnBackendAdapter({
    env: {
      ACP_BACKEND_PROFILE: "full",
      ACP_BACKEND_RECORD_FILE: recordFile,
      ACP_BACKEND_DELAY_OPEN_MS: "250",
      ACP_BACKEND_SLOW_LIST_MS: "1200",
      ACP_BACKEND_CLOSE_MARKER: closeMarker,
    },
  });
  try {
    await init(client, lodyCaps(), 1);
    const before = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/new", params: { cwd: repoRoot, mcpServers: [] } }) + "\n");
    await waitFor(() => readRecord(recordFile).some((event) => event.event === "openSession"), 2000, "open record");
    client.notify("$/cancel_request", { requestId: 42 });
    const cancelled = await client.waitFor((msg) => msg.id === 42 && !msg.method, 3000, before);
    assert.equal(cancelled.error.code, -32800);
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/list", params: { cursor: "slow-cursor" } }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 450));
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/list", params: {} }) + "\n");
    const duplicate = await client.waitFor((msg) => msg.id === 42 && !msg.method && msg.error && msg.error.code === -32600, 3000, before);
    assert.ok(duplicate);
    const slowResult = await client.waitFor((msg) => msg.id === 42 && !msg.method && msg.result && Array.isArray(msg.result.sessions), 4000, before);
    assert.deepEqual(slowResult.result, { sessions: [] });
    assert.equal(client.responseCount(42), 3);
    const opened = readRecord(recordFile).find((event) => event.event === "openSession");
    assert.ok(readLines(closeMarker).includes(opened.sessionId));
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("cancelling a prompt request stops the active turn and clears session occupancy", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const before = client.messages.length;
    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 50, method: "session/prompt", params: { sessionId: session.sessionId, prompt: [{ type: "text", text: "SLOW" }] } }) + "\n");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId && msg.params.update && msg.params.update.sessionUpdate === "agent_message_chunk", 3000, before);
    client.notify("$/cancel_request", { requestId: 50 });
    const cancelled = await client.waitFor((msg) => msg.id === 50 && !msg.method, 3000, before);
    assert.equal(cancelled.error.code, -32800);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(client.responseCount(50), 1);
    const next = await promptText(client, session.sessionId, "after-cancel");
    assert.equal(next.stopReason, "end_turn");
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("standard archive closes the active session and reaps its tool processes", async () => {
  const dir = makeTempDir();
  const recordFile = path.join(dir, "record.jsonl");
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full", ACP_BACKEND_RECORD_FILE: recordFile } });
  let pid = null;
  try {
    attachAutoAllow(client);
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [makeStdioServer("A")] });
    pid = Number(await toolResult(client, session.sessionId, "/tool fixture-A/pid {}"));
    assert.equal(isProcessAlive(pid), true);
    assert.deepEqual(await client.request("session/archive", { sessionId: session.sessionId }), {});
    await waitForDead(pid, 2000);
    assert.equal(isProcessAlive(pid), false);
    await assert.rejects(() => promptText(client, session.sessionId, "after-archive"), (err) => err.rpcError && err.rpcError.code === -32002);
    assert.ok(readRecord(recordFile).some((event) => event.event === "setArchived" && event.sessionId === session.sessionId && event.archived === true));
    assert.deepEqual(await client.request("session/unarchive", { sessionId: session.sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId: session.sessionId }), {});
  } finally {
    killIfAlive(pid);
    await client.dispose();
    cleanupTempDir(dir);
  }
});

test("loose capability metadata is not advertised beyond implemented support", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "loose-caps" } });
  try {
    const result = await init(client, lodyCaps(), 1);
    assert.deepEqual(result.agentCapabilities._meta.lody.rateLimits, { version: 1 });
    assert.equal("sessionArchive" in result.agentCapabilities._meta.lody, false);
    await assert.rejects(() => client.request("_lody/session/archive", { sessionId: "x" }), (err) => err.rpcError && err.rpcError.code === -32601);
  } finally {
    await client.dispose();
  }
});

test("backend error codes map to protocol errors without leaking internals", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await init(client, lodyCaps(), 1);
    const session = await client.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const cases = [
      ["ERR_BUSY", -32600],
      ["ERR_ABORTED", -32800],
      ["ERR_CLOSED", -32002],
      ["ERR_UNSUPPORTED", -32601],
    ];
    for (const [text, code] of cases) {
      await assert.rejects(() => promptText(client, session.sessionId, text), (err) => err.rpcError && err.rpcError.code === code, text);
    }
  } finally {
    await client.dispose();
  }
});

test("uninitialized capability-gated requests return -32600", async () => {
  const client = spawnBackendAdapter({ env: { ACP_BACKEND_PROFILE: "full" } });
  try {
    await assert.rejects(() => client.request("session/list", {}), (err) => err.rpcError && err.rpcError.code === -32600);
    await assert.rejects(() => client.request("session/load", { sessionId: "x", cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32600);
  } finally {
    await client.dispose();
  }
});
