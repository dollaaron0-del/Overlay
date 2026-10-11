import type { Terminal } from "@xterm/xterm";

/**
 * Forces xterm.js to resync its internal Viewport._latestYDisp against the
 * buffer's actual current position (upstream bug:
 * https://github.com/xtermjs/xterm.js/issues/6172).
 *
 * The bug: anything that moves the buffer's ydisp without going through a
 * real DOM scroll event — a resize reflow, or scrollback trimming once a
 * long session exceeds xterm's default 1000-line scrollback — leaves the
 * Viewport's cached "last known scrollbar position" stale. Nothing is wrong
 * on screen yet, but the *next* scroll input (the user's own wheel/trackpad,
 * or any later resize/write) computes its delta against that stale value and
 * jumps by the whole accumulated error — in practice landing near the start
 * of scrollback. Confirmed two earlier attempts at this (2026-10-11) that
 * only resynced when the user was already at the live bottom (calling the
 * public scrollLines()/scrollToBottom() API) held up for exactly that case,
 * but a user who had scrolled into history during a resize or incoming
 * output got the latent desync anyway — surfacing later, on their own next
 * scroll, as "es scrollt irgendwann wieder ganz nach oben" (Aaron). The
 * public API doesn't touch _latestYDisp at all per the upstream writeup:
 * it's only written by the DOM scroll handler and by the private
 * Viewport.scrollToLine(line, true). So this has to run **unconditionally**
 * after every fit() or write(), not just when the user was following the
 * bottom — resyncing to wherever the buffer currently sits leaves someone
 * reading history exactly where they were, with no visible jump, while
 * eliminating the latent desync for them too.
 *
 * `_core` is undocumented/private and could change shape in a future
 * xterm.js release — degrade to a harmless no-op rather than throwing if the
 * expected internals aren't there.
 */
export function resyncViewport(term: Terminal): void {
  try {
    const core = (term as unknown as { _core?: { _viewport?: unknown; viewport?: unknown } })._core;
    const viewport = core?._viewport ?? core?.viewport;
    const scrollToLine = (viewport as { scrollToLine?: (line: number, disableSmoothScroll: boolean) => void })
      ?.scrollToLine;
    if (typeof scrollToLine === "function") {
      scrollToLine.call(viewport, term.buffer.active.viewportY, true);
    }
  } catch {
    // Private internals changed shape or aren't present — nothing more to
    // do from the outside; the desync this resyncs just won't be corrected.
  }
}
