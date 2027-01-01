import test from "node:test";
import assert from "node:assert/strict";
import {
  readLodySupport,
  projectLodyExtensions,
  parseSteerParams,
  normalizeSteerOutcome,
  parseSubagentCancelParams,
  parseHistoryReadParams,
  normalizeHistoryResult,
  parseGoalParams,
  normalizeGoalResult,
  parseGoalControlMeta,
  normalizePermissionRequest,
  normalizePermissionResponse,
  normalizeElicitationParams,
  normalizeElicitationResponse,
  projectAvailableCommands,
  createSteerRegistry,
  normalizeGoalSnapshot,
  createSessionOpGate,
  buildOpenInitialConfig,
  sanitizeSteerApplied,
} from "../../src/acp/extensions.mjs";
import { createUpdateFilter, normalizeLodySessionConfig, readClientCapabilities, PERMISSION_MODES } from "../../src/acp/updates.mjs";
import { backendCapabilities, sanitizeSubagentEvent, sessionEventAllowed } from "../../src/acp/index.mjs";
import { createAlmaBackend, createCliBackend } from "../../src/alma/backend.mjs";
import { createSubagentTaskRegistry } from "../../src/alma/subagents.mjs";

const NO_BLOCKS = { image: false, audio: false, embeddedContext: false };
const BLOCKS = { image: true, audio: false, embeddedContext: true };

function errorCode(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

function declared(overrides = {}) {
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

function wiredSupport(names) {
  return readLodySupport({
    readHistory() {},
    lodySupport: { permissionMode: true, planMode: false, client: true, extensions: names },
  });
}

test("capability projection only advertises wired, schema-valid Lody extensions", () => {
  const support = wiredSupport(["steering", "tasks", "subagents", "goal", "sessionHistory"]);
  const projected = projectLodyExtensions(declared(), support);
  assert.deepEqual(projected.steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  assert.deepEqual(projected.tasks, { version: 1, background: true });
  assert.deepEqual(projected.subagents, { version: 1, lifecycle: true, cancel: true });
  assert.deepEqual(projected.goal, {
    version: 1,
    actions: ["set", "pause", "resume", "clear"],
    controlActions: ["pause", "clear"],
    promptActions: ["set", "resume"],
  });
  assert.deepEqual(projected.sessionHistory, { version: 1 });
  assert.equal("compaction" in projected, false);
  assert.equal("worktreeProject" in projected, false);

  const unwired = readLodySupport({ readHistory() {} });
  assert.deepEqual(projectLodyExtensions(declared(), unwired), {});

  const shellOnly = readLodySupport({ readHistory() {}, lodySupport: { extensions: [] } });
  assert.deepEqual(projectLodyExtensions(declared(), shellOnly), {});

  const invalid = projectLodyExtensions(
    declared({
      steering: { version: 1, transport: "prompt", upstreamTurn: "handoff", configPolicy: "apply" },
      tasks: { version: 1 },
      subagents: { version: 1, lifecycle: true },
      goal: { version: 1, actions: ["set", "explode"], controlActions: ["explode", "clear"] },
      sessionHistory: { version: 2 },
    }),
    support
  );
  assert.equal("steering" in invalid, false);
  assert.equal("tasks" in invalid, false);
  assert.equal("subagents" in invalid, false);
  assert.equal("goal" in invalid, false);
  assert.equal("sessionHistory" in invalid, false);

  const controlOnly = projectLodyExtensions(
    declared({ goal: { version: 1, actions: ["pause", "clear"], controlActions: ["clear"] } }),
    support
  );
  assert.deepEqual(controlOnly.goal, { version: 1, actions: ["clear"], controlActions: ["clear"] });

  const noReadHistory = readLodySupport({ lodySupport: { extensions: ["sessionHistory"] } });
  assert.equal(noReadHistory.history, false);
  assert.equal("sessionHistory" in projectLodyExtensions(declared(), noReadHistory), false);

  assert.throws(() => readLodySupport({ lodySupport: { extra: true } }), TypeError);
  assert.throws(() => readLodySupport({ lodySupport: { extensions: ["unknown"] } }), TypeError);
  assert.throws(() => readLodySupport({ lodySupport: { permissionMode: "yes" } }), TypeError);
});

test("history results bind the requested session, keep raw update order and reject corrupt payloads", () => {
  const result = {
    sessionId: "session-1",
    threadId: "thread-1",
    title: "Title",
    messageCount: 4,
    updates: [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first" } },
      { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read", kind: "read", status: "completed" },
      { sessionUpdate: "session_info_update", title: "Title", _meta: { lody: { titleSource: "generated" } } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "last" } },
    ],
  };
  const normalized = normalizeHistoryResult(result, "session-1");
  assert.deepEqual(normalized.updates.map((update) => update.sessionUpdate), [
    "agent_message_chunk",
    "tool_call",
    "session_info_update",
    "agent_message_chunk",
  ]);
  assert.deepEqual(normalized.updates[3], result.updates[3]);

  assert.equal(errorCode(() => normalizeHistoryResult(Object.assign({}, result, { sessionId: "session-2" }), "session-1")), "invalid_result");
  assert.equal(errorCode(() => normalizeHistoryResult(Object.assign({}, result, { updates: "nope" }), "session-1")), "invalid_result");
  assert.equal(errorCode(() => normalizeHistoryResult(Object.assign({}, result, { updates: [{ sessionUpdate: 7 }] }), "session-1")), "invalid_result");
  assert.equal(errorCode(() => normalizeHistoryResult(Object.assign({}, result, { messageCount: -1 }), "session-1")), "invalid_result");
  assert.equal(errorCode(() => normalizeHistoryResult(null, "session-1")), "invalid_result");

  const filter = createUpdateFilter({ clientCapabilities: readClientCapabilities({ plan: {}, session: { configOptions: { boolean: {} } } }) });
  const replayed = result.updates.map((update) => filter(update));
  assert.equal(replayed[0].content.text, "first");
  assert.deepEqual(replayed[1].toolCallId, "tc-1");
  assert.deepEqual(replayed[2]._meta, { lody: { titleSource: "generated" } });
  assert.equal(replayed[3].content.text, "last");
});

test("history replay keeps image blocks only when they are valid and supported", () => {
  const image = Buffer.from("image-bytes").toString("base64");
  const filter = createUpdateFilter({ clientCapabilities: readClientCapabilities({ session: { configOptions: { boolean: {} } } }) });
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "image", data: image, mimeType: "image/png" } };
  const clean = filter(update);
  assert.equal(clean.content.type, "image");
  assert.equal(clean.content.data, image);
  const invalid = filter({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "", mimeType: "image/png" } });
  assert.equal(invalid, null);
});

