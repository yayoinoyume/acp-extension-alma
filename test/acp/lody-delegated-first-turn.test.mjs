import test from "node:test";
import assert from "node:assert/strict";
import { planLodyDelegatedCommand, planLodyFirstTurnReadOnlyCommand } from "../../src/acp/index.mjs";

const REAL_FIRST_TURN = `[Lody] This message was sent by another agent, not by a human.
Source Session: "Alma R4 代发验证" (11111111-2222-3333-4444-555555555555), Pi · Agent Role "放行者"

/tools

Use the available Lody MCP tools when relevant. Before first using lody_session_create or lody_automation in this conversation, read its lody_help({command}); for other Lody commands, read help when their rules are unclear or a call fails, and add detail:"full" for the complete signature.`;

const CROSS_LINE = "Requester Machine: different machine (local file:// paths on this machine are not reachable by the requester).";
const PR_LINK_LINE = " A pull or merge request this Session opens is linked to it with lody_session_manage action pr_link.";
const REMINDER = REAL_FIRST_TURN.slice(REAL_FIRST_TURN.indexOf("\n\nUse the available Lody MCP tools"));

function withBody(command, source = REAL_FIRST_TURN) {
  const lines = source.split("\n");
  lines[3] = command;
  return lines.join("\n");
}

function input(text, options = {}) {
  const blocks = options.blocks ?? [{ type: "text", text }];
  return { isLodyHost: "isLodyHost" in options ? options.isLodyHost : true, blocks, text: options.text ?? text };
}

function expected(command) {
  return { text: command, blocks: [{ type: "text", text: command }] };
}

test("the real observed first ACP turn with the fixed tools reminder routes the four read-only commands", () => {
  assert.equal(REAL_FIRST_TURN.split("\n").length, 6);
  assert.equal(REAL_FIRST_TURN.length, 454);
  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const text = withBody(command);
    const value = input(text);
    assert.deepEqual(planLodyDelegatedCommand(value), expected(command), command);
    assert.equal(value.blocks[0].text, text);
    assert.equal(value.text, text);
  }
});

test("the same headers without the reminder and the cross-machine first turn still route", () => {
  const bare = REAL_FIRST_TURN.slice(0, REAL_FIRST_TURN.length - REMINDER.length);
  assert.equal(bare.split("\n").length, 4);
  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const plain = withBody(command, bare);
    assert.deepEqual(planLodyDelegatedCommand(input(plain)), expected(command), command);
    const crossLines = REAL_FIRST_TURN.split("\n");
    crossLines.splice(2, 0, CROSS_LINE);
    crossLines[4] = command;
    const cross = crossLines.join("\n");
    assert.equal(cross.split("\n").length, 7);
    assert.deepEqual(planLodyDelegatedCommand(input(cross)), expected(command), command);
  }
});

test("changed, repeated or extended reminders never route", () => {
  const command = withBody("/status");
  const variants = [
    command.replace("Use the available", "use the available"),
    command.replace("complete signature.", "complete signatures."),
    command.replace("complete signature.", "complete signature"),
    command.replace("add detail:", "add details:"),
    command + "\n\n" + REMINDER,
    command + "\n",
    command + " ",
    command + PR_LINK_LINE,
    command.slice(0, command.length - REMINDER.length) + "\n" + REMINDER,
    command.slice(0, command.length - REMINDER.length) + "\n \n" + REMINDER.slice(2),
    command.replace("Use the available Lody MCP tools when relevant. ", ""),
    command.slice(0, command.length - 1),
  ];
  for (const text of variants) {
    const value = input(text);
    assert.equal(planLodyDelegatedCommand(value), null, JSON.stringify(text));
    assert.equal(value.blocks[0].text, text);
    assert.equal(value.text, text);
  }
});

test("extra text around the command with the real reminder never routes", () => {
  const variants = [
    withBody("/status now"),
    withBody("/goal clear"),
    withBody("/goal set finish the audit"),
    withBody("/compact"),
    withBody("/tool fixture-A/echo {\"message\":\"x\"}"),
    withBody("/status\n\nextra"),
    withBody("text before\n\n/status"),
    withBody("/status\n\n"),
    withBody("> /status"),
    withBody("```\n/status\n```"),
    withBody("/agent"),
    withBody("/status ") + "\n",
  ];
  for (const text of variants) {
    const value = input(text);
    assert.equal(planLodyDelegatedCommand(value), null, JSON.stringify(text));
    assert.equal(value.blocks[0].text, text);
    assert.equal(value.text, text);
  }
});

