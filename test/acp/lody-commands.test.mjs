import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planLodyDelegatedCommand, planLodyFirstTurnReadOnlyCommand } from "../../src/acp/index.mjs";
import { createAlmaBackend, createCliBackend } from "../../src/alma/backend.mjs";
import { planLocalCommand } from "../../src/alma/commands.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ALMA = { host: "127.0.0.1", port: 23001 };
const FIRST_LINE = "[Lody] This message was sent by another agent, not by a human.";
const CROSS_LINE = "Requester Machine: different machine (local file:// paths on this machine are not reachable by the requester).";
const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SOURCE_TITLE = "编排者会话";
const AGENT_LABEL = "编排者 · Agent Role \"编排者\"";

function delegatedText(body, options = {}) {
  const sessionId = options.sessionId ?? SESSION_ID;
  const source = options.title === null ? sessionId : "\"" + (options.title ?? SOURCE_TITLE) + "\" (" + sessionId + ")";
  const agent = options.agent === undefined ? AGENT_LABEL : options.agent;
  const lines = [FIRST_LINE, "Source Session: " + source + (agent ? ", " + agent : "")];
  if (options.crossMachine === true) lines.push(CROSS_LINE);
  lines.push("", body);
  return lines.join("\n");
}

function frozenInput(text, options = {}) {
  const blocks = options.blocks ?? Object.freeze([Object.freeze({ type: "text", text })]);
  return Object.freeze({
    isLodyHost: "isLodyHost" in options ? options.isLodyHost : true,
    blocks,
    text: options.text ?? text,
  });
}

function rawInput(text, options = {}) {
  const blocks = options.blocks ?? [{ type: "text", text }];
  return { isLodyHost: options.isLodyHost ?? true, blocks, text: options.text ?? text };
}

function normalizedExpected(command) {
  return { text: command, blocks: [{ type: "text", text: command }] };
}

async function errorOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

test("this Lody agent sender header routes only the four read-only commands", () => {
  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const text = delegatedText(command);
    const input = frozenInput(text);
    assert.deepEqual(planLodyDelegatedCommand(input), normalizedExpected(command));
    assert.equal(input.blocks[0].text, text);
    assert.equal(input.text, text);
  }

  const noTitle = delegatedText("/status", { title: null });
  assert.deepEqual(planLodyDelegatedCommand(frozenInput(noTitle)), normalizedExpected("/status"));

  const noRole = delegatedText("/goal", { agent: "Pi" });
  assert.deepEqual(planLodyDelegatedCommand(frozenInput(noRole)), normalizedExpected("/goal"));

  const noAgent = delegatedText("/goal show", { agent: "" });
  assert.deepEqual(planLodyDelegatedCommand(frozenInput(noAgent)), normalizedExpected("/goal show"));

  const longAgent = delegatedText("/status", { agent: "编".repeat(500) });
  assert.deepEqual(planLodyDelegatedCommand(frozenInput(longAgent)), normalizedExpected("/status"));
});

test("this Lody cross-machine header routes read-only commands and keeps the fixed hint line", () => {
  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const text = delegatedText(command, { crossMachine: true, title: null, agent: "编排者" });
    const input = frozenInput(text);
    assert.deepEqual(planLodyDelegatedCommand(input), normalizedExpected(command));
    assert.equal(input.blocks[0].text, text);
  }
});

test("ordinary user messages, bare commands and non-Lody hosts keep the original text", () => {
  for (const body of ["/tools", "/status", "/goal", "/goal show", "hello", "please check /status"]) {
    const plain = frozenInput(body);
    assert.equal(planLodyDelegatedCommand(plain), null);
    assert.equal(plain.blocks[0].text, body);
    assert.equal(plain.text, body);
  }

  const humanHeader = "[Lody] This message is from 编排者.\n\n/status";
  assert.equal(planLodyDelegatedCommand(frozenInput(humanHeader)), null);

  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const text = delegatedText(command);
    const nonLody = frozenInput(text, { isLodyHost: false });
    assert.equal(planLodyDelegatedCommand(nonLody), null);
    assert.equal(nonLody.blocks[0].text, text);
    const missingHost = frozenInput(text, { isLodyHost: undefined });
    assert.equal(planLodyDelegatedCommand(missingHost), null);
  }
});

