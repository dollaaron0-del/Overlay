import { EventEmitter } from "node:events";

// Drives the kiosk display's full-screen "Spickzettel-Anzeige" override (see
// ws.server.ts/emmy.ws.ts for the kiosk-only delivery, EmmyChatApp.tsx for the
// full-screen iframe). Triggered by the KI-Nachhilfe backend's
// notifyOverlayKiosk() over the token-authenticated /api/automation/kiosk/*
// routes — same box, no browser involved on that side.
const emitter = new EventEmitter();
emitter.setMaxListeners(0);
const CHANNEL = "kiosk-focus";

// Safety net, not the primary path back to normal view (that's the explicit
// unfocus-program call when Aaron leaves the subject/mode): if those calls
// ever stop arriving — crash, network drop, Aaron just walks away — the
// kiosk falls back on its own instead of being stuck on a stale Spickzettel
// indefinitely.
const AUTO_CLEAR_MS = 30 * 60 * 1000;

let currentPath: string | null = null;
let clearTimer: NodeJS.Timeout | null = null;

export function publishKioskFocus(path: string | null): void {
  currentPath = path;
  if (clearTimer) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  if (path) {
    clearTimer = setTimeout(() => publishKioskFocus(null), AUTO_CLEAR_MS);
  }
  emitter.emit(CHANNEL, currentPath);
}

export function getCurrentKioskFocus(): string | null {
  return currentPath;
}

export function subscribeToKioskFocus(onFocus: (path: string | null) => void): () => void {
  emitter.on(CHANNEL, onFocus);
  return () => emitter.off(CHANNEL, onFocus);
}
