import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AdapterClient, isProcessAlive } from "../../acp/fixtures/client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "../../..");
export const binPath = path.join(repoRoot, "bin/alma-acp.mjs");
export const mcpFixturePath = path.join(repoRoot, "test/acp/fixtures/mcp-server.mjs");
export const workRoot = path.join(repoRoot, ".work");
const workRootExisted = fsSync.existsSync(workRoot);

export const MODELS = [
  { providerId: "prov-1", providerName: "Provider 1", providerType: "openai", id: "model-a", name: "Model A", capabilities: { reasoning: true, reasoningLevels: ["low", "medium", "high"] } },
  { providerId: "prov-1", providerName: "Provider 1", providerType: "openai", id: "model-b", name: "Model B", capabilities: { reasoning: false } },
];

async function removeOwnDir(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) await removeOwnDir(target);
    else await fs.unlink(target).catch(() => {});
  }
  await fs.rmdir(dir).catch(() => {});
}

export async function makeWorkDir(t, prefix) {
  await fs.mkdir(workRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workRoot, prefix));
  t.after(async () => {
    await removeOwnDir(dir);
    if (!workRootExisted) await fs.rmdir(workRoot).catch(() => {});
  });
  return dir;
}

export function isolatedEnv(homeDir, extra = {}) {
  return {
    PATH: process.env.PATH || "",
    HOME: homeDir,
    XDG_STATE_HOME: path.join(homeDir, "xdg-state"),
    XDG_CACHE_HOME: path.join(homeDir, "xdg-cache"),
    TMPDIR: path.join(homeDir, "tmp"),
    ...extra,
  };
}

export function spawnAlmaAcp(options = {}) {
  const args = [binPath, ...(options.args || [])];
  const child = spawn(process.execPath, args, {
    cwd: options.cwd || repoRoot,
    env: options.env || isolatedEnv(options.cwd || repoRoot),
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  return new AdapterClient(child);
}

export function runNodeCapture(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      cwd: options.cwd || repoRoot,
      env: options.env || isolatedEnv(options.cwd || repoRoot),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("command timed out"));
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

export function lodyCaps(options = {}) {
  const session = { configOptions: { boolean: {} } };
  if (options.notices) session.notices = {};
  if (options.compaction) session.compaction = {};
  const caps = {
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
    plan: {},
    session,
    _meta: {
      lody: {
        subagentEvents: { version: 1 },
        promptSuggestions: { version: 1 },
      },
    },
  };
  if (options.subagents) caps.subagents = {};
  return caps;
}

export async function initialize(client, protocolVersion = 2, caps = lodyCaps()) {
  return await client.request("initialize", {
    protocolVersion,
    clientCapabilities: caps,
    clientInfo: { name: "lody", title: "Lody", version: "1" },
  });
}

export async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timeout waiting for " + label);
}

export async function waitForPidFile(file, timeoutMs = 5000) {
  return await waitFor(() => {
    try {
      const value = Number(fsSync.readFileSync(file, "utf8").trim());
      return Number.isInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }, timeoutMs, "pid file");
}

export async function waitForDead(pid, timeoutMs = 5000) {
  await waitFor(() => (isProcessAlive(pid) ? null : true), timeoutMs, "process exit");
}

export function updatesSince(client, fromIndex, sessionId) {
  return client.messages
    .slice(fromIndex)
    .filter((msg) => msg.method === "session/update" && msg.params && msg.params.sessionId === sessionId)
    .map((msg) => msg.params.update);
}

export function notificationsSince(client, fromIndex, sessionId) {
  return client.messages
    .slice(fromIndex)
    .filter((msg) => typeof msg.method === "string" && msg.method.startsWith("_lody/") && msg.params && msg.params.sessionId === sessionId);
}

export function mcpServerConfig(name, id, pidFile, extraEnv = []) {
  const env = [{ name: "FIXTURE_ID", value: id }];
  if (pidFile) env.push({ name: "FIXTURE_PID_FILE", value: pidFile });
  env.push(...extraEnv);
  return { name, command: process.execPath, args: [mcpFixturePath, id], env };
}

export function recordName(sessionId) {
  return crypto.createHash("sha256").update(sessionId).digest("hex") + ".json";
}