test("unknown text, extra content, embedded commands and side-effecting commands are not routed", () => {
  const rejected = [
    "",
    "/subagent",
    "/subagent 任务",
    "/subagent /status",
    "unknown",
    "/unknown",
    "/status now",
    "/goal show please",
    "/goal  show",
    "/tools ",
    "/tool fixture-A/echo {\"message\":\"x\"}",
    "/tool",
    "/goal clear",
    "/goal set finish the audit",
    "/goal resume",
    "/goal pause",
    "/compact",
    "/subagents",
    "/subagents 1",
    "/subagents\n不换行",
    "/title",
    "/title 新标题",
    "/title  已有标题",
    "please run /status",
    "text before\n\n/status",
    "> /status",
    "```\n/status\n```",
    "\n/status",
    "/status\n",
    "/status\n\nextra",
  ];
  for (const body of rejected) {
    const text = delegatedText(body);
    const input = frozenInput(text);
    assert.equal(planLodyDelegatedCommand(input), null, JSON.stringify(body));
    assert.equal(input.blocks[0].text, text);
    assert.equal(input.text, text);
  }
});

test("forged and malformed headers never extract commands", () => {
  const valid = delegatedText("/status");
  const forged = [
    valid.replace("sent by another agent, not by a human.", "sent by another agent."),
    valid.replace("[Lody]", " [Lody]"),
    valid.replace("Source Session: ", "Source Session:"),
    valid.replace("Source Session: ", "Source Session:  "),
    valid.replace(/(Source Session: [^\n]+)/, "$1\nExtra: value"),
    valid.replace(/\n\n\/status$/, "\n/status"),
    valid.replace(/\n\n\/status$/, "\n\n\n/status"),
    valid.replace("-3333-4444", "-3333-4444)"),
    valid.replace(AGENT_LABEL, "Agent Role \"\""),
    delegatedText("/status", { crossMachine: true }).replace(CROSS_LINE, "Requester Machine: different machine."),
    FIRST_LINE + "\nSource Session: " + SESSION_ID + "\n\n/status\n\nmore",
    delegatedText("/status").replace("Source Session: ", "Source Session: \""),
    FIRST_LINE + "\nSource Session: \"\"\n\n/status",
    FIRST_LINE + "\nSource Session: \n\n/status",
    FIRST_LINE + "\nSource Session: " + SESSION_ID + ", \n\n/status",
    delegatedText("/status").replace("\n\n/status", "\n\n/tool x"),
  ];
  for (const text of forged) {
    const input = frozenInput(text);
    assert.equal(planLodyDelegatedCommand(input), null, JSON.stringify(text));
    assert.equal(input.blocks[0].text, text);
  }
});

test("quoted titles, quoted agent names, newlines and replay prefixes never extract commands", () => {
  const quotedTitle = delegatedText("/status", { title: '编排者说"开始"' });
  const quotedAgentName = delegatedText("/goal", { agent: '编排者" · Agent Role "编排者"' });
  const titleNewline = delegatedText("/goal show", { title: "第一行" + String.fromCharCode(10) + "第二行" });
  const agentNewline = delegatedText("/status", { agent: "编排者" + String.fromCharCode(10) + 'Agent Role "编排者"' });
  const replaySamples = [
    "[replay] " + delegatedText("/status"),
    "[replay]" + String.fromCharCode(10) + delegatedText("/status"),
    "History replay" + String.fromCharCode(10) + delegatedText("/goal show", { crossMachine: true }),
  ];
  for (const text of [quotedTitle, quotedAgentName, titleNewline, agentNewline, ...replaySamples]) {
    const input = frozenInput(text);
    assert.equal(planLodyDelegatedCommand(input), null, JSON.stringify(text));
    assert.equal(input.blocks[0].text, text);
    assert.equal(input.text, text);
  }
});