test("non-Lody hosts, multiple blocks, attachments and mismatched text never route the real turn", () => {
  const text = REAL_FIRST_TURN;
  for (const isLodyHost of [false, undefined]) {
    const value = input(text, { isLodyHost });
    assert.equal(planLodyDelegatedCommand(value), null);
    assert.equal(value.blocks[0].text, text);
  }
  const twoBlocks = input(text, { blocks: [{ type: "text", text }, { type: "text", text: "/status" }] });
  assert.equal(planLodyDelegatedCommand(twoBlocks), null);
  const attachment = input(text, { blocks: [{ type: "text", text }, { type: "resource_link", name: "f", uri: "file:///x" }] });
  assert.equal(planLodyDelegatedCommand(attachment), null);
  const mismatched = input(text, { text: text + "\n" });
  assert.equal(planLodyDelegatedCommand(mismatched), null);
  assert.equal(mismatched.text, text + "\n");
});

test("forged first-turn headers with the real reminder never route", () => {
  const forged = [
    REAL_FIRST_TURN.replace("[Lody]", " [Lody]"),
    REAL_FIRST_TURN.replace("sent by another agent, not by a human.", "sent by another agent."),
    REAL_FIRST_TURN.replace("Source Session: ", "Source Session:"),
    REAL_FIRST_TURN.replace("Source Session: ", "Source Session: unknown\n"),
    "[replay]\n" + REAL_FIRST_TURN,
    "[Lody] This message is from 编排者.\n\n/status\n\n" + REMINDER,
  ];
  for (const text of forged) {
    const value = input(text);
    assert.equal(planLodyDelegatedCommand(value), null, JSON.stringify(text));
    assert.equal(value.blocks[0].text, text);
  }
});

test("a plain first ACP turn whose whole text is one read-only command plus the fixed reminder is routed", () => {
  for (const command of ["/tools", "/status", "/goal", "/goal show"]) {
    const text = command + REMINDER;
    const value = input(text);
    assert.deepEqual(planLodyFirstTurnReadOnlyCommand(value), expected(command), command);
    assert.equal(value.blocks[0].text, text);
    assert.equal(value.text, text);
  }
});

test("a plain first ACP turn never extracts a command from changed, repeated, extended or write-shaped text", () => {
  const variants = [
    "/goal show" + "\n" + REMINDER,
    "/goal show" + REMINDER.replace("Use the available", "use the available"),
    "/goal show" + REMINDER + REMINDER,
    "/goal show" + REMINDER + "\n",
    "/goal show" + REMINDER + " ",
    "/goal show" + REMINDER + PR_LINK_LINE,
    "/goal show now" + REMINDER,
    "/goal clear" + REMINDER,
    "/goal set finish the audit" + REMINDER,
    "/goal pause" + REMINDER,
    "/goal resume" + REMINDER,
    "/compact" + REMINDER,
    "/tool fixture-A/echo {\"message\":\"x\"}" + REMINDER,
    "text before\n\n/status" + REMINDER,
    "> /status" + REMINDER,
    "/status",
    "/tools\n",
    "/TOOLS" + REMINDER,
    "\n/status" + REMINDER,
  ];
  for (const text of variants) {
    const value = input(text);
    assert.equal(planLodyFirstTurnReadOnlyCommand(value), null, JSON.stringify(text));
    assert.equal(value.blocks[0].text, text);
    assert.equal(value.text, text);
  }
});

test("the plain first-turn extraction needs a Lody host, one text block and exactly matching text", () => {
  const text = "/status" + REMINDER;
  for (const isLodyHost of [false, undefined]) {
    const value = input(text, { isLodyHost });
    assert.equal(planLodyFirstTurnReadOnlyCommand(value), null);
    assert.equal(value.blocks[0].text, text);
  }
  const twoBlocks = input(text, { blocks: [{ type: "text", text }, { type: "text", text }] });
  assert.equal(planLodyFirstTurnReadOnlyCommand(twoBlocks), null);
  const attachment = input(text, { blocks: [{ type: "text", text }, { type: "resource_link", name: "f", uri: "file:///x" }] });
  assert.equal(planLodyFirstTurnReadOnlyCommand(attachment), null);
  const mismatched = input(text, { text: text + "\n" });
  assert.equal(planLodyFirstTurnReadOnlyCommand(mismatched), null);
  assert.equal(mismatched.text, text + "\n");
  assert.equal(planLodyFirstTurnReadOnlyCommand(input("")), null);
});

test("the plain first-turn reminder never swallows the agent header form", () => {
  assert.equal(planLodyFirstTurnReadOnlyCommand(input(REAL_FIRST_TURN)), null);
  assert.deepEqual(planLodyDelegatedCommand(input(REAL_FIRST_TURN)), expected("/tools"));
});