test("steer registration rejects concurrent duplicates and clears on failure, application and turn end", () => {
  const registry = createSteerRegistry();
  registry.register("steer-1");
  assert.equal(errorCode(() => registry.register("steer-1")), "invalid_params");
  assert.equal(registry.takeApplied("steer-1"), true);
  assert.equal(registry.takeApplied("steer-1"), false);
  registry.register("steer-2");
  registry.release("steer-2");
  registry.register("steer-2");
  assert.equal(registry.takeApplied("steer-2"), true);
  registry.register("steer-3");
  registry.clear();
  assert.equal(registry.takeApplied("steer-3"), false);
  assert.equal(registry.has("steer-3"), false);
});

test("steer requests and outcomes keep the installed Lody protocol shape", () => {
  const parsed = parseSteerParams({ sessionId: "session-1", steerId: "steer-1", prompt: [{ type: "text", text: "额外指令" }] }, BLOCKS);
  assert.deepEqual(parsed, { sessionId: "session-1", steerId: "steer-1", blocks: [{ type: "text", text: "额外指令" }] });
  assert.equal(errorCode(() => parseSteerParams({ sessionId: "session-1", steerId: "", prompt: [{ type: "text", text: "x" }] }, BLOCKS)), "invalid_params");
  assert.equal(errorCode(() => parseSteerParams({ sessionId: "session-1", steerId: "steer-1", prompt: [] }, BLOCKS)), "invalid_params");
  assert.equal(errorCode(() => parseSteerParams({ sessionId: "session-1", steerId: "steer-1", prompt: [{ type: "image", data: "AA==", mimeType: "image/png" }] }, NO_BLOCKS)), "invalid_params");
  assert.deepEqual(normalizeSteerOutcome({ outcome: "injected", extra: "drop" }), { outcome: "injected" });
  assert.deepEqual(normalizeSteerOutcome({ outcome: "failed" }), { outcome: "failed" });
  assert.equal(errorCode(() => normalizeSteerOutcome({ outcome: "maybe" })), "invalid_result");
  assert.equal(errorCode(() => normalizeSteerOutcome(null)), "invalid_result");
});

