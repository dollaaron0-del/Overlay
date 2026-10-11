import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { PtySession, sanitizeTmuxSessionName } from "./pty.session.js";
import { buildSandboxCommand, isSandboxAvailable } from "./sandbox.js";

/**
 * Project terminals are tmux-backed *and* sandboxed (buildSandboxCommand's
 * bubblewrap wrapper) at the same time — a combination none of the other
 * tmux or sandbox tests exercise together. The thing specifically worth
 * checking: bubblewrap's --die-with-parent is meant to tie the sandboxed
 * process to its immediate parent so a session can never leave a stray
 * process behind. Under tmux, that immediate parent is tmux's own pane
 * process, not this Node process — so killing *this* process must not take
 * the sandboxed command down, while killing the tmux session must.
 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueTmuxName(): string {
  return sanitizeTmuxSessionName(`test-sandbox-${process.pid}-${Date.now()}`);
}

test("a tmux-backed, sandboxed command survives the Node process dying", { skip: !isSandboxAvailable() }, async () => {
  const name = uniqueTmuxName();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-sandbox-tmux-"));
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-sandbox-tmux-home-"));

  // appsRoot/serverDir must be real, existing directories -- buildSandboxCommand
  // mounts an empty tmpfs over each of them, and bwrap errors out (killing the
  // pane's command instantly, which tmux then tears the whole session down
  // for, by default) if the mount target doesn't exist.
  const appsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-sandbox-tmux-apps-"));
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "overlay-sandbox-tmux-server-"));

  const { command, args } = buildSandboxCommand("bash", ["-c", "echo SANDBOXED_MARKER_$$; exec bash"], {
    projectDir,
    claudeHome,
    appsRoot,
    serverDir,
  });

  const first = new PtySession(command, args, projectDir, {}, name);
  try {
    await sleep(600);
    const stillRunning = () => {
      try {
        execFileSync("tmux", ["has-session", "-t", name]);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(stillRunning(), true, "sandboxed session should be up before any kill");

    // Simulate only the Node process dying, same as the plain-shell test.
    first.proc.kill();
    await sleep(400);
    assert.equal(stillRunning(), true, "--die-with-parent must track tmux's pane process, not this Node process");

    const second = new PtySession(command, args, projectDir, {}, name);
    try {
      let output = "";
      second.onData((chunk) => (output += chunk));
      await sleep(600);
      assert.match(
        output + second.getScrollback(),
        /SANDBOXED_MARKER_\d+/,
        "reattaching should show the sandboxed command's prior output, not a freshly re-run one",
      );
    } finally {
      second.kill();
      await sleep(300);
      assert.equal(stillRunning(), false, "kill() must take the sandboxed command down with the tmux session");
    }
  } finally {
    try {
      execFileSync("tmux", ["kill-session", "-t", name]);
    } catch {
      // already gone
    }
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(claudeHome, { recursive: true, force: true });
    fs.rmSync(appsRoot, { recursive: true, force: true });
    fs.rmSync(serverDir, { recursive: true, force: true });
  }
});
