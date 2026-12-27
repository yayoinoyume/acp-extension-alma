import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { serveAcp } from "../../src/acp/index.mjs";
import { repoRoot } from "./fixtures/client.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function emptyCaps() {
  return {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: { close: {} },
  };
}

function lodyClientCaps(extra = {}) {
  return {
    plan: {},
    session: { configOptions: { boolean: {} } },
    ...(extra.elicitation ? { elicitation: { form: {} } } : {}),
    _meta: {
      lody: {
        ...(extra.elicitation ? { elicitation: { version: 1, answerNotes: true } } : {}),
        subagentEvents: { version: 1 },
        promptSuggestions: { version: 1 },
      },
    },
  };
}

function declaredLody(overrides = {}) {
  return {
    usage: { version: 1 },
    sessionTitle: { version: 1 },
    subagentEvents: { version: 1 },
    steering: { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" },
    tasks: { version: 1, background: true, scheduled: false },
    subagents: { version: 1, lifecycle: true, cancel: true, list: true },
    goal: { version: 1, actions: ["set", "pause", "resume", "clear"], controlActions: ["pause", "clear"], promptActions: ["set", "resume"] },
    sessionHistory: { version: 1 },
    ...overrides,
  };
}

function baseCaps(lody) {
  return {
    ...emptyCaps(),
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { close: {}, title: {} },
    _meta: { lody },
  };
}

function createSessionStub(options = {}) {
  const calls = [];
  const session = {
    calls,
    configOptions: options.configOptions || [],
    async prompt(args) {
      calls.push({ event: "prompt", args });
      if (typeof options.prompt === "function") return await options.prompt(args, session);
      return { stopReason: "end_turn" };
    },
    async cancel() {},
    async close() {},
  };
  if (options.steer) {
    session.steer = async (args) => {
      calls.push({ event: "steer", args });
      if (options.steerError) throw options.steerError;
      return options.steerResult === undefined ? { outcome: "injected" } : options.steerResult;
    };
  }
  if (options.cancelSubagent) {
    session.cancelSubagent = async (args) => {
      calls.push({ event: "cancelSubagent", args });
      return options.cancelSubagentResult === undefined ? {} : options.cancelSubagentResult;
    };
  }
  if (options.setConfigOption) {
    session.setConfigOption = async (args) => {
      calls.push({ event: "setConfigOption", args });
      return { configOptions: options.configOptions || [] };
    };
  }
  if (options.goal) {
    session.goal = async (args) => {
      calls.push({ event: "goal", args });
      return options.goalResult === undefined ? { goal: null } : options.goalResult;
    };
  }
  return session;
}

function createTestBackend(options = {}) {
  const opened = [];
  const sessions = new Map();
  const backend = {
    agentCapabilities: options.capabilities || baseCaps(declaredLody()),
    async openSession(args) {
      opened.push(args);
      const session = createSessionStub(options.session || {});
      sessions.set(args.sessionId, session);
      return session;
    },
  };
  if (options.readHistory) {
    backend.readHistory = async (args) => {
      opened.push({ action: "readHistory", ...args });
      if (args.sessionId === "missing") {
        const err = new Error("Session not found");
        err.code = "ALMA_NOT_FOUND";
        throw err;
      }
      return { sessionId: args.sessionId, messages: [{ role: "user", text: "hi" }] };
    };
  }
  if (options.lodySupport) backend.lodySupport = options.lodySupport;
  return { backend, opened, sessions };
}

function createHarness(backend) {
  const input = new PassThrough();
  const lines = [];
  let buffer = "";
  const output = new Writable({
    write(chunk, encoding, callback) {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) lines.push(JSON.parse(line));
      }
      callback();
    },
  });
  const done = serveAcp({ stdin: input, stdout: output, backend });
  let nextId = 1;
  const answered = new Set();
  let onServerRequest = null;
  let closed = false;

  (async () => {
    while (!closed) {
      for (const msg of lines) {
        if (typeof msg.method !== "string" || !Object.prototype.hasOwnProperty.call(msg, "id")) continue;
        if (answered.has(msg.id)) continue;
        answered.add(msg.id);
        let reply;
        try {
          reply = onServerRequest ? await onServerRequest(msg) : null;
        } catch (err) {
          reply = { error: { code: -32603, message: err && err.message ? err.message : "handler error" } };
        }
        if (!reply) continue;
        input.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...(reply.error ? { error: reply.error } : { result: reply.result }) }) + "\n");
      }
      await delay(2);
    }
  })();

  function findResponse(id) {
    return lines.find((msg) => msg.id === id && !msg.method && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error")));
  }

  async function request(method, params, timeoutMs = 5000) {
    const id = nextId++;
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = findResponse(id);
      if (msg) {
        if (msg.error) {
          const err = new Error(msg.error.message);
          err.rpcError = msg.error;
          throw err;
        }
        return msg.result;
      }
      await delay(3);
    }
    throw new Error("request timeout: " + method);
  }

  function notify(method, params) {
    input.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function waitFor(predicate, timeoutMs = 5000, fromIndex = 0) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let i = fromIndex; i < lines.length; i++) {
        if (predicate(lines[i], i)) return lines[i];
      }
      await delay(3);
    }
    throw new Error("waitFor timeout");
  }

  async function close() {
    closed = true;
    input.end();
    await Promise.race([done, delay(3000)]);
  }

  return {
    lines,
    request,
    notify,
    waitFor,
    close,
    set onServerRequest(fn) {
      onServerRequest = fn;
    },
    get onServerRequest() {
      return onServerRequest;
    },
  };
}

