import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  AUX_MODEL_ENDPOINTS,
  auxModelCheckMatched,
  checkAuxModels,
  classifyAuxModelPayload,
} from "../../src/alma/shared.mjs";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const binPath = path.join(root, "bin/alma-acp.mjs");
const MODEL = "my3qodw0si3ojh05xlq:group/auto-deepseek-flash";
const ALMA = ["--host", "127.0.0.1", "--port", "23001"];

async function runCli(args, timeout = 10000) {
  try {
    const result = await execFileAsync(process.execPath, [binPath, ...args], {
      cwd: root,
      timeout,
      encoding: "utf8",
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr, timedOut: false };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : null,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
      timedOut: err.killed === true || err.signal === "SIGTERM",
    };
  }
}

test("the model diagnostic plans only the two read-only Alma endpoints", () => {
  assert.deepEqual(AUX_MODEL_ENDPOINTS, {
    tool: { method: "GET", path: "/api/tool-model" },
    memory: { method: "GET", path: "/api/tool-model/memory" },
  });
});

test("model payload classification separates exact match, mismatch, no model and malformed auto flags", () => {
  assert.deepEqual(classifyAuxModelPayload({ model: MODEL, isAutoDetected: false }, MODEL), {
    status: "match",
    autoSelected: false,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: MODEL, isAutoDetected: true }, MODEL), {
    status: "match",
    autoSelected: true,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: MODEL + " ", isAutoDetected: false }, MODEL), {
    status: "mismatch",
    autoSelected: false,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: MODEL.toUpperCase(), isAutoDetected: false }, MODEL), {
    status: "mismatch",
    autoSelected: false,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: "other", isAutoDetected: true }, MODEL), {
    status: "mismatch",
    autoSelected: true,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: null, isAutoDetected: true }, MODEL), {
    status: "no_model",
    autoSelected: true,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: "", isAutoDetected: false }, MODEL), {
    status: "no_model",
    autoSelected: false,
  });
  assert.deepEqual(classifyAuxModelPayload({ model: "   ", isAutoDetected: true }, MODEL), {
    status: "no_model",
    autoSelected: true,
  });
  const malformed = [
    null,
    undefined,
    [],
    "text",
    7,
    {},
    { model: MODEL },
    { isAutoDetected: false },
    { model: MODEL, isAutoDetected: "true" },
    { model: 42, isAutoDetected: false },
    { model: undefined, isAutoDetected: false },
    { model: MODEL, isAutoDetected: null },
  ];
  for (const payload of malformed) {
    assert.deepEqual(classifyAuxModelPayload(payload, MODEL), { status: "unknown", autoSelected: null });
  }
  assert.throws(
    () => classifyAuxModelPayload({ model: MODEL, isAutoDetected: false }, ""),
    (err) => err.code === "ALMA_INVALID_ARGUMENT"
  );
  assert.throws(
    () => classifyAuxModelPayload({ model: MODEL, isAutoDetected: false }, "bad model"),
    (err) => err.code === "ALMA_INVALID_ARGUMENT"
  );
});

test("only two verified exact matches pass the aggregate decision", () => {
  assert.equal(
    auxModelCheckMatched({
      tool: { status: "match", autoSelected: true },
      memory: { status: "match", autoSelected: false },
    }),
    true
  );
  const rejected = [
    { tool: { status: "match" }, memory: { status: "mismatch" } },
    { tool: { status: "no_model" }, memory: { status: "match" } },
    { tool: { status: "unknown" }, memory: { status: "unknown" } },
    { tool: { status: "match" }, memory: { status: "unknown" } },
    { tool: { status: "mismatch" }, memory: { status: "mismatch" } },
    {},
    null,
  ];
  for (const results of rejected) assert.equal(auxModelCheckMatched(results), false);
});

test("model checks reuse endpoint validation and map failed requests to unknown for both endpoints", async () => {
  await assert.rejects(
    () => checkAuxModels({ host: "0.0.0.0", port: 23001, expectedModel: MODEL, timeoutMs: 500 }),
    (err) => err.code === "ALMA_INVALID_ENDPOINT"
  );
  await assert.rejects(
    () => checkAuxModels({ host: "127.0.0.1", port: 23001, expectedModel: " ", timeoutMs: 500 }),
    (err) => err.code === "ALMA_INVALID_ARGUMENT"
  );
  await assert.rejects(
    () => checkAuxModels({ host: "127.0.0.1", port: 23001, expectedModel: MODEL, timeouts: { requestMs: 0 } }),
    (err) => err.code === "ALMA_INVALID_ARGUMENT"
  );
  const controller = new AbortController();
  controller.abort();
  const unavailable = await checkAuxModels({
    host: "127.0.0.1",
    port: 23001,
    expectedModel: MODEL,
    timeoutMs: 1000,
    signal: controller.signal,
  });
  assert.deepEqual(unavailable, {
    tool: { status: "unknown", autoSelected: null },
    memory: { status: "unknown", autoSelected: null },
  });
});

