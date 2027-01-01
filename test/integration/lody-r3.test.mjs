import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildConfigOptions, createAlmaBackend, createSelectionState } from "../../src/alma/backend.mjs";
import { createAlmaSession } from "../../src/alma/session.mjs";
import { freezeTurnSelection } from "../../src/alma/shared.mjs";
import { createSubagentRegistry, selectFinalEntries, selectFinalParts } from "../../src/alma/subagents.mjs";
import { createHandoffState, buildQuestionResponse } from "../../src/alma/handoff.mjs";
import { shouldOfferQuestions, selectNativeToolFields } from "../../src/alma/native-tools.mjs";
import { backendCapabilities, effectivePermissionMode, manualToolGate, permissionRevisionOf, toolCallStopNotice } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";
import { parseLocalCommand, planLocalCommand } from "../../src/alma/commands.mjs";
import { distillTitle, shouldForwardTitleUpdate } from "../../src/alma/titles.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const childDir = path.join(root, "docs");
const outsideDir = path.dirname(root);
const ALMA = { host: "127.0.0.1", port: 23001 };
let seq = 0;
const nextId = (label) => label + "-" + Date.now() + "-" + (++seq);

async function errorOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

function declaredSkills(backend) {
  return backend.agentCapabilities._meta.lody;
}

function sampleCatalog() {
  const model = { value: "prov-1:model-a", name: "Model A", reasoning: true, levels: ["low", "high"] };
  return { models: [model], byValue: new Map([[model.value, model]]) };
}

test("the factory announces only the turn features it really probes", () => {
  const off = createAlmaBackend({ ...ALMA });
  assert.equal("steering" in declaredSkills(off), false);
  assert.equal(readLodySupport(off).extensions.has("steering"), false);
  const on = createAlmaBackend({ ...ALMA, turnCapabilities: { steer: true } });
  assert.deepEqual(declaredSkills(on).steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  assert.equal(readLodySupport(on).extensions.has("steering"), true);
});

test("task forwarding stays declared while task control stays unannounced", () => {
  const backend = createAlmaBackend({ ...ALMA, turnCapabilities: { steer: true } });
  assert.equal("subagents" in declaredSkills(backend), false);
  assert.deepEqual(declaredSkills(backend).subagentEvents, { version: 1 });
  const capabilities = backendCapabilities(backend, { promptSuggestions: false }, readLodySupport(backend));
  assert.equal("subagents" in capabilities._meta.lody, false);
});

test("the session advertises no directory or prompt channel this build cannot consume", () => {
  const backend = createAlmaBackend({ ...ALMA, turnCapabilities: { steer: true } });
  const capabilities = backendCapabilities(backend, {}, readLodySupport(backend));
  assert.equal("additionalDirectories" in capabilities.sessionCapabilities, false);
  assert.equal("systemPrompt" in capabilities.sessionCapabilities, false);
});

test("an empty model catalog keeps the permission option and its three values", () => {
  const ask = buildConfigOptions(null, createSelectionState(), true);
  assert.deepEqual(ask.map((option) => option.id), ["permission_mode"]);
  assert.equal(ask[0].currentValue, "ask");
  assert.deepEqual(ask[0].options.map((option) => option.value), ["ask", "auto", "deny"]);
  assert.deepEqual(ask[0].options.map((option) => option.name), ["Ask", "Auto", "Deny"]);
  const denied = createSelectionState();
  denied.permissionMode = "deny";
  assert.equal(buildConfigOptions(null, denied, true)[0].currentValue, "deny");
});

test("a real shaped catalog adds the model and reasoning options ahead of permission mode", () => {
  const state = createSelectionState();
  state.model = "prov-1:model-a";
  state.reasoningEffort = "high";
  const options = buildConfigOptions(sampleCatalog(), state, true);
  assert.deepEqual(options.map((option) => option.id), ["model", "reasoning_effort", "permission_mode"]);
  assert.equal(options[0].currentValue, "prov-1:model-a");
  assert.deepEqual(options[0].options.map((option) => option.value), ["", "prov-1:model-a"]);
  assert.equal(options[1].currentValue, "high");
  assert.equal(options[2].currentValue, "ask");
});

test("an unselected model is refused before any Alma call is attempted", () => {
  let refused = null;
  try {
    freezeTurnSelection({ model: null }, { requireExplicitSelection: true });
  } catch (err) {
    refused = err;
  }
  assert.equal(refused && refused.code, "ALMA_MODEL_REQUIRED");
});

test("the manual tool gate refuses deny, cancellation, a closed session and a stale approval", () => {
  assert.deepEqual(manualToolGate({ mode: "deny", revisionAtRequest: 0, revisionNow: 0 }), { allowed: false, reason: "deny" });
  assert.deepEqual(manualToolGate({ mode: "ask", revisionAtRequest: 1, revisionNow: 1, cancelled: true }), { allowed: false, reason: "cancelled" });
  assert.deepEqual(manualToolGate({ mode: "ask", revisionAtRequest: 1, revisionNow: 1, closed: true }), { allowed: false, reason: "cancelled" });
  assert.deepEqual(manualToolGate({ mode: "ask", revisionAtRequest: 1, revisionNow: 2 }), { allowed: false, reason: "permission-changed" });
  assert.deepEqual(manualToolGate({ mode: "ask", revisionAtRequest: 0, revisionNow: 2 }), { allowed: false, reason: "permission-changed" });
  assert.deepEqual(manualToolGate({ mode: "auto", revisionAtRequest: 3, revisionNow: 3 }), { allowed: true, reason: null });
});

test("the real catalog exposes the model and the session permission, still demanding a choice", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  backend.setTurnSelectionPolicy({ requireExplicitSelection: true });
  const session = await backend.openSession({ action: "new", sessionId: nextId("r3-cfg"), cwd: root });
  const options = session.configOptions;
  assert.deepEqual(options.map((option) => option.id), ["model", "permission_mode"]);
  assert.equal(options[0].currentValue, "");
  assert.equal(options[0].options[0].name, "No model selected");
  assert.ok(options[0].options.some((option) => option.value === "my3qodw0si3ojh05xlq:group/auto-deepseek-flash"));
  assert.equal(options[1].currentValue, "ask");
  assert.equal(effectivePermissionMode(session), "ask");
  assert.equal(permissionRevisionOf(session), 0);
  const denied = await session.setConfigOption({ configId: "permission_mode", value: "deny" });
  assert.equal(denied.configOptions.find((option) => option.id === "permission_mode").currentValue, "deny");
  assert.equal(effectivePermissionMode(session), "deny");
  assert.equal(permissionRevisionOf(session), 1);
  await session.setConfigOption({ configId: "permission_mode", value: "ask" });
  assert.equal(permissionRevisionOf(session), 2);
  await session.close();
});

