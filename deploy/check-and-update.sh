#!/usr/bin/env bash
# Läuft periodisch (via overlay-check-update.timer) als root in /opt/overlay.
# Prüft nur, ob es neue Commits auf dem getrackten, PR-geschützten Branch
# gibt ("@{u}") — löst nichts aus, wenn nichts neu ist. Baut selbst NICHT
# neu; das übernimmt weiterhin ausschließlich overlay-update.service
# (deploy/update.sh), exakt derselbe Pfad wie beim manuellen "Jetzt
# aktualisieren"-Knopf im Kontrollzentrum. Kein neuer offener Port, kein
# neues Secret — reine Erweiterung des bereits vorhandenen Mechanismus
# um einen automatischen statt manuellen Trigger.
set -euo pipefail
cd /opt/overlay

# update.sh's last step is `pm2 restart overlay`, which kills every open
# project terminal (pty child processes die with the server, see
# server/src/pty/pty.session.ts) including whatever `claude` process is
# running inside it, AND wipes emmy-activity's in-memory "arbeitet daran"
# state for any Emmy chat turn in flight — that turn's reply (or failure)
# then has nowhere to land, which reads to Aaron as a message that just
# vanished (2026-09-12 incident: an auto-update restarted mid-turn with no
# error surfaced anywhere). Deferring while a terminal has a browser client
# attached (see hasConnectedClients in server/src/pty/pty.manager.ts) or
# while Emmy is mid-turn on any chat (server/src/emmy/emmy-activity.ts's
# listActivities, exposed via the same health endpoint) avoids both.
# Deferral is bounded by MAX_DEFERS: this same restart is also what forces
# re-authentication (deploy/update.sh step 7/7, Authelia), so neither an open
# terminal nor a slow-running Emmy task must block a security-relevant
# update indefinitely. With the "client attached"/"turn in flight" semantics
# the deferral only triggers while something is genuinely in progress, so
# the ceiling can be generous — 72 ticks ≈ 12 h at the 10-minute cadence.
# /run is tmpfs, so this counter is naturally reset on every reboot instead
# of needing its own cleanup.
DEFER_STATE_FILE="/run/overlay-update-defer-count"
MAX_DEFERS=72

PORT=$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2- || true)
PORT=${PORT:-4317}

git fetch --quiet origin

LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "@{u}")

# "$LOCAL" != "$REMOTE" alone also fires when HEAD is AHEAD of the upstream
# tracking branch (local commits never pushed), not just when it's behind.
# In that case there is nothing to pull — `merge --ff-only` is a no-op — but
# the script used to run the full rebuild/restart/re-auth anyway, every 10
# minutes, forever. `merge-base --is-ancestor` only returns true when LOCAL
# is actually an ancestor of REMOTE, i.e. there is real new content to fast-
# forward to.
if [ "$LOCAL" != "$REMOTE" ] && git merge-base --is-ancestor "$LOCAL" "$REMOTE"; then
  DEFER_COUNT=$(cat "$DEFER_STATE_FILE" 2>/dev/null || echo 0)
  HEALTH=$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health/terminals" 2>/dev/null || true)
  ACTIVE_SESSIONS=$(echo "$HEALTH" | grep -o '"activeSessions":true' || true)
  EMMY_BUSY=$(echo "$HEALTH" | grep -o '"emmyBusy":true' || true)

  if { [ -n "$ACTIVE_SESSIONS" ] || [ -n "$EMMY_BUSY" ]; } && [ "$DEFER_COUNT" -lt "$MAX_DEFERS" ]; then
    REASON="aktive Terminal-Sessions erkannt"
    [ -n "$EMMY_BUSY" ] && REASON="Emmy arbeitet gerade an einem Chat"
    echo "Neue Commits gefunden ($LOCAL -> $REMOTE), aber $REASON — verschiebe Update (Versuch $((DEFER_COUNT + 1))/$MAX_DEFERS)."
    echo $((DEFER_COUNT + 1)) > "$DEFER_STATE_FILE"
    exit 0
  fi

  rm -f "$DEFER_STATE_FILE"
  echo "Neue Commits gefunden ($LOCAL -> $REMOTE), starte overlay-update.service."
  systemctl start --no-block overlay-update.service
else
  rm -f "$DEFER_STATE_FILE"
  echo "Kein Update nötig (bereits auf $LOCAL)."
fi