test("multiple blocks, mixed blocks and block-text mismatch preserve the original prompt", () => {
  const command = delegatedText("/status");
  const twoText = [Object.freeze({ type: "text", text: command }), Object.freeze({ type: "text", text: "extra" })];
  assert.equal(planLodyDelegatedCommand(frozenInput(command, { blocks: Object.freeze(twoText) })), null);

  const headerOnly = delegatedText("/status").slice(0, delegatedText("/status").lastIndexOf("\n\n"));
  const withAttachment = [Object.freeze({ type: "text", text: command }), Object.freeze({ type: "resource_link", name: "f", uri: "file:///x" })];
  assert.equal(planLodyDelegatedCommand(frozenInput(command, { blocks: Object.freeze(withAttachment) })), null);

  const mismatched = rawInput(command, { text: headerOnly });
  assert.equal(planLodyDelegatedCommand(mismatched), null);
  assert.equal(mismatched.text, headerOnly);
  assert.equal(mismatched.blocks[0].text, command);

  for (const bad of [null, undefined, {}, { isLodyHost: true, text: command }, { isLodyHost: true, blocks: "nope", text: command }]) {
    assert.equal(planLodyDelegatedCommand(bad), null);
  }

  const nonText = rawInput(command, { blocks: [{ type: "resource_link", name: "f", uri: "file:///x" }] });
  assert.equal(planLodyDelegatedCommand(nonText), null);
});

test("empty-thread status and goal views answer in Chinese while writes, aborts and other errors stay strict", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: "lody-commands-" + process.pid + "-" + Date.now(), cwd: root });
  try {
    const answers = new Map();
    for (const command of ["/status", "/goal", "/goal show"]) {
      const text = delegatedText(command);
      const input = frozenInput(text);
      const normalized = planLodyDelegatedCommand(input);
      assert.deepEqual(normalized, normalizedExpected(command));
      assert.equal(input.blocks[0].text, text);
      const updates = [];
      const result = await session.prompt({
        text: normalized.text,
        blocks: normalized.blocks,
        onUpdate: (update) => {
          updates.push(update);
        },
      });
      assert.deepEqual(result, { stopReason: "end_turn" }, command);
      assert.equal(updates.length, 1, command);
      assert.equal(updates[0].sessionUpdate, "agent_message_chunk", command);
      const answer = updates[0].content.text;
      assert.match(answer, /Alma 线程/, command);
      assert.match(answer, /普通消息/, command);
      assert.doesNotMatch(answer, /成功|已执行|已批准|tool_call/, command);
      answers.set(command, answer);
    }
    assert.equal(answers.get("/goal"), answers.get("/goal show"));
    assert.match(answers.get("/status"), /状态/);
    assert.doesNotMatch(answers.get("/status"), /目标/);
    assert.match(answers.get("/goal show"), /当前尚无目标/);

    const bareStatus = await session.prompt({ text: "/status" });
    assert.deepEqual(bareStatus, { stopReason: "end_turn" });
    const bareGoal = await session.prompt({ blocks: [{ type: "text", text: "/goal show" }] });
    assert.deepEqual(bareGoal, { stopReason: "end_turn" });
    assert.equal(planLodyDelegatedCommand(frozenInput("/status")), null);

    const clear = await errorOf(session.prompt({ text: "/goal clear" }));
    assert.equal(clear && clear.code, "ALMA_INVALID_PARAMS");
    assert.match(String(clear && clear.message), /no thread yet/);
    for (const write of ["/goal pause", "/goal resume", "/goal set finish the audit"]) {
      const err = await errorOf(session.prompt({ text: write }));
      assert.equal(err && err.code, "ALMA_UNSUPPORTED", write);
    }

    const controller = new AbortController();
    controller.abort();
    const abortedStatus = await errorOf(session.prompt({ text: "/status", signal: controller.signal }));
    assert.equal(abortedStatus && abortedStatus.code, "ALMA_ABORTED");
    const abortedGoal = await errorOf(session.prompt({ blocks: [{ type: "text", text: "/goal show" }], signal: controller.signal }));
    assert.equal(abortedGoal && abortedGoal.code, "ALMA_ABORTED");
  } finally {
    await session.close();
  }
});

const SUBAGENT_ACCEPTED = "/subagents";
const SUBAGENT_REFUSED = [
  "/subagents 1",
  "/subagents 附加说明\n第二行",
  "/subagents/now",
  "/subagents\n",
  "/subagents\r\n",
  "/subagents\t",
  "/subagents\u2028",
  "/subagents\u2029",
  "\r\n/subagents",
  "\n/subagents",
  "\t/subagents",
  "\u2028/subagents",
];