test("two live sessions keep their own mode and revision through every switch", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  const a = await backend.openSession({ action: "new", sessionId: nextId("r3-iso-a"), cwd: root });
  const b = await backend.openSession({ action: "new", sessionId: nextId("r3-iso-b"), cwd: root });
  await a.setConfigOption({ configId: "permission_mode", value: "deny" });
  assert.equal(effectivePermissionMode(a), "deny");
  assert.equal(effectivePermissionMode(b), "ask");
  assert.equal(permissionRevisionOf(a), 1);
  assert.equal(permissionRevisionOf(b), 0);
  await b.setConfigOption({ configId: "permission_mode", value: "auto" });
  assert.equal(effectivePermissionMode(a), "deny");
  assert.equal(effectivePermissionMode(b), "auto");
  assert.equal(permissionRevisionOf(a), 1);
  assert.equal(permissionRevisionOf(b), 1);
  await a.close();
  await b.close();
});

test("an outside directory is refused while an inside one is read-only accepted", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  const denied = await errorOf(backend.openSession({ action: "new", sessionId: nextId("r3-adir-out"), cwd: root, additionalDirectories: [outsideDir] }));
  assert.equal(denied && denied.code, "ALMA_UNSUPPORTED");
  assert.match(String(denied.message), /workspace/);
  const accepted = await backend.openSession({ action: "new", sessionId: nextId("r3-adir-in"), cwd: root, additionalDirectories: [childDir] });
  assert.equal(typeof accepted.prompt, "function");
  await accepted.close();
});

