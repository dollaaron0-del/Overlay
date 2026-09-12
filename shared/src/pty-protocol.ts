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
  | { type: "pong" };

export type PtyServerMessage =
  | { type: "data"; chunk: string }
  | { type: "exit"; code: number | null }
  | { type: "ping" };