test("invalid check-model usage fails fast instead of starting ACP", async () => {
  const cases = [
    { args: ["--check-model", MODEL], pattern: /--check/ },
    { args: ["--check-model"], pattern: /缺少参数值/ },
    { args: ["--check", "--check-model"], pattern: /缺少参数值/ },
    { args: ["--check", "--check-model", "-h"], pattern: /缺少参数值/ },
    { args: ["--check", "--check-model", "-v"], pattern: /缺少参数值/ },
    { args: ["--check", "--check-model", "-"], pattern: /缺少参数值/ },
    { args: ["--check", "--check-model", ""], pattern: /空白/ },
    { args: ["--check", "--check-model", "   "], pattern: /空白/ },
    { args: ["--check", "--check-model", "bad model"], pattern: /空白/ },
    { args: ["--check", "--check-model", MODEL, "--check-model", "other"], pattern: /只能指定一次/ },
    { args: ["--check", "--check-model=" + MODEL, "--check-model", MODEL], pattern: /只能指定一次/ },
  ];
  for (const item of cases) {
    const result = await runCli(item.args, 5000);
    assert.equal(result.timedOut, false, JSON.stringify(item.args));
    assert.equal(result.code, 2, JSON.stringify(item.args));
    assert.equal(result.stdout, "", JSON.stringify(item.args));
    assert.match(result.stderr, item.pattern, JSON.stringify(item.args));
  }
});

test("check-model cannot be mixed with help or version flags", async () => {
  const cases = [
    ["--check", "--check-model", MODEL, "--help"],
    ["--help", "--check", "--check-model", MODEL],
    ["--check", "--check-model", MODEL, "-h"],
    ["-h", "--check", "--check-model", MODEL],
    ["--check", "--check-model", MODEL, "--version"],
    ["--version", "--check", "--check-model", MODEL],
    ["--check", "--check-model", MODEL, "-v"],
    ["-v", "--check", "--check-model", MODEL],
  ];
  for (const args of cases) {
    const result = await runCli(args, 5000);
    assert.equal(result.timedOut, false, JSON.stringify(args));
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(result.stdout, "", JSON.stringify(args));
    assert.match(result.stderr, /不能与/, JSON.stringify(args));
    assert.equal(result.stderr.includes(MODEL), false, JSON.stringify(args));
  }
});

test("ordinary long and short version flags print the real package version alone", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(typeof pkg.version, "string");
  for (const flag of ["--version", "-v"]) {
    const result = await runCli([flag], 5000);
    assert.equal(result.timedOut, false, flag);
    assert.equal(result.code, 0, flag);
    assert.equal(result.stderr, "", flag);
    assert.equal(result.stdout, "acp-extension-alma " + pkg.version + "\n", flag);
    assert.doesNotMatch(result.stdout, /tool:|memory:|自动选择|check failed/);
  }
});

test("help explains the two-item snapshot boundary and no chat authorization", async () => {
  const result = await runCli(["--help"], 5000);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  for (const token of ["--check-model", "快照", "技能", "压缩", "路由", "不授权", "--version"]) {
    assert.ok(result.stdout.includes(token), token);
  }
});

test("ordinary --check stays a single health check without model diagnostics", async () => {
  const result = await runCli(["--check", ...ALMA], 10000);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^alma-acp: Alma reachable at http:\/\/127\.0\.0\.1:23001/);
  assert.doesNotMatch(result.stdout, /tool:|memory:|自动选择/);
});

test("check-model local non-loopback rejection prints no model lines or error body", async () => {
  const result = await runCli(["--check", "--host", "0.0.0.0", "--port", "23001", "--check-model", MODEL], 10000);
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "alma-acp: check failed (ALMA_INVALID_ENDPOINT)\n");
  assert.equal(result.stderr.includes(MODEL), false);
});

test("real CLI reports only the two snapshot lines and follows the exact-match exit rule", async () => {
  const result = await runCli(["--check", ...ALMA, "--check-model", MODEL], 15000);
  assert.equal(result.timedOut, false);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  const linePattern = /^alma-acp: (tool|memory): (匹配|不匹配|无型号|无法确认)；自动选择: (是|否|未知)$/;
  assert.match(lines[0], linePattern);
  assert.match(lines[1], linePattern);
  assert.match(lines[0], /^alma-acp: tool:/);
  assert.match(lines[1], /^alma-acp: memory:/);
  assert.equal(result.stdout.includes(MODEL), false);
  assert.equal(result.stdout.includes("auto-deepseek-flash"), false);
  assert.doesNotMatch(result.stdout, /isAutoDetected|\{/);
  const bothMatched = lines.every((line) => line.includes(": 匹配；"));
  assert.equal(result.code, bothMatched ? 0 : 1);
});