async function setup(options = {}) {
  const { backend, opened, sessions } = createTestBackend(options);
  const harness = createHarness(backend);
  const init = await harness.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "lody", title: "Lody", version: "1" },
    clientCapabilities: options.clientCaps || lodyClientCaps(),
  });
  return { harness, init, backend, opened, sessions };
}

test("Lody extension capabilities are advertised only when backend wiring is explicit", async () => {
  const plain = await setup({ capabilities: baseCaps(declaredLody()), readHistory: true });
  try {
    assert.equal("steering" in plain.init.agentCapabilities._meta.lody, false);
    assert.equal("tasks" in plain.init.agentCapabilities._meta.lody, false);
    assert.equal("subagents" in plain.init.agentCapabilities._meta.lody, false);
    assert.equal("goal" in plain.init.agentCapabilities._meta.lody, false);
    assert.equal("sessionHistory" in plain.init.agentCapabilities._meta.lody, false);
    for (const method of ["_lody/session/steer", "_lody/subagents/cancel", "_lody/session/history/read", "_lody/session/goal"]) {
      await assert.rejects(() => plain.harness.request(method, { sessionId: "x", steerId: "s", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32601, method);
    }
  } finally {
    await plain.harness.close();
  }

  const wired = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["steering", "tasks", "subagents", "goal", "sessionHistory"] },
  });
  try {
    assert.deepEqual(wired.init.agentCapabilities._meta.lody.steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
    assert.deepEqual(wired.init.agentCapabilities._meta.lody.tasks, { version: 1, background: true });
    assert.deepEqual(wired.init.agentCapabilities._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
    assert.deepEqual(wired.init.agentCapabilities._meta.lody.goal, { version: 1, actions: ["pause", "clear"], controlActions: ["pause", "clear"] });
    assert.deepEqual(wired.init.agentCapabilities._meta.lody.sessionHistory, { version: 1 });
  } finally {
    await wired.harness.close();
  }

  const loose = await setup({
    capabilities: baseCaps(declaredLody({
      steering: { version: 1, transport: "prompt", upstreamTurn: "handoff", configPolicy: "apply" },
      tasks: { version: 1 },
      subagents: { version: 1, lifecycle: true },
      goal: { version: 1, actions: ["set", "clear", "explode"], controlActions: ["explode", "clear"] },
      sessionHistory: { version: 2 },
      sessionArchive: { version: 1, mode: "bogus" },
    })),
    readHistory: true,
    lodySupport: { extensions: ["steering", "tasks", "subagents", "goal", "sessionHistory"] },
  });
  try {
    const lody = loose.init.agentCapabilities._meta.lody;
    assert.equal("steering" in lody, false);
    assert.equal("tasks" in lody, false);
    assert.equal("subagents" in lody, false);
    assert.deepEqual(lody.goal, { version: 1, actions: ["clear"], controlActions: ["clear"] });
    assert.equal("sessionHistory" in lody, false);
    assert.equal("sessionArchive" in lody, false);
  } finally {
    await loose.harness.close();
  }
});

test("acknowledged steer validates input, runs beside the active prompt and returns the backend outcome", async () => {
  const started = deferred();
  const gate = deferred();
  const { harness, sessions } = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["steering"] },
    session: {
      steer: true,
      prompt: async () => {
        started.resolve();
        await gate.promise;
        return { stopReason: "end_turn" };
      },
    },
  });
  try {
    const opened = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const session = sessions.get(opened.sessionId);

    await assert.rejects(() => harness.request("_lody/session/steer", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-1", prompt: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/steer", { sessionId: "absent", steerId: "s-1", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32002);
    await assert.rejects(() => harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-1", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32600);

    const promptPromise = harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "SLOW" }] });
    await started.promise;
    const steered = await harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-1", prompt: [{ type: "text", text: "额外指令" }] });
    assert.deepEqual(steered, { outcome: "injected" });
    const call = session.calls.find((item) => item.event === "steer");
    assert.equal(call.args.steerId, "s-1");
    assert.deepEqual(call.args.blocks, [{ type: "text", text: "额外指令" }]);
    assert.ok(call.args.signal);
    gate.resolve();
    const promptResult = await promptPromise;
    assert.equal(promptResult.stopReason, "end_turn");
  } finally {
    await harness.close();
  }

  const noHook = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["steering"] },
  });
  try {
    const opened = await noHook.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const promptPromise = noHook.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] }).catch(() => {});
    await noHook.harness.waitFor((msg) => msg.id !== undefined && msg.result !== undefined);
    await assert.rejects(() => noHook.harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-2", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32601);
    await promptPromise;
  } finally {
    await noHook.harness.close();
  }

  const startedInvalid = deferred();
  const gateInvalid = deferred();
  const invalidOutcome = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["steering"] },
    session: {
      steer: true,
      steerResult: { outcome: "maybe" },
      prompt: async () => {
        startedInvalid.resolve();
        await gateInvalid.promise;
        return { stopReason: "end_turn" };
      },
    },
  });
  try {
    const opened = await invalidOutcome.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const ignored = invalidOutcome.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "SLOW" }] }).catch(() => {});
    await startedInvalid.promise;
    await assert.rejects(() => invalidOutcome.harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-3", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32603);
    gateInvalid.resolve();
    await ignored;
  } finally {
    await invalidOutcome.harness.close();
  }
});