test("subagent cancel and goal requests validate action-specific fields", () => {
  assert.deepEqual(parseSubagentCancelParams({ sessionId: "session-1", taskId: "task-1" }), { sessionId: "session-1", taskId: "task-1" });
  assert.deepEqual(parseSubagentCancelParams({ sessionId: "session-1", taskId: "task-1", reason: "user" }), { sessionId: "session-1", taskId: "task-1", reason: "user" });
  assert.equal(errorCode(() => parseSubagentCancelParams({ sessionId: "session-1" })), "invalid_params");
  assert.equal(errorCode(() => parseSubagentCancelParams({ sessionId: "session-1", taskId: "" })), "invalid_params");
  assert.equal(errorCode(() => parseSubagentCancelParams({ sessionId: "session-1", taskId: "task-1", reason: 5 })), "invalid_params");

  assert.deepEqual(parseGoalParams({ sessionId: "session-1", action: "clear" }), { sessionId: "session-1", action: "clear" });
  assert.deepEqual(parseGoalParams({ sessionId: "session-1", action: "pause" }), { sessionId: "session-1", action: "pause" });
  assert.equal(errorCode(() => parseGoalParams({ sessionId: "session-1", action: "set", objective: "x" })), "invalid_params");
  assert.equal(errorCode(() => parseGoalParams({ sessionId: "session-1", action: "resume" })), "invalid_params");
  assert.equal(errorCode(() => parseGoalParams({ sessionId: "session-1", action: "pause", objective: "x" })), "invalid_params");
  assert.equal(errorCode(() => parseGoalParams({ sessionId: "session-1", action: "explode" })), "invalid_params");

  assert.deepEqual(normalizeGoalResult({ goal: null }), { goal: null });
  assert.deepEqual(
    normalizeGoalResult({ goal: { objective: "ship it", status: "active", tokenBudget: null, tokensUsed: 3, evil: "drop" }, extra: "drop" }),
    { goal: { objective: "ship it", status: "active", tokenBudget: null, tokensUsed: 3 } }
  );
  assert.equal(errorCode(() => normalizeGoalResult({ goal: { objective: 5, status: "active" } })), "invalid_result");
  assert.equal(errorCode(() => normalizeGoalResult({ goal: { objective: "x", status: "unknown" } })), "invalid_result");
  assert.equal(errorCode(() => normalizeGoalResult({ goal: { objective: "x", status: "active", tokensUsed: -1 } })), "invalid_result");
});

test("prompt goal control meta maps set and resume to explicit goal actions", () => {
  assert.equal(parseGoalControlMeta(undefined), null);
  assert.deepEqual(parseGoalControlMeta({ version: 1, action: "resume" }), { action: "resume" });
  assert.deepEqual(parseGoalControlMeta({ version: 1, action: "set", objective: "  ship it  " }), { action: "set", objective: "ship it" });
  assert.equal(errorCode(() => parseGoalControlMeta({ version: 2, action: "resume" })), "invalid_params");
  assert.equal(errorCode(() => parseGoalControlMeta({ version: 1, action: "set" })), "invalid_params");
  assert.equal(errorCode(() => parseGoalControlMeta({ version: 1, action: "resume", objective: "x" })), "invalid_params");
  assert.deepEqual(parseGoalControlMeta({ version: 1, action: "pause" }), { action: "pause" });
});

