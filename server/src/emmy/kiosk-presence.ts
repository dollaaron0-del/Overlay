// How many kiosk /ws/emmy connections are currently open (see emmy.ws.ts's
// isKiosk flag). Auftrag 6 (06.12.2026): KI-Nachhilfe's ⇄-button on the iPad
// only makes sense to show if the display kiosk is actually there to receive
// the Spickzettel — this is the real signal for that, not just "is the
// Overlay server up" (GET /api/health would be true even with no kiosk tab
// open at all).
let count = 0;

export function registerKioskConnection(): void {
  count += 1;
}

export function unregisterKioskConnection(): void {
  count = Math.max(0, count - 1);
}

export function isKioskConnected(): boolean {
  return count > 0;
}
