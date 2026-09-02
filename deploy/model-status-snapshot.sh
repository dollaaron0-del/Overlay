#!/usr/bin/env bash
# Writes a sanitized model-routing snapshot for the Overlay sidebar "Modelle"
# widget to /opt/overlay/data/model-status.json.
#
# Runs as the `aaron` user from cron. Since the 2026-09-02 emmy->main
# consolidation the Overlay routes to the main gateway (user `aaron`,
# /home/aaron/.openclaw), so this reads that instance's state. The Overlay
# server process (user `overlay`) never runs openclaw itself.
# Reads `openclaw models status --json` for the gateway's own agent state
# and keeps only non-secret fields: provider profile *counts*, the resolved
# default model and its fallback chain. No API keys, tokens or OAuth material
# ever touch the output file. If the openclaw call fails the previous snapshot
# is left in place rather than clobbered.

OUT=/opt/overlay/data/model-status.json
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

# cron gives us a bare PATH without nvm; make sure the `openclaw` CLI (installed
# under the aaron user's nvm node) is reachable. Glob so a node version bump
# doesn't silently break the snapshot again.
for _nvmbin in /home/aaron/.nvm/versions/node/*/bin; do
  [ -x "$_nvmbin/openclaw" ] && PATH="$_nvmbin:$PATH" && break
done
export PATH

export OPENCLAW_STATE_DIR=/home/aaron/.openclaw
export OPENCLAW_CONFIG_PATH=/home/aaron/.openclaw/openclaw.json
export HOME=/home/aaron

raw=""
for attempt in 1 2 3; do
  # A cold `openclaw` start (loading embedded plugin servers) can time out the
  # first time; a warm retry then succeeds.
  raw="$(timeout 120 openclaw models status --json 2>/dev/null)"
  case "$raw" in
    "{"*) break ;;
    *) raw=""; sleep 3 ;;
  esac
done

if [ -z "$raw" ]; then
  echo "model-status-snapshot: 'openclaw models status' produced no JSON after 3 tries" >&2
  exit 1
fi

RAWFILE="$(mktemp)"
trap 'rm -f "$TMP" "$RAWFILE"' EXIT
printf '%s' "$raw" > "$RAWFILE"

if ! python3 - "$RAWFILE" "$TMP" <<'PY'
import datetime, json, sys

with open(sys.argv[1]) as f:
    j = json.load(f)
auth = j.get("auth", {})

def profile_count(provider):
    for p in auth.get("providers", []):
        if p.get("provider") == provider:
            return int(p.get("profiles", {}).get("count", 0) or 0)
    return 0

fallbacks = [m for m in (j.get("fallbacks") or []) if isinstance(m, str)]

claude_accounts = profile_count("anthropic")
gemini_keys = profile_count("google")

# The raw `openclaw models status` auth block counts every credential profile
# (token, api-key, oauth) which over-counts "subscription seats". Prefer the
# gateway config file and count real seats: claude-cli OAuth subscriptions
# (+ the claude-cli2 second account, added unconditionally below) and google
# API-key profiles. Fall back to the state-DB counts only if the file is
# unreadable.
try:
    with open("/home/aaron/.openclaw/openclaw.json") as f:
        cfg = json.load(f)
    profiles = (cfg.get("auth") or {}).get("profiles") or {}
    cfg_gemini = sum(1 for p in profiles.values() if p.get("provider") == "google")
    cfg_claude = sum(
        1 for p in profiles.values()
        if p.get("provider") == "claude-cli" and p.get("mode") == "oauth"
    )
    claude_accounts = cfg_claude or claude_accounts
    gemini_keys = cfg_gemini or gemini_keys
except Exception:
    pass

# The claude-cli2 second-account plugin backend keeps its OAuth outside the
# agent state DB, so `openclaw models status` never lists it as a profile —
# it only shows up as a referenced-but-"missing" provider. Whenever a
# claude-cli2/* model is in the fallback chain (or the provider is flagged
# in use), that's a real second Claude subscription the widget should count,
# on top of whatever the profile scan above found.
uses_cli2 = any(m.startswith("claude-cli2/") for m in fallbacks) or (
    "claude-cli2" in (auth.get("missingProvidersInUse") or [])
)
if uses_cli2:
    claude_accounts += 1

out = {
    "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "instance": "main",
    "default": j.get("resolvedDefault") or j.get("defaultModel") or None,
    "fallbacks": fallbacks,
    "claudeAccounts": claude_accounts,
    "geminiKeys": gemini_keys,
}
with open(sys.argv[2], "w") as f:
    json.dump(out, f, indent=2)
    f.write("\n")
PY
then
  echo "model-status-snapshot: failed to parse openclaw output" >&2
  exit 1
fi

chmod 644 "$TMP"
mv "$TMP" "$OUT"
trap - EXIT
