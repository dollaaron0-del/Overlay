// Message envelope for /ws/pty/:projectId

export type PtyClientMessage =
  | { type: "input"; data: string }
  | { type: "paste"; data: string }
  | { type: "resize"; cols: number; rows: number }
  // Force-kill a wedged session server-side. The pty is killed and evicted
  // from its manager, the socket is closed, and the client's normal
  // reconnect then lands on a brand-new session — the "Neu starten" escape
  // hatch for when a process inside the terminal has hung.
  | { type: "kill" }
  // Mouse-wheel scroll, in lines (positive = back into history, negative =
  // toward live). Only meaningful for a tmux-backed session (see
  // pty.session.ts's scroll()) — tmux manages its pane as its own
  // full-screen grid, so the client's own xterm.js scrollback has nothing
  // useful to scroll into on its own; this routes the gesture to tmux's
  // copy-mode instead, out of band from the data stream, specifically so it
  // doesn't need tmux's own mouse-reporting mode (which also intercepts
  // click-drag text selection — confirmed broken end-to-end, 2026-10-11).
  | { type: "scroll"; lines: number }
  | { type: "pong" };

export type PtyServerMessage =
  | { type: "data"; chunk: string }
  | { type: "exit"; code: number | null }
  | { type: "ping" };