test("permission requests bind the ACP session and responses must use an offered option", () => {
  const request = normalizePermissionRequest(
    {
      toolCall: {
        toolCallId: "tc-1",
        title: "Run",
        kind: "execute",
        status: "pending",
        rawInput: { cmd: "ls" },
        content: [
          { type: "content", content: { type: "text", text: "output" } },
          { type: "diff", path: "src/a.mjs", newText: "next", oldText: "prev" },
        ],
        locations: [{ path: "/work/src/a.mjs", line: 3, evil: "drop" }],
        _meta: { lody: { subagentRunId: "run-1" } },
        evil: "drop",
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once", extra: "drop" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    },
    "session-1"
  );
  assert.equal(request.sessionId, "session-1");
  assert.deepEqual(request.toolCall, {
    toolCallId: "tc-1",
    title: "Run",
    kind: "execute",
    status: "pending",
    rawInput: { cmd: "ls" },
    content: [
      { type: "content", content: { type: "text", text: "output" } },
      { type: "diff", path: "src/a.mjs", newText: "next", oldText: "prev" },
    ],
    locations: [{ path: "/work/src/a.mjs", line: 3 }],
    _meta: { lody: { subagentRunId: "run-1" } },
  });
  assert.deepEqual(request.options, [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
  ]);
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { title: "x" }, options: [{ optionId: "a", name: "a", kind: "allow_once" }] }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { toolCallId: "t", title: "x" }, options: [{ optionId: "a", name: "a", kind: "allow_once" }, { optionId: "a", name: "a", kind: "reject_once" }] }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { toolCallId: "t", title: "x" }, options: [{ optionId: "a", name: "a", kind: "other" }] }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { toolCallId: "t", title: "x", content: [{ type: "bogus" }] }, options: [{ optionId: "a", name: "a", kind: "allow_once" }] }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { toolCallId: "t", title: "x", locations: [{ path: 1 }] }, options: [{ optionId: "a", name: "a", kind: "allow_once" }] }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizePermissionRequest({ toolCall: { toolCallId: "t", title: "x", _meta: "bad" }, options: [{ optionId: "a", name: "a", kind: "allow_once" }] }, "s")), "invalid_params");

  const offered = new Set(["allow_once", "reject_once"]);
  assert.deepEqual(normalizePermissionResponse({ outcome: { outcome: "selected", optionId: "allow_once" } }, offered), { outcome: { outcome: "selected", optionId: "allow_once" } });
  assert.deepEqual(normalizePermissionResponse({ outcome: { outcome: "cancelled" } }, offered), { outcome: { outcome: "cancelled" } });
  assert.equal(errorCode(() => normalizePermissionResponse({ outcome: { outcome: "selected", optionId: "root" } }, offered)), "invalid_result");
  assert.equal(errorCode(() => normalizePermissionResponse({}, offered)), "invalid_result");
});

