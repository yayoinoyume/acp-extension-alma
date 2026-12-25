import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { serveAcp } from "../../src/acp/index.mjs";
import { createFakeSession } from "./fixtures/fake-session.mjs";
import { createUpdateFilter } from "../../src/acp/updates.mjs";
import {
  spawnAdapter,
  makeStdioServer,
  initialize,
  newSession,
  promptText,
  updatesSince,
  agentTextFrom,
  toolResult,
  attachAutoAllow,
  isProcessAlive,
  repoRoot,
} from "./fixtures/client.mjs";

test("initialize negotiates v1 for v2 and v1 probes and declares only verified capabilities", async () => {
  const client = spawnAdapter();
  try {
    const v2 = await initialize(client, 2);
    assert.equal(v2.protocolVersion, 1);
    assert.equal(v2.agentCapabilities.loadSession, false);
    assert.deepEqual(v2.agentCapabilities.promptCapabilities, { image: false, audio: false, embeddedContext: false });
    assert.deepEqual(v2.agentCapabilities.mcpCapabilities, { http: false, sse: false });
    assert.deepEqual(v2.agentCapabilities.sessionCapabilities, { close: {} });
    assert.deepEqual(v2.authMethods, []);
    const v1 = await initialize(client, 1);
    assert.equal(v1.protocolVersion, 1);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("uninitialized requests, unknown sessions and invalid params return protocol errors", async () => {
  const client = spawnAdapter();
  try {
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32600);
    await assert.rejects(() => client.request("session/prompt", { sessionId: "nope", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32600);
    await assert.rejects(() => client.request("session/close", { sessionId: "nope" }), (err) => err.rpcError && err.rpcError.code === -32600);
    await initialize(client, 1);
    await assert.rejects(() => client.request("unknown/method", {}), (err) => err.rpcError && err.rpcError.code === -32601);
    await assert.rejects(() => client.request("session/prompt", { sessionId: "missing", prompt: [{ type: "text", text: "x" }] }), (err) => err.rpcError && err.rpcError.code === -32002);
    await assert.rejects(() => client.request("session/new", { cwd: "relative/path", mcpServers: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: "nope" }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], systemPrompt: { mode: "append", content: [{ type: "text", text: "x" }] } }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], configOptions: [{ configId: "x", value: "y" }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/new", { cwd: repoRoot, mcpServers: [], additionalDirectories: ["/definitely-not-a-real-dir"] }), (err) => err.rpcError && err.rpcError.code === -32602);
    client.notify("session/cancel", { sessionId: "missing" });
    const s = await newSession(client, []);
    assert.ok(s.sessionId);
  } finally {
    await client.dispose();
  }
});

test("invalid frames get JSON-RPC errors and stdout contains only protocol frames", async () => {
  const client = spawnAdapter();
  try {
    let before = client.messages.length;
    client.sendRaw("not json\n");
    const parseErr = await client.waitFor((msg) => msg.error && msg.error.code === -32700, 5000, before);
    assert.equal(parseErr.id, null);
    client.sendRaw("\n");
    before = client.messages.length;
    client.sendRaw("[1,2,3]\n");
    const arrayErr = await client.waitFor((msg) => msg.error && msg.error.code === -32600 && msg.id === null, 5000, before);
    assert.ok(arrayErr);
    before = client.messages.length;
    client.sendRaw("{\"jsonrpc\":\"2.0\",\"id\":7}\n");
    const noMethod = await client.waitFor((msg) => msg.id === 7 && msg.error && msg.error.code === -32600, 5000, before);
    assert.ok(noMethod);
    before = client.messages.length;
    client.sendRaw("{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"bogus\"}\n");
    const notFound = await client.waitFor((msg) => msg.id === 8 && msg.error && msg.error.code === -32601, 5000, before);
    assert.ok(notFound);
    before = client.messages.length;
    client.sendRaw("{\"jsonrpc\":\"1.0\",\"id\":9,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}\n");
    const badVersion = await client.waitFor((msg) => msg.id === 9 && msg.error && msg.error.code === -32600, 5000, before);
    assert.ok(badVersion);
    before = client.messages.length;
    client.sendRaw("{\"jsonrpc\":\"2.0\",\"id\":{\"bad\":1},\"method\":\"initialize\",\"params\":{\"protocolVersion\":1}}\n");
    const badId = await client.waitFor((msg) => msg.error && msg.error.code === -32600 && msg.id === null, 5000, before);
    assert.ok(badId);
    client.sendRaw("{\"jsonrpc\":\"2.0\",\"method\":\"unknown/notification\",\"params\":{}}\n");
    const init = await initialize(client, 1);
    assert.equal(init.protocolVersion, 1);
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("two-turn prompts, resource_link mapping, unsupported blocks and streaming order", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, []);
    const before1 = client.messages.length;
    const r1 = await promptText(client, s.sessionId, "hello");
    assert.equal(r1.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, before1, s.sessionId)), /#1: hello/);
    const before2 = client.messages.length;
    const r2 = await client.request("session/prompt", {
      sessionId: s.sessionId,
      prompt: [
        { type: "text", text: "read this" },
        { type: "resource_link", uri: "file:///definitely/not/read.txt", name: "note.txt", mimeType: "text/plain", description: "synthetic" },
      ],
    });
    assert.equal(r2.stopReason, "end_turn");
    const text2 = agentTextFrom(updatesSince(client, before2, s.sessionId));
    assert.match(text2, /#2: read this/);
    assert.match(text2, /resource_link/);
    assert.match(text2, /note\.txt/);
    assert.match(text2, /file:\/\/\/definitely\/not\/read\.txt/);
    await assert.rejects(() => client.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "image", data: "AA==", mimeType: "image/png" }] }), (err) => err.rpcError && err.rpcError.code === -32602);
    await assert.rejects(() => client.request("session/prompt", { sessionId: s.sessionId, prompt: [] }), (err) => err.rpcError && err.rpcError.code === -32602);
    const before3 = client.messages.length;
    const r3 = await promptText(client, s.sessionId, "third");
    assert.equal(r3.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, before3, s.sessionId)), /#3: third/);
    const beforeStream = client.messages.length;
    const streamId = client.nextId;
    const rStream = await promptText(client, s.sessionId, "STREAM");
    assert.equal(rStream.stopReason, "end_turn");
    const streamUpdates = updatesSince(client, beforeStream, s.sessionId);
    const chunks = streamUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text);
    assert.deepEqual(chunks, ["chunk-1", "chunk-2", "chunk-3"]);
    const responseIndex = client.messages.findIndex((msg) => msg.id === streamId && !msg.method);
    const lastChunkIndex = client.messages.findIndex((msg) => msg.method === "session/update" && msg.params && msg.params.update && msg.params.update.content && msg.params.update.content.text === "chunk-3");
    assert.ok(responseIndex > lastChunkIndex);
  } finally {
    await client.dispose();
  }
});

