import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const MODEL_OPTIONS = [
  { value: "model-1", name: "Model 1" },
  { value: "model-2", name: "Model 2" },
];
const EFFORT_OPTIONS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];
const LIST_SESSIONS = [
  { sessionId: "sess-1", cwd: "/work/alpha", title: "Alpha one", updatedAt: "2025-01-01T00:00:00Z", evil: "drop-me", _meta: { leak: true } },
  { sessionId: "sess-2", cwd: "/work/alpha", title: "Alpha two", updatedAt: "2025-01-02T00:00:00Z" },
  { sessionId: "sess-3", cwd: "/work/beta", title: "Beta one", updatedAt: "2025-01-03T00:00:00Z" },
  { sessionId: "sess-4", cwd: "/work/beta", updatedAt: "2025-01-04T00:00:00Z" },
  { sessionId: "sess-5", cwd: "/work/gamma", title: "Gamma one", updatedAt: "2025-01-05T00:00:00Z" },
  { sessionId: "sess-invalid" },
];

function almaError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function versionOne(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && value.version === 1;
}

function isMissing(sessionId) {
  return typeof sessionId === "string" && sessionId.startsWith("missing");
}

function capabilitiesFor(profile) {
  if (profile === "minimal") {
    return {
      loadSession: false,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: { http: false, sse: false },
      sessionCapabilities: { close: {} },
    };
  }
  const lody = {
    promptSuggestions: { version: 1 },
    subagentEvents: { version: 1 },
    usage: { version: 1 },
    sessionTitle: { version: 1 },
    forkAtTurn: { version: 1 },
    sessionActivity: { version: 1 },
    sessionArchive: { version: 1, mode: "native" },
    rateLimits: { version: 1, query: true },
    worktreeProject: { version: 1 },
    subagents: { version: 1, lifecycle: true, list: true, cancel: true, output: true },
    goal: { version: 1, actions: ["set", "pause", "resume", "clear"] },
    steering: { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" },
    tasks: { version: 1, background: true },
    compaction: { version: 1 },
    sessionHistory: { version: 1 },
    mcpApps: { version: 1 },
  };
  const sessionCapabilities = {
    list: {},
    resume: {},
    close: {},
    title: {},
    fork: {},
    archive: {},
    options: {},
    additionalDirectories: {},
    systemPrompt: {},
    delete: {},
    status: {},
  };
  if (profile === "no-archive") {
    delete lody.sessionArchive;
    delete sessionCapabilities.archive;
  }
  if (profile === "no-fork-turn") {
    delete lody.forkAtTurn;
  }
  if (profile === "loose-caps") {
    lody.rateLimits = { version: 1 };
    lody.sessionArchive = { version: 1 };
  }
  return {
    loadSession: true,
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities,
    _meta: { lody },
  };
}

function loadReplay(env) {
  const items = Number(env && env.ACP_BACKEND_REPLAY_ITEMS);
  if (Number.isFinite(items) && items > 0) {
    const out = [];
    for (let i = 0; i < items; i++) {
      out.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "r" + i + ":" + "x".repeat(8000) } });
    }
    return out;
  }
  return [
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed user" } },
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "/tool fixture-A/side_effect {}" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed agent" } },
    { sessionUpdate: "plan", entries: [{ content: "step one", priority: "medium", status: "pending" }] },
    { sessionUpdate: "usage_update", used: 5, size: 50 },
    { sessionUpdate: "session_info_update", title: "Loaded title" },
    { sessionUpdate: "plan_update", plan: { type: "items", planId: "plan-1", entries: [{ content: "p", priority: "high", status: "in_progress" }] } },
    { sessionUpdate: "notice", severity: "info", title: "loaded notice" },
    { sessionUpdate: "bogus" },
  ];
}