function requireSubagentPlan(text, action) {
  const planned = planLocalCommand({ text });
  assert.notEqual(planned, null, "refusing to send without a planned command: " + JSON.stringify(text));
  assert.equal(planned.name, "subagents", JSON.stringify(text));
  assert.equal(planned.action, action, JSON.stringify(text));
  return planned;
}

test("empty-thread subagent snapshots answer in Chinese and never reach the model", async () => {
  for (const [text, action] of [[SUBAGENT_ACCEPTED, "count"], ...SUBAGENT_REFUSED.map((item) => [item, "invalid"])]) {
    const planned = requireSubagentPlan(text, action);
    assert.deepEqual(planned, action === "count" ? { name: "subagents", action: "count" } : { name: "subagents", action: "invalid", reason: "subagents-not-exact" });
  }
  assert.throws(
    () => requireSubagentPlan("/subagentsx", "count"),
    /refusing to send without a planned command/
  );
  assert.throws(() => requireSubagentPlan(SUBAGENT_ACCEPTED, "invalid"), (err) => err && err.code === "ERR_ASSERTION");

  const backend = createAlmaBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: "lody-subagents-" + process.pid + "-" + Date.now(), cwd: root });
  const ask = async (text, action) => {
    requireSubagentPlan(text, action);
    const updates = [];
    const result = await session.prompt({
      text,
      onUpdate: (update) => {
        updates.push(update);
      },
    });
    return { result, updates };
  };
  try {
    const exact = await ask(SUBAGENT_ACCEPTED, "count");
    assert.deepEqual(exact.result, { stopReason: "end_turn" });
    assert.equal(exact.updates.length, 1);
    assert.equal(exact.updates[0].sessionUpdate, "agent_message_chunk");
    assert.match(exact.updates[0].content.text, /Alma 线程/);
    assert.match(exact.updates[0].content.text, /普通消息/);
    assert.doesNotMatch(exact.updates[0].content.text, /已连接|子任务消息快照 ·|调用成功/);

    for (const text of SUBAGENT_REFUSED) {
      const refused = await ask(text, "invalid");
      assert.deepEqual(refused.result, { stopReason: "end_turn" }, JSON.stringify(text));
      assert.equal(refused.updates.length, 1, JSON.stringify(text));
      assert.equal(refused.updates[0].sessionUpdate, "agent_message_chunk", JSON.stringify(text));
      assert.match(refused.updates[0].content.text, /无参数指令/, JSON.stringify(text));
      assert.doesNotMatch(refused.updates[0].content.text, /快照数量|已连接/, JSON.stringify(text));
    }

    const controller = new AbortController();
    controller.abort();
    for (const [text, action] of [[SUBAGENT_ACCEPTED, "count"], ["/subagents 1", "invalid"]]) {
      requireSubagentPlan(text, action);
      const err = await errorOf(session.prompt({ text, signal: controller.signal }));
      assert.equal(err && err.code, "ALMA_ABORTED", JSON.stringify(text));
    }
  } finally {
    await session.close();
  }
  requireSubagentPlan(SUBAGENT_ACCEPTED, "count");
  const closed = await errorOf(session.prompt({ text: SUBAGENT_ACCEPTED }));
  assert.equal(closed && closed.code, "ALMA_SESSION_CLOSED");
});

test("agent-delegated senders cannot rename the thread", () => {
  for (const body of ["/title", "/title 新标题", "/title 已有标题 "]) {
    const text = delegatedText(body);
    const input = frozenInput(text);
    assert.equal(planLodyDelegatedCommand(input), null, body);
    assert.equal(input.blocks[0].text, text);
    assert.equal(input.text, text);
  }
  const withReminder = delegatedText("/title 新标题") + "\n\nUse the available Lody MCP tools when relevant.";
  const reminderInput = frozenInput(withReminder);
  assert.equal(planLodyDelegatedCommand(reminderInput), null);
  assert.equal(reminderInput.blocks[0].text, withReminder);
});