test("a question channel is opened only when the tool, the mode and the host form all exist", () => {
  const base = { catalog: ["Read", "Grep"], permissionMode: "ask", planMode: false, canElicit: true };
  assert.equal(shouldOfferQuestions(base), false);
  assert.equal(shouldOfferQuestions({ ...base, catalog: ["Read", "AskUserQuestion"] }), true);
  assert.equal(shouldOfferQuestions({ ...base, catalog: ["Read", "AskUserQuestion"], canElicit: false }), false);
  assert.equal(shouldOfferQuestions({ ...base, catalog: ["Read", "AskUserQuestion"], planMode: true }), false);
  assert.equal(shouldOfferQuestions({ ...base, catalog: ["Read", "AskUserQuestion"], permissionMode: "deny" }), false);
  const selected = selectNativeToolFields({ catalog: ["Read", "AskUserQuestion"], permissionMode: "ask", planMode: false, questionsState: "unproven", canElicit: true });
  assert.deepEqual(selected.fields.tools, ["Read", "AskUserQuestion"]);
  const noTool = selectNativeToolFields({ catalog: ["Read"], permissionMode: "ask", planMode: false, questionsState: "unproven", canElicit: true });
  assert.deepEqual(noTool.fields.tools, ["Read"]);
});

test("a settled handoff never adopts an old or a fresh request once the cap is reached", () => {
  const state = createHandoffState({ kind: "questions", threadId: "thread-r3", ttlMs: 60000, now: () => 1000 });
  for (let index = 0; index < 256; index += 1) {
    const id = "req-" + index;
    assert.equal(state.claim({ requestId: id, threadId: "thread-r3", questions: [] }), true);
    assert.equal(state.resolve(id), true);
  }
  assert.equal(state.claim({ requestId: "req-0", threadId: "thread-r3", questions: [] }), false);
  assert.equal(state.claim({ requestId: "req-late", threadId: "thread-r3", questions: [] }), false);
  assert.equal(state.pendingCount, 0);
});

test("a form with duplicate labels is declined with a visible reason instead of being lost", () => {
  const questions = [{ question: "Pick", options: [{ label: "A" }, { label: "A" }] }];
  const result = buildQuestionResponse("req-dup", { action: "accept", content: { question_0: "A" } }, questions);
  assert.equal(result.response.action, "decline");
  assert.equal(typeof result.problem, "string");
  assert.ok(result.problem.length > 0);
  const custom = buildQuestionResponse("req-ok", { action: "accept", content: { question_0: "A" } }, [{ question: "Pick", options: [{ label: "A" }, { label: "B" }] }]);
  assert.deepEqual(custom.response, { action: "accept", answers: [{ selected: ["A"] }] });
});

test("a cancelled task drops late text and keeps tool positions addressable", () => {
  const registry = createSubagentRegistry({ threadId: "thread-r3" });
  const frame = {
    type: "subagent_message_added",
    context: { taskId: "task-1", threadId: "thread-r3", subagentMessageId: "sub-1", parentToolCallId: "parent-1" },
    message: { parts: [] },
  };
  const added = registry.observeAdded(frame);
  assert.equal(added.fresh, true);
  const first = registry.observeToolPart("task-1", "sub-1", 0, { type: "tool-Bash", state: "input-available", input: { command: "ls" } });
  assert.equal(first.toolCallId, "sub-1:0");
  assert.equal(first.status, "in_progress");
  const done = registry.observeToolDelta("task-1", "sub-1", { partIndex: 0, state: "output-available", output: "ok" });
  assert.equal(done.status, "completed");
  assert.equal(registry.isRunning("task-1"), true);
  registry.close("task-1", "cancelled", "host-cancelled");
  assert.equal(registry.isRunning("task-1"), false);
  assert.equal(registry.observeToolDelta("task-1", "sub-1", { partIndex: 1, state: "output-available", output: "late" }), null);
  assert.deepEqual(selectFinalParts([{ type: "text", text: "late" }, { type: "tool-Bash", state: "output-available" }], true).map((part) => part.type), ["tool-Bash"]);
  assert.deepEqual(selectFinalEntries([{ type: "text", text: "late" }, { type: "tool-Bash", state: "output-available" }], true).map((entry) => entry[0]), [1]);
});

