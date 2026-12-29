import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AdapterClient } from "../test/acp/fixtures/client.mjs";
import {
  startFakeAlma,
  chatMessage,
  messageAddedFrame,
  messageDeltaFrame,
  threadGenerating,
  generationCompletedFrame,
} from "../test/alma/fixtures/fake-alma.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workRoot = path.join(root, ".work");
const expectedEntries = [
  "package/LICENSE",
  "package/bin/alma-acp.mjs",
  "package/docs/lody-acp.txt",
  "package/docs/lody-backend.txt",
  "package/docs/lody-tools.txt",
  "package/docs/lody-turn.txt",
  "package/docs/usage.txt",
  "package/package.json",
  "package/src/acp/blocks.mjs",
  "package/src/acp/extensions.mjs",
  "package/src/acp/index.mjs",
  "package/src/acp/mcp-http.mjs",
  "package/src/acp/mcp.mjs",
  "package/src/acp/updates.mjs",
  "package/src/alma/backend.mjs",
  "package/src/alma/commands.mjs",
  "package/src/alma/handoff.mjs",
  "package/src/alma/history.mjs",
  "package/src/alma/index.mjs",
  "package/src/alma/native-tools.mjs",
  "package/src/alma/session.mjs",
  "package/src/alma/shared.mjs",
  "package/src/alma/steering.mjs",
  "package/src/alma/subagents.mjs",
  "package/src/alma/titles.mjs",
].sort();

function runNodeCapture(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("command timed out: " + args[0]));
    }, options.timeoutMs || 15000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function removeOwnedTree(dir, boundary) {
  const resolved = path.resolve(dir);
  const base = path.resolve(boundary);
  if (resolved === base || !resolved.startsWith(base + path.sep)) throw new Error("refusing to remove unowned path");
  let entries;
  try {
    entries = await fsp.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    const target = path.join(resolved, entry.name);
    const stat = await fsp.lstat(target);
    if (stat.isSymbolicLink()) {
      await fsp.unlink(target);
    } else if (stat.isDirectory()) {
      await removeOwnedTree(target, base);
    } else {
      await fsp.unlink(target);
    }
  }
  await fsp.rmdir(resolved);
}