test("elicitation is form-only, binds the session and validates answer content", () => {
  const params = normalizeElicitationParams(
    {
      params: {
        mode: "form",
        message: "Pick",
        requestedSchema: { type: "object", properties: { a: { type: "string", title: "A" } }, required: ["a"] },
        toolCallId: "tc-1",
        _meta: { lody: { elicitation: { version: 1 } } },
        evil: "drop",
      },
      signal: null,
    },
    "session-1"
  );
  assert.equal(params.sessionId, "session-1");
  assert.equal(params.mode, "form");
  assert.equal(params.message, "Pick");
  assert.equal(params.toolCallId, "tc-1");
  assert.deepEqual(params._meta, { lody: { elicitation: { version: 1 } } });
  assert.equal("evil" in params, false);
  assert.equal(errorCode(() => normalizeElicitationParams({ params: { mode: "url", message: "x", requestedSchema: {} } }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizeElicitationParams({ params: { mode: "form", message: "x" } }, "s")), "invalid_params");
  assert.equal(errorCode(() => normalizeElicitationParams({ params: { mode: "form", message: "", requestedSchema: {} } }, "s")), "invalid_params");

  assert.deepEqual(normalizeElicitationResponse({ action: "accept", content: { a: "value", b: 2, c: true, d: ["x"] } }), { action: "accept", content: { a: "value", b: 2, c: true, d: ["x"] } });
  assert.deepEqual(normalizeElicitationResponse({ action: "decline" }), { action: "decline" });
  assert.deepEqual(normalizeElicitationResponse({ action: "cancel" }), { action: "cancel" });
  assert.equal(errorCode(() => normalizeElicitationResponse({ action: "accept", content: { a: { nested: 1 } } })), "invalid_result");
  assert.equal(errorCode(() => normalizeElicitationResponse({ action: "other" })), "invalid_result");
});

test("session config validates permission_mode and plan_mode without weakening defaults", () => {
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, configOptionValues: { permission_mode: "auto", plan_mode: true } }), {
    permission_mode: "auto",
    plan_mode: true,
  });
  assert.deepEqual(normalizeLodySessionConfig({ version: 1, modelId: "m-1", configOptionValues: { permission_mode: "deny" } }), {
    model: "m-1",
    permission_mode: "deny",
  });
  assert.throws(() => normalizeLodySessionConfig({ version: 1, configOptionValues: { permission_mode: "total-access" } }), /permission_mode/);
  assert.throws(() => normalizeLodySessionConfig({ version: 1, configOptionValues: { plan_mode: "yes" } }), /plan_mode/);
  assert.throws(() => normalizeLodySessionConfig({ version: 1, modelId: "m-1", configOptionValues: { model: "m-2" } }), /conflicts/);
  assert.equal(PERMISSION_MODES.has("ask"), true);
  assert.equal(PERMISSION_MODES.has("auto"), true);
  assert.equal(PERMISSION_MODES.has("deny"), true);
  assert.equal(PERMISSION_MODES.has("full-access"), false);
});

test("available commands keep built-ins first and drop invalid or duplicate backend entries", () => {
  const base = [
    { name: "tools", description: "List tools available in this session" },
    { name: "tool", description: "Call a session tool with JSON arguments", input: { hint: "<tool-name> [json-object-arguments]" } },
  ];
  const merged = projectAvailableCommands(base, [
    { name: "compact", description: "Compact history" },
    { name: "tools", description: "duplicate" },
    { name: "bad" },
    { name: "empty", description: 5 },
  ]);
  assert.deepEqual(merged, [
    { name: "tools", description: "List tools available in this session" },
    { name: "tool", description: "Call a session tool with JSON arguments", input: { hint: "<tool-name> [json-object-arguments]" } },
    { name: "compact", description: "Compact history" },
  ]);
  assert.deepEqual(projectAvailableCommands(base, null), base);
});

test("client capabilities expose elicitation only when the host advertises the form", () => {
  assert.equal(readClientCapabilities({ elicitation: { form: {} } }).elicitation, true);
  assert.equal(readClientCapabilities({ elicitation: { url: {} } }).elicitation, false);
  assert.equal(readClientCapabilities({}).elicitation, false);
  assert.equal(readClientCapabilities({ _meta: { lody: { elicitation: { version: 1 } } } }).elicitation, true);
  assert.equal(readClientCapabilities({ _meta: { lody: { elicitation: { version: 2 } } } }).elicitation, false);
});

test("history read params reject missing or non-string session ids", () => {
  assert.deepEqual(parseHistoryReadParams({ sessionId: "session-1" }), { sessionId: "session-1" });
  assert.equal(errorCode(() => parseHistoryReadParams({})), "invalid_params");
  assert.equal(errorCode(() => parseHistoryReadParams({ sessionId: 7 })), "invalid_params");
  assert.equal(errorCode(() => parseHistoryReadParams({ sessionId: "" })), "invalid_params");
});

