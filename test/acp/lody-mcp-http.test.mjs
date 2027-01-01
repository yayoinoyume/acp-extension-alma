import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpError, connectMcpServers, summarizeMcpConnections } from "../../src/acp/mcp.mjs";
import { backendCapabilities, renderMcpToolListing } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";
import { readClientCapabilities } from "../../src/acp/updates.mjs";
import {
  CANCEL_NOTIFY_TIMEOUT_MS,
  HTTP_MAX_EVENT_BYTES,
  buildHttpHeaders,
  createHttpConnection,
  createSseDecoder,
  createToolCallCancellation,
  handshakeNotifyOptions,
  readHttpMcpResponse,
  readSessionIdOrRelease,
  sessionIdFromHeaders,
  validateHttpEntry,
} from "../../src/acp/mcp-http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

function httpConnector() {
  return { validate: validateHttpEntry, connect: createHttpConnection };
}

function jsonBody(body) {
  return new Response(body, { headers: { "content-type": "application/json; charset=utf-8" } });
}

function sseBody(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

function failedBody(message) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {"));
      controller.error(new Error(message));
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

function trackedResponse(mediaType, chunks, options = {}) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (options.fail) controller.error(new Error(options.fail));
      else if (options.close !== false) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { headers: { "content-type": mediaType } }),
    stream,
    isCancelled: () => cancelled,
  };
}

async function failureOf(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  return null;
}

function jsonValue(value) {
  return jsonBody(JSON.stringify(value));
}

function sseValue(value) {
  return sseBody(["data: " + JSON.stringify(value) + "\n\n"]);
}

test("capability projection advertises HTTP MCP only for a Lody host behind a declaring backend", () => {
  const declared = {
    loadSession: false,
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
    mcpCapabilities: { http: true, sse: false },
    sessionCapabilities: { close: {} },
  };
  const client = readClientCapabilities(undefined);
  const support = readLodySupport({});
  const lody = backendCapabilities({ agentCapabilities: declared }, client, support, true);
  assert.deepEqual(lody.mcpCapabilities, { http: true, sse: false });
  const other = backendCapabilities({ agentCapabilities: declared }, client, support, false);
  assert.deepEqual(other.mcpCapabilities, { http: false, sse: false });
  const undeclared = backendCapabilities(
    { agentCapabilities: { ...declared, mcpCapabilities: { http: false, sse: false } } },
    client,
    support,
    true,
  );
  assert.deepEqual(undeclared.mcpCapabilities, { http: false, sse: false });
});

test("HTTP server entries keep Lody coordinator markers and reject unsafe fields without echoing them", () => {
  const builtin = validateHttpEntry(
    {
      type: "http",
      name: "lody",
      url: "http://127.0.0.1:43127/mcp",
      headers: [
        { name: "x-lody-mcp-session-id", value: "marker-session" },
        { name: "x-lody-mcp-workspace-id", value: "marker-workspace" },
        { name: "x-lody-mcp-machine-id", value: "marker-machine" },
        { name: "x-lody-mcp-workdir-b64", value: "marker-workdir" },
        { name: "X-Custom-Marker", value: "marker-custom" },
      ],
    },
    "lody",
  );
  assert.equal(builtin.name, "lody");
  assert.equal(builtin.url.href, "http://127.0.0.1:43127/mcp");
  assert.deepEqual(
    builtin.headers.map((header) => header.name.toLowerCase()).sort(),
    [
      "x-custom-marker",
      "x-lody-mcp-machine-id",
      "x-lody-mcp-session-id",
      "x-lody-mcp-workdir-b64",
      "x-lody-mcp-workspace-id",
    ],
  );
  const remote = validateHttpEntry({ type: "http", name: "remote", url: "https://mcp.example.test/rpc" }, "remote");
  assert.equal(remote.url.href, "https://mcp.example.test/rpc");
  assert.deepEqual(remote.headers, []);
  const loopbackV6 = validateHttpEntry({ type: "http", name: "v6", url: "http://[::1]:9/mcp" }, "v6");
  assert.equal(loopbackV6.url.hostname, "[::1]");
  const localhost = validateHttpEntry({ type: "http", name: "host", url: "http://localhost:9/mcp" }, "host");
  assert.equal(localhost.url.hostname, "localhost");

  const rejected = [
    { url: "http://10.0.0.1/mcp" },
    { url: "http://127.0.0.1.example.test/mcp" },
    { url: "ftp://127.0.0.1/mcp" },
    { url: "https://marker@mcp.example.test/rpc" },
    { url: "https://mcp.example.test/rpc#fragment" },
    { url: "" },
    { url: undefined },
    { headers: [{ name: "Mcp-Session-Id", value: "marker-foreign" }] },
    { headers: [{ name: "MCP-Protocol-Version", value: "2025-06-18" }] },
    { headers: [{ name: "Content-Type", value: "text/plain" }] },
    { headers: [{ name: "Accept", value: "text/event-stream" }] },
    { headers: [{ name: "Host", value: "evil.test" }] },
    { headers: [{ name: "X-Test-Marker", value: "marker-1" }, { name: "x-test-marker", value: "marker-2" }] },
    { headers: [{ name: "Bad Header", value: "marker" }] },
    { headers: [{ name: "X-Test-Marker", value: "marker\r\nInjected: 1" }] },
    { headers: "nope" },
    { headers: [{ name: "X-Test-Marker", value: 1 }] },
  ];
  for (const overrides of rejected) {
    assert.throws(
      () => validateHttpEntry({ type: "http", name: "bad", url: "https://mcp.example.test/rpc", ...overrides }, "bad"),
      (err) => err instanceof McpError && err.code === "invalid_params",
    );
  }
  assert.throws(
    () => validateHttpEntry({ type: "http", name: "bad", url: "ftp://marker@mcp.example.test/rpc" }, "bad"),
    (err) => err instanceof McpError && !err.message.includes("marker") && !err.message.includes("example.test"),
  );
});

