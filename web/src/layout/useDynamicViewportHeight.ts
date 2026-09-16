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
export function useDynamicViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;

    const setHeight = () => {
      const height = viewport?.height ?? window.innerHeight;
      document.documentElement.style.setProperty("--app-vh", `${height}px`);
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
    window.addEventListener("orientationchange", setHeight);
    // Fallback for browsers without visualViewport support.
    window.addEventListener("resize", setHeight);
    document.addEventListener("focusin", scheduleSettle);
    document.addEventListener("focusout", scheduleSettle);

    return () => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      viewport?.removeEventListener("resize", setHeight);
      viewport?.removeEventListener("scroll", setHeight);
      window.removeEventListener("orientationchange", setHeight);
      window.removeEventListener("resize", setHeight);
      document.removeEventListener("focusin", scheduleSettle);
      document.removeEventListener("focusout", scheduleSettle);
    };
  }, []);
}
