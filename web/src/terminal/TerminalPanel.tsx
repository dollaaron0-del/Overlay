import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { useTerminalSocket } from "./useTerminalSocket";
import { resyncViewport } from "./resyncViewport";

// xterm renders into its own <canvas>, so it can't pick up the app's CSS
// custom properties the way the rest of the UI does — the palette has to be
// handed to it explicitly. These values mirror the design tokens in
// styles/index.css (--c-bg, --c-text, --c-accent, --c-danger, …); the ANSI
// 16 are tuned down from xterm's default primaries so program output (ls,
// git, the claude CLI) sits in the same muted Tannengrün register as
// everything else instead of glowing. There is no light mode (see
// OVERLAY_COLOR_PALETTE.md), so a single static theme is enough.
const TERMINAL_THEME = {
  background: "#0b0e14", // --c-bg
  foreground: "#e6e9ef", // --c-text
  cursor: "#269c66", // --c-accent-hover
  cursorAccent: "#0b0e14",
  selectionBackground: "rgba(38, 156, 102, 0.32)", // --c-accent-hover @ 32%
  selectionInactiveBackground: "rgba(154, 164, 184, 0.18)", // --c-text-2 @ 18%
  black: "#131722", // --c-surface
  red: "#c1443f", // --c-danger
  green: "#3a9d5c", // --c-success
  yellow: "#cc7a2e", // --c-warning
  blue: "#2f7fc4", // --c-info
  magenta: "#d55181", // --c-series-5
  cyan: "#3aa79c",
  white: "#9aa4b8", // --c-text-2
  brightBlack: "#6b7385", // --c-text-3
  brightRed: "#d9615c",
  brightGreen: "#269c66", // --c-accent-hover
  brightYellow: "#e0a458",
  brightBlue: "#4b9fd6",
  brightMagenta: "#e07396",
  brightCyan: "#5cc4ba",
  brightWhite: "#e6e9ef", // --c-text
};

// Matches the --font-mono stack used everywhere else in styles/index.css.
const TERMINAL_FONT_FAMILY = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