test("session ids are adopted only from visible ASCII header values", () => {
  assert.equal(sessionIdFromHeaders(new Headers({ "mcp-session-id": "marker-session" })), "marker-session");
  assert.equal(sessionIdFromHeaders(new Headers()), null);
  for (const value of ["", "has space", "caf\u00e9", "a".repeat(1025)]) {
    assert.throws(
      () => sessionIdFromHeaders(new Headers({ "mcp-session-id": value })),
      (err) => err instanceof McpError && err.code === "protocol",
    );
  }
});

test("SSE framing survives every chunk boundary, multiline data, CRLF and EOF", () => {
  const first = "data: {\"jsonrpc\":\"2.0\",\"id\":1,\ndata: \"result\":{\"ok\":true}}\n\n";
  const source = ": keepalive\r\n\r\n" + first;
  const expected = "{\"jsonrpc\":\"2.0\",\"id\":1,\n\"result\":{\"ok\":true}}";
  const decoder = createSseDecoder();
  assert.deepEqual(decoder.push(source), [expected]);
  assert.deepEqual(decoder.end(), []);
  for (let split = 1; split < source.length; split++) {
    const splitDecoder = createSseDecoder();
    const payloads = [...splitDecoder.push(source.slice(0, split)), ...splitDecoder.push(source.slice(split)), ...splitDecoder.end()];
    assert.deepEqual(payloads, [expected], "split at " + split);
  }
  const crDecoded = createSseDecoder();
  assert.deepEqual(crDecoded.push("data: a\r\rdata: b\r\r"), ["a"]);
  assert.deepEqual(crDecoded.push("\r"), ["b"]);
  const comments = createSseDecoder();
  assert.deepEqual(comments.push(": ping\nevent: message\nid: 4\nretry: 10\n\n"), []);
  const eof = createSseDecoder();
  assert.deepEqual(eof.push("data: {\"done\":true}"), []);
  assert.deepEqual(eof.end(), ["{\"done\":true}"]);
  const multilineEof = createSseDecoder();
  assert.deepEqual(multilineEof.push("data: one\ndata: two\n"), []);
  assert.deepEqual(multilineEof.end(), ["one\ntwo"]);
  assert.throws(
    () => createSseDecoder().push("data: " + "x".repeat(HTTP_MAX_EVENT_BYTES)),
    (err) => err instanceof McpError && err.code === "protocol",
  );
});

test("SSE event byte limits accumulate per event in UTF-8 and reset at event boundaries", () => {
  const payload = "a".repeat(9000);
  let bulk = "";
  for (let index = 0; index < 120; index += 1) bulk += "data: " + payload + "\n\n";
  assert.ok(bulk.length > HTTP_MAX_EVENT_BYTES);
  const bulkDecoder = createSseDecoder();
  const bulkEvents = bulkDecoder.push(bulk);
  assert.equal(bulkEvents.length, 120);
  assert.equal(bulkEvents[0], payload);
  assert.equal(bulkEvents[119], payload);

  const half = "a".repeat(600000);
  const reset = createSseDecoder();
  assert.deepEqual(reset.push("data: " + half + "\n\ndata: " + half + "\n\n"), [half, half]);

  const accumulated = createSseDecoder();
  assert.deepEqual(accumulated.push("data: " + half + "\n"), []);
  assert.throws(
    () => accumulated.push("data: " + half + "\n"),
    (err) => err instanceof McpError && err.code === "protocol",
  );

  const utf8 = createSseDecoder();
  assert.throws(
    () => utf8.push("data: " + "\u4e2d".repeat(400000) + "\n\n"),
    (err) => err instanceof McpError && err.code === "protocol",
  );

  const pendingLine = createSseDecoder();
  pendingLine.push("data: " + "a".repeat(600000));
  assert.throws(
    () => pendingLine.push("a".repeat(600000)),
    (err) => err instanceof McpError && err.code === "protocol",
  );
});