test("goal commands never start a turn and show equals the bare goal on the single block path", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: nextId("r3-cmd"), cwd: root });
  assert.deepEqual(parseLocalCommand("/goal"), { name: "goal", action: "show" });
  assert.deepEqual(parseLocalCommand("/goal show"), { name: "goal", action: "show" });
  assert.deepEqual(planLocalCommand({ blocks: [{ type: "text", text: "/goal show" }] }), { name: "goal", action: "show" });
  assert.equal(planLocalCommand({ blocks: [{ type: "text", text: "/goal" }, { type: "text", text: "x" }] }), null);
  const showUpdates = [];
  const showBlocks = await session.prompt({ blocks: [{ type: "text", text: "/goal show" }], onUpdate: (update) => { showUpdates.push(update); } });
  assert.deepEqual(showBlocks, { stopReason: "end_turn" });
  const bareUpdates = [];
  const bare = await session.prompt({ text: "/goal", onUpdate: (update) => { bareUpdates.push(update); } });
  assert.deepEqual(bare, { stopReason: "end_turn" });
  assert.equal(showUpdates.length, 1);
  assert.equal(bareUpdates.length, 1);
  assert.equal(showUpdates[0].sessionUpdate, "agent_message_chunk");
  assert.equal(bareUpdates[0].sessionUpdate, "agent_message_chunk");
  const emptyGoalHint = showUpdates[0].content.text;
  assert.match(emptyGoalHint, /当前尚无目标/);
  assert.match(emptyGoalHint, /还没有 Alma 线程/);
  assert.match(emptyGoalHint, /普通消息/);
  assert.equal(bareUpdates[0].content.text, emptyGoalHint);
  const set = await errorOf(session.prompt({ text: "/goal set finish the audit" }));
  assert.equal(set && set.code, "ALMA_UNSUPPORTED");
  const pause = await errorOf(session.prompt({ text: "/goal pause" }));
  assert.equal(pause && pause.code, "ALMA_UNSUPPORTED");
  const compact = await errorOf(session.prompt({ text: "/compact" }));
  assert.equal(compact && compact.code, "ALMA_UNSUPPORTED");
  const compactBlocks = await errorOf(session.prompt({ blocks: [{ type: "text", text: "/compact" }] }));
  assert.equal(compactBlocks && compactBlocks.code, "ALMA_UNSUPPORTED");
  await session.close();
});

test("a manual title stays locked against generated title updates", async () => {
  assert.equal(distillTitle("<lody-context>hello</lody-context>"), "");
  assert.equal(distillTitle("/compact"), "");
  const generated = { sessionUpdate: "session_info_update", title: "guess" };
  assert.equal(shouldForwardTitleUpdate(generated, true), false);
  const explicit = { sessionUpdate: "session_info_update", title: "mine", _meta: { lody: { titleSource: "explicit" } } };
  assert.equal(shouldForwardTitleUpdate(explicit, true), true);
  const backend = createAlmaBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: nextId("r3-title"), cwd: root });
  const renamed = await session.setTitle({ title: "手工标题" });
  assert.equal(renamed.title, "手工标题");
  await session.close();
});

test("a real session refuses steer and subagent cancellation outside an active turn", async () => {
  const session = createAlmaSession({ sessionId: "r3-steer", cwd: root, baseUrl: "http://127.0.0.1:23001" });
  const steer = await session.steer({ steerId: "s-1", parts: [{ type: "text", text: "stop" }] });
  assert.deepEqual(steer, { outcome: "failed", reason: "no-active-turn" });
  const cancel = await errorOf(session.cancelSubagent({ taskId: "task-x" }));
  assert.equal(cancel && cancel.code, "ALMA_NOT_FOUND");
  await session.close();
});

test("a started tool call stopped locally reports only local waiting for Lody and keeps other wording unchanged", () => {
  assert.equal(
    toolCallStopNotice("cancelled", true),
    "Tool call cancelled: stopped waiting locally; the MCP server may still be executing the tool.",
  );
  assert.equal(
    toolCallStopNotice("timeout", true),
    "Tool call timed out: stopped waiting locally; the MCP server may still be executing the tool.",
  );
  assert.equal(toolCallStopNotice("cancelled", false), "Tool call cancelled");
  assert.equal(toolCallStopNotice("timeout", false), "Tool call timed out");
  for (const reason of ["cancelled", "timeout"]) {
    const notice = toolCallStopNotice(reason, true);
    assert.match(notice, /stopped waiting locally/);
    assert.match(notice, /may still be executing/);
    assert.equal(/was not executed/i.test(notice), false);
    assert.equal(/server (cancelled|stopped|aborted|terminated)/i.test(notice), false);
    assert.equal(["marker", "127.0.0.1", "http://", "mcp-session-id", "authorization", "session"].some((secret) => notice.toLowerCase().includes(secret)), false);
  }
});
