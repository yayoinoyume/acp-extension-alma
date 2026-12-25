import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
} from "../alma/fixtures/fake-alma.mjs";
import {
  MODELS,
  makeWorkDir,
  isolatedEnv,
  spawnAlmaAcp,
  runNodeCapture,
  initialize,
  updatesSince,
  recordName,
} from "./fixtures/harness.mjs";

test("CLI help, version, loopback check and argument validation stay side-effect free", async (t) => {
  const work = await makeWorkDir(t, "int-cli-");
  const env = isolatedEnv(work);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  const stateRoot = path.join(env.XDG_STATE_HOME, "acp-extension-alma");
  const version = await runNodeCapture(["--version"], { cwd: work, env });
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "acp-extension-alma 0.1.0");
  assert.equal(version.stderr, "");
  const help = await runNodeCapture(["--help"], { cwd: work, env });
  assert.equal(help.code, 0);
  assert.equal(help.stderr, "");
  assert.ok(help.stdout.includes("docs/usage.txt"));
  assert.ok(help.stdout.includes("--state-dir"));
  assert.ok(help.stdout.includes("--port"));
  assert.ok(help.stdout.includes("--check"));
  const beforeCheck = server.requests.length;
  const check = await runNodeCapture(["--check", "--port", String(server.port)], { cwd: work, env });
  assert.equal(check.code, 0);
  assert.equal(check.stderr, "");
  assert.match(check.stdout, /Alma reachable/);
  assert.match(check.stdout, /0\.4\.3056-fake/);
  const checkRequests = server.requests.slice(beforeCheck);
  assert.equal(checkRequests.length, 1);
  assert.equal(checkRequests[0].method + " " + checkRequests[0].path, "GET /api/health");
  const nonLoopback = await runNodeCapture(["--check", "--port", String(server.port), "--host", "0.0.0.0"], { cwd: work, env });
  assert.equal(nonLoopback.code, 1);
  assert.equal(nonLoopback.stdout, "");
  assert.match(nonLoopback.stderr, /loopback/i);
  assert.equal(server.requests.length, beforeCheck + 1);
  const closedServer = http.createServer();
  await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
  const closedPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));
  const refused = await runNodeCapture(["--check", "--port", String(closedPort)], { cwd: work, env, timeoutMs: 15000 });
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /check failed/);
  const relative = await runNodeCapture(["--state-dir", "relative/path"], { cwd: work, env });
  assert.equal(relative.code, 2);
  assert.equal(relative.stdout, "");
  assert.match(relative.stderr, /绝对路径/);
  const unknown = await runNodeCapture(["--nope"], { cwd: work, env });
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /未知参数/);
  assert.equal(fsSync.existsSync(stateRoot), false);
});

test("default private state dir survives host cwd changes and stdin EOF exits cleanly", async (t) => {
  const work = await makeWorkDir(t, "int-default-");
  const cwd1 = path.join(work, "cwd-one");
  const cwd2 = path.join(work, "cwd-two");
  await fs.mkdir(cwd1);
  await fs.mkdir(cwd2);
  const env = isolatedEnv(work);
  const server = await startFakeAlma({ models: MODELS });
  t.after(() => server.close());
  let turn = 0;
  server.onGenerate = (frame, conn) => {
    turn += 1;
    const threadId = frame.data.threadId;
    const mid = threadId + "--d" + turn;
    conn.send(threadGenerating(threadId, true));
    conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
    conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "ok" + turn }]));
    conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
  };
  const client = spawnAlmaAcp({ cwd: cwd1, env, args: ["--port", String(server.port)] });
  t.after(() => client.dispose());
  await initialize(client, 2);
  const session = await client.request("session/new", { cwd: cwd1, mcpServers: [] });
  const before1 = client.messages.length;
  const first = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "first" }] }, { timeoutMs: 10000 });
  assert.equal(first.stopReason, "end_turn");
  assert.equal(updatesSince(client, before1, session.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""), "ok1");
  const defaultDir = path.join(env.XDG_STATE_HOME, "acp-extension-alma");
  const files = await fs.readdir(defaultDir);
  assert.deepEqual(files, [recordName(session.sessionId)]);
  assert.deepEqual(await fs.readdir(cwd1), []);
  client.closeInput();
  const exit1 = await client.waitExit(5000);
  assert.equal(exit1.code, 0);
  const client2 = spawnAlmaAcp({ cwd: cwd2, env, args: ["--port", String(server.port)] });
  t.after(() => client2.dispose());
  await initialize(client2, 2);
  const listed = await client2.request("session/list", { cwd: cwd1 });
  assert.equal(listed.sessions.some((item) => item.sessionId === session.sessionId), true);
  const resumed = await client2.request("session/resume", { sessionId: session.sessionId, cwd: cwd1, mcpServers: [] }, { timeoutMs: 10000 });
  assert.equal(typeof resumed.sessionId, "undefined");
  assert.ok(Array.isArray(resumed.configOptions));
  const before2 = client2.messages.length;
  const second = await client2.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "second" }] }, { timeoutMs: 10000 });
  assert.equal(second.stopReason, "end_turn");
  assert.equal(updatesSince(client2, before2, session.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join(""), "ok2");
  assert.equal(server.frames.filter((f) => f.type === "generate_response").map((f) => f.data.threadId).join(","), "thread-1,thread-1");
  assert.equal(server.requests.filter((r) => r.method === "POST" && r.path === "/api/threads").length, 1);
  await client2.request("session/close", { sessionId: session.sessionId });
  client2.closeInput();
  const exit2 = await client2.waitExit(5000);
  assert.equal(exit2.code, 0);
});