async function main() {
  let createdWorkRoot = false;
  let workDir = null;
  let server = null;
  let client = null;
  try {
    try {
      const stat = await fsp.lstat(workRoot);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(".work must be a real directory");
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
      await fsp.mkdir(workRoot);
      createdWorkRoot = true;
    }
    workDir = await fsp.mkdtemp(path.join(workRoot, "verify-package-"));
    const workStat = await fsp.lstat(workDir);
    if (workStat.isSymbolicLink() || !workStat.isDirectory()) throw new Error("work directory must be a real directory");

    const packDir = path.join(workDir, "pack");
    const unpackDir = path.join(workDir, "unpack");
    const independentCwd = path.join(workDir, "independent-cwd");
    const isolatedHome = path.join(workDir, "home");
    const isolatedTmp = path.join(workDir, "tmp");
    const npmCache = path.join(workDir, "npm-cache");
    const npmLogs = path.join(workDir, "npm-logs");
    const npmTmp = path.join(workDir, "npm-tmp");
    const stateDir = path.join(workDir, "unpacked-state");
    for (const dir of [packDir, unpackDir, independentCwd, isolatedHome, isolatedTmp, npmCache, npmLogs, npmTmp]) {
      await fsp.mkdir(dir, { recursive: true });
    }
    const npmEnv = {
      ...process.env,
      HOME: isolatedHome,
      XDG_STATE_HOME: path.join(workDir, "state-home"),
      XDG_CACHE_HOME: path.join(workDir, "cache"),
      TMPDIR: isolatedTmp,
      npm_config_cache: npmCache,
      npm_config_logs_dir: npmLogs,
      npm_config_tmp: npmTmp,
      npm_config_update_notifier: "false",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_offline: "true",
    };
    const packOutput = execFileSync(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--logs-max=0",
        "--no-update-notifier",
        "--json",
        "--pack-destination",
        packDir,
      ],
      { cwd: root, env: npmEnv, encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"] }
    );
    const packed = JSON.parse(packOutput);
    assert.ok(Array.isArray(packed) && packed.length === 1, "npm pack must produce exactly one package");
    const filename = packed[0].filename;
    assert.equal(typeof filename, "string");
    assert.ok(/^acp-extension-alma-0\.1\.0\.tgz$/.test(filename));
    const packFiles = await fsp.readdir(packDir);
    assert.deepEqual(packFiles, [filename]);
    const tgzPath = path.join(packDir, filename);
    assert.ok((await fsp.lstat(tgzPath)).isFile());

    const listed = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    const entries = listed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.endsWith("/"))
      .sort();
    assert.deepEqual(entries, expectedEntries);
    for (const entry of entries) {
      assert.equal(/^package\/(test|scripts|\.work|\.git|docs\/(?!usage\.txt$|lody-(acp|backend|tools|turn)\.txt$))/.test(entry), false, "unexpected package entry: " + entry);
    }

    execFileSync("tar", ["-xzf", tgzPath, "-C", unpackDir], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
    const packageRoot = path.join(unpackDir, "package");
    const unpackedPkg = JSON.parse(await fsp.readFile(path.join(packageRoot, "package.json"), "utf8"));
    assert.equal(unpackedPkg.name, "acp-extension-alma");
    assert.equal(unpackedPkg.version, "0.1.0");
    assert.equal(unpackedPkg.license, "MIT");
    assert.equal(unpackedPkg.type, "module");
    assert.equal(unpackedPkg.dependencies, undefined);
    assert.equal(unpackedPkg.devDependencies, undefined);
    assert.equal(unpackedPkg.bin["alma-acp"], "bin/alma-acp.mjs");
    assert.match(unpackedPkg.engines.node, /22\.19/);
    const usageText = await fsp.readFile(path.join(packageRoot, "docs/usage.txt"), "utf8");
    assert.ok(usageText.includes("acp-extension-alma") && usageText.includes("Lody") && usageText.includes("--state-dir"));
    const licenseText = await fsp.readFile(path.join(packageRoot, "LICENSE"), "utf8");
    assert.ok(licenseText.includes("MIT"));
    assert.equal(fs.existsSync(path.join(packageRoot, "test")), false);
    assert.equal(fs.existsSync(path.join(packageRoot, "scripts")), false);
    assert.equal(fs.existsSync(path.join(packageRoot, ".work")), false);
    const unpackedBin = path.join(packageRoot, "bin/alma-acp.mjs");
    const binStat = await fsp.lstat(unpackedBin);
    assert.ok(binStat.isFile() && (binStat.mode & 0o111) !== 0, "bin entry must be executable");

    const childEnv = {
      PATH: process.env.PATH || "",
      HOME: isolatedHome,
      XDG_STATE_HOME: path.join(workDir, "state-home"),
      XDG_CACHE_HOME: path.join(workDir, "cache"),
      TMPDIR: isolatedTmp,
    };
    const versionOut = execFileSync(process.execPath, [unpackedBin, "--version"], { cwd: independentCwd, env: childEnv, encoding: "utf8", timeout: 15000 });
    assert.equal(versionOut.trim(), "acp-extension-alma 0.1.0");
    const helpOut = execFileSync(process.execPath, [unpackedBin, "--help"], { cwd: independentCwd, env: childEnv, encoding: "utf8", timeout: 15000 });
    assert.ok(helpOut.includes("docs/usage.txt") && helpOut.includes("--state-dir"));

    server = await startFakeAlma({
      models: [{ providerId: "prov-1", providerName: "Provider 1", providerType: "openai", id: "model-a", name: "Model A", capabilities: { reasoning: false } }],
    });
    server.onGenerate = (frame, conn) => {
      const threadId = frame.data.threadId;
      const mid = threadId + "--pack";
      conn.send(threadGenerating(threadId, true));
      conn.send(messageAddedFrame(chatMessage({ id: mid, threadId, role: "assistant", parts: [{ type: "text", state: "streaming", text: "" }] })));
      conn.send(messageDeltaFrame(threadId, mid, [{ type: "text_append", messageId: mid, threadId, seq: 1, partIndex: 0, partType: "text", text: "pack-ok" }]));
      conn.send(generationCompletedFrame(threadId, { assistantMessageId: mid, turnEndReason: "stop" }));
    };
    const child = spawn(process.execPath, [unpackedBin, "--port", String(server.port), "--state-dir", stateDir], {
      cwd: independentCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    client = new AdapterClient(child);
    const init = await client.request(
      "initialize",
      { protocolVersion: 2, clientCapabilities: { plan: {} }, clientInfo: { name: "verify-package", version: "1.0.0" } },
      { timeoutMs: 10000 }
    );
    assert.equal(init.protocolVersion, 1);
    assert.deepEqual(init.agentInfo, { name: "alma-acp", version: "0.1.0" });
    const session = await client.request("session/new", { cwd: independentCwd, mcpServers: [] }, { timeoutMs: 10000 });
    const beforePrompt = client.messages.length;
    const promptResult = await client.request(
      "session/prompt",
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] },
      { timeoutMs: 10000 }
    );
    assert.equal(promptResult.stopReason, "end_turn");
    const updates = client.messages
      .slice(beforePrompt)
      .filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === session.sessionId)
      .map((msg) => msg.params.update);
    const text = updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => update.content.text)
      .join("");
    assert.equal(text, "pack-ok");
    await client.request("session/close", { sessionId: session.sessionId }, { timeoutMs: 5000 });
    client.closeInput();
    const exit = await client.waitExit(5000);
    assert.equal(exit.code, 0);
    assert.equal(client.invalidLines.length, 0);
    assert.ok((await fsp.readdir(stateDir)).length >= 1);

    const requestsBeforeCheck = server.requests.length;
    const checkRun = await runNodeCapture([unpackedBin, "--check", "--port", String(server.port)], {
      cwd: independentCwd,
      env: childEnv,
      timeoutMs: 15000,
    });
    assert.equal(checkRun.code, 0);
    assert.equal(checkRun.stderr, "");
    assert.match(checkRun.stdout, /Alma reachable/);
    assert.match(checkRun.stdout, /0\.4\.3056-fake/);
    const checkRequests = server.requests.slice(requestsBeforeCheck);
    assert.equal(checkRequests.length, 1);
    assert.equal(checkRequests[0].method + " " + checkRequests[0].path, "GET /api/health");

    process.stdout.write("verify-package: ok (entries=" + entries.length + ", version=0.1.0, roundtrip=ok)\n");
  } finally {
    if (client) await client.dispose().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (workDir) {
      await removeOwnedTree(workDir, workRoot).catch(() => {});
      if (createdWorkRoot) await fsp.rmdir(workRoot).catch(() => {});
    }
  }
}

await main();