test("HTTP response media types must match exactly", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } });
  const accepted = await readHttpMcpResponse(
    new Response(body, { headers: { "content-type": "Application/JSON; charset=utf-8" } }),
    { id: 7 },
  );
  assert.deepEqual(accepted, { ok: true });
  for (const type of [
    "application/jsonx",
    "text/plain; profile=application/json",
    "text/event-streamish",
    "application/json, text/event-stream",
    "",
  ]) {
    const err = await failureOf(readHttpMcpResponse(new Response(body, { headers: { "content-type": type } }), { id: 7 }));
    assert.ok(err instanceof McpError, type);
    assert.equal(err.code, "protocol", type);
  }
});

test("JSON-RPC responses require 2.0, matching id, exclusive result or error, and sanitized errors", async () => {
  for (const wrap of [jsonValue, sseValue]) {
    assert.deepEqual(await readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result: { ok: true } }), { id: 7 }), { ok: true });
    const rpc = await failureOf(
      readHttpMcpResponse(
        wrap({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "marker-leak /mcp?marker=1" } }),
        { id: 7 },
      ),
    );
    assert.ok(rpc instanceof McpError);
    assert.equal(rpc.code, "rpc");
    assert.equal(rpc.message, "MCP server returned an error");
    assert.equal(rpc.message.includes("marker"), false);
    const malformed = [
      { jsonrpc: "2.0", id: 7 },
      { jsonrpc: "2.0", id: 7, result: { ok: true }, error: { code: -1, message: "marker-leak" } },
      { id: 7, result: { ok: true } },
      { jsonrpc: "1.0", id: 7, result: { ok: true } },
      { jsonrpc: "2.0", id: 8, result: { ok: true } },
      { jsonrpc: "2.0", id: 7, error: null },
      { jsonrpc: "2.0", id: 7, error: { code: "bad", message: "marker-leak" } },
      { jsonrpc: "2.0", id: 7, error: { code: -32000 } },
    ];
    for (const message of malformed) {
      const err = await failureOf(readHttpMcpResponse(wrap(message), { id: 7 }));
      assert.ok(err instanceof McpError, JSON.stringify(message));
      assert.equal(err.code, "protocol", JSON.stringify(message));
      assert.equal(err.message.includes("marker"), false);
    }
  }
  const reverse = await failureOf(
    readHttpMcpResponse(
      sseValue({ jsonrpc: "2.0", id: 7, method: "sampling/createMessage", params: {} }),
      { id: 7 },
    ),
  );
  assert.ok(reverse instanceof McpError);
  assert.equal(reverse.code, "protocol");
  const notificationsOnly = await failureOf(
    readHttpMcpResponse(
      sseValue({ jsonrpc: "2.0", method: "notifications/progress", params: {} }),
      { id: 7 },
    ),
  );
  assert.ok(notificationsOnly instanceof McpError);
  assert.equal(notificationsOnly.code, "protocol");
});

test("tools/call results are validated as MCP content blocks and tool errors stay tool content", async () => {
  for (const wrap of [jsonValue, sseValue]) {
    const okResult = { content: [{ type: "text", text: "marker-tool-output" }] };
    assert.deepEqual(
      await readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result: okResult }), { id: 7, method: "tools/call" }),
      okResult,
    );
    const toolError = { content: [{ type: "text", text: "marker-tool-error" }], isError: true };
    assert.deepEqual(
      await readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result: toolError }), { id: 7, method: "tools/call" }),
      toolError,
    );
    const rich = {
      content: [
        { type: "image", data: "marker", mimeType: "image/png" },
        { type: "resource_link", name: "marker", uri: "urn:marker-link" },
        { type: "resource", resource: { uri: "urn:marker-resource" } },
      ],
      isError: false,
    };
    assert.deepEqual(
      await readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result: rich }), { id: 7, method: "tools/call" }),
      rich,
    );
    assert.deepEqual(
      await readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result: { content: [] } }), { id: 7, method: "tools/call" }),
      { content: [] },
    );
    const invalidResults = [
      null,
      "marker-leak",
      {},
      { content: "marker-leak" },
      { content: [null] },
      { content: [{}] },
      { content: [{ type: "" }] },
      { content: [{ type: "text" }] },
      { content: [{ type: "text", text: 5 }] },
      { content: [{ type: "image", data: "marker" }] },
      { content: [{ type: "resource_link", name: "marker" }] },
      { content: [{ type: "resource", resource: null }] },
      { content: [], isError: "true" },
      { content: [], isError: 1 },
    ];
    for (const result of invalidResults) {
      const err = await failureOf(
        readHttpMcpResponse(wrap({ jsonrpc: "2.0", id: 7, result }), { id: 7, method: "tools/call" }),
      );
      assert.ok(err instanceof McpError, JSON.stringify(result));
      assert.equal(err.code, "protocol", JSON.stringify(result));
      assert.equal(err.message.includes("marker"), false);
    }
  }
  const rpc = await failureOf(
    readHttpMcpResponse(
      jsonValue({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "marker-leak" } }),
      { id: 7, method: "tools/call" },
    ),
  );
  assert.ok(rpc instanceof McpError);
  assert.equal(rpc.code, "rpc");
  assert.equal(rpc.message, "MCP server returned an error");
});

