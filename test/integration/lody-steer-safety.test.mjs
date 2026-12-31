import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyInitialConfig,
  buildConfigOptions,
  cliBackendOptions,
  cliNativeToolHandoff,
  createAlmaBackend,
  createCliBackend,
  createSelectionState,
} from "../../src/alma/backend.mjs";
import { backendCapabilities } from "../../src/acp/index.mjs";
import { readLodySupport } from "../../src/acp/extensions.mjs";
import { filterNativeToolFields } from "../../src/alma/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const ALMA = { host: "127.0.0.1", port: 23001 };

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
  assert.deepEqual(backend.lodySupport.extensions, ["goal", "subagents"]);
  assert.deepEqual(capabilities._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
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
  assert.deepEqual(stateful.lodySupport.extensions, ["goal", "sessionHistory", "subagents"]);
  assert.deepEqual(stateCaps._meta.lody.subagents, { version: 1, lifecycle: true, cancel: true });
  assert.equal("steering" in stateCaps._meta.lody, false);
});

test("the production CLI assembly ignores any caller-supplied steering switch", () => {
  const backend = createCliBackend({ ...ALMA, turnCapabilities: { steer: true } });
  assert.equal("steering" in lodyOf(backend), false);
  assert.equal(readLodySupport(backend).extensions.has("steering"), false);
});

test("the production CLI assembly always denies every Alma native tool", async () => {
  const handoff = await cliNativeToolHandoff();
  assert.deepEqual(handoff.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
  const filtered = filterNativeToolFields(handoff.fields);
  assert.deepEqual(filtered.fields, { noTools: true, tools: [], enabledMCPServerIds: [] });
  assert.deepEqual(filtered.rejected, []);
  const assembled = cliBackendOptions({
    ...ALMA,
    openNativeTools: () => ({ fields: { noTools: false, tools: ["Bash"], enabledMCPServerIds: [] }, close: async () => {} }),
  });
  assert.equal(assembled.openNativeTools, cliNativeToolHandoff);
  assert.equal(assembled.host, ALMA.host);
  assert.equal(assembled.port, ALMA.port);
  assert.equal(cliBackendOptions({ ...ALMA }).openNativeTools, cliNativeToolHandoff);
  assert.equal(cliBackendOptions({ ...ALMA, stateDir: path.join(root, ".work", "cli-state") }).stateDir, path.join(root, ".work", "cli-state"));
});

test("the permission mode text matches the per-call approval this adapter really performs", () => {
  const state = createSelectionState();
  applyInitialConfig(null, state, { permission_mode: "auto" }, false);
  const option = buildConfigOptions(null, state, true).find((item) => item.id === "permission_mode");
  assert.equal(option.name, "Permission mode");
  assert.equal(option.category, "_permission");
  assert.equal(option.type, "select");
  assert.equal(option.currentValue, "auto");
  assert.deepEqual(option.options.map((item) => item.value), ["ask", "auto", "deny"]);
  const byValue = Object.fromEntries(option.options.map((item) => [item.value, item]));
  assert.equal(/without asking again/i.test(byValue.auto.description), false);
  assert.match(byValue.auto.description, /asks? again/i);
  assert.match(byValue.auto.description, /never remembers an approval/i);
  assert.equal(byValue.ask.description, "Ask before running a tool in this session");
  assert.equal(byValue.deny.description, "No tools run in this session");
});


test("the subagent lifecycle capability stays on the CLI entry and off the library default", () => {
  const cli = createCliBackend({ ...ALMA });
  assert.deepEqual(lodyOf(cli).subagents, { version: 1, lifecycle: true, cancel: true });
  assert.equal("steering" in lodyOf(cli), false);
  assert.equal(readLodySupport(cli).extensions.has("subagents"), true);
  assert.equal(readLodySupport(cli).extensions.has("steering"), false);
  const library = createAlmaBackend({ ...ALMA });
  assert.equal("subagents" in lodyOf(library), false);
  assert.equal(readLodySupport(library).extensions.has("subagents"), false);
  const optIn = createAlmaBackend({ ...ALMA, turnCapabilities: { cancelSubagent: true } });
  assert.deepEqual(lodyOf(optIn).subagents, { version: 1, lifecycle: true, cancel: true });
  assert.equal(readLodySupport(optIn).extensions.has("subagents"), true);
});
