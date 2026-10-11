import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { PtySession, sanitizeTmuxSessionName } from "./pty.session.js";

/**
 * Covers the actual point of tmux-backing a session: the underlying command
 * survives the *Node process* dying, not just a dropped websocket. Simulates
 * an Overlay restart by killing only the first PtySession's attached pty
 * client (never calling session.kill(), which would also tear down the tmux
 * session itself — that's the "Neu starten" path, deliberately not exercised
 * here) and then constructing a brand-new PtySession against the same tmux
 * name, exactly like a fresh getOrCreateSession() call after a restart would.
 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueTmuxName(): string {
  return sanitizeTmuxSessionName(`test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

test("a tmux-backed session's process survives its PtySession object dying", async () => {
  const name = uniqueTmuxName();
  const first = new PtySession("bash", ["--noprofile", "--norc"], process.cwd(), {}, name);
  try {
    await sleep(500);
    first.write("echo MARKER_$$\r");
    await sleep(500);

    // Simulate only the Node process dying (pm2 restart), not a deliberate
    // "Neu starten": kill the attached pty client, but never call
    // first.kill() -- that would also tmux-kill-session, which is exactly
    // what must NOT happen here.
    first.proc.kill();
    await sleep(300);

    const stillRunning = (() => {
      try {
        execFileSync("tmux", ["has-session", "-t", name]);
        return true;
      } catch {
        return false;
      }
    })();
    assert.equal(stillRunning, true, "the tmux session must still exist after only the pty client died");

    const second = new PtySession("bash", ["--noprofile", "--norc"], process.cwd(), {}, name);
    try {
      let reattachOutput = "";
      second.onData((chunk) => {
        reattachOutput += chunk;
      });
      await sleep(600);

      assert.match(
        reattachOutput + second.getScrollback(),
        /MARKER_\d+/,
        "reattaching must show output written before the simulated restart",
      );

      // New input must still reach the same, still-running shell.
      let afterReattach = "";
      second.onData((chunk) => {
        afterReattach += chunk;
      });
      second.write("echo FRESH_AFTER_REATTACH\r");
      await sleep(500);
      assert.match(afterReattach, /FRESH_AFTER_REATTACH/, "new input after reattaching must reach the live shell");
    } finally {
      second.kill();
    }
  } finally {
    // Belt and suspenders: make sure the tmux session is gone even if an
    // assertion above threw before either kill() call ran.
    try {
      execFileSync("tmux", ["kill-session", "-t", name]);
    } catch {
      // already gone, which is the success case
    }
  }
});

test("kill() on a tmux-backed session removes the tmux session itself", async () => {
  const name = uniqueTmuxName();
  const session = new PtySession("bash", ["--noprofile", "--norc"], process.cwd(), {}, name);
  await sleep(400);
  session.kill();
  await sleep(300);

  const stillExists = (() => {
    try {
      execFileSync("tmux", ["has-session", "-t", name]);
      return true;
    } catch {
      return false;
    }
  })();
  assert.equal(stillExists, false, "kill() must tear down the tmux session, not just detach from it");
});