test("empty-thread title commands answer in Chinese and never rename", async () => {
  const backend = createAlmaBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: "lody-title-" + process.pid + "-" + Date.now(), cwd: root });
  const ask = async (text) => {
    const updates = [];
    const result = await session.prompt({
      text,
      onUpdate: (update) => {
        updates.push(update);
      },
    });
    return { result, updates };
  };
  try {
    for (const command of ["/title", "/title 新标题"]) {
      const { result, updates } = await ask(command);
      assert.deepEqual(result, { stopReason: "end_turn" }, command);
      assert.equal(updates.length, 1, command);
      assert.equal(updates[0].sessionUpdate, "agent_message_chunk", command);
      assert.match(updates[0].content.text, /Alma 线程/, command);
      assert.match(updates[0].content.text, /普通消息/, command);
      assert.doesNotMatch(updates[0].content.text, /已保存|成功/, command);
    }
    const invalid = await ask("/title 两行\n第二行");
    assert.deepEqual(invalid.result, { stopReason: "end_turn" });
    assert.equal(invalid.updates.length, 1);
    assert.equal(invalid.updates[0].sessionUpdate, "agent_message_chunk");
    assert.match(invalid.updates[0].content.text, /单行/);
    assert.doesNotMatch(invalid.updates[0].content.text, /已保存/);
    const tailed = await ask("/title 新标题\t");
    assert.match(tailed.updates[0].content.text, /控制字符/);
    const controller = new AbortController();
    controller.abort();
    for (const text of ["/title", "/title 新标题"]) {
      const err = await errorOf(session.prompt({ text, signal: controller.signal }));
      assert.equal(err && err.code, "ALMA_ABORTED", text);
    }
    const after = await ask("/title");
    assert.match(after.updates[0].content.text, /还没有 Alma 线程/);
    assert.equal(after.updates.some((update) => update.sessionUpdate === "session_info_update"), false);
  } finally {
    await session.close();
  }
  const closed = await errorOf(session.prompt({ text: "/title 新标题" }));
  assert.equal(closed && closed.code, "ALMA_SESSION_CLOSED");
});


const FIRST_TURN_REMINDER = "\n\nUse the available Lody MCP tools when relevant. Before first using lody_session_create or lody_automation in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:\"full\" for the complete signature.";

test("delegated and first-turn whitelists never extract the subagent task command", () => {
  for (const body of ["/subagent 任务", "/subagent", "/subagent /status"]) {
    const delegated = delegatedText(body);
    const input = frozenInput(delegated);
    assert.equal(planLodyDelegatedCommand(input), null, body);
    assert.equal(input.blocks[0].text, delegated);
    assert.equal(input.text, delegated);
    const firstTurn = body + FIRST_TURN_REMINDER;
    const reminderInput = frozenInput(firstTurn);
    assert.equal(planLodyFirstTurnReadOnlyCommand(reminderInput), null, body);
    assert.equal(reminderInput.blocks[0].text, firstTurn);
    assert.equal(reminderInput.text, firstTurn);
    const parsed = planLocalCommand({ text: firstTurn });
    assert.deepEqual(parsed, { name: "subagent", action: "invalid", reason: "subagent-not-exact" }, body);
  }
  const withReminder = delegatedText("/subagent 任务") + FIRST_TURN_REMINDER;
  assert.equal(planLodyDelegatedCommand(frozenInput(withReminder)), null);
  assert.equal(planLocalCommand({ text: delegatedText("/subagent 任务") }), null);
  assert.equal(planLocalCommand({ text: "模型输出：/subagent 任务" }), null);
  assert.equal(planLocalCommand({ text: "前文\n/subagent 任务" }), null);
});

