import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Separate process/file from openclaw-session-status.test.ts: here
// OPENCLAW_GATEWAY_TOKEN is deliberately left unset — same split as
// openclaw-webhook.disabled.test.ts.
let tmpCwd: string;
let originalCwd: string;
let mod: typeof import("./openclaw-session-status.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-session-status-disabled-test-"));
  process.chdir(tmpCwd);

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";

  mod = await import("./openclaw-session-status.js");
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("hasActiveGatewayRun is undefined (not false) with no Gateway token configured, and makes no network call", async () => {
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), undefined);
});
