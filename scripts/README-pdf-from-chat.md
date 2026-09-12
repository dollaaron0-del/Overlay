# PDF from Chat

Thin client that turns chat content into a **real PDF** via the Overlay PDF API
(`POST http://localhost:4317/api/pdf/generate` → reportlab → `application/pdf`).

Used by the OpenClaw skill `skills/pdf-from-chat` so that when Aaron says
"gib mir das als PDF" he gets a downloadable file attachment, not text.

## Quick start

```bash
# Preferred: hand over a structured payload
./pdf-from-chat --data-json payload.json --title "Aktien-Bot Funktionsweise"

# Fallback: raw text, auto-structured
printf '%s' "$TEXT" | ./pdf-from-chat --content - --title "Meeting Notiz"

# From a JSONL transcript
./pdf-from-chat --chat-file conversation.jsonl --title "Chat Summary"
```

stdout = absolute path of the finished PDF. Default output dir:
`/home/aaron/.openclaw/workspace/media/pdf/`.

## Payload schema (`--data-json`, template `aktien-bot`)

```json
{
  "title": "optional, overridden by --title",
  "version": "1.0",
  "intro": "One or two intro sentences.",
  "sections": [
    { "title": "Section heading", "content": "Body text. <br/> for line breaks." }
  ],
  "features": ["Bullet one", "Bullet two"]
}
```

`--data-json -` reads the payload from stdin.

## Options

| Flag | Meaning |
|---|---|
| `--title` (required) | PDF title + filename base |
| `--data-json <path\|->` | Structured payload — preferred |
| `--content <text\|->` | Raw text, auto-structured — fallback |
| `--chat-file <path>` | JSONL transcript, one message per line |
| `--template <name>` | Default `aktien-bot` |
| `--output <path>` | Exact output path |
| `--output-dir <dir>` | Default `/home/aaron/.openclaw/workspace/media/pdf` |
| `--api-url <url>` | Default `http://localhost:4317/api/pdf/generate` |

Exit `0` + path on stdout = success. Exit `1` + reason on stderr = failure.

## Auto-structuring (fallback path)

`--content` / `--chat-file` text is split into sections when a paragraph starts
with a markdown `#` heading, an `UPPERCASE` line, or a `Trailing colon:` line.
The first paragraph becomes the intro. Prefer `--data-json` for real control.

## Troubleshooting

- **Connection refused** — Overlay server down. `curl -I http://localhost:4317/api/pdf/generate` → `Allow: POST`.
- **HTTP 400** — payload missing `template`/`data`.
- **"response was not a PDF"** — generator crashed; run
  `/opt/overlay/venv-pdf/bin/python3 pdf-generator.py --template aktien-bot --data payload.json --output /tmp/t.pdf` to see the traceback.
- **venv** — `/opt/overlay/venv-pdf/bin/python3 -c "import requests, reportlab"`.

## Related

- `pdf-generator.py` / `README-pdf-generator.md` — the reportlab generator + templates
- `pdf.routes.ts` (`/opt/overlay/server/src/pdf/`) — the HTTP route
- `skills/pdf-from-chat/SKILL.md` (workspace) — the agent-facing skill
