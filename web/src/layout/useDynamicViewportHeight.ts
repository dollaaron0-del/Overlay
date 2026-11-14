import { useEffect } from "react";

/**
 * iOS Safari (including installed-PWA/standalone mode) doesn't shrink the
 * layout viewport when the on-screen keyboard opens or the address bar
 * toggles — `height: 100%` on html/body stays pinned to the *initial*
 * viewport, so fixed-height panels (like the project terminal) end up
 * partially hidden behind the keyboard instead of resizing above it.
 * `visualViewport` reports the actually-visible height; we mirror it into
 * a CSS var that `--app-vh` consumers (see styles/index.css) use instead
 * of a bare `100%`.
 */
// iPad shows a thin QuickType/shortcut suggestion bar above an attached
// hardware keyboard as soon as a text field is focused — that's a real
// visualViewport shrink (~50-70px), not the software keyboard, but it used
// to trigger the exact same full-app reflow, yanking the composer upward
// on every tap even though there's no on-screen keyboard to make room for.
// A real software keyboard shrinks the viewport by several hundred px, so
// a threshold well above the shortcut bar but below that separates the two.
const KEYBOARD_SHRINK_THRESHOLD_PX = 120;

// The sticky-baseline logic below exists only to paper over iOS Safari's
// refusal to shrink `100%` for the on-screen keyboard. On every other
// platform (desktop Chromium, including an app-mode kiosk window a window
// manager resizes directly) it actively misfires: a real, permanent resize
// smaller than the threshold gets misread as a transient keyboard shrink and
// --app-vh freezes at the old, larger height — pinning the composer/sidebar
// past the bottom of the now-smaller real viewport until a reload. Desktop
// doesn't need any of this; `100dvh` in the CSS fallback already tracks the
// real viewport correctly without JS, so just leave --app-vh unset there.
function isIOSLikeViewport(): boolean {
  const ua = navigator.userAgent;
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  // iPadOS reports as "MacIntel" in the UA but exposes touch points a real Mac doesn't.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

export function useDynamicViewportHeight(): void {
  useEffect(() => {
    if (!isIOSLikeViewport()) return;
    const viewport = window.visualViewport;
    let baseHeight: number | undefined;

    const setHeight = () => {
      const height = viewport?.height ?? window.innerHeight;
      if (baseHeight === undefined || height > baseHeight) {
        baseHeight = height;
      }
      const shrink = baseHeight - height;
      const effective =
        shrink > 0 && shrink < KEYBOARD_SHRINK_THRESHOLD_PX ? baseHeight : height;
      document.documentElement.style.setProperty("--app-vh", `${effective}px`);
    };

    const resetBaseline = () => {
      baseHeight = undefined;
      setHeight();
    };

    // iPad sometimes collapses the on-screen keyboard down to the thin
    // predictive-text/dictation bar (or dismisses it entirely) without the
    // visualViewport firing a `resize` at the final settled height — the
    // event can fire mid-animation, or not at all, leaving --app-vh (and
    // the whole app, since html's height cascades from it) stuck at the
    // smaller keyboard-open size while the real screen is now taller.
    // Re-measuring shortly after any focus change catches that final size
    // once the keyboard animation has actually finished.
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSettle = () => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      settleTimer = setTimeout(setHeight, 350);
    };

    setHeight();
    viewport?.addEventListener("resize", setHeight);
    viewport?.addEventListener("scroll", setHeight);
    window.addEventListener("orientationchange", resetBaseline);
    // Fallback for browsers without visualViewport support.
    window.addEventListener("resize", setHeight);
    document.addEventListener("focusin", scheduleSettle);
    document.addEventListener("focusout", scheduleSettle);

    return () => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      viewport?.removeEventListener("resize", setHeight);
      viewport?.removeEventListener("scroll", setHeight);
      window.removeEventListener("orientationchange", resetBaseline);
      window.removeEventListener("resize", setHeight);
      document.removeEventListener("focusin", scheduleSettle);
      document.removeEventListener("focusout", scheduleSettle);
    };
  }, []);
}