test("cancel handles slow prompts, exceptions, late updates and duplicate notifications", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, []);
    const beforeSlow = client.messages.length;
    const slowId = client.nextId;
    const slowPromise = promptText(client, s.sessionId, "SLOW");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === s.sessionId && msg.params.update && msg.params.update.content && msg.params.update.content.text === "slow-started", 5000, beforeSlow);
    client.notify("session/cancel", { sessionId: s.sessionId });
    client.notify("session/cancel", { sessionId: s.sessionId });
    const slowRes = await slowPromise;
    assert.equal(slowRes.stopReason, "cancelled");
    assert.equal(client.responseCount(slowId), 1);

    const doneId = client.nextId;
    const doneRes = await promptText(client, s.sessionId, "after");
    assert.equal(doneRes.stopReason, "end_turn");
    client.notify("session/cancel", { sessionId: s.sessionId });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(client.responseCount(doneId), 1);

    const beforeNext = client.messages.length;
    const nextRes = await promptText(client, s.sessionId, "next");
    assert.equal(nextRes.stopReason, "end_turn");
    assert.match(agentTextFrom(updatesSince(client, beforeNext, s.sessionId)), /next/);

    const throwId = client.nextId;
    const throwPromise = promptText(client, s.sessionId, "CANCEL_THROW");
    client.notify("session/cancel", { sessionId: s.sessionId });
    const throwRes = await throwPromise;
    assert.equal(throwRes.stopReason, "cancelled");
    assert.equal(client.responseCount(throwId), 1);

    const beforeLeak = client.messages.length;
    const leakRes = await promptText(client, s.sessionId, "LEAK");
    assert.equal(leakRes.stopReason, "end_turn");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const leaked = updatesSince(client, beforeLeak, s.sessionId).filter((u) => u.sessionUpdate === "agent_message_chunk" && u.content && u.content.text === "LEAKED");
    assert.equal(leaked.length, 0);
  } finally {
    await client.dispose();
  }
});