test("HTTP responses release and cancel their body reader on success, early stop, abort and failure", async () => {
  const jsonText = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } });

  const jsonOk = trackedResponse("application/json", [jsonText]);
  assert.deepEqual(await readHttpMcpResponse(jsonOk.response, { id: 7 }), { ok: true });
  assert.equal(jsonOk.stream.locked, false);

  const sseOpen = trackedResponse("text/event-stream", ["data: " + jsonText + "\n\n"], { close: false });
  assert.deepEqual(await readHttpMcpResponse(sseOpen.response, { id: 7 }), { ok: true });
  assert.equal(sseOpen.stream.locked, false);
  assert.equal(sseOpen.isCancelled(), true);

  const jsonLimit = trackedResponse("application/json", [jsonText], { close: false });
  const limitErr = await failureOf(readHttpMcpResponse(jsonLimit.response, { id: 7, maxBytes: 8 }));
  assert.ok(limitErr instanceof McpError && limitErr.code === "protocol");
  assert.equal(jsonLimit.stream.locked, false);
  assert.equal(jsonLimit.isCancelled(), true);

  const sseLimit = trackedResponse(
    "text/event-stream",
    ["data: " + "a".repeat(HTTP_MAX_EVENT_BYTES + 10) + "\n\n"],
    { close: false },
  );
  const sseLimitErr = await failureOf(readHttpMcpResponse(sseLimit.response, { id: 7 }));
  assert.ok(sseLimitErr instanceof McpError && sseLimitErr.code === "protocol");
  assert.equal(sseLimit.stream.locked, false);
  assert.equal(sseLimit.isCancelled(), true);

  const badType = trackedResponse("text/plain", ["marker-body"], { close: false });
  const typeErr = await failureOf(readHttpMcpResponse(badType.response, { id: 7 }));
  assert.ok(typeErr instanceof McpError && typeErr.code === "protocol");
  assert.equal(badType.stream.locked, false);
  assert.equal(badType.isCancelled(), true);

  const aborted = trackedResponse("application/json", [jsonText], { close: false });
  const controller = new AbortController();
  controller.abort();
  const abortErr = await failureOf(readHttpMcpResponse(aborted.response, { id: 7, signal: controller.signal }));
  assert.ok(abortErr instanceof McpError && abortErr.code === "cancelled");
  assert.equal(aborted.stream.locked, false);
  assert.equal(aborted.isCancelled(), true);

  const malformed = trackedResponse("application/json", ["{not-json"]);
  const parseErr = await failureOf(readHttpMcpResponse(malformed.response, { id: 7 }));
  assert.ok(parseErr instanceof McpError && parseErr.code === "protocol");
  assert.equal(malformed.stream.locked, false);

  const broken = trackedResponse("application/json", ["{"], { fail: "marker-stream-failure" });
  const streamErr = await failureOf(readHttpMcpResponse(broken.response, { id: 7 }));
  assert.ok(streamErr instanceof McpError && streamErr.code === "protocol");
  assert.equal(streamErr.message.includes("marker"), false);
  assert.equal(broken.stream.locked, false);
});

