import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAlmaBackend } from "../../src/alma/backend.mjs";
import { createAlmaSession } from "../../src/alma/session.mjs";
import { createSubagentRegistry, selectFinalEntries, selectFinalParts } from "../../src/alma/subagents.mjs";
import { createHandoffState, buildQuestionResponse } from "../../src/alma/handoff.mjs";
import { shouldOfferQuestions, selectNativeToolFields } from "../../src/alma/native-tools.mjs";
import { effectivePermissionMode, backendCapabilities } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";
import { parseLocalCommand, planLocalCommand } from "../../src/alma/commands.mjs";
import { distillTitle, shouldForwardTitleUpdate } from "../../src/alma/titles.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const childDir = path.join(root, "docs");
const outsideDir = path.dirname(root);
// A loopback port with no listener: the backend must degrade read-only, never generate.
const DEAD = { host: "127.0.0.1", port: 1 };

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

test("the factory announces only the turn features it really probes", () => {
  const off = createAlmaBackend({ ...DEAD });
  assert.equal("steering" in declaredSkills(off), false);
  assert.equal(readLodySupport(off).extensions.has("steering"), false);
  const on = createAlmaBackend({ ...DEAD, turnCapabilities: { steer: true } });
  assert.deepEqual(declaredSkills(on).steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  assert.equal(readLodySupport(on).extensions.has("steering"), true);
});

test("task forwarding stays declared while task control stays unannounced", () => {
  const backend = createAlmaBackend({ ...DEAD, turnCapabilities: { steer: true } });
  assert.equal("subagents" in declaredSkills(backend), false);
  assert.deepEqual(declaredSkills(backend).subagentEvents, { version: 1 });
  const capabilities = backendCapabilities(backend, { promptSuggestions: false }, readLodySupport(backend));
  assert.equal("subagents" in capabilities._meta.lody, false);
});

test("the session advertises no directory or prompt channel this build cannot consume", () => {
  const backend = createAlmaBackend({ ...DEAD, turnCapabilities: { steer: true } });
  const capabilities = backendCapabilities(backend, {}, readLodySupport(backend));
  assert.equal("additionalDirectories" in capabilities.sessionCapabilities, false);
  assert.equal("systemPrompt" in capabilities.sessionCapabilities, false);
});

test("additional directory input is refused at the boundary and inside the workspace is read-only accepted", async () => {
  const backend = createAlmaBackend({ ...DEAD });
  const sessionId = "r3-adir-" + Date.now();
  const denied = await errorOf(
    backend.openSession({ action: "new", sessionId, cwd: root, additionalDirectories: [outsideDir] })
  );
  assert.equal(denied && denied.code, "ALMA_UNSUPPORTED");
  assert.match(String(denied.message), /workspace/);
  const accepted = await backend.openSession({ action: "new", sessionId: sessionId + "-in", cwd: root, additionalDirectories: [childDir] });
  assert.equal(typeof accepted.prompt, "function");
  await accepted.close();
});

test("an empty model catalog still exposes and enforces this session permission mode", async () => {
  const backend = createAlmaBackend({ ...DEAD });
  backend.setTurnSelectionPolicy({ requireExplicitSelection: true });
  const sessionId = "r3-perm-" + Date.now();
  const session = await backend.openSession({ action: "new", sessionId, cwd: root });
  const ids = session.configOptions.map((option) => option.id);
  assert.deepEqual(ids, ["permission_mode"]);
  assert.equal(session.configOptions[0].currentValue, "ask");
  const updated = await session.setConfigOption({ configId: "permission_mode", value: "deny" });
  assert.equal(updated.configOptions[0].currentValue, "deny");
  assert.equal(effectivePermissionMode(session), "deny");
  const model = await errorOf(session.prompt({ text: "hello" }));
  assert.equal(model && model.code, "ALMA_MODEL_REQUIRED");
  await session.close();
});

test("two sessions keep their own tool permission and never share it", async () => {
  const backend = createAlmaBackend({ ...DEAD });
  const a = await backend.openSession({ action: "new", sessionId: "r3-iso-a-" + Date.now(), cwd: root });
  const b = await backend.openSession({ action: "new", sessionId: "r3-iso-b-" + Date.now(), cwd: root });
  await a.setConfigOption({ configId: "permission_mode", value: "deny" });
  assert.equal(effectivePermissionMode(a), "deny");
  assert.equal(effectivePermissionMode(b), "ask");
  await b.setConfigOption({ configId: "permission_mode", value: "auto" });
  assert.equal(effectivePermissionMode(a), "deny");
  assert.equal(effectivePermissionMode(b), "auto");
  await a.close();
  await b.close();
});

test("the manual tool gate treats an unknown or model-only session as ask, never as allow", () => {
  assert.equal(effectivePermissionMode(null), "ask");
  assert.equal(effectivePermissionMode({}), "ask");
  assert.equal(effectivePermissionMode({ configOptions: "x" }), "ask");
  assert.equal(effectivePermissionMode({ configOptions: [{ id: "permission_mode", currentValue: "deny" }] }), "deny");
  assert.equal(effectivePermissionMode({ configOptions: [{ id: "permission_mode", currentValue: "auto" }] }), "auto");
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

test("goal and compact commands never start a turn and show equals the bare goal", async () => {
  const backend = createAlmaBackend({ ...DEAD });
  const session = await backend.openSession({ action: "new", sessionId: "r3-cmd-" + Date.now(), cwd: root });
  assert.deepEqual(parseLocalCommand("/goal"), { name: "goal", action: "show" });
  assert.deepEqual(parseLocalCommand("/goal show"), { name: "goal", action: "show" });
  const show = await errorOf(session.prompt({ text: "/goal show" }));
  assert.equal(show && show.code, "ALMA_INVALID_PARAMS");
  const set = await errorOf(session.prompt({ text: "/goal set finish the audit" }));
  assert.equal(set && set.code, "ALMA_UNSUPPORTED");
  const compact = await errorOf(session.prompt({ text: "/compact" }));
  assert.equal(compact && compact.code, "ALMA_UNSUPPORTED");
  const pause = await errorOf(session.prompt({ text: "/goal pause" }));
  assert.equal(pause && pause.code, "ALMA_UNSUPPORTED");
  assert.deepEqual(planLocalCommand({ text: "/goal pause" }), { name: "goal", action: "pause" });
  await session.close();
});

test("a manual title stays locked against generated title updates", async () => {
  assert.equal(distillTitle("<lody-context>hello</lody-context>"), "");
  assert.equal(distillTitle("/compact"), "");
  const generated = { sessionUpdate: "session_info_update", title: "guess" };
  assert.equal(shouldForwardTitleUpdate(generated, true), false);
  const explicit = { sessionUpdate: "session_info_update", title: "mine", _meta: { lody: { titleSource: "explicit" } } };
  assert.equal(shouldForwardTitleUpdate(explicit, true), true);
  const backend = createAlmaBackend({ ...DEAD });
  const session = await backend.openSession({ action: "new", sessionId: "r3-title-" + Date.now(), cwd: root });
  const renamed = await session.setTitle({ title: "手工标题" });
  assert.equal(renamed.title, "手工标题");
  await session.close();
});

test("a real session refuses steer and subagent cancellation outside an active turn", async () => {
  const session = createAlmaSession({ sessionId: "r3-steer", cwd: root, baseUrl: "http://127.0.0.1:1" });
  const steer = await session.steer({ steerId: "s-1", parts: [{ type: "text", text: "stop" }] });
  assert.deepEqual(steer, { outcome: "failed", reason: "no-active-turn" });
  const cancel = await errorOf(session.cancelSubagent({ taskId: "task-x" }));
  assert.equal(cancel && cancel.code, "ALMA_NOT_FOUND");
  await session.close();
});
