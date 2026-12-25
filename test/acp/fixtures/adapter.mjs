import { writeFileSync } from "node:fs";
import { serveAcp } from "../../../src/acp/index.mjs";
import { createFakeSession } from "./fake-session.mjs";

const timeouts = {};
const envMap = [
  ["ACP_TEST_TOOL_TIMEOUT_MS", "toolMs"],
  ["ACP_TEST_PERMISSION_TIMEOUT_MS", "permissionMs"],
  ["ACP_TEST_MCP_TIMEOUT_MS", "mcpMs"],
  ["ACP_TEST_CLOSE_TIMEOUT_MS", "closeMs"],
];
for (const [envName, key] of envMap) {
  const raw = process.env[envName];
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) timeouts[key] = value;
  }
}

function writeMarker(file, text) {
  if (!file) return;
  try {
    writeFileSync(file, text);
  } catch {}
}

function wrapSession(session) {
  return {
    prompt: (args) => session.prompt(args),
    cancel: () => session.cancel(),
    close: async () => {
      writeMarker(process.env.ACP_TEST_CLOSE_MARKER, "closed");
      if (process.env.ACP_TEST_CLOSE_THROW === "1") throw new Error("CLOSE_BOOM");
      if (process.env.ACP_TEST_HANG_CLOSE === "1") {
        try {
          await session.close();
        } catch {}
        return await new Promise(() => {});
      }
      return await session.close();
    },
  };
}

async function createSession(args) {
  writeMarker(process.env.ACP_TEST_FACTORY_MARKER, "called");
  if (process.env.ACP_TEST_FACTORY_THROW === "1") throw new Error("FACTORY_BOOM");
  if (process.env.ACP_TEST_HANG_FACTORY === "1") {
    return await new Promise(() => {});
  }
  const delayMs = Number(process.env.ACP_TEST_DELAY_FACTORY_MS || "0");
  if (Number.isFinite(delayMs) && delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return wrapSession(createFakeSession(args));
}

await serveAcp({
  stdin: process.stdin,
  stdout: process.stdout,
  createSession,
  timeouts,
});
