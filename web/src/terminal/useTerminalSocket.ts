import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import type { PtyClientMessage, PtyServerMessage } from "@overlay/shared";
import { ReconnectingSocket, wsUrl } from "../api/ws";
import { resyncViewport } from "./resyncViewport";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

// The pty ws heartbeats every 20s (HEARTBEAT_INTERVAL_MS in pty.ws.ts). Two
// missed pings with a little slack means the connection is dead even if the
// browser still thinks it's open — reconnect rather than sit on a rotted
// socket, which is the common iOS/Tailscale failure mode.
const PTY_IDLE_TIMEOUT_MS = 45_000;

// Same xterm.js viewport/scrollbar desync as the resize fix in TerminalPanel
// (upstream https://github.com/xtermjs/xterm.js/issues/6172), but hit from
// the write side instead of resize: xterm's default 1000-line scrollback
// means a long-running session (hours of Claude CLI output) eventually
// starts trimming old lines on every incoming chunk, which moves ybase out
// from under the viewport's cached scroll position the same way a resize
// reflow does — without ever telling the viewport its position is stale.
// Aaron, 2026-10-11 evening: the jump-to-top also happened "bei Antworten
// geben" (new output arriving), hours after the resize fix had already been
// confirmed fixed for dragging — a different trigger for the same
// underlying bug. `write()`'s callback fires once the chunk is fully parsed,
// so the resync below runs against the fully-updated buffer instead of
// racing the chunk still being parsed.
//
// First version of this (commit 91d7d46) only resynced when the user was
// already at the live bottom, same gap as the first resize fix: it held up
// "ein paar Mal" (Aaron) and then the jump came back the moment a resize or
// a chunk of output landed while someone was scrolled into history instead.
// resyncViewport() runs unconditionally and reaches the private xterm
// internals that actually clear the desync — see its own doc comment.
function writeFollowingScroll(terminal: Terminal, chunk: string) {
  terminal.write(chunk, () => resyncViewport(terminal));
}

/**
 * Binds an xterm.js Terminal instance to a pty WebSocket at `wsPath` (e.g.
 * `/ws/pty/:projectId` for a project's terminal, `/ws/host-terminal` for the
 * server's own). The backend keeps the underlying pty session alive
 * independent of this connection, so a reconnect (e.g. after the iPad PWA was
 * backgrounded) just resumes: the server replays its scrollback buffer on
 * attach, and ReconnectingSocket already re-establishes on
 * visibilitychange/pageshow.
 *
 * `sendPasteRef`, if given, is populated with a function that sends text as
 * a dedicated "paste" message (server wraps it in a bracketed-paste block
 * unconditionally — see PtySession.paste) instead of going through
 * `terminal.onData`'s plain "input" path below. TerminalPanel's own mount
 * effect (where Ctrl+V/right-click/the paste box call this) runs before this
 * hook's socket exists on first mount, so a ref is how it reaches across;
 * it's a no-op until the socket actually opens.
 *
 * `sendScrollRef`, same pattern: populated with a function that sends a
 * wheel gesture as a dedicated "scroll" message, for TerminalPanel's own
 * wheel listener to call instead of letting xterm.js scroll its own (for a
 * tmux-backed session, meaningless — see PtySession.scroll) buffer.
 */
export interface TerminalSocket {
  status: ConnectionStatus;
  /** Force an immediate reconnect — backs the status bar's "Neu verbinden". */
  reconnect: () => void;
  /**
   * Ask the server to kill this session's pty and drop it, then let the
   * socket reconnect onto a fresh one — backs the status bar's "Neu
   * starten", for when a process inside the terminal has wedged and
   * reconnecting alone would just re-attach to the same stuck pty.
   */
  killAndRestart: () => void;
}

export function useTerminalSocket(
  wsPath: string | null,
  terminal: Terminal | null,
  sendPasteRef?: MutableRefObject<(text: string) => void>,
  sendScrollRef?: MutableRefObject<(lines: number) => void>,
): TerminalSocket {
  const socketRef = useRef<ReconnectingSocket<PtyServerMessage, PtyClientMessage> | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");

  const reconnect = useCallback(() => {
    setStatus("connecting");
    socketRef.current?.reconnectNow();
  }, []);

  const killAndRestart = useCallback(() => {
    setStatus("connecting");
    // Server kills the pty, evicts it, and closes the socket (4200); the
    // ReconnectingSocket's own backoff then reconnects onto a fresh session.
    socketRef.current?.send({ type: "kill" });
  }, []);

  useEffect(() => {
    if (!wsPath || !terminal) return;

    setStatus("connecting");
    const socket = new ReconnectingSocket<PtyServerMessage, PtyClientMessage>(wsUrl(wsPath), {
      idleTimeoutMs: PTY_IDLE_TIMEOUT_MS,
    });
    socketRef.current = socket;
    if (sendPasteRef) sendPasteRef.current = (text) => socket.send({ type: "paste", data: text });
    if (sendScrollRef) sendScrollRef.current = (lines) => socket.send({ type: "scroll", lines });

    const unsubscribe = socket.onMessage((msg) => {
      if (msg.type === "data") writeFollowingScroll(terminal, msg.chunk);
      else if (msg.type === "ping") socket.send({ type: "pong" });
      else if (msg.type === "exit") terminal.write(`\r\n[Prozess beendet, Code ${msg.code}]\r\n`);
    });
    const unsubOpen = socket.onOpen(() => {
      setStatus("connected");
      // Report the grid we already have, rather than waiting for an onResize
      // that will never come. TerminalPanel fits the terminal to its
      // container immediately after open(), which is before this hook can
      // subscribe below — that first fit is what establishes the real size,
      // and its event is gone by now. Every later fit computes the same
      // numbers and FitAddon skips the resize entirely when nothing changed,
      // so no further event is emitted either. Without this the pty kept the
      // 80x24 it was spawned with while xterm rendered a much larger grid,
      // and full-screen programs drew into the top-left corner of it.
      // Sending on every (re)connect also re-asserts the size after a
      // reconnect, where the server may have resized for another client.
      socket.send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
    });
    const unsubClose = socket.onClose(() => setStatus("reconnecting"));

    const dataDisposable = terminal.onData((data) => socket.send({ type: "input", data }));
    const resizeDisposable = terminal.onResize(({ cols, rows }) => socket.send({ type: "resize", cols, rows }));

    // The pty follows whichever client reported last (see PtySession), so
    // coming back to a tab has to re-assert its grid: otherwise a second
    // device that was opened in between keeps the pty at its size and this
    // one silently renders into a mismatched grid.
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        socket.send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      unsubscribe();
      unsubOpen();
      unsubClose();
      dataDisposable.dispose();
      resizeDisposable.dispose();
      socket.close();
      socketRef.current = null;
      if (sendPasteRef) sendPasteRef.current = () => {};
      if (sendScrollRef) sendScrollRef.current = () => {};
    };
    // sendPasteRef is a ref: identity doesn't matter for re-running this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsPath, terminal]);

  return { status, reconnect, killAndRestart };
}