test("steer_applied notifications require negotiated steering, a registered steerId and the matching session", async () => {
  const started = deferred();
  const gate = deferred();
  let sessionIdHolder = "";
  const { harness } = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["steering"] },
    session: {
      steer: true,
      prompt: async (args) => {
        started.resolve();
        await gate.promise;
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder, steerId: "s-ok", extra: "drop" });
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder + "-other", steerId: "s-ok" });
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder, steerId: "" });
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder, steerId: 7 });
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder, steerId: "s-unregistered" });
        return { stopReason: "end_turn" };
      },
    },
  });
  try {
    const opened = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    sessionIdHolder = opened.sessionId;
    const before = harness.lines.length;
    const promptPromise = harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] });
    await started.promise;
    const steered = await harness.request("_lody/session/steer", { sessionId: opened.sessionId, steerId: "s-ok", prompt: [{ type: "text", text: "extra" }] });
    assert.deepEqual(steered, { outcome: "injected" });
    gate.resolve();
    await promptPromise;
    const applied = harness.lines.slice(before).filter((msg) => msg.method === "_lody/session/steer_applied");
    assert.equal(applied.length, 1);
    assert.deepEqual(applied[0].params, { sessionId: opened.sessionId, steerId: "s-ok" });
  } finally {
    await harness.close();
  }

  const unnegotiated = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    session: {
      prompt: async (args, session) => {
        await args.onNotification("_lody/session/steer_applied", { sessionId: sessionIdHolder2, steerId: "s-ok" });
        return { stopReason: "end_turn" };
      },
    },
  });
  let sessionIdHolder2 = "";
  try {
    const opened = await unnegotiated.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    sessionIdHolder2 = opened.sessionId;
    const before = unnegotiated.harness.lines.length;
    await unnegotiated.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] });
    assert.equal(unnegotiated.harness.lines.slice(before).some((msg) => msg.method === "_lody/session/steer_applied"), false);
  } finally {
    await unnegotiated.harness.close();
  }
});