test("goal snapshot metadata distinguishes missing, explicit clear and invalid values", () => {
  assert.deepEqual(normalizeGoalSnapshot(undefined), { present: false, valid: false, value: null });
  assert.deepEqual(normalizeGoalSnapshot(null), { present: true, valid: true, value: null });
  const paused = normalizeGoalSnapshot({ objective: "ship it", status: "paused", tokenBudget: null, tokensUsed: 3, evil: "drop" });
  assert.equal(paused.present, true);
  assert.equal(paused.valid, true);
  assert.deepEqual(paused.value, { objective: "ship it", status: "paused", tokenBudget: null, tokensUsed: 3 });
  assert.equal(normalizeGoalSnapshot({ objective: "ship it", status: "bogus" }).valid, false);
  assert.equal(normalizeGoalSnapshot({ objective: 5, status: "active" }).valid, false);
  assert.equal(normalizeGoalSnapshot({ objective: "ship it", status: "active", tokensUsed: -1 }).valid, false);
  assert.equal(normalizeGoalSnapshot([]).valid, false);
  assert.equal(normalizeGoalSnapshot("goal").valid, false);
});

test("session_info_update keeps goal snapshots, clears and titleSource together without passing arbitrary metadata", () => {
  const filter = createUpdateFilter({ clientCapabilities: readClientCapabilities({ session: { configOptions: { boolean: {} } } }) });
  const paused = filter({
    sessionUpdate: "session_info_update",
    title: "Title",
    _meta: { lody: { titleSource: "generated", goal: { objective: "ship it", status: "paused", tokensUsed: 2, evil: "drop" } } },
  });
  assert.deepEqual(paused._meta, { lody: { titleSource: "generated", goal: { objective: "ship it", status: "paused", tokensUsed: 2 } } });
  assert.equal(paused.title, "Title");

  const cleared = filter({ sessionUpdate: "session_info_update", _meta: { lody: { goal: null } } });
  assert.deepEqual(cleared._meta, { lody: { goal: null } });

  const invalid = filter({ sessionUpdate: "session_info_update", _meta: { lody: { titleSource: "generated", goal: { objective: "ship it", status: "bogus" } } } });
  assert.deepEqual(invalid._meta, { lody: { titleSource: "generated" } });

  const arbitrary = filter({ sessionUpdate: "session_info_update", _meta: { lody: { goal: { objective: "ship it", status: "active" }, evil: "x" } } });
  assert.deepEqual(arbitrary._meta, { lody: { goal: { objective: "ship it", status: "active" } } });
  const foreign = filter({ sessionUpdate: "session_info_update", _meta: { lody: { goal: null }, other: { goal: null } } });
  assert.equal("_meta" in foreign, false);

  const none = filter({ sessionUpdate: "session_info_update", title: "Title" });
  assert.equal("_meta" in none, false);
});

test("session operation gate is bidirectional, token-owned and per-session", () => {
  const gate = createSessionOpGate();
  const readToken = gate.beginHistory("session-1");
  assert.equal(errorCode(() => gate.beginOpen("session-1")), "session_conflict");
  assert.equal(gate.isReading("session-1"), true);
  assert.equal(gate.isOpening("session-1"), false);
  gate.end(readToken);
  assert.equal(gate.isReading("session-1"), false);

  const openToken = gate.beginOpen("session-1");
  assert.equal(errorCode(() => gate.beginHistory("session-1")), "session_conflict");
  assert.equal(gate.isOpening("session-1"), true);
  assert.equal(gate.isReading("session-1"), false);

  const otherToken = gate.beginHistory("session-2");
  assert.equal(gate.isReading("session-2"), true);
  gate.end(openToken);
  assert.equal(gate.isOpening("session-1"), false);
  gate.end({ kind: "history", sessionId: "session-1" });
  assert.equal(gate.isReading("session-2"), true);
  gate.end(otherToken);
  assert.equal(gate.isReading("session-2"), false);
  assert.equal(gate.isReading("session-1"), false);
});

test("open initial config defaults permission to ask and rejects unsupported plan mode before side effects", () => {
  const base = { permissionMode: true, planMode: false, client: false, extensions: new Set(), history: false };
  assert.deepEqual(buildOpenInitialConfig({ model: "m-1", reasoning_effort: "high" }, base), {
    model: "m-1",
    reasoning_effort: "high",
    permission_mode: "ask",
  });
  assert.deepEqual(buildOpenInitialConfig({ permission_mode: "deny" }, base), { permission_mode: "deny" });
  assert.deepEqual(buildOpenInitialConfig({}, { permissionMode: false, planMode: false, client: false, extensions: new Set(), history: false }), {});
  assert.equal(errorCode(() => buildOpenInitialConfig({ plan_mode: true }, base)), "invalid_params");
  assert.equal(errorCode(() => buildOpenInitialConfig({ permission_mode: "auto", plan_mode: true }, base)), "invalid_params");
  const withPlan = { ...base, planMode: true };
  assert.deepEqual(buildOpenInitialConfig({ permission_mode: "auto", plan_mode: false }, withPlan), { permission_mode: "auto", plan_mode: false });
});