test("per-connection headers never reuse another server session or protocol state", () => {
  const alpha = validateHttpEntry(
    { type: "http", name: "alpha", url: "http://127.0.0.1:1/mcp", headers: [{ name: "X-Test-Marker", value: "marker-alpha" }] },
    "alpha",
  );
  const beta = validateHttpEntry(
    { type: "http", name: "beta", url: "https://beta.example.test/mcp", headers: [{ name: "X-Test-Marker", value: "marker-beta" }] },
    "beta",
  );
  const alphaHeaders = buildHttpHeaders(alpha, { sessionId: "marker-session", protocolVersion: "2025-06-18" });
  assert.equal(alphaHeaders["x-test-marker"], "marker-alpha");
  assert.equal(alphaHeaders["mcp-session-id"], "marker-session");
  assert.equal(alphaHeaders["mcp-protocol-version"], "2025-06-18");
  assert.equal(alphaHeaders.accept, "application/json, text/event-stream");
  assert.equal(Object.keys(alphaHeaders).filter((key) => key.toLowerCase() === "x-test-marker").length, 1);
  const betaHeaders = buildHttpHeaders(beta, {});
  assert.equal(betaHeaders["x-test-marker"], "marker-beta");
  assert.equal(Object.prototype.hasOwnProperty.call(betaHeaders, "mcp-session-id"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(betaHeaders, "mcp-protocol-version"), false);
  const emptyHeaders = buildHttpHeaders(alpha, { sessionId: "", protocolVersion: "" });
  assert.equal(Object.prototype.hasOwnProperty.call(emptyHeaders, "mcp-session-id"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(emptyHeaders, "mcp-protocol-version"), false);
});

test("HTTP transport is rejected unless the session negotiated it", async () => {
  await assert.rejects(
    connectMcpServers([{ type: "http", name: "h", url: "https://mcp.example.test/mcp", headers: [] }], { cwd: repoRoot }),
    (err) => err instanceof McpError && err.code === "unsupported_transport" && !err.message.includes("example.test"),
  );
  await assert.rejects(
    connectMcpServers([{ type: "sse", name: "s", url: "http://127.0.0.1:9/sse", headers: [] }], { cwd: repoRoot }),
    (err) => err instanceof McpError && err.code === "unsupported_transport",
  );
  await assert.rejects(
    connectMcpServers([{ type: "http", name: "bad", url: "http://10.1.2.3/mcp", headers: [] }], { cwd: repoRoot, http: httpConnector() }),
    (err) => err instanceof McpError && err.code === "invalid_params",
  );
  await assert.rejects(
    connectMcpServers([{ type: "http", name: "bad/name", url: "https://mcp.example.test/mcp", headers: [] }], { cwd: repoRoot, http: httpConnector() }),
    (err) => err instanceof McpError && err.code === "invalid_params",
  );
  await assert.rejects(
    connectMcpServers(
      [
        { type: "http", name: "dup", url: "https://a.example.test/1", headers: [] },
        { type: "http", name: "dup", url: "https://b.example.test/2", headers: [] },
      ],
      { cwd: repoRoot, http: httpConnector() },
    ),
    (err) => err instanceof McpError && err.code === "invalid_params",
  );
});

test("closed HTTP connections reject later requests without traffic and keep close idempotent", async () => {
  const config = validateHttpEntry({ type: "http", name: "idle", url: "http://127.0.0.1:9/mcp" }, "idle");
  const connection = createHttpConnection(config, { handshakeTimeoutMs: 50 });
  assert.equal(connection.name, "idle");
  const closing = connection.close();
  assert.equal(connection.close(), closing);
  await closing;
  await assert.rejects(connection.callTool("x", {}), (err) => err instanceof McpError && err.code === "closed");
  await assert.rejects(connection.initialize(), (err) => err instanceof McpError && err.code === "closed");
});

function headerResponse(headers, chunks) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { response: new Response(stream, { headers }), stream, isCancelled: () => cancelled };
}

test("a bare SSE data line is an empty data value and keeps the per-event byte accounting", () => {
  const bare = createSseDecoder();
  assert.deepEqual(bare.push("data\n\n"), [""]);
  const emptyValue = createSseDecoder();
  assert.deepEqual(emptyValue.push("data:\n\n"), [""]);
  const mixed = createSseDecoder();
  assert.deepEqual(mixed.push("data: a\ndata\ndata: b\n\n"), ["a\n\nb"]);
  const fieldOnly = createSseDecoder();
  assert.deepEqual(fieldOnly.push("event\n\n"), []);
  const eofBare = createSseDecoder();
  assert.deepEqual(eofBare.push("data"), []);
  assert.deepEqual(eofBare.end(), [""]);
  const reset = createSseDecoder();
  const half = "a".repeat(600000);
  assert.deepEqual(reset.push("data: " + half + "\n\ndata\n\n"), [half, ""]);
});

test("an SSE stream that ends without a result or fails mid-stream still unlocks its reader", async () => {
  const noResult = trackedResponse("text/event-stream", ['data: {"jsonrpc":"2.0","id":99,"result":{}}\n\n']);
  const noResultErr = await failureOf(readHttpMcpResponse(noResult.response, { id: 7 }));
  assert.ok(noResultErr instanceof McpError && noResultErr.code === "protocol");
  assert.equal(noResult.stream.locked, false);
  assert.equal(noResult.isCancelled(), false);

  const broken = trackedResponse("text/event-stream", ['data: {"jsonrpc":"2.0",'], { fail: "marker-sse-failure" });
  const brokenErr = await failureOf(readHttpMcpResponse(broken.response, { id: 7 }));
  assert.ok(brokenErr instanceof McpError && brokenErr.code === "protocol");
  assert.equal(brokenErr.message.includes("marker"), false);
  assert.equal(broken.stream.locked, false);
  assert.equal(broken.isCancelled(), false);
});

test("an invalid initialize session header releases the body before a sanitized error", async () => {
  const invalid = headerResponse({ "content-type": "application/json", "mcp-session-id": "marker session" }, ['{"jsonrpc":"2.0","id":1,"result":{}}']);
  const err = await failureOf(readSessionIdOrRelease(invalid.response));
  assert.ok(err instanceof McpError && err.code === "protocol");
  assert.equal(err.message.includes("marker"), false);
  assert.equal(invalid.stream.locked, false);
  assert.equal(invalid.isCancelled(), true);

  const missing = headerResponse({ "content-type": "application/json" }, ['{"jsonrpc":"2.0","id":1,"result":{}}']);
  assert.equal(await readSessionIdOrRelease(missing.response), null);
  assert.equal(missing.stream.locked, false);
  assert.equal(missing.isCancelled(), false);

  const accepted = headerResponse({ "content-type": "application/json", "mcp-session-id": "marker-session" }, ['{"jsonrpc":"2.0","id":1,"result":{}}']);
  assert.equal(await readSessionIdOrRelease(accepted.response), "marker-session");
  assert.equal(accepted.isCancelled(), false);
});

test("the initialized notification uses the negotiated handshake timeout", () => {
  const signal = new AbortController().signal;
  assert.deepEqual(handshakeNotifyOptions(signal, 4321), { signal, timeoutMs: 4321 });
  assert.deepEqual(handshakeNotifyOptions(undefined, 9000), { signal: undefined, timeoutMs: 9000 });
});

test("the established transport summary counts only http and stdio values", () => {
  assert.deepEqual(summarizeMcpConnections([]), { http: 0, stdio: 0 });
  assert.deepEqual(summarizeMcpConnections(["http"]), { http: 1, stdio: 0 });
  assert.deepEqual(summarizeMcpConnections(["stdio", "stdio"]), { http: 0, stdio: 2 });
  assert.deepEqual(summarizeMcpConnections(["http", "stdio", "http"]), { http: 2, stdio: 1 });
  assert.deepEqual(summarizeMcpConnections(["sse", "", null, undefined, "HTTP", 1]), { http: 0, stdio: 0 });
  assert.deepEqual(summarizeMcpConnections(null), { http: 0, stdio: 0 });
  assert.deepEqual(summarizeMcpConnections("http"), { http: 0, stdio: 0 });
});

test("an empty server list reports no established transports and no connections", async () => {
  const empty = await connectMcpServers([], { cwd: repoRoot });
  try {
    assert.deepEqual(empty.tools, []);
    assert.deepEqual(empty.establishedTransports(), []);
    assert.deepEqual(summarizeMcpConnections(empty.establishedTransports()), { http: 0, stdio: 0 });
  } finally {
    await empty.close();
  }
});

test("the tool listing keeps the original lines and adds one Chinese connection summary for Lody only", () => {
  const tools = [
    { qualifiedName: "fixture-A/echo", description: "Echo text with server marker" },
    { qualifiedName: "fixture-A/quiet", description: "" },
  ];
  assert.equal(
    renderMcpToolListing({ lody: true, transports: ["stdio"], tools }),
    "本会话已连接的 MCP 服务　HTTP 0 个，stdio 1 个\n- fixture-A/echo: Echo text with server marker\n- fixture-A/quiet",
  );
  assert.equal(
    renderMcpToolListing({ lody: true, transports: ["http", "stdio", "http"], tools }),
    "本会话已连接的 MCP 服务　HTTP 2 个，stdio 1 个\n- fixture-A/echo: Echo text with server marker\n- fixture-A/quiet",
  );
  assert.equal(
    renderMcpToolListing({ lody: true, transports: ["http"], tools: [] }),
    "本会话已连接的 MCP 服务　HTTP 1 个，stdio 0 个\nNo tools available in this session.",
  );
  assert.equal(
    renderMcpToolListing({ lody: true, transports: [], tools: [] }),
    "本会话没有已连接的 MCP 服务\nNo tools available in this session.",
  );
  assert.equal(
    renderMcpToolListing({ lody: false, transports: ["http"], tools }),
    "- fixture-A/echo: Echo text with server marker\n- fixture-A/quiet",
  );
  assert.equal(renderMcpToolListing({ lody: false, transports: [], tools: [] }), "No tools available in this session.");
  const leaky = renderMcpToolListing({
    lody: true,
    transports: ["http"],
    tools: [{ qualifiedName: "s/t", description: "d" }],
    url: "http://127.0.0.1:9/mcp",
    headers: [{ name: "X-Test-Marker", value: "marker-header" }, { name: "X-Lody-Mcp-Session-Id", value: "marker-header-session" }],
    sessionId: "marker-session",
    args: ["--marker-arg"],
    env: [{ name: "MARKER_ENV", value: "marker-env-value" }],
  });
  assert.equal(leaky, "本会话已连接的 MCP 服务　HTTP 1 个，stdio 0 个\n- s/t: d");
  assert.equal(["127.0.0.1:9", "/mcp", "X-Test-Marker", "marker-header", "X-Lody-Mcp-Session-Id", "marker-header-session", "marker-session", "--marker-arg", "MARKER_ENV", "marker-env-value"].filter((secret) => leaky.includes(secret)).length, 0);
  assert.equal(
    renderMcpToolListing({ lody: true, transports: ["http"], tools: null }),
    "本会话已连接的 MCP 服务　HTTP 1 个，stdio 0 个\nNo tools available in this session.",
  );
});

test("two empty sessions keep independent transport copies and listings", async () => {
  const first = await connectMcpServers([], { cwd: repoRoot });
  const second = await connectMcpServers([], { cwd: repoRoot });
  try {
    assert.notEqual(first, second);
    const firstCopy = first.establishedTransports();
    const secondCopy = second.establishedTransports();
    assert.deepEqual(firstCopy, []);
    assert.deepEqual(secondCopy, []);
    assert.notEqual(firstCopy, secondCopy);
    assert.notEqual(first.establishedTransports(), first.establishedTransports());
    firstCopy.push("http");
    assert.deepEqual(first.establishedTransports(), []);
    assert.deepEqual(second.establishedTransports(), []);
    assert.deepEqual(secondCopy, []);
    const firstListing = renderMcpToolListing({ lody: true, transports: ["http", "http"], tools: [{ qualifiedName: "a/one", description: "A one" }] });
    const secondListing = renderMcpToolListing({ lody: true, transports: ["stdio"], tools: [{ qualifiedName: "b/one", description: "" }] });
    assert.equal(firstListing, "本会话已连接的 MCP 服务　HTTP 2 个，stdio 0 个\n- a/one: A one");
    assert.equal(secondListing, "本会话已连接的 MCP 服务　HTTP 0 个，stdio 1 个\n- b/one");
    assert.equal(firstListing.includes("b/one"), false);
    assert.equal(secondListing.includes("a/one"), false);
    const firstAgain = renderMcpToolListing({ lody: true, transports: ["http", "http"], tools: [{ qualifiedName: "a/one", description: "A one" }] });
    assert.equal(firstAgain, firstListing);
    assert.equal(firstAgain.includes("stdio 1 个"), false);
    assert.equal(secondListing.includes("HTTP 2 个"), false);
    await first.close();
    assert.deepEqual(first.establishedTransports(), []);
    assert.deepEqual(second.establishedTransports(), []);
    assert.deepEqual(secondCopy, []);
    assert.equal(renderMcpToolListing({ lody: true, transports: second.establishedTransports(), tools: second.tools }), "本会话没有已连接的 MCP 服务\nNo tools available in this session.");
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
  }
});

test("an in-flight tools/call cancel notification uses one exact fixed body and the first terminal reason", () => {
  assert.ok(Number.isInteger(CANCEL_NOTIFY_TIMEOUT_MS) && CANCEL_NOTIFY_TIMEOUT_MS > 0 && CANCEL_NOTIFY_TIMEOUT_MS <= 2000);
  const binding = { sessionId: "marker-session", protocolVersion: "2025-06-18" };
  const cancelled = createToolCallCancellation({ id: 7, method: "tools/call", expectResponse: true });
  cancelled.start(binding);
  const first = cancelled.trigger("cancelled", { ...binding });
  assert.deepEqual(first, {
    reason: "cancelled",
    notification: {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7, reason: "cancelled" },
    },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(first.notification, "id"), false);
  assert.deepEqual(Object.keys(first.notification).sort(), ["jsonrpc", "method", "params"]);
  assert.deepEqual(Object.keys(first.notification.params).sort(), ["reason", "requestId"]);
  assert.equal(cancelled.trigger("timeout", { ...binding }), null);
  assert.equal(cancelled.trigger("cancelled", { ...binding }), null);

  const timedOut = createToolCallCancellation({ id: "marker-request", method: "tools/call", expectResponse: true });
  timedOut.start(binding);
  const timeout = timedOut.trigger("timeout", { ...binding });
  assert.deepEqual(timeout.notification, {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "marker-request", reason: "timeout" },
  });
  assert.equal(typeof timeout.notification.params.requestId, "string");
  assert.equal(timeout.reason, "timeout");
  assert.equal(timedOut.trigger("cancelled", { ...binding }), null);
});

