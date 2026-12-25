import { serveAcp } from "../../../src/acp/index.mjs";
import { createFakeBackend } from "./fake-backend.mjs";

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

const backend = createFakeBackend({
  profile: process.env.ACP_BACKEND_PROFILE || "full",
  env: process.env,
});

await serveAcp({
  stdin: process.stdin,
  stdout: process.stdout,
  backend,
  timeouts,
});