test("steer applied forwarding consumes only the owning session's registered steer", () => {
  const registry = createSteerRegistry();
  registry.register("steer-1");
  assert.deepEqual(
    sanitizeSteerApplied({ sessionId: "session-1", steerId: "steer-1", extra: "drop" }, "session-1", registry),
    { sessionId: "session-1", steerId: "steer-1" }
  );
  assert.equal(sanitizeSteerApplied({ sessionId: "session-2", steerId: "steer-1" }, "session-1", registry), null);
  assert.equal(sanitizeSteerApplied({ sessionId: "session-1", steerId: "steer-1" }, "session-1", registry), null);
  registry.register("steer-2");
  assert.equal(sanitizeSteerApplied({ sessionId: "session-1", steerId: "" }, "session-1", registry), null);
  assert.equal(sanitizeSteerApplied({ sessionId: "session-1", steerId: 7 }, "session-1", registry), null);
  assert.equal(sanitizeSteerApplied("bad", "session-1", registry), null);
  assert.equal(sanitizeSteerApplied({ sessionId: "session-1", steerId: "steer-2" }, "session-1", null), null);
});


test("subagent lifecycle and cancel are projected only where the independent task entry exists", () => {
  const almaserver = { host: "127.0.0.1", port: 23001 };
  const cli = createCliBackend(almaserver);
  const cliSupport = readLodySupport(cli);
  assert.equal(cliSupport.extensions.has("subagents"), true);
  assert.equal(cliSupport.extensions.has("steering"), false);
  const negotiatedEvents = readClientCapabilities({ _meta: { lody: { subagentEvents: { version: 1 } } } });
  const caps = backendCapabilities(cli, negotiatedEvents, cliSupport);
  assert.deepEqual(caps._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
  assert.deepEqual(caps._meta.lody.subagentEvents, { version: 1 });
  assert.equal("steering" in caps._meta.lody, false);
  const noEvents = backendCapabilities(cli, readClientCapabilities({}), cliSupport);
  assert.deepEqual(noEvents._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
  assert.equal("subagentEvents" in noEvents._meta.lody, false);

  const library = createAlmaBackend(almaserver);
  const librarySupport = readLodySupport(library);
  assert.equal(librarySupport.extensions.has("subagents"), false);
  assert.equal("subagents" in library.agentCapabilities._meta.lody, false);
  assert.equal("subagents" in backendCapabilities(library, negotiatedEvents, librarySupport)._meta.lody, false);

  const optIn = createAlmaBackend({ ...almaserver, turnCapabilities: { cancelSubagent: true } });
  assert.deepEqual(optIn.agentCapabilities._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
  assert.equal(readLodySupport(optIn).extensions.has("subagents"), true);
});

test("subagent event projection binds the parent session and keeps v1 snapshots", () => {
  const registry = createSubagentTaskRegistry({
    sessionId: "session-1",
    now: () => 1700000000000,
    makeId: () => "run-a",
  });
  const run = registry.start({ modelId: "prov-1:model-a", reasoningEffort: "high" });
  const running = registry.runningEvent(run.runId);
  assert.deepEqual(sanitizeSubagentEvent(running, "session-1"), running);
  assert.equal(sanitizeSubagentEvent(running, "session-2"), null);
  assert.equal(sanitizeSubagentEvent({ ...running, version: 2 }, "session-1"), null);
  assert.equal(sanitizeSubagentEvent({ ...running, runId: "" }, "session-1"), null);
  assert.equal(sanitizeSubagentEvent({ ...running, type: "unknown" }, "session-1"), null);
  assert.equal(sanitizeSubagentEvent({ ...running, snapshot: "nope" }, "session-1"), null);
  assert.equal(sanitizeSubagentEvent({ version: 1, sessionId: "session-1", runId: "task-x", type: "progress", progress: { summary: "working" } }, "session-1").type, "progress");
  assert.deepEqual(
    sanitizeSubagentEvent(
      { version: 1, sessionId: "session-1", runId: "task-x", type: "output", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } },
      "session-1"
    ),
    { version: 1, sessionId: "session-1", runId: "task-x", type: "output", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } }
  );
  const settled = registry.settle(run.runId, "completed");
  assert.equal(settled.event.snapshot.state, "completed");
  assert.deepEqual(sanitizeSubagentEvent(settled.event, "session-1"), settled.event);
  assert.equal(sanitizeSubagentEvent(null, "session-1"), null);
  assert.equal(sanitizeSubagentEvent(running, ""), null);
  const plainFilter = createUpdateFilter({ clientCapabilities: readClientCapabilities({}) });
  assert.deepEqual(plainFilter({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "可见回答" } }), {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "可见回答" },
  });
});