test("subagent cancel validates fields, binds to the owning session and returns an empty object", async () => {
  const { harness, sessions } = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["subagents"] },
    session: { cancelSubagent: true },
  });
  try {
    const a = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const b = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const result = await harness.request("_lody/subagents/cancel", { sessionId: a.sessionId, taskId: "task-1", reason: "user" });
    assert.deepEqual(result, {});
    const call = sessions.get(a.sessionId).calls.find((item) => item.event === "cancelSubagent");
    assert.equal(call.args.taskId, "task-1");
    assert.equal(call.args.reason, "user");
    assert.equal(sessions.get(b.sessionId).calls.some((item) => item.event === "cancelSubagent"), false);
    await assert.rejects(() => harness.request("_lody/subagents/cancel", { sessionId: a.sessionId }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/subagents/cancel", { sessionId: a.sessionId, taskId: "" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/subagents/cancel", { sessionId: a.sessionId, taskId: "task-1", reason: 5 }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/subagents/cancel", { sessionId: "absent", taskId: "task-1" }), (err) => err.rpcError && err.rpcError.code === -32002);
  } finally {
    await harness.close();
  }

  const noHook = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["subagents"] },
  });
  try {
    const opened = await noHook.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await assert.rejects(() => noHook.harness.request("_lody/subagents/cancel", { sessionId: opened.sessionId, taskId: "task-1" }), (err) => err.rpcError && err.rpcError.code === -32601);
  } finally {
    await noHook.harness.close();
  }
});

test("history read works for sessions that were never opened and surfaces backend ownership errors", async () => {
  const { harness, opened } = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["sessionHistory"] },
  });
  try {
    const result = await harness.request("_lody/session/history/read", { sessionId: "history-1" });
    assert.deepEqual(result, { sessionId: "history-1", messages: [{ role: "user", text: "hi" }] });
    const call = opened.find((item) => item.action === "readHistory");
    assert.equal(call.sessionId, "history-1");
    await assert.rejects(() => harness.request("_lody/session/history/read", { sessionId: "missing" }), (err) => err.rpcError && err.rpcError.code === -32002);
    await assert.rejects(() => harness.request("_lody/session/history/read", {}), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/history/read", { sessionId: 7 }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await harness.close();
  }

  const noHook = await setup({
    capabilities: baseCaps(declaredLody()),
    lodySupport: { extensions: ["sessionHistory"] },
  });
  try {
    await assert.rejects(() => noHook.harness.request("_lody/session/history/read", { sessionId: "history-1" }), (err) => err.rpcError && err.rpcError.code === -32601);
  } finally {
    await noHook.harness.close();
  }
});

