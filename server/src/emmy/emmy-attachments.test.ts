import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// EMMY_UPLOADS_DIR is computed at module-import time from process.cwd() —
// chdir into a fresh tmp dir first, same pattern as emmy-store.test.ts.
let tmpCwd: string;
let originalCwd: string;
let uploadsDir: string;
let attachments: typeof import("./emmy-attachments.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-emmy-attachments-test-"));
  process.chdir(tmpCwd);

  uploadsDir = path.join(tmpCwd, "data", "emmy-uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  await fs.writeFile(path.join(uploadsDir, "fox.png"), "fake-png-bytes");

  attachments = await import("./emmy-attachments.js");
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("splitAttachMarkers saves a file Emmy dropped in emmy-uploads and strips the marker line", async () => {
  const raw = `Hier ist das Bild.\nATTACH: ${path.join(uploadsDir, "fox.png")}`;
  const result = await attachments.splitAttachMarkers("chat-1", raw);
  assert.equal(result.text, "Hier ist das Bild.");
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].kind, "image");
  assert.equal(result.attachments[0].mimeType, "image/png");
});

test("splitAttachMarkers never reaches the native OpenClaw media path a tool actually wrote to — only the basename inside emmy-uploads matters", async () => {
  // This is exactly the 2026-10-06 incident: image_generate wrote the real
  // file under ~/.openclaw/media/..., which the overlay system user cannot
  // read. A marker naming that path must not crash the turn — it just
  // produces no attachment, because "fox.png" doesn't exist in emmy-uploads
  // under that exact resolved name unless Emmy actually copied it there.
  const raw = "Fertig.\nATTACH: /home/aaron/.openclaw/media/tool-image-generation/emmy-fox-v2.png";
  const result = await attachments.splitAttachMarkers("chat-1", raw);
  assert.equal(result.text, "Fertig.");
  assert.equal(result.attachments.length, 0);
});

test("splitAttachMarkers with no marker returns the text untouched and no attachments", async () => {
  const result = await attachments.splitAttachMarkers("chat-1", "Ganz normale Antwort ohne Anhang.");
  assert.equal(result.text, "Ganz normale Antwort ohne Anhang.");
  assert.equal(result.attachments.length, 0);
});

test("resolveEmmyUploadPath only ever looks at the basename, same guarantee as before the refactor", async () => {
  const resolved = await attachments.resolveEmmyUploadPath("/etc/passwd");
  assert.equal(resolved, path.join(uploadsDir, "passwd"));
});