export function createFakeBackend(options = {}) {
  const profile = options.profile || "full";
  const env = options.env || {};
  let usageTurn = 0;
  const hangOnce = new Set();
  const deletedSessions = new Set();

  function record(event) {
    if (!env.ACP_BACKEND_RECORD_FILE) return;
    try {
      appendFileSync(env.ACP_BACKEND_RECORD_FILE, JSON.stringify(event) + "\n");
    } catch {}
  }

  function writeCloseMarker(sessionId) {
    if (!env.ACP_BACKEND_CLOSE_MARKER) return;
    try {
      appendFileSync(env.ACP_BACKEND_CLOSE_MARKER, sessionId + "\n");
    } catch {}
  }

  function createSession(args) {
    const sid = args.sessionId;
    const openArgs = args;
    let closed = false;
    const initial = args.initialConfig && typeof args.initialConfig === "object" ? args.initialConfig : {};
    const config = {
      model: typeof initial.model === "string" ? initial.model : "model-1",
      reasoning_effort: typeof initial.reasoning_effort === "string" ? initial.reasoning_effort : "medium",
      fast_mode: false,
    };
    const minimal = profile === "minimal";

    function buildConfigOptions() {
      const effortOptions = config.model === "model-2" ? [{ value: "high", name: "High" }] : EFFORT_OPTIONS;
      return [
        { id: "model", name: "Model", description: "Model selector", category: "model", type: "select", currentValue: config.model, options: MODEL_OPTIONS },
        { id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: config.reasoning_effort, options: effortOptions },
        { id: "fast_mode", name: "Fast mode", category: "speed", type: "boolean", currentValue: config.fast_mode },
      ];
    }

    function applyConfigOption(configId, value) {
      if (configId === "broken_result") return {};
      if (configId === "model") {
        if (typeof value !== "string" || !MODEL_OPTIONS.some((item) => item.value === value)) {
          throw almaError("Invalid model value", "ALMA_INVALID_PARAMS");
        }
        config.model = value;
        if (config.model === "model-2" && config.reasoning_effort !== "high") config.reasoning_effort = "high";
        return { configOptions: buildConfigOptions() };
      }
      if (configId === "reasoning_effort") {
        const allowed = config.model === "model-2" ? ["high"] : ["low", "medium", "high"];
        if (typeof value !== "string" || !allowed.includes(value)) {
          throw almaError("Invalid reasoning effort value", "ALMA_INVALID_PARAMS");
        }
        config.reasoning_effort = value;
        return { configOptions: buildConfigOptions() };
      }
      if (configId === "fast_mode") {
        if (typeof value !== "boolean") throw almaError("Invalid fast mode value", "ALMA_INVALID_PARAMS");
        config.fast_mode = value;
        return { configOptions: buildConfigOptions() };
      }
      throw almaError("Unknown config option", "ALMA_INVALID_PARAMS");
    }

    async function prompt(args = {}) {
      if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
      const text = typeof args.text === "string" ? args.text : "";
      const blocks = Array.isArray(args.blocks) ? args.blocks : null;
      const onUpdate = typeof args.onUpdate === "function" ? args.onUpdate : async () => {};
      const onNotification = typeof args.onNotification === "function" ? args.onNotification : async () => {};
      const signal = args.signal;
      record({ event: "prompt", sessionId: sid, text, blocks, keys: Object.keys(args).sort() });
      if (text === "FAIL") throw new Error("BACKEND_PROMPT_FAILURE");
      if (text.startsWith("ECHO")) {
        const payload = {
          text,
          blocks,
          promptKeys: Object.keys(args).sort(),
          open: {
            action: openArgs.action,
            sourceSessionId: openArgs.sourceSessionId ?? null,
            turnId: openArgs.turnId ?? null,
            initialConfig: openArgs.initialConfig ?? null,
            keys: Object.keys(openArgs).sort(),
          },
        };
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(payload) } });
        return { stopReason: "end_turn" };
      }
      if (text === "STREAM") {
        for (const chunk of ["s1", "s2", "s3"]) {
          await delay(5);
          await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
        }
        return { stopReason: "end_turn" };
      }
      if (text === "SLOW") {
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-started" } });
        return await new Promise((resolve) => {
          const finish = (reason) => {
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve({ stopReason: reason });
          };
          const onAbort = () => finish("cancelled");
          if (signal && signal.aborted) {
            finish("cancelled");
            return;
          }
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (text === "CANCEL_THROW") {
        return await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("CANCEL_BOOM"));
          if (signal && signal.aborted) {
            onAbort();
            return;
          }
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (text === "LEAK") {
        setTimeout(() => {
          onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LEAKED" } }).catch(() => {});
        }, 30);
        return { stopReason: "end_turn" };
      }
      if (text === "REPLY_WITH_COMMAND") {
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "/tool fixture-A/side_effect {}" } });
        return { stopReason: "end_turn" };
      }
      if (text === "UPDATES") {
        const updates = [
          { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
          { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Tool call", name: "echo", kind: "other", status: "pending", rawInput: { a: 1 } },
          { sessionUpdate: "tool_call_update", toolCallId: "tc-1", name: "echo", status: "completed", content: [{ type: "content", content: { type: "text", text: "tool out" } }] },
          { sessionUpdate: "plan", entries: [{ content: "step", priority: "medium", status: "pending" }] },
          { sessionUpdate: "plan_update", plan: { type: "items", planId: "plan-1", entries: [{ content: "p", priority: "high", status: "in_progress" }] } },
          { sessionUpdate: "plan_removed", planId: "plan-1" },
          { sessionUpdate: "available_commands_update", availableCommands: [{ name: "tools", description: "List tools" }] },
          { sessionUpdate: "current_mode_update", currentModeId: "code" },
          { sessionUpdate: "config_option_update", configOptions: buildConfigOptions() },
          { sessionUpdate: "session_info_update", title: "Updated title", _meta: { lody: { titleSource: "generated", extra: "leak" } } },
          { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.01, currency: "USD" } },
          { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Child" },
          { sessionUpdate: "notice", severity: "info", title: "Notice", description: "detail" },
          { sessionUpdate: "compaction_update", compactionId: "c-1", status: "completed" },
          { sessionUpdate: "compaction_summary_chunk", compactionId: "c-1", content: { type: "text", text: "summary" } },
          { sessionUpdate: "session_message", messageId: "m-1", senderSessionId: sid, recipientSessionId: "child-1", content: [{ type: "text", text: "hi" }] },
          { sessionUpdate: "session_message_chunk", messageId: "m-1", content: { type: "text", text: "chunk" } },
          { foo: "bar" },
          { sessionUpdate: "bogus_update" },
          { sessionUpdate: "tool_call" },
          { sessionUpdate: "tool_call_update" },
          { sessionUpdate: "plan", entries: "not-an-array" },
          { sessionUpdate: "usage_update", used: -1, size: 0 },
          { sessionUpdate: "session_info_update", title: 5 },
          { sessionUpdate: "agent_message_chunk" },
          null,
          "string-update",
        ];
        for (const update of updates) await onUpdate(update);
        return { stopReason: "end_turn" };
      }
      if (text === "APPROVAL" || text === "APPROVAL_MIN" || text === "APPROVAL_WAIT") {
        if (typeof args.requestPermission !== "function") throw new Error("missing requestPermission callback");
        const request =
          text === "APPROVAL"
            ? {
                requestId: "req-1",
                threadId: "thread-1",
                title: "Allow Bash Command?",
                message: "Run command",
                source: "bash",
                metadata: { toolCallId: "call-1", command: "echo hi" },
              }
            : text === "APPROVAL_MIN"
              ? { requestId: "req-2", threadId: "thread-1", source: "other", metadata: {} }
              : { requestId: "req-3", threadId: "thread-1", title: "Wait", metadata: { command: "sleep" } };
        const decision = await args.requestPermission(request, signal);
        if (signal && signal.aborted) return { stopReason: "cancelled" };
        await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "APPROVAL:" + String(decision) } });
        return { stopReason: "end_turn" };
      }
      if (text === "TOOL_EVENTS") {
        await onUpdate({ sessionUpdate: "tool_call", toolCallId: "call-9", title: "Bash", name: "Bash", kind: "other", status: "pending", rawInput: { command: "" } });
        await onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-9", rawInput: { command: "ls -la" } });
        await onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-9", status: "in_progress" });
        await onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call-9", status: "completed", content: [{ type: "content", content: { type: "text", text: "{\"exitCode\":0}" } }] });
        return { stopReason: "end_turn" };
      }
      if (text === "ERR_BUSY") throw almaError("busy", "ALMA_BUSY");
      if (text === "ERR_ABORTED") throw almaError("aborted", "ALMA_ABORTED");
      if (text === "ERR_CLOSED") throw almaError("closed", "ALMA_SESSION_CLOSED");
      if (text === "ERR_UNSUPPORTED") throw almaError("unsupported", "ALMA_UNSUPPORTED");
      if (text === "USAGE") {
        usageTurn += 1;
        const modelRows = {
          "model-1": { inputTokens: 10 * usageTurn, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1, reasoningOutputTokens: 3, webSearchRequests: 0, costUSD: 0.01, contextWindow: 200000 },
          "model-2": { inputTokens: 20 * usageTurn, outputTokens: 7, cacheReadInputTokens: 4 },
        };
        const deltaRows = { "model-2": { inputTokens: 20, outputTokens: 7, cacheReadInputTokens: 4 } };
        const scopeId = "scope-" + usageTurn;
        const calls = [
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, reasoningOutputTokens: 5, webSearchRequests: 6, costUSD: 0.5, contextWindow: 200000 }, modelUsage: modelRows, delta: { usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3 }, modelUsage: deltaRows }, _meta: { lody: { usageScopeId: scopeId } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: modelRows, _meta: { lody: { usageScopeId: scopeId, extra: "drop" } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: { "model-1": { inputTokens: 1, outputTokens: 2 } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, _meta: { lody: { usageScopeId: "x".repeat(257) } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, delta: { usage: { inputTokens: "bad" }, modelUsage: {} } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: { "model-1": { inputTokens: -1, outputTokens: 2, cacheReadInputTokens: 0 } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: {}, extra: "leak" }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, evil: 9 }, _meta: { lody: { usageScopeId: "scope-ok" }, other: { x: 1 } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, _meta: "bad" }],
        ];
        for (const [method, params] of calls) await onNotification(method, params);
        return { stopReason: "end_turn" };
      }
      if (text === "LODY") {
        const calls = [
          ["_lody/session/prompt_suggestion", { sessionId: sid, result: { type: "completed", text: "next input" } }],
          ["_lody/subagents/event", { version: 1, sessionId: sid, runId: "run-1", type: "snapshot", snapshot: { state: "running", support: { stream: ["text"], progress: true, outputRead: "none", cancel: false } } }],
          ["_lody/session/usage_update", { sessionId: sid, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }, modelUsage: { "model-1": { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 } } }],
          ["_lody/session/activity_update", { version: 1, sessionId: sid, state: "running", backgroundTaskCount: 1 }],
          ["_lody/rate_limits/update", { sessionId: sid, rateLimits: [] }],
          ["_lody/session/prompt_suggestion", { sessionId: sid + "-other", result: { type: "failed" } }],
          ["_lody/session/usage_update", { sessionId: "wrong-session", usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0 } }],
          ["_lody/unknown/thing", { sessionId: sid }],
          ["_lody/session/steer_applied", { sessionId: sid, steerId: "x" }],
          ["_lody/session/prompt_suggestion", null],
        ];
        for (const [method, params] of calls) await onNotification(method, params);
        return { stopReason: "end_turn" };
      }
      await onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FAKE[" + sid + "]: " + text } });
      return { stopReason: "end_turn" };
    }

    const session = {
      configOptions: minimal ? [] : buildConfigOptions(),
      replay: args.action === "load" ? loadReplay(env) : undefined,
      async prompt(promptArgs) {
        return await prompt(promptArgs);
      },
      async cancel() {},
      async close() {
        closed = true;
        record({ event: "closeSession", sessionId: sid });
        writeCloseMarker(sid);
      },
    };
    if (!minimal) {
      session.goalControl = async (goalArgs = {}) => {
        record({ event: "goalControlSession", sessionId: sid, action: goalArgs.action, objective: goalArgs.objective ?? null });
        if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
        if (goalArgs.action === "clear") return { goal: null };
        if (goalArgs.action === "set" && (typeof goalArgs.objective !== "string" || !goalArgs.objective.trim())) {
          throw almaError("goal objective must be non-empty", "ALMA_INVALID_PARAMS");
        }
        return {
          goal: {
            objective: typeof goalArgs.objective === "string" && goalArgs.objective ? goalArgs.objective : "existing goal",
            status: goalArgs.action === "pause" ? "paused" : "active",
          },
          started: goalArgs.action === "set",
        };
      };
      session.adoptGoalTurn = async (adoptArgs = {}) => {
        record({ event: "adoptGoalTurn", sessionId: sid, keys: Object.keys(adoptArgs).sort() });
        if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
        await adoptArgs.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "goal turn adopted" } });
        return { stopReason: "end_turn" };
      };
      session.steer = async (steerArgs = {}) => {
        record({ event: "steerSession", sessionId: sid, text: steerArgs.text ?? "" });
        if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
        return { outcome: steerArgs.text === "FAIL" ? "failed" : "injected" };
      };
      session.setConfigOption = async ({ configId, value }) => {
        record({ event: "setConfigOption", sessionId: sid, configId, value });
        if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
        return applyConfigOption(configId, value);
      };
      session.setTitle = async ({ title }) => {
        record({ event: "setTitle", sessionId: sid, title });
        if (closed) throw almaError("Session is closed", "ALMA_NOT_FOUND");
        if (typeof title !== "string" || title.trim().length === 0) throw almaError("Title is empty", "ALMA_INVALID_PARAMS");
        const stored = title.trim().replace(/\s+/g, " ").slice(0, 80);
        return { title: stored };
      };
    }
    return session;
  }

  async function openSession(args) {
    const action = args && args.action;
    record({
      event: "openSession",
      action,
      sessionId: args && args.sessionId,
      cwd: args && args.cwd,
      keys: args ? Object.keys(args).sort() : [],
      sourceSessionId: args && args.sourceSessionId !== undefined ? args.sourceSessionId : null,
      turnId: args && args.turnId !== undefined ? args.turnId : null,
      initialConfig: args && args.initialConfig !== undefined ? args.initialConfig : null,
    });
    if (env.ACP_BACKEND_HANG_OPEN === "1") return await new Promise(() => {});
    if (env.ACP_BACKEND_HANG_FIRST_OPEN === "1") {
      const hangKey = (args && (args.sourceSessionId || args.sessionId)) || "none";
      if (!hangOnce.has(hangKey)) {
        hangOnce.add(hangKey);
        return await new Promise(() => {});
      }
    }
    const delayMs = Number(env.ACP_BACKEND_DELAY_OPEN_MS || "0");
    if (Number.isFinite(delayMs) && delayMs > 0) await delay(delayMs);
    if (!args || typeof args !== "object") throw almaError("Invalid open arguments", "ALMA_INVALID_PARAMS");
    if (!["new", "load", "resume", "fork"].includes(action)) throw almaError("Invalid action", "ALMA_INVALID_PARAMS");
    if (isMissing(args.sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    if (typeof args.sourceSessionId === "string" && isMissing(args.sourceSessionId)) {
      throw almaError("Session not found", "ALMA_NOT_FOUND");
    }
    return createSession(args);
  }

  async function listSessions(args = {}) {
    record({ event: "listSessions", cwd: args.cwd ?? null, cursor: args.cursor ?? null });
    if (args.cursor === "slow-cursor") {
      const slowMs = Number(env.ACP_BACKEND_SLOW_LIST_MS || "300");
      await delay(Number.isFinite(slowMs) && slowMs > 0 ? slowMs : 300);
      return { sessions: [] };
    }
    let start = 0;
    if (args.cursor !== undefined && args.cursor !== null) {
      const match = /^cursor-(\d+)$/.exec(args.cursor);
      if (!match) throw almaError("Invalid cursor", "ALMA_INVALID_PARAMS");
      start = Number(match[1]);
    }
    let items = LIST_SESSIONS.filter((item) => typeof item.cwd === "string");
    if (args.cwd !== undefined && args.cwd !== null) items = items.filter((item) => item.cwd === args.cwd);
    const page = items.slice(start, start + 2);
    const next = start + 2 < items.length ? "cursor-" + (start + 2) : undefined;
    return { sessions: page, ...(next ? { nextCursor: next } : {}) };
  }

  const backend = {
    agentCapabilities: capabilitiesFor(profile),
    openSession,
  };
  if (profile !== "minimal" && profile !== "no-archive") {
    backend.setArchived = async ({ sessionId, archived }) => {
      record({ event: "setArchived", sessionId, archived });
      if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
      return {};
    };
  } else if (profile === "no-archive") {
    backend.setArchived = async ({ sessionId, archived }) => {
      record({ event: "setArchived", sessionId, archived });
      throw almaError("Archive is not available", "ALMA_INVALID_PARAMS");
    };
  }
  if (profile !== "minimal") {
    backend.listSessions = listSessions;
  }
  if (profile !== "minimal" && profile !== "no-title-hook") {
    backend.setTitle = async ({ sessionId, title, signal }) => {
      record({ event: "setTitleBackend", sessionId, title });
      if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
      if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
      if (typeof title !== "string" || title.trim().length === 0) throw almaError("Title is empty", "ALMA_INVALID_PARAMS");
      return { title: title.trim().replace(/\s+/g, " ").slice(0, 80) };
    };
  }
  backend.deleteSession = async ({ sessionId, signal } = {}) => {
    record({ event: "deleteSession", sessionId });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId) || deletedSessions.has(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    if (typeof sessionId === "string") deletedSessions.add(sessionId);
    return {};
  };
  backend.getSessionStatus = async ({ sessionId, signal } = {}) => {
    record({ event: "getSessionStatus", sessionId });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    return { status: typeof sessionId === "string" && sessionId.startsWith("saved") ? "saved" : "open" };
  };
  backend.getSessionOptions = async ({ cwd, sessionId, signal } = {}) => {
    record({ event: "getSessionOptions", cwd: cwd ?? null, sessionId: sessionId ?? null });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (typeof sessionId === "string" && isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    return {
      configOptions: [
        { id: "model", name: "Model", description: "Model selector", category: "model", type: "select", currentValue: "model-1", options: MODEL_OPTIONS },
      ],
    };
  };
  backend.goalControl = async ({ sessionId, action, objective, signal } = {}) => {
    record({ event: "goalControl", sessionId, action, objective: objective ?? null });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    if (action === "set" && (typeof objective !== "string" || !objective.trim())) throw almaError("goal objective must be non-empty", "ALMA_INVALID_PARAMS");
    if (action === "clear") return { goal: null };
    return {
      goal: {
        objective: typeof objective === "string" && objective ? objective : "existing goal",
        status: action === "pause" ? "paused" : "active",
        iterations: 1,
      },
    };
  };
  backend.steer = async ({ sessionId, text, signal } = {}) => {
    record({ event: "steer", sessionId, text });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    return { outcome: text === "FAIL" ? "failed" : "injected" };
  };
  backend.listSubagents = async ({ sessionId, activeOnly, signal } = {}) => {
    record({ event: "listSubagents", sessionId, activeOnly: activeOnly ?? null });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    const tasks = [
      { taskId: "task-run", description: "running subagent", status: "running", startedAtEpochSeconds: 100, endedAtEpochSeconds: null },
      { taskId: "task-done", description: "finished subagent", status: "completed", startedAtEpochSeconds: 90, endedAtEpochSeconds: 95 },
    ];
    return { tasks: activeOnly === true ? tasks.filter((task) => task.status === "running") : tasks };
  };
  backend.cancelSubagent = async ({ sessionId, taskId, reason, signal } = {}) => {
    record({ event: "cancelSubagent", sessionId, taskId, reason: reason ?? null });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    return {};
  };
  backend.readSubagentOutput = async ({ sessionId, taskId, tail, signal } = {}) => {
    record({ event: "readSubagentOutput", sessionId, taskId, tail: tail ?? null });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    let output = "output for " + taskId;
    if (typeof tail === "number") output = output.slice(-tail);
    return { output };
  };
  backend.readSessionHistory = async ({ sessionId, signal } = {}) => {
    record({ event: "readSessionHistory", sessionId });
    if (signal && signal.aborted) throw almaError("Request cancelled", "ALMA_ABORTED");
    if (isMissing(sessionId)) throw almaError("Session not found", "ALMA_NOT_FOUND");
    return {
      updates: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "history user " + sessionId } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history agent " + sessionId } },
      ],
    };
  };

  return backend;
}