test("goal control validates actions and only returns a normalized snapshot", async () => {
  const { harness, sessions } = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["goal"] },
    session: {
      goal: true,
      goalResult: { goal: { objective: "ship it", status: "active", tokenBudget: null, tokensUsed: 3, evil: "drop" }, extra: "drop" },
    },
  });
  try {
    const opened = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    const paused = await harness.request("_lody/session/goal", { sessionId: opened.sessionId, action: "pause" });
    assert.deepEqual(paused, { goal: { objective: "ship it", status: "active", tokenBudget: null, tokensUsed: 3 } });
    const call = sessions.get(opened.sessionId).calls.find((item) => item.event === "goal");
    assert.equal(call.args.action, "pause");
    await assert.rejects(() => harness.request("_lody/session/goal", { sessionId: opened.sessionId, action: "set", objective: "x" }), (err) => err.rpcError && err.rpcError.code === -32601);
    await assert.rejects(() => harness.request("_lody/session/goal", { sessionId: opened.sessionId, action: "explode" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/goal", { sessionId: opened.sessionId, action: "pause", objective: "x" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("_lody/session/goal", { sessionId: "absent", action: "pause" }), (err) => err.rpcError && err.rpcError.code === -32002);
  } finally {
    await harness.close();
  }

  const invalid = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { extensions: ["goal"] },
    session: { goal: true, goalResult: { goal: { objective: 5, status: "active" } } },
  });
  try {
    const opened = await invalid.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await assert.rejects(() => invalid.harness.request("_lody/session/goal", { sessionId: opened.sessionId, action: "pause" }), (err) => err.rpcError && err.rpcError.code === -32603);
  } finally {
    await invalid.harness.close();
  }
});

test("permission and plan session config are validated and forwarded only when the backend supports them", async () => {
  const unsupported = await setup({ capabilities: baseCaps(declaredLody()), readHistory: true });
  try {
    const opened = await unsupported.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, modelId: "m-1", configOptionValues: { permission_mode: "auto" } } } },
    });
    assert.equal(typeof opened.sessionId, "string");
    const openCall = unsupported.opened.at(-1);
    assert.equal(openCall.initialConfig.permission_mode, undefined);
    assert.equal(openCall.initialConfig.plan_mode, undefined);
    assert.equal(openCall.initialConfig.model, "m-1");
    await assert.rejects(() => unsupported.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { plan_mode: true } } } },
    }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => unsupported.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { permission_mode: "total-access" } } } },
    }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await unsupported.harness.close();
  }

  const permissionOnly = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { permissionMode: true },
  });
  try {
    await permissionOnly.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { permission_mode: "deny" } } } },
    });
    assert.equal(permissionOnly.opened.at(-1).initialConfig.permission_mode, "deny");
    await permissionOnly.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: {} } } },
    });
    assert.equal(permissionOnly.opened.at(-1).initialConfig.permission_mode, "ask");
    await assert.rejects(() => permissionOnly.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { plan_mode: true } } } },
    }, 5000).catch((err) => { throw err; }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await permissionOnly.harness.close();
  }

  const both = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { permissionMode: true, planMode: true },
    session: {
      configOptions: [{ id: "permission_mode", name: "Permission", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "auto", name: "Auto" }, { value: "deny", name: "Deny" }] }],
      setConfigOption: true,
    },
  });
  try {
    const opened = await both.harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { permission_mode: "auto", plan_mode: true } } } },
    });
    assert.equal(opened.sessionId.length > 0, true);
    assert.equal(both.opened.at(-1).initialConfig.permission_mode, "auto");
    assert.equal(both.opened.at(-1).initialConfig.plan_mode, true);
    await assert.rejects(() => both.harness.request("session/set_config_option", { sessionId: opened.sessionId, configId: "permission_mode", value: "root" }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await both.harness.close();
  }
});