test("same-session reentry is rejected while a prompt is active and recovers afterwards", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, []);
    const before = client.messages.length;
    const slowPromise = promptText(client, s.sessionId, "SLOW");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === s.sessionId && msg.params.update && msg.params.update.content && msg.params.update.content.text === "slow-started", 5000, before);
    await assert.rejects(() => promptText(client, s.sessionId, "second"), (err) => err.rpcError && err.rpcError.code === -32600);
    client.notify("session/cancel", { sessionId: s.sessionId });
    const slowRes = await slowPromise;
    assert.equal(slowRes.stopReason, "cancelled");
    const next = await promptText(client, s.sessionId, "ok");
    assert.equal(next.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
});

test("session/close cancels an active prompt and repeated close succeeds", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const before = client.messages.length;
    const promptId = client.nextId;
    const pendingPrompt = promptText(client, s.sessionId, "SLOW");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === s.sessionId && msg.params.update && msg.params.update.content && msg.params.update.content.text === "slow-started", 5000, before);
    assert.deepEqual(await client.request("session/close", { sessionId: s.sessionId }), {});
    assert.deepEqual(await client.request("session/close", { sessionId: s.sessionId }), {});
    const res = await pendingPrompt;
    assert.equal(res.stopReason, "cancelled");
    assert.equal(client.responseCount(promptId), 1);
    await assert.rejects(() => promptText(client, s.sessionId, "x"), (err) => err.rpcError && err.rpcError.code === -32002);
  } finally {
    await client.dispose();
  }
});

test("stdin end closes sessions and reaps tool child processes", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, [makeStdioServer("A")]);
    const pid = Number(await toolResult(client, s.sessionId, "/tool fixture-A/pid {}"));
    assert.equal(isProcessAlive(pid), true);
    client.closeInput();
    const exit = await client.waitExit(5000);
    assert.equal(exit.code, 0);
    assert.equal(isProcessAlive(pid), false);
  } finally {
    await client.dispose();
  }
});

test("in-process streams handle backpressure and split UTF-8 input with ordered updates", async () => {
  const input = new PassThrough();
  let outputBuffer = "";
  const lines = [];
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, callback) {
      setTimeout(() => {
        outputBuffer += chunk.toString("utf8");
        let index;
        while ((index = outputBuffer.indexOf("\n")) !== -1) {
          lines.push(outputBuffer.slice(0, index));
          outputBuffer = outputBuffer.slice(index + 1);
        }
        callback();
      }, 1);
    },
  });
  const done = serveAcp({
    stdin: input,
    stdout: output,
    createSession: createFakeSession,
  });
  const waitUntil = async (predicate, timeoutMs) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: repoRoot, mcpServers: [] } }) + "\n");
  await waitUntil(() => lines.some((line) => JSON.parse(line).id === 2), 5000);
  const sessionId = lines.map((line) => JSON.parse(line)).find((msg) => msg.id === 2).result.sessionId;
  const utf8Body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "中文🙂" }] } }) + "\n", "utf8");
  const marker = Buffer.from("中", "utf8");
  const splitAt = utf8Body.indexOf(marker) + 1;
  input.write(utf8Body.subarray(0, splitAt));
  input.write(utf8Body.subarray(splitAt));
  await waitUntil(() => lines.some((line) => JSON.parse(line).id === 3), 5000);
  const parsedAfterUtf8 = lines.map((line) => JSON.parse(line));
  assert.equal(parsedAfterUtf8.find((msg) => msg.id === 3).result.stopReason, "end_turn");
  const utf8Text = parsedAfterUtf8.filter((msg) => msg.method === "session/update" && msg.params && msg.params.update && msg.params.update.sessionUpdate === "agent_message_chunk").map((msg) => msg.params.update.content.text).join("");
  assert.match(utf8Text, /中文🙂/);
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "MANY" }] } }) + "\n");
  await waitUntil(() => lines.some((line) => JSON.parse(line).id === 4), 15000);
  const parsedAfterMany = lines.map((line) => JSON.parse(line));
  const manyChunks = parsedAfterMany.filter((msg) => msg.method === "session/update" && msg.params && msg.params.update && msg.params.update.sessionUpdate === "agent_message_chunk").map((msg) => msg.params.update.content.text).filter((text) => text.indexOf("x".repeat(200)) === 0);
  assert.equal(manyChunks.length, 100);
  assert.equal(manyChunks[0], "x".repeat(200) + "-0");
  assert.equal(manyChunks[99], "x".repeat(200) + "-99");
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
  input.end();
  await done;
});

