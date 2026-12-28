#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveAcp } from "../src/acp/index.mjs";
import { createAlmaBackend, probeAlma } from "../src/alma/index.mjs";
import { openNativeTools } from "../src/alma/native-tools.mjs";

const VERSION = "0.1.0";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 23001;
const USAGE_PATH = fileURLToPath(new URL("../docs/usage.txt", import.meta.url));

function safeMessage(err) {
  const raw = err && typeof err.message === "string" ? err.message : String(err || "");
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return "unknown error";
  return oneLine.length > 300 ? oneLine.slice(0, 300) + "..." : oneLine;
}

function defaultStateDir() {
  const xdg = process.env.XDG_STATE_HOME;
  if (typeof xdg === "string" && path.isAbsolute(xdg)) return path.join(xdg, "acp-extension-alma");
  if (process.platform === "win32" && typeof process.env.LOCALAPPDATA === "string" && path.isAbsolute(process.env.LOCALAPPDATA)) {
    return path.join(process.env.LOCALAPPDATA, "acp-extension-alma");
  }
  return path.join(os.homedir(), ".local", "state", "acp-extension-alma");
}

function usageText() {
  return [
    "alma-acp " + VERSION + " - ACP v1 adapter for Alma",
    "",
    "用法:",
    "  alma-acp [--port <端口>] [--host <回环地址>] [--state-dir <绝对路径>]",
    "  alma-acp --check [--port <端口>] [--host <回环地址>]",
    "  alma-acp --help",
    "  alma-acp --version",
    "",
    "默认以 ACP v1 stdio 模式运行，连接 http://127.0.0.1:23001 的本机 Alma。",
    "默认状态目录: " + defaultStateDir(),
    "默认状态目录用于跨宿主工作目录恢复会话；可用 --state-dir 指定绝对路径覆盖。",
    "stdout 只输出 ACP JSON-RPC 帧；诊断信息写入 stderr。",
    "",
    "完整中文说明与限制见: " + USAGE_PATH,
    "（包内相对路径 docs/usage.txt）",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { host: DEFAULT_HOST, port: DEFAULT_PORT, stateDir: defaultStateDir(), check: false, help: false, version: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      options.version = true;
      continue;
    }
    if (arg === "--check") {
      options.check = true;
      continue;
    }
    let name = arg;
    let value;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      name = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    if (name === "--port" || name === "--host" || name === "--state-dir") {
      if (value === undefined) {
        index += 1;
        if (index >= argv.length) throw new Error("缺少参数值: " + name);
        value = argv[index];
      }
      if (name === "--port") {
        if (!/^[0-9]+$/.test(value)) throw new Error("--port 必须是 1 到 65535 的整数");
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port 必须是 1 到 65535 的整数");
        options.port = port;
      } else if (name === "--host") {
        if (!value) throw new Error("--host 不能为空");
        options.host = value;
      } else {
        if (!path.isAbsolute(value)) throw new Error("--state-dir 必须是绝对路径");
        options.stateDir = path.resolve(value);
      }
      continue;
    }
    throw new Error("未知参数: " + arg);
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write("alma-acp: " + safeMessage(err) + "\n");
    process.stderr.write("运行 alma-acp --help 查看用法。\n");
    process.exitCode = 2;
    return;
  }
  if (options.version) {
    process.stdout.write("acp-extension-alma " + VERSION + "\n");
    return;
  }
  if (options.help) {
    process.stdout.write(usageText() + "\n");
    return;
  }
  if (options.check) {
    try {
      const result = await probeAlma({ host: options.host, port: options.port, timeoutMs: 5000 });
      const version = result.version ? " version=" + result.version : "";
      process.stdout.write("alma-acp: Alma reachable at http://" + options.host + ":" + options.port + version + "\n");
    } catch (err) {
      process.stderr.write("alma-acp: check failed: " + safeMessage(err) + "\n");
      process.exitCode = 1;
    }
    return;
  }
  let backend;
  try {
    backend = createAlmaBackend({ host: options.host, port: options.port, stateDir: options.stateDir, openNativeTools, turnCapabilities: { steer: true } });
  } catch (err) {
    process.stderr.write("alma-acp: " + safeMessage(err) + "\n");
    process.exitCode = 1;
    return;
  }
  const done = serveAcp({ stdin: process.stdin, stdout: process.stdout, backend });
  let signalled = false;
  const onSignal = () => {
    if (signalled) return;
    signalled = true;
    try {
      process.stdin.destroy();
    } catch {}
  };
  const cleanupListeners = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  done.then(
    () => {
      cleanupListeners();
      if (!signalled) process.exitCode = 0;
    },
    (err) => {
      cleanupListeners();
      process.stderr.write("alma-acp: " + safeMessage(err) + "\n");
      process.exitCode = 1;
    }
  );
}

await main();