export function TerminalPanel({
  wsPath,
  pendingSend,
  onPendingSent,
}: {
  wsPath: string;
  /**
   * A command to drop onto the shell's prompt line the moment the socket is
   * connected — used by the chat's "In Terminal ausführen" action so Aaron
   * doesn't retype a command Emmy gave him. Goes through the same no-auto-
   * submit paste path as a manual paste (see pty.ws.ts): the line is filled,
   * Enter stays his to press.
   */
  pendingSend?: string | null;
  onPendingSent?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const pasteTextareaRef = useRef<HTMLTextAreaElement>(null);
  // Populated by useTerminalSocket once its socket is open; see its doc
  // comment for why every interactive paste path below goes through this
  // instead of xterm's own term.paste().
  const sendPasteRef = useRef<(text: string) => void>(() => {});
  // Same pattern, for the wheel handler below instead of xterm's own
  // (for a tmux-backed session, meaningless) local scrollback.
  const sendScrollRef = useRef<(lines: number) => void>(() => {});
  const [terminal, setTerminal] = useState<Terminal | null>(null);
  const [pasteBoxOpen, setPasteBoxOpen] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    const container = containerRef.current;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: TERMINAL_FONT_FAMILY,
      lineHeight: 1.15,
      theme: TERMINAL_THEME,
    });
    const fitAddon = new FitAddon();
    fitAddonRef.current = fitAddon;
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());

    // xterm's own internal scroll-area sync can throw ("Cannot read
    // properties of undefined (reading 'dimensions')") if it fires before
    // the renderer has fully initialized — observed in practice right after
    // open(). An uncaught throw here would abort whichever fit() call hit
    // it, which (if it's the very first one) skips every mitigation below
    // it in this effect — fonts.ready/raf/timeout refits, and the
    // ResizeObserver subscription itself — leaving the terminal stuck at
    // its default 80x24 size for the lifetime of the mount, immune to any
    // later resize. Swallow and retry on the next frame instead.
    //
    // fit() itself also has a separate, unrelated side effect worth
    // guarding against: xterm's reflow-on-resize can leave the scroll
    // viewport somewhere other than where the user had it (Aaron,
    // 2026-10-10: "scrollt bei jeder Aktion ganz nach oben"). The fix most
    // of xterm's own userbase converges on: only restore scroll if the user
    // was already following the live output (viewportY === baseY) before
    // the fit — someone deliberately scrolled back into history should
    // stay there, not get force-scrolled to bottom either.
    //
    // Two prior attempts at this (2026-10-10, commits d914572 and 2fee86e)
    // both applied that restore on every single fit() call (2026-10-10,
    // d914572; then locked across a drag burst in 2fee86e) and Aaron
    // confirmed the jump survived both. Root cause found afterwards, and
    // it isn't in anything this file controls: xterm.js upstream issue
    // https://github.com/xtermjs/xterm.js/issues/6172 — the internal
    // Viewport's scrollbar-sync code updates the scrollbar's *extent* on
    // resize but compares its *position* against a stale cached value from
    // before the resize, so after two resizes to different widths (exactly
    // what a drag produces) the viewport can desync from the buffer by
    // hundreds of lines, in practice landing near the start of scrollback.
    // `buffer.active.viewportY`/`baseY` (used above) stay internally
    // correct throughout — this is why a headless xterm reproduction
    // (which has no on-screen scrollbar/Viewport to desync, only the raw
    // buffer) couldn't reproduce it, and why both scroll-position-based
    // fixes above were chasing the wrong layer. A third attempt
    // (commit 24f89af) forced a real scroll event — scrollLines(1) then
    // scrollToBottom() — but only when the user was already at the live
    // bottom, which is exactly why it only held up "ein paar Mal" (Aaron,
    // 2026-10-11 evening): someone scrolled into history during a resize
    // got the latent desync for free, surfacing later on their own next
    // scroll. scrollToBottom()/scrollLines() are public API and, per the
    // upstream writeup, never touch the private Viewport._latestYDisp that
    // actually causes the jump — only a real DOM scroll event or the
    // private Viewport.scrollToLine(line, true) do. resyncViewport() reaches
    // into that private method directly (see its own doc comment) and runs
    // unconditionally, so it fixes the desync for both the at-bottom and the
    // scrolled-into-history case without visibly moving either one.
    const fitPreservingScroll = () => {
      fitAddon.fit();
      resyncViewport(term);
    };
    let resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    const debouncedFit = () => {
      if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
      resizeDebounceTimer = setTimeout(() => {
        resizeDebounceTimer = null;
        safeFit();
      }, 120);
    };
    const safeFit = () => {
      try {
        fitPreservingScroll();
      } catch {
        requestAnimationFrame(() => fitPreservingScroll());
      }
    };

    // Two selections can be active in this panel: xterm's own cell-grid one
    // (mouse drag on desktop) and the browser's native one (iOS long-press,
    // enabled via the user-select override in index.css). Prefer the native
    // one when it actually lies inside the terminal, so whichever the user
    // sees highlighted is what gets copied.
    const selectedText = () => {
      const selection = window.getSelection();
      const nativeText = selection && !selection.isCollapsed ? selection.toString() : "";
      if (nativeText.trim() && container.contains(selection!.anchorNode)) {
        return nativeText;
      }
      return term.hasSelection() ? term.getSelection() : "";
    };

    // navigator.clipboard is only defined in a secure context (HTTPS). If
    // Overlay is reached over plain HTTP (e.g. Tailscale cert not set up
    // yet), writeText is missing entirely and would throw synchronously
    // rather than reject a promise, so callers must not assume it exists.
    // document.execCommand("copy") has no such restriction, so fall back to
    // it via a throwaway off-screen textarea whenever the modern API can't
    // be used or silently fails.
    const execCommandCopy = (text: string) => {
      const helper = document.createElement("textarea");
      helper.value = text;
      helper.style.position = "fixed";
      helper.style.top = "0";
      helper.style.left = "-9999px";
      helper.style.opacity = "0";
      document.body.appendChild(helper);
      helper.focus();
      helper.select();
      try {
        document.execCommand("copy");
      } catch {
        // ignore — nothing more we can do
      }
      document.body.removeChild(helper);
    };
    const writeClipboardText = (text: string) => {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(() => execCommandCopy(text));
      } else {
        execCommandCopy(text);
      }
    };

    // Shared by the right-click and middle-click paste handlers further
    // down. Unlike writeClipboardText, there's no execCommand("paste")
    // fallback left in modern browsers for JS-initiated reads — over plain
    // HTTP (a non-secure context) navigator.clipboard is entirely undefined,
    // not just missing readText, so `navigator.clipboard?.readText()` alone
    // would previously short-circuit to undefined and silently do nothing
    // with no feedback at all. Open the manual paste box instead, which
    // needs no permission or secure context — pasting into a real, visible
    // textarea always works. Delivered via sendPasteRef, not term.paste():
    // see useTerminalSocket's doc comment on why that goes through a
    // dedicated "paste" message instead of xterm's own bracketed-paste
    // handling.
    const pasteFromClipboard = () => {
      if (typeof navigator.clipboard?.readText !== "function") {
        setPasteBoxOpen(true);
        return;
      }
      navigator.clipboard.readText().then(
        (text) => sendPasteRef.current(text),
        () => setPasteBoxOpen(true),
      );
    };

    // xterm.js otherwise always forwards Ctrl/Cmd+C as SIGINT (0x03) to the
    // pty, even with an active selection, and relies on the browser's native
    // paste event for Ctrl/Cmd+V, which doesn't reliably fire while focus sits
    // in xterm's off-screen helper textarea. Handle both explicitly via the
    // clipboard API so copy doesn't kill the running command and paste works.
    // With no selection at all, Ctrl+C must still fall through as SIGINT.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "c") {
        const text = selectedText();
        if (!text) return true;
        writeClipboardText(text);
        event.preventDefault();
        return false;
      }
      if (mod && event.key.toLowerCase() === "v") {
        // navigator.clipboard.readText requires the page to hold the
        // "clipboard-read" permission, which Firefox doesn't grant to
        // ordinary pages at all and which a user can block in Chrome (unlike
        // clipboard-write, there's no execCommand("paste") fallback left in
        // modern browsers — it was removed for security). Preempting the key
        // here would silently eat every Ctrl/Cmd+V forever in that case,
        // repasting whatever was already on the line instead of the newly
        // copied text. Bail out and let the browser's native paste event
        // (see onPaste below, and xterm's own internal paste handler on its
        // helper textarea) carry it instead — that path needs no permission
        // at all, though it isn't fully reliable either in practice, which
        // is what the visible "Einfügen" button (pasteBoxOpen) is for.
        if (typeof navigator.clipboard?.readText !== "function") return true;
        pasteFromClipboard();
        event.preventDefault();
        return false;
      }
      return true;
    });

    // Programs running inside the pty (e.g. the claude CLI's own "copy this
    // login link" prompt) can ask the terminal to put text on the system
    // clipboard via the OSC 52 escape sequence (`OSC 52 ; c ; <base64> ST`)
    // instead of relying on the browser's own copy/paste. xterm.js parses
    // the sequence but has no built-in handler for it, so without this it's
    // silently dropped — the CLI shows its own "copied" confirmation while
    // nothing actually reaches the clipboard.
    const oscClipboardHandler = term.parser.registerOscHandler(52, (data) => {
      const [, payload] = data.split(";");
      if (!payload || payload === "?") return true;
      try {
        const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
        writeClipboardText(new TextDecoder().decode(bytes));
      } catch {
        // malformed payload — nothing to copy
      }
      return true;
    });

    // The Ctrl/Cmd+C handler above only fires on keydown, so it never runs on
    // mobile: tapping "Kopieren" in iOS's selection callout dispatches a `copy`
    // ClipboardEvent instead, with no keydown involved. WebKit's default
    // handling would copy the native selection correctly on its own, but
    // xterm registers its own `copy` listener on term.element (a descendant of
    // this container) which overwrites clipboardData from its internal
    // selection whenever that one happens to be non-empty. Setting the data
    // again here, on the way up, makes the visible selection win.
    const onCopy = (event: ClipboardEvent) => {
      const text = selectedText();
      if (!text) return;
      event.preventDefault();
      event.clipboardData?.setData("text/plain", text);
    };
    container.addEventListener("copy", onCopy);

    // Fallback for the Ctrl/Cmd+V case above where navigator.clipboard.readText
    // isn't usable: a real paste ClipboardEvent carries clipboardData without
    // needing any Clipboard API permission. Skip it whenever the keydown
    // handler already served the paste via readText, so text isn't inserted
    // twice.
    const onPaste = (event: ClipboardEvent) => {
      if (typeof navigator.clipboard?.readText === "function") return;
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      event.preventDefault();
      sendPasteRef.current(text);
    };
    container.addEventListener("paste", onPaste);

    // The terminal surface xterm renders into is a grid of <span>s, not a
    // real text input, so the browser never offers a working native "Paste"
    // on right-click there and middle-click (the Linux primary-selection
    // paste gesture) is silently swallowed the same way — both only do
    // anything over an actually-focused editable element. Handle them
    // ourselves via the Clipboard API instead. This still needs a secure
    // context (HTTPS) to work, same constraint as pasteFromClipboard above;
    // there is no ClipboardEvent to fall back to here since neither gesture
    // is a real browser paste action on this element.
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      const text = selectedText();
      if (text) {
        writeClipboardText(text);
        term.clearSelection();
        window.getSelection()?.removeAllRanges();
      } else {
        pasteFromClipboard();
      }
    };
    container.addEventListener("contextmenu", onContextMenu);

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 1) return;
      event.preventDefault();
      pasteFromClipboard();
    };
    container.addEventListener("mousedown", onMouseDown);

    // The user-select:text override above (for native iOS selection) can stop
    // xterm's own mousedown->focus() chain from firing reliably on a simple
    // tap: WebKit sometimes treats a tap on selectable text as the start of a
    // selection gesture rather than a click, so the hidden helper textarea
    // never gets focus and neither an on-screen nor an external keyboard has
    // anywhere to send keystrokes. Force focus explicitly on touch release,
    // unless the tap actually produced a selection (so tapping to copy
    // doesn't yank focus and pop the on-screen keyboard open).
    const onTouchEnd = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) {
        term.focus();
      }
    };
    container.addEventListener("touchend", onTouchEnd);

    // Routes the wheel gesture to the server's tmux copy-mode (see
    // PtySession.scroll's doc comment for the why) instead of letting
    // xterm.js scroll its own — for a tmux-backed session, meaningless —
    // local buffer, which is what "Ich kann jetzt gar nicht mehr scrollen im
    // Terminal" (Aaron, 2026-10-11 night) actually was. Capture phase plus
    // stopImmediatePropagation so this runs before xterm's own wheel
    // listener, attached to a descendant element, ever sees the event.
    //
    // deltaMode 1 (DOM_DELTA_LINE) already counts lines; the far more common
    // deltaMode 0 (DOM_DELTA_PIXEL) doesn't, so it's divided down by a cell
    // height estimate — not xterm's own (private) measured one, just the
    // ~33px/line a mouse's "3 lines per notch" convention implies at a
    // 100px/notch step, close enough that the scroll speed feels normal
    // without reaching into internals for it. Batched over a short window
    // rather than issuing a `tmux` CLI round-trip per wheel event, which
    // fires far more often than that during a real scroll gesture.
    let wheelLineAccumulator = 0;
    let wheelFlushTimer: ReturnType<typeof setTimeout> | null = null;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      wheelLineAccumulator += event.deltaMode === 1 ? event.deltaY : event.deltaY / 33;
      if (wheelFlushTimer) return;
      wheelFlushTimer = setTimeout(() => {
        wheelFlushTimer = null;
        const lines = Math.round(wheelLineAccumulator);
        wheelLineAccumulator = 0;
        // Negated: deltaY < 0 is a physical scroll up, which should move
        // back into history — positive in PtySession.scroll's convention.
        if (lines !== 0) sendScrollRef.current(-lines);
      }, 40);
    };
    container.addEventListener("wheel", onWheel, { capture: true, passive: false });

    term.open(container);
    safeFit();
    setTerminal(term);

    // fit() right after open() can undersize the grid: the monospace font
    // xterm measures cell size from may still be loading, and the very
    // first layout pass isn't guaranteed final. Re-fit once fonts are
    // actually ready and after the next paint, instead of trusting only
    // the synchronous call above.
    document.fonts?.ready.then(safeFit);
    const raf = requestAnimationFrame(safeFit);

    // iOS Safari finalizes flex layout a beat after mount; the raf/fonts.ready
    // refits can still land before the container has its real height. One more
    // delayed fit removes the "cursor row clipped until you rotate" bug.
    const lateFit = setTimeout(safeFit, 300);

    const resizeObserver = new ResizeObserver(debouncedFit);
    resizeObserver.observe(container);
    // Covers iOS keyboard show/hide: the container's box size changes via
    // the --app-vh cascade (see useDynamicViewportHeight), which normally
    // reaches this ResizeObserver too, but re-fitting directly off
    // visualViewport as well costs nothing and removes that assumption.
    window.visualViewport?.addEventListener("resize", debouncedFit);

    // A third, distinct xterm viewport bug from the same family (Aaron,
    // 2026-10-11 night: jump came back even after a hard reload, "hat länger
    // funktioniert aber jetzt wieder nicht mehr") —
    // https://github.com/xtermjs/xterm.js/issues/6117, filed against a
    // Claude Code session specifically: a resize that lands while xterm's
    // renderer is paused (its IntersectionObserver saw the terminal as not
    // visible — backgrounding the browser tab is the ordinary way that
    // happens over a long session) computes the Viewport's scroll *range*
    // from the old, pre-resize render dimensions. In the alternate screen
    // buffer — which is exactly what the Claude CLI's own TUI uses — nothing
    // ever naturally re-syncs that afterwards: the normal buffer gets a
    // re-sync for free from the next line of output (onScroll), but a
    // full-screen program in the alt buffer repaints in place and never
    // scrolls. The wrong range then sticks permanently, which reads to a
    // user as the terminal jumping/scrolling on its own even with no resize
    // or output happening right at that moment. Verified in isolation
    // (2026-10-11) that re-running fit() + resyncViewport() strictly *after*
    // the tab is visible again clears it — document.visibilitychange is
    // exactly that "after" signal.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") debouncedFit();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", debouncedFit);

    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(lateFit);
      if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
      if (wheelFlushTimer) clearTimeout(wheelFlushTimer);
      oscClipboardHandler.dispose();
      resizeObserver.disconnect();
      window.visualViewport?.removeEventListener("resize", debouncedFit);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", debouncedFit);
      container.removeEventListener("copy", onCopy);
      container.removeEventListener("paste", onPaste);
      container.removeEventListener("contextmenu", onContextMenu);
      container.removeEventListener("mousedown", onMouseDown);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("wheel", onWheel, { capture: true });
      term.dispose();
      setTerminal(null);
    };
    // wsPath change remounts a fresh terminal instance (via a `key` prop on
    // the caller's side), so this effect intentionally only runs once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { status } = useTerminalSocket(wsPath, terminal, sendPasteRef, sendScrollRef);

  // Fill the prompt with a command handed over from the chat, once connected.
  // Trailing newline stripped so it never auto-runs — Aaron reviews and hits
  // Enter (he'll also need to for the sudo password prompt).
  useEffect(() => {
    if (status !== "connected" || !pendingSend) return;
    sendPasteRef.current(pendingSend.replace(/\n+$/, ""));
    terminal?.focus();
    onPendingSent?.();
  }, [status, pendingSend, terminal, onPendingSent]);

  // Autofocus the moment the box opens so the very next keystroke (or a
  // right-click "Paste" on a real, visible textarea) lands there — this is
  // the guaranteed-to-work escape hatch for browsers/contexts where neither
  // the Clipboard API nor xterm's own native-paste-event handling on its
  // off-screen helper textarea comes through (see pasteFromClipboard above).
  useEffect(() => {
    if (pasteBoxOpen) pasteTextareaRef.current?.focus();
  }, [pasteBoxOpen]);

  const submitPasteBox = () => {
    const text = pasteTextareaRef.current?.value;
    if (text) sendPasteRef.current(text);
    setPasteBoxOpen(false);
    terminal?.focus();
  };

  const cancelPasteBox = () => {
    setPasteBoxOpen(false);
    terminal?.focus();
  };

  return (
    <div className="terminal-panel-wrapper">
      <div className="terminal-panel" ref={containerRef} />
      {pasteBoxOpen && (
        <div className="terminal-paste-box-backdrop" onClick={cancelPasteBox}>
          <div className="terminal-paste-box" onClick={(e) => e.stopPropagation()}>
            <p>Text hier einfügen (Strg/Cmd+V oder Rechtsklick → Einfügen) und Enter drücken:</p>
            <textarea
              ref={pasteTextareaRef}
              rows={4}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitPasteBox();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelPasteBox();
                }
              }}
            />
            <div className="terminal-paste-box-actions">
              <button type="button" onClick={submitPasteBox}>
                Einfügen
              </button>
              <button type="button" onClick={cancelPasteBox}>
                Abbrechen
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