test("an in-flight tools/call cancel notification keeps silent outside an unchanged valid started session", () => {
  const binding = { sessionId: "marker-session", protocolVersion: "2025-06-18" };
  for (const input of [
    { id: 1, method: "tools/list", expectResponse: true },
    { id: 1, method: "initialize", expectResponse: true, isHandshake: true },
    { id: 1, method: "notifications/initialized", expectResponse: false },
    { method: "tools/call", expectResponse: true },
    { id: 1, method: "tools/call", expectResponse: false },
    { id: 1, method: "tools/call", expectResponse: true, isHandshake: true },
  ]) {
    const state = createToolCallCancellation(input);
    state.start(binding);
    const outcome = state.trigger("cancelled", binding);
    assert.notEqual(outcome, null, JSON.stringify(input));
    assert.equal(outcome.notification, null, JSON.stringify(input));
  }

  const unstarted = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  assert.equal(unstarted.trigger("cancelled", binding).notification, null);

  const settled = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  settled.start(binding);
  settled.settle();
  assert.equal(settled.trigger("cancelled", binding), null);

  const closed = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  closed.start(binding);
  closed.close();
  assert.equal(closed.trigger("timeout", binding), null);

  const closing = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  closing.start(binding);
  assert.equal(closing.trigger("cancelled", { ...binding, closed: true }).notification, null);

  for (const current of [
    { sessionId: null, protocolVersion: "2025-06-18" },
    { sessionId: "", protocolVersion: "2025-06-18" },
    { sessionId: "has space", protocolVersion: "2025-06-18" },
    { sessionId: "marker-session", protocolVersion: null },
    { sessionId: "marker-session", protocolVersion: "" },
    { sessionId: "marker-session", protocolVersion: 7 },
  ]) {
    const state = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
    state.start(current);
    assert.equal(state.trigger("timeout", current).notification, null, JSON.stringify(current));
  }

  const changed = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  changed.start(binding);
  assert.equal(changed.trigger("cancelled", { ...binding, sessionId: "marker-other" }).notification, null);

  const changedProtocol = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  changedProtocol.start(binding);
  assert.equal(changedProtocol.trigger("cancelled", { ...binding, protocolVersion: "2024-11-05" }).notification, null);

  const oddReason = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  oddReason.start(binding);
  assert.equal(oddReason.trigger("marker-reason", binding), null);
  assert.equal(oddReason.trigger("cancelled", binding).notification.params.reason, "cancelled");
});

