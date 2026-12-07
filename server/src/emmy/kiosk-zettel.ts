import { EventEmitter } from "node:events";

// Drives the kiosk display's non-covering "Spickzettel" side panel (Auftrag 6,
// 06.12.2026) — the right-half counterpart to kiosk-focus.ts's full-screen
// takeover. Triggered by the KI-Nachhilfe backend's notifyOverlayKioskSplit()
// over the token-authenticated /api/automation/kiosk/zettel-* routes, same as
// kiosk-focus.ts.
const emitter = new EventEmitter();
emitter.setMaxListeners(0);
const CHANNEL = "kiosk-zettel";

// Same safety net as kiosk-focus.ts: KI-Nachhilfe re-sends every 10 min while
// Aaron has the toggle on (see its startAnzeigeHeartbeat()) — if that stops
// arriving (crash, network drop), the panel closes itself instead of being
// stuck open indefinitely.
const AUTO_CLEAR_MS = 30 * 60 * 1000;

let currentPath: string | null = null;
let clearTimer: NodeJS.Timeout | null = null;

export function publishKioskZettelSplit(path: string | null): void {
  currentPath = path;
  if (clearTimer) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  if (path) {
    clearTimer = setTimeout(() => publishKioskZettelSplit(null), AUTO_CLEAR_MS);
  }
  emitter.emit(CHANNEL, currentPath);
}

export function getCurrentKioskZettelSplit(): string | null {
  return currentPath;
}

export function subscribeToKioskZettelSplit(onChange: (path: string | null) => void): () => void {
  emitter.on(CHANNEL, onChange);
  return () => emitter.off(CHANNEL, onChange);
}
