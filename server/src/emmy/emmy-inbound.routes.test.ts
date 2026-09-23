import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// config.ts is a frozen singleton — import resolveEmmyUploadPath dynamically,
// after chdir'ing into a fresh tmp dir, same pattern as
// emmy-inbound.middleware.test.ts.
let tmpCwd: string;
let originalCwd: string;
let uploadsDir: string;
let resolveEmmyUploadPath: typeof import("./emmy-inbound.routes.js").resolveEmmyUploadPath;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-emmy-inbound-routes-test-"));
  process.chdir(tmpCwd);

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.EMMY_INBOUND_TOKEN = "correct-horse-battery-staple";

  uploadsDir = path.join(tmpCwd, "data", "emmy-uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  await fs.writeFile(path.join(uploadsDir, "report.pdf"), "pdf-bytes");

  const secretPath = path.join(tmpCwd, "secret.env");
  await fs.writeFile(secretPath, "TOKEN=top-secret");

  ({ resolveEmmyUploadPath } = await import("./emmy-inbound.routes.js"));
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("resolves a file that really is inside data/emmy-uploads", async () => {
  const resolved = await resolveEmmyUploadPath(path.join(uploadsDir, "report.pdf"));
  assert.equal(resolved, path.join(uploadsDir, "report.pdf"));
});

test("never reads a secrets file elsewhere on the box, even if the agent is tricked into naming its full path", async () => {
  // Only the basename survives — the directory component of an absolute path
  // outside data/emmy-uploads is discarded, so this resolves to
  // data/emmy-uploads/secret.env, not the real file at tmpCwd/secret.env.
  const resolved = await resolveEmmyUploadPath(path.join(tmpCwd, "secret.env"));
  assert.equal(resolved, path.join(uploadsDir, "secret.env"));
  assert.notEqual(resolved, path.join(tmpCwd, "secret.env"));
  await assert.rejects(() => fs.readFile(resolved), { code: "ENOENT" });
});

test("strips a traversal segment smuggled into the filename instead of following it", async () => {
  const resolved = await resolveEmmyUploadPath(path.join(uploadsDir, "..", "secret.env"));
  assert.equal(resolved, path.join(uploadsDir, "secret.env"));
  await assert.rejects(() => fs.readFile(resolved), { code: "ENOENT" });
});

test("only ever looks at the basename, so a whole foreign absolute path collapses onto the uploads dir", async () => {
  // e.g. "/etc/passwd" -> data/emmy-uploads/passwd, not /etc/passwd itself.
  const resolved = await resolveEmmyUploadPath("/etc/passwd");
  assert.equal(resolved, path.join(uploadsDir, "passwd"));
});