test("concurrent sessions keep request ids, updates and tools isolated", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const a = await newSession(client, [makeStdioServer("A")]);
    const b = await newSession(client, [makeStdioServer("B")]);
    const before = client.messages.length;
    const idA = client.nextId;
    const slowA = promptText(client, a.sessionId, "SLOW");
    await client.waitFor((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === a.sessionId && msg.params.update && msg.params.update.content && msg.params.update.content.text === "slow-started", 5000, before);
    const idB = client.nextId;
    const resB = await promptText(client, b.sessionId, "concurrent-B");
    assert.equal(resB.stopReason, "end_turn");
    assert.equal(client.responseCount(idB), 1);
    client.notify("session/cancel", { sessionId: a.sessionId });
    const resA = await slowA;
    assert.equal(resA.stopReason, "cancelled");
    assert.equal(client.responseCount(idA), 1);
    const updatesA = updatesSince(client, before, a.sessionId);
    const updatesB = updatesSince(client, before, b.sessionId);
    assert.match(agentTextFrom(updatesB), /concurrent-B/);
    assert.doesNotMatch(agentTextFrom(updatesA), /concurrent-B/);
    assert.doesNotMatch(agentTextFrom(updatesB), /slow-started/);
    const toolA = await toolResult(client, a.sessionId, "/tool fixture-A/echo {\"message\":\"ca\"}");
    const toolB = await toolResult(client, b.sessionId, "/tool fixture-B/echo {\"message\":\"cb\"}");
    assert.equal(toolA, "ECHO[A]:ca");
    assert.equal(toolB, "ECHO[B]:cb");
    assert.equal(client.invalidLines.length, 0);
  } finally {
    await client.dispose();
  }
});

test("session prompt exceptions become safe protocol errors and keep the session usable", async () => {
  const client = spawnAdapter();
  try {
    attachAutoAllow(client);
    await initialize(client, 1);
    const s = await newSession(client, []);
    await assert.rejects(() => promptText(client, s.sessionId, "FAIL"), (err) => err.rpcError && err.rpcError.code === -32603 && err.rpcError.message === "FAKE_PROMPT_FAILURE" && !/stack| at /.test(err.rpcError.message));
    const next = await promptText(client, s.sessionId, "recover");
    assert.equal(next.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
});

test("chunk metadata forwards a bounded turnId only on agent text chunks", () => {
  const filter = createUpdateFilter({
    clientCapabilities: { plan: false, booleanConfigOptions: false, notices: false, compaction: false, subagents: false, promptSuggestions: false, subagentEvents: true },
  });
  const base = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" }, messageId: "m1" };
  assert.deepEqual(filter({ ...base, _meta: { lody: { turnId: "m1" } } })._meta, { lody: { turnId: "m1" } });
  assert.deepEqual(filter({ ...base, _meta: { lody: { turnId: "m1", titleSource: "generated", extra: 1 } } })._meta, { lody: { turnId: "m1" } });
  for (const bad of [5, "", "x".repeat(513), { id: "m1" }, ["m1"], null]) {
    assert.equal(filter({ ...base, _meta: { lody: { turnId: bad } } })._meta, undefined);
  }
  assert.equal(filter({ ...base, _meta: { other: { turnId: "m1" } } })._meta, undefined);
  assert.equal(filter({ ...base, _meta: "m1" })._meta, undefined);
  assert.equal(filter({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t" }, _meta: { lody: { turnId: "m1" } } })._meta, undefined);
  assert.equal(filter({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "u" }, _meta: { lody: { turnId: "m1" } } })._meta, undefined);
});