test("client permission and elicitation handlers are injected only on explicit backend opt-in", async () => {
  const plain = await setup({ capabilities: baseCaps(declaredLody()), readHistory: true, clientCaps: lodyClientCaps({ elicitation: true }) });
  try {
    const opened = await plain.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await plain.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] });
    const call = plain.sessions.get(opened.sessionId).calls.find((item) => item.event === "prompt");
    assert.equal("client" in call.args, false);
  } finally {
    await plain.harness.close();
  }

  const wired = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { client: true },
    clientCaps: lodyClientCaps({ elicitation: true }),
    session: {
      prompt: async (args) => {
        const permission = await args.client.requestPermission({
          toolCall: { toolCallId: "tc-1", title: "Run", kind: "execute", status: "pending", rawInput: { cmd: "ls" } },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        });
        const elicitation = await args.client.elicit({ params: { mode: "form", message: "Pick", requestedSchema: { type: "object", properties: { a: { type: "string", title: "A" } }, required: ["a"] } } });
        return { stopReason: "end_turn", permission, elicitation };
      },
    },
  });
  try {
    wired.harness.onServerRequest = async (msg) => {
      if (msg.method === "session/request_permission") {
        assert.equal(typeof msg.params.sessionId, "string");
        return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
      }
      if (msg.method === "elicitation/create") {
        return { result: { action: "accept", content: { a: "value" } } };
      }
      return { error: { code: -32601, message: "Method not found" } };
    };
    const opened = await wired.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await wired.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] });
    const requests = wired.harness.lines.filter((msg) => msg.method === "session/request_permission" || msg.method === "elicitation/create");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].params.sessionId, opened.sessionId);
    assert.equal(requests[1].params.sessionId, opened.sessionId);
    assert.equal(requests[0].params.options.length, 2);
    assert.equal(requests[1].params.mode, "form");
    assert.equal("toolCallId" in requests[1].params, false);
  } finally {
    await wired.harness.close();
  }

  const noElicitation = await setup({
    capabilities: baseCaps(declaredLody()),
    readHistory: true,
    lodySupport: { client: true },
    clientCaps: lodyClientCaps(),
    session: {
      prompt: async (args) => {
        assert.equal(typeof args.client.requestPermission, "function");
        assert.equal(args.client.elicit, undefined);
        return { stopReason: "end_turn" };
      },
    },
  });
  try {
    const opened = await noElicitation.harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await noElicitation.harness.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "GO" }] });
    assert.equal(noElicitation.harness.lines.some((msg) => msg.method === "elicitation/create"), false);
  } finally {
    await noElicitation.harness.close();
  }
});

test("session/new forwards additional directories and append-only system prompts only when advertised", async () => {
  const caps = {
    ...baseCaps(declaredLody()),
    sessionCapabilities: { close: {}, title: {}, additionalDirectories: {}, systemPrompt: { mode: {} } },
  };
  const { harness, opened } = await setup({ capabilities: caps, readHistory: true });
  try {
    await harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      additionalDirectories: ["/work/extra"],
      systemPrompt: { mode: "append", content: [{ type: "text", text: "extra rules" }] },
    });
    const call = opened.at(-1);
    assert.deepEqual(call.additionalDirectories, ["/work/extra"]);
    assert.deepEqual(call.systemPrompt, { mode: "append", content: [{ type: "text", text: "extra rules" }] });
    await assert.rejects(() => harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      additionalDirectories: ["relative"],
    }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => harness.request("session/new", {
      cwd: repoRoot,
      mcpServers: [],
      systemPrompt: { mode: "override", content: [{ type: "text", text: "replace everything" }] },
    }), (err) => err.rpcError && err.rpcError.code === -32602);
  } finally {
    await harness.close();
  }
});

test("available commands merge backend commands with /tools and /tool without duplicate names", async () => {
  const backendCaps = baseCaps(declaredLody());
  const { backend, opened, sessions } = createTestBackend({ capabilities: backendCaps, readHistory: true });
  const originalOpen = backend.openSession;
  backend.openSession = async (args) => {
    const session = await originalOpen(args);
    session.availableCommands = [
      { name: "compact", description: "Compact history" },
      { name: "tools", description: "duplicate" },
      { name: "bad" },
    ];
    return session;
  };
  const harness = createHarness(backend);
  try {
    await harness.request("initialize", { protocolVersion: 1, clientInfo: { name: "lody" }, clientCapabilities: lodyClientCaps() });
    const openedSession = await harness.request("session/new", { cwd: repoRoot, mcpServers: [] });
    await harness.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === openedSession.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update");
    const update = harness.lines.find((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === openedSession.sessionId && msg.params.update && msg.params.update.sessionUpdate === "available_commands_update").params.update;
    assert.deepEqual(update.availableCommands, [
      { name: "tools", description: "List tools available in this session" },
      { name: "tool", description: "Call a session tool with JSON arguments", input: { hint: "<tool-name> [json-object-arguments]" } },
      { name: "compact", description: "Compact history" },
    ]);
  } finally {
    await harness.close();
  }
});
