import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { createAlmaBackend, createCliBackend } from "../../src/alma/backend.mjs";
import { backendCapabilities, serveAcp } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const ALMA = { host: "127.0.0.1", port: 23001 };
const STEER_METHOD = "_lody/session/steer";

function lodyOf(backend) {
  return backend.agentCapabilities._meta.lody;
}

test("the production CLI assembly never declares same-turn steering", () => {
  const backend = createCliBackend({ ...ALMA });
  assert.equal("steering" in lodyOf(backend), false);
  assert.equal(readLodySupport(backend).extensions.has("steering"), false);
  assert.equal("steering" in backendCapabilities(backend, {}, readLodySupport(backend))._meta.lody, false);
});

test("the generic factory keeps its caller-declared turn capability contract", () => {
  const requested = createAlmaBackend({ ...ALMA, turnCapabilities: { steer: true } });
  assert.deepEqual(lodyOf(requested).steering, { version: 1, transport: "request", upstreamTurn: "same", configPolicy: "active" });
  const plain = createAlmaBackend({ ...ALMA });
  assert.equal("steering" in lodyOf(plain), false);
});

test("the production CLI assembly keeps goal, title, permission, tools and history wiring", () => {
  const backend = createCliBackend({ ...ALMA });
  const capabilities = backendCapabilities(backend, {}, readLodySupport(backend));
  assert.deepEqual(capabilities._meta.lody.goal, { version: 1, actions: ["clear"], controlActions: ["clear"] });
  assert.deepEqual(capabilities._meta.lody.sessionTitle, { version: 1 });
  assert.deepEqual(capabilities.sessionCapabilities.close, {});
  assert.deepEqual(capabilities.sessionCapabilities.title, {});
  assert.equal(capabilities.promptCapabilities.image, true);
  assert.equal(capabilities.promptCapabilities.embeddedContext, true);
  assert.equal(backend.lodySupport.permissionMode, true);
  assert.equal(backend.lodySupport.client, true);
  assert.deepEqual(backend.lodySupport.extensions, ["goal"]);
  assert.throws(() => createCliBackend({ ...ALMA, openNativeTools: "not-a-function" }), (err) => err.code === "ALMA_INVALID_PARAMS");

  const stateDir = path.join(root, ".work", "steer-safety");
  const stateful = createCliBackend({ ...ALMA, stateDir });
  const stateCaps = backendCapabilities(stateful, {}, readLodySupport(stateful));
  assert.equal(stateCaps.loadSession, true);
  assert.deepEqual(stateCaps.sessionCapabilities.list, {});
  assert.deepEqual(stateCaps.sessionCapabilities.resume, {});
  assert.deepEqual(stateCaps.sessionCapabilities.fork, {});
  assert.deepEqual(stateCaps._meta.lody.sessionArchive, { version: 1, mode: "title-marker" });
  assert.deepEqual(stateCaps._meta.lody.sessionHistory, { version: 1 });
  assert.deepEqual(stateful.lodySupport.extensions, ["goal", "sessionHistory"]);
  assert.equal("steering" in stateCaps._meta.lody, false);
});

test("the production CLI assembly ignores any caller-supplied steering switch", () => {
  const backend = createCliBackend({ ...ALMA, turnCapabilities: { steer: true } });
  assert.equal("steering" in lodyOf(backend), false);
  assert.equal(readLodySupport(backend).extensions.has("steering"), false);
});

test("an unnegotiated steer request is refused before any session is touched", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  let buffer = "";
  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      messages.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const done = serveAcp({ stdin: input, stdout: output, backend: createCliBackend({ ...ALMA }) });
  const waitFor = async (predicate) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > 2000) throw new Error("timed out waiting for a JSON-RPC response");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "steer-safety", version: "1.0.0" } } }) + "\n");
    await waitFor(() => messages.some((message) => message.id === 1));
    const negotiated = messages.find((message) => message.id === 1);
    assert.equal("steering" in negotiated.result.agentCapabilities._meta.lody, false);
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: STEER_METHOD, params: { sessionId: "steer-safety-absent", steerId: "steer-safety-1", prompt: [{ type: "text", text: "hello" }] } }) + "\n");
    await waitFor(() => messages.some((message) => message.id === 2));
    const refusal = messages.find((message) => message.id === 2);
    assert.equal(refusal.error.code, -32601);
    assert.equal(refusal.error.message, "Method not found: " + STEER_METHOD);
  } finally {
    input.end();
    await done;
  }
});