test("an in-flight tools/call cancel notification stays on its own connection and leaks no business data", () => {
  const stateA = { sessionId: "session-a", protocolVersion: "2025-06-18" };
  const stateB = { sessionId: "session-b", protocolVersion: "2025-06-18" };
  const connectionA = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  const connectionB = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  connectionA.start(stateA);
  connectionB.start(stateB);
  const fromA = connectionA.trigger("cancelled", stateA);
  const fromB = connectionB.trigger("timeout", stateB);
  assert.equal(fromA.notification.params.requestId, 1);
  assert.equal(fromA.notification.params.reason, "cancelled");
  assert.equal(fromB.notification.params.requestId, 1);
  assert.equal(fromB.notification.params.reason, "timeout");
  assert.notEqual(fromA.notification, fromB.notification);

  const cross = createToolCallCancellation({ id: 1, method: "tools/call", expectResponse: true });
  cross.start(stateA);
  assert.equal(cross.trigger("cancelled", stateB).notification, null);

  const leaky = createToolCallCancellation({
    id: 9,
    method: "tools/call",
    expectResponse: true,
    isHandshake: false,
    arguments: { marker: "marker-business" },
    url: "https://marker.example.test/marker-path",
    headers: [{ name: "Authorization", value: "marker-credential" }],
  });
  leaky.start({ sessionId: "marker-session", protocolVersion: "2025-06-18" });
  const outcome = leaky.trigger("cancelled", { sessionId: "marker-session", protocolVersion: "2025-06-18" });
  const serialized = JSON.stringify(outcome.notification);
  for (const secret of ["marker-business", "marker.example.test", "marker-path", "marker-credential", "marker-session"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(serialized, '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":9,"reason":"cancelled"}}');
});