test("empty-thread subagent task requests answer in Chinese and never start a task", async () => {
  const accepted = ["/subagent 总结", "/SUBAGENT 修复构建"];
  for (const text of accepted) {
    assert.deepEqual(planLocalCommand({ text }), { name: "subagent", action: "launch", task: text.slice(text.indexOf(" ") + 1) });
  }
  const refused = [
    "/subagent",
    "/subagent   ",
    "/subagent 任务" + String.fromCharCode(10) + "第二行",
    "/subagent" + String.fromCharCode(9) + "任务",
    "/subagent 任务" + FIRST_TURN_REMINDER,
  ];
  for (const text of refused) {
    assert.deepEqual(planLocalCommand({ text }), { name: "subagent", action: "invalid", reason: "subagent-not-exact" }, JSON.stringify(text));
  }
  const backend = createCliBackend({ ...ALMA });
  const session = await backend.openSession({ action: "new", sessionId: "lody-subagent-task-" + process.pid + "-" + Date.now(), cwd: root });
  const notifications = [];
  const ask = async (text) => {
    const updates = [];
    const result = await session.prompt({
      text,
      onUpdate: (update) => {
        updates.push(update);
      },
      onNotification: (method, params) => {
        notifications.push([method, params]);
      },
    });
    return { result, updates };
  };
  try {
    for (const text of accepted) {
      assert.deepEqual(planLocalCommand({ text }), { name: "subagent", action: "launch", task: text.slice(text.indexOf(" ") + 1) });
      const answer = await ask(text);
      assert.deepEqual(answer.result, { stopReason: "end_turn" });
      assert.equal(answer.updates.length, 1);
      assert.equal(answer.updates[0].sessionUpdate, "agent_message_chunk");
      assert.match(answer.updates[0].content.text, /Alma 线程/);
      assert.match(answer.updates[0].content.text, /普通消息/);
      assert.match(answer.updates[0].content.text, /子任务/);
      assert.doesNotMatch(answer.updates[0].content.text, /已启动|threadId|task-/);
    }
    for (const text of refused) {
      assert.deepEqual(planLocalCommand({ text }), { name: "subagent", action: "invalid", reason: "subagent-not-exact" }, JSON.stringify(text));
      const answer = await ask(text);
      assert.deepEqual(answer.result, { stopReason: "end_turn" }, JSON.stringify(text));
      assert.equal(answer.updates.length, 1, JSON.stringify(text));
      assert.equal(answer.updates[0].sessionUpdate, "agent_message_chunk", JSON.stringify(text));
      assert.match(answer.updates[0].content.text, /子任务/, JSON.stringify(text));
      assert.doesNotMatch(answer.updates[0].content.text, /已启动|成功/, JSON.stringify(text));
    }
    assert.equal(notifications.length, 0);
    const subagent = session.availableCommands.find((command) => command.name === "subagent");
    assert.ok(subagent);
    assert.equal(subagent.input.hint, "<task>");
    const plan = planLocalCommand({ text: "/subagent 任务" });
    assert.equal(plan.name, "subagent");
    const controller = new AbortController();
    controller.abort();
    const aborted = await errorOf(session.prompt({ text: "/subagent 任务", signal: controller.signal }));
    assert.equal(aborted && aborted.code, "ALMA_ABORTED");
    const foreignCancel = await errorOf(session.cancelSubagent({ taskId: "task-other" }));
    assert.equal(foreignCancel && foreignCancel.code, "ALMA_NOT_FOUND");
    assert.equal(await session.cancel(), undefined);
    const invalidCancel = await errorOf(session.cancelSubagent({}));
    assert.equal(invalidCancel && invalidCancel.code, "ALMA_INVALID_PARAMS");
  } finally {
    await session.close();
  }
  assert.equal(planLocalCommand({ text: "/subagent 任务" }).name, "subagent");
  const closed = await errorOf(session.prompt({ text: "/subagent 任务" }));
  assert.equal(closed && closed.code, "ALMA_SESSION_CLOSED");
  const closedCancel = await errorOf(session.cancelSubagent({ taskId: "task-other" }));
  assert.equal(closedCancel && closedCancel.code, "ALMA_SESSION_CLOSED");

  const library = createAlmaBackend({ ...ALMA });
  const librarySession = await library.openSession({ action: "new", sessionId: "lody-subagent-library-" + process.pid + "-" + Date.now(), cwd: root });
  try {
    assert.equal(librarySession.availableCommands.some((command) => command.name === "subagent"), false);
    const unsupported = await errorOf(librarySession.prompt({ text: "/subagent 任务" }));
    assert.equal(unsupported && unsupported.code, "ALMA_UNSUPPORTED");
    const cancelUnsupported = await errorOf(librarySession.cancelSubagent({ taskId: "task-other" }));
    assert.equal(cancelUnsupported && cancelUnsupported.code, "ALMA_UNSUPPORTED");
  } finally {
    await librarySession.close();
  }
});