test("session events follow the current open record and prompt replacement", () => {
  const record = { id: "session-1", closed: false, activePrompt: null };
  const prompt = { finished: false, cancelled: false };
  const otherPrompt = { finished: false, cancelled: false };
  assert.equal(sessionEventAllowed({ record, current: record, prompt: null }), true);
  assert.equal(sessionEventAllowed({ record: null, current: undefined, prompt: null }), true);
  assert.equal(sessionEventAllowed({ record: undefined, current: undefined, prompt: null }), true);
  record.activePrompt = prompt;
  assert.equal(sessionEventAllowed({ record, current: record, prompt }), true);
  assert.equal(sessionEventAllowed({ record, current: record, prompt: null }), true);
  assert.equal(sessionEventAllowed({ record, current: record, prompt: otherPrompt }), false);
  prompt.finished = true;
  assert.equal(sessionEventAllowed({ record, current: record, prompt }), false);
  record.activePrompt = otherPrompt;
  assert.equal(sessionEventAllowed({ record, current: record, prompt: otherPrompt }), true);
  otherPrompt.cancelled = true;
  otherPrompt.controller = { signal: { aborted: true } };
  assert.equal(sessionEventAllowed({ record, current: record, prompt: otherPrompt }), true);

  const closed = { id: "session-2", closed: true, activePrompt: null };
  assert.equal(sessionEventAllowed({ record: closed, current: closed, prompt: null }), false);
  const removed = { id: "session-3", closed: false, activePrompt: null };
  assert.equal(sessionEventAllowed({ record: removed, current: undefined, prompt: null }), false);
  const oldRecord = { id: "session-4", closed: false, activePrompt: null };
  const newRecord = { id: "session-4", closed: false, activePrompt: null };
  assert.equal(sessionEventAllowed({ record: oldRecord, current: newRecord, prompt: null }), false);
  assert.equal(sessionEventAllowed({ record: newRecord, current: newRecord, prompt: null }), true);
  assert.throws(() => sessionEventAllowed(null), TypeError);
});

test("a queued session event is rechecked before writing after close or replacement", () => {
  const record = { id: "session-1", closed: false, activePrompt: null };
  assert.equal(sessionEventAllowed({ record, current: record, prompt: null }), true);
  record.closed = true;
  assert.equal(sessionEventAllowed({ record, current: record, prompt: null }), false);
  const oldRecord = { id: "session-2", closed: false, activePrompt: null };
  const current = oldRecord;
  assert.equal(sessionEventAllowed({ record: oldRecord, current, prompt: null }), true);
  const replacement = { id: "session-2", closed: false, activePrompt: null };
  assert.equal(sessionEventAllowed({ record: oldRecord, current: replacement, prompt: null }), false);
  const prompt = { finished: false };
  const waiting = { id: "session-3", closed: false, activePrompt: prompt };
  assert.equal(sessionEventAllowed({ record: waiting, current: waiting, prompt }), true);
  waiting.activePrompt = { finished: false };
  assert.equal(sessionEventAllowed({ record: waiting, current: waiting, prompt }), false);
});
