import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpError, connectMcpServers } from "../../src/acp/mcp.mjs";
import { backendCapabilities } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";
import { readClientCapabilities } from "../../src/acp/updates.mjs";
import {
  HTTP_MAX_EVENT_BYTES,
  buildHttpHeaders,
  createHttpConnection,
  createSseDecoder,
  readHttpMcpResponse,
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

test("HTTP server entries keep Lody coordinator headers and reject unsafe fields without echoing them", () => {
  const builtin = validateHttpEntry(
    {
      type: "http",
      name: "lody",
      url: "http://127.0.0.1:43127/mcp",
      headers: [
        { name: "Authorization", value: "Bearer local-token" },
        { name: "x-lody-mcp-session-id", value: "session-1" },
        { name: "x-lody-mcp-workspace-id", value: "workspace-1" },
        { name: "x-lody-mcp-machine-id", value: "machine-1" },
        { name: "x-lody-mcp-workdir-b64", value: "d29ya2Rpcg" },
      ],
    },
    "lody",
  );
  assert.equal(builtin.name, "lody");
  assert.equal(builtin.url.href, "http://127.0.0.1:43127/mcp");
  assert.deepEqual(
    builtin.headers.map((header) => header.name.toLowerCase()).sort(),
    ["authorization", "x-lody-mcp-machine-id", "x-lody-mcp-session-id", "x-lody-mcp-workdir-b64", "x-lody-mcp-workspace-id"],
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
    { url: "https://user:pass@mcp.example.test/rpc" },
    { url: "https://mcp.example.test/rpc#fragment" },
    { url: "" },
    { url: undefined },
    { headers: [{ name: "Mcp-Session-Id", value: "foreign" }] },
    { headers: [{ name: "MCP-Protocol-Version", value: "2025-06-18" }] },
    { headers: [{ name: "Content-Type", value: "text/plain" }] },
    { headers: [{ name: "Accept", value: "text/event-stream" }] },
    { headers: [{ name: "Host", value: "evil.test" }] },
    { headers: [{ name: "Authorization", value: "Bearer a" }, { name: "authorization", value: "Bearer b" }] },
    { headers: [{ name: "Bad Header", value: "x" }] },
    { headers: [{ name: "Authorization", value: "x\r\nInjected: 1" }] },
    { headers: "nope" },
    { headers: [{ name: "Authorization", value: 1 }] },
  ];
  for (const overrides of rejected) {
    assert.throws(
      () => validateHttpEntry({ type: "http", name: "bad", url: "https://mcp.example.test/rpc", ...overrides }, "bad"),
      (err) => err instanceof McpError && err.code === "invalid_params",
    );
  }
  assert.throws(
    () => validateHttpEntry({ type: "http", name: "bad", url: "ftp://secret-token@mcp.example.test/rpc" }, "bad"),
    (err) => err instanceof McpError && !err.message.includes("secret-token") && !err.message.includes("example.test"),
  );
});

test("session ids are adopted only from visible ASCII header values", () => {
  assert.equal(sessionIdFromHeaders(new Headers({ "mcp-session-id": "abc123" })), "abc123");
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

test("HTTP JSON and SSE responses resolve only the matching request id", async () => {
  const json = await readHttpMcpResponse(jsonBody("{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}"), { id: 7 });
  assert.deepEqual(json, { tools: [] });

  await assert.rejects(
    readHttpMcpResponse(jsonBody("{\"jsonrpc\":\"2.0\",\"id\":7,\"error\":{\"code\":-32000,\"message\":\"boom\"}}"), { id: 7 }),
    (err) => err instanceof McpError && err.code === "rpc" && err.message === "boom",
  );

  await assert.rejects(
    readHttpMcpResponse(jsonBody("{\"jsonrpc\":\"2.0\",\"id\":8,\"result\":{}}"), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol",
  );
  await assert.rejects(
    readHttpMcpResponse(jsonBody("{\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{}}"), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol",
  );
  await assert.rejects(
    readHttpMcpResponse(jsonBody("SECRET-PAYLOAD"), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol" && !err.message.includes("SECRET-PAYLOAD"),
  );
  await assert.rejects(
    readHttpMcpResponse(new Response("plain", { headers: { "content-type": "text/plain" } }), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol",
  );

  const prefixed = [
    "event: message\n",
    "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}\n\n",
    "data: {\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{\"wrong\":true}}\n\n",
    "data: {\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"ping\"}\n\n",
    "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[\"one\"]}}\n\n",
  ];
  const prefixedResult = await readHttpMcpResponse(sseBody(prefixed), { id: 7 });
  assert.deepEqual(prefixedResult, { tools: ["one"] });

  await assert.rejects(
    readHttpMcpResponse(sseBody(["data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\"}\n\n"]), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol",
  );
  await assert.rejects(
    readHttpMcpResponse(sseBody(["data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"a\":1}}\n\n"]), { id: 7, maxBytes: 8 }),
    (err) => err instanceof McpError && err.code === "protocol",
  );
  await assert.rejects(
    readHttpMcpResponse(failedBody("BOOM-DETAIL"), { id: 7 }),
    (err) => err instanceof McpError && err.code === "protocol" && !err.message.includes("BOOM-DETAIL"),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    readHttpMcpResponse(jsonBody("{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}"), { id: 7, signal: controller.signal }),
    (err) => err instanceof McpError && err.code === "cancelled",
  );
});

test("per-connection headers never reuse another server session or protocol state", () => {
  const alpha = validateHttpEntry(
    { type: "http", name: "alpha", url: "http://127.0.0.1:1/mcp", headers: [{ name: "Authorization", value: "Bearer A" }] },
    "alpha",
  );
  const beta = validateHttpEntry(
    { type: "http", name: "beta", url: "https://beta.example.test/mcp", headers: [{ name: "Authorization", value: "Bearer B" }] },
    "beta",
  );
  const state = { sessionId: "session-alpha", protocolVersion: "2025-06-18" };
  const alphaHeaders = buildHttpHeaders(alpha, state);
  assert.equal(alphaHeaders.authorization, "Bearer A");
  assert.equal(alphaHeaders["mcp-session-id"], "session-alpha");
  assert.equal(alphaHeaders["mcp-protocol-version"], "2025-06-18");
  assert.equal(alphaHeaders.accept, "application/json, text/event-stream");
  assert.equal(Object.keys(alphaHeaders).filter((key) => key.toLowerCase() === "authorization").length, 1);
  const betaHeaders = buildHttpHeaders(beta, {});
  assert.equal(betaHeaders.authorization, "Bearer B");
  assert.equal(Object.prototype.hasOwnProperty.call(betaHeaders, "mcp-session-id"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(betaHeaders, "mcp-protocol-version"), false);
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

test("closed HTTP connections reject later requests without traffic", async () => {
  const config = validateHttpEntry({ type: "http", name: "idle", url: "http://127.0.0.1:9/mcp" }, "idle");
  const connection = createHttpConnection(config, { handshakeTimeoutMs: 50 });
  assert.equal(connection.name, "idle");
  await connection.close();
  await assert.rejects(connection.callTool("x", {}), (err) => err instanceof McpError && err.code === "closed");
  await assert.rejects(connection.initialize(), (err) => err instanceof McpError && err.code === "closed");
});
