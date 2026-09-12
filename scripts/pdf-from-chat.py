#!/usr/bin/env python3
"""
PDF from Chat - Convert chat content to a real PDF via the Overlay PDF API.

The Overlay endpoint (POST http://localhost:4317/api/pdf/generate) runs the
reportlab-based generator in /opt/overlay/scripts/pdf-generator.py and streams
back real application/pdf bytes. This script is the thin client the chat agent
calls: it takes structured (or raw) content, POSTs it, writes the PDF to disk
and prints the absolute path on stdout so the agent can attach it.

Usage:
  # Preferred: agent hands over a fully structured payload
  python3 pdf-from-chat.py --data-json payload.json --title "Aktien-Bot"
  echo '{...}' | python3 pdf-from-chat.py --data-json - --title "Aktien-Bot"

  # Fallback: raw text, auto-structured into a single section
  python3 pdf-from-chat.py --content "long text ..." --title "Notes"
  cat notes.txt | python3 pdf-from-chat.py --content - --title "Notes"

  # Fallback: JSONL chat transcript (one message object per line)
  python3 pdf-from-chat.py --chat-file transcript.jsonl --title "Chat Summary"

Payload schema for --data-json (aktien-bot template):
  {
    "title":   "Document title",          # optional, overridden by --title
    "version": "1.0",                       # optional
    "intro":   "One or two intro paragraphs.",
    "sections": [
      {"title": "Section heading", "content": "Body text. Use <br/> for breaks."}
    ],
    "features": ["Bullet one", "Bullet two"]
  }
"""

import sys
import json
import argparse
import re
from pathlib import Path
from datetime import datetime
from typing import Optional

import requests

DEFAULT_API_URL = "http://localhost:4317/api/pdf/generate"
DEFAULT_OUTPUT_DIR = Path("/home/aaron/.openclaw/workspace/media/pdf")


def _read_maybe_stdin(value: str) -> str:
    """Return literal value, or stdin contents when value == '-'."""
    if value == "-":
        return sys.stdin.read()
    return value


def slugify(text: str) -> str:
    slug = re.sub(r"[^\w\s-]", "", text, flags=re.UNICODE).strip().lower()
    slug = re.sub(r"[\s_-]+", "-", slug)
    return slug or "dokument"


def extract_chat_messages(file_path: str) -> list[dict]:
    """Extract messages from a JSONL chat transcript."""
    messages = []
    try:
        with open(file_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    messages.append(json.loads(line))
    except Exception as e:  # noqa: BLE001 - surface any parse/IO error to caller
        print(f"Error reading chat file: {e}", file=sys.stderr)
        return []
    return messages


def messages_to_text(messages: list[dict]) -> str:
    """Flatten chat messages into 'role: text' blocks."""
    parts = []
    for msg in messages:
        text = msg.get("text") or msg.get("content") or ""
        if isinstance(text, list):  # some formats store content as segments
            text = " ".join(seg.get("text", "") for seg in text if isinstance(seg, dict))
        text = str(text).strip()
        if not text:
            continue
        role = msg.get("role") or msg.get("author") or msg.get("from") or ""
        parts.append(f"{role + ': ' if role else ''}{text}")
    return "\n\n".join(parts)


def auto_structure(title: str, content: str) -> dict:
    """Best-effort structuring of raw text into the aktien-bot schema.

    This is the fallback path. The agent should normally pass --data-json with
    hand-authored sections/features instead of relying on this.
    """
    content = content.strip()
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", content) if p.strip()]

    # A leading lone "# Heading" block is a document title, not an intro -> skip it
    # so it doesn't become a one-word "Übersicht".
    if paragraphs and re.fullmatch(r"#{1,6}\s+.*", paragraphs[0].strip()):
        paragraphs = paragraphs[1:]

    first = paragraphs[0] if paragraphs else ""
    if first and not re.match(r"(#{1,6}\s|[-*•]\s|\d+[.)]\s|>)", first):
        intro, body = first, paragraphs[1:]
    else:
        intro, body = "", paragraphs

    sections: list[dict] = []
    current: Optional[dict] = None
    for para in body:
        heading = None
        first_line = para.splitlines()[0].strip()
        # Treat short markdown-ish / trailing-colon lines as section headings
        if first_line.startswith("#"):
            heading = first_line.lstrip("#").strip()
            rest = "\n".join(para.splitlines()[1:]).strip()
        elif len(first_line) <= 80 and (first_line.endswith(":") or first_line.isupper()):
            heading = first_line.rstrip(":").strip()
            rest = "\n".join(para.splitlines()[1:]).strip()
        else:
            rest = para

        # Keep raw newlines: the generator parses Markdown (headings, lists, breaks).
        if heading:
            if current:
                sections.append(current)
            current = {"title": heading, "content": rest or heading}
        elif current:
            current["content"] += "\n\n" + rest
        else:
            current = {"title": "Inhalt", "content": rest}
    if current:
        sections.append(current)
    if not sections:
        sections = [{"title": "Inhalt", "content": content}]

    return {
        "title": title,
        "version": "1.0",
        # keep newlines: the generator renders Markdown (headings, lists, breaks)
        "intro": intro,
        "sections": sections,
        "features": [
            "Aus Chat-Konversation generiert",
            f"Erstellt am {datetime.now().strftime('%d.%m.%Y um %H:%M')}",
        ],
    }


def build_payload(args) -> dict:
    if args.data_json is not None:
        if args.data_json == "-":
            raw = sys.stdin.read()
        else:
            raw = Path(args.data_json).read_text(encoding="utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("--data-json must be a JSON object")
        data.setdefault("title", args.title)
        if args.title:
            data["title"] = args.title
        data.setdefault("version", "1.0")
        data.setdefault("sections", [])
        data.setdefault("features", [])
        data.setdefault("intro", "")
        return data

    if args.content is not None:
        content = _read_maybe_stdin(args.content)
    elif args.chat_file:
        messages = extract_chat_messages(args.chat_file)
        if not messages:
            raise ValueError("No messages extracted from chat file")
        content = messages_to_text(messages)
    else:
        raise ValueError("Provide one of --data-json, --content or --chat-file")

    if not content.strip():
        raise ValueError("No content to convert")
    return auto_structure(args.title, content)


def generate_pdf_via_api(template: str, data: dict, filename: str, api_url: str) -> bytes:
    payload = {"template": template, "data": data, "filename": filename}
    response = requests.post(api_url, json=payload, timeout=60)
    if response.status_code != 200:
        raise RuntimeError(
            f"PDF API returned HTTP {response.status_code}: {response.text[:500]}"
        )
    ctype = response.headers.get("Content-Type", "")
    if "application/pdf" not in ctype:
        raise RuntimeError(f"PDF API returned unexpected content-type: {ctype}")
    return response.content


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert chat content to a real PDF")
    parser.add_argument("--title", required=True, help="PDF title / filename base")
    parser.add_argument("--template", default="aktien-bot", help="PDF template (default: aktien-bot)")
    parser.add_argument("--data-json", help="Structured payload: file path, or '-' for stdin")
    parser.add_argument("--content", help="Raw text content, or '-' for stdin")
    parser.add_argument("--chat-file", help="JSONL chat transcript")
    parser.add_argument("--output", help="Explicit output PDF path")
    parser.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR),
                        help=f"Output directory (default: {DEFAULT_OUTPUT_DIR})")
    parser.add_argument("--api-url", default=DEFAULT_API_URL, help="Overlay PDF API endpoint")
    args = parser.parse_args()

    try:
        data = build_payload(args)
    except Exception as e:  # noqa: BLE001
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)

    if args.output:
        output_path = Path(args.output)
    else:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        output_path = Path(args.output_dir) / f"{slugify(args.title)}-{stamp}.pdf"
    output_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"Generating PDF '{args.title}' via {args.api_url} ...", file=sys.stderr)
    try:
        pdf_bytes = generate_pdf_via_api(
            template=args.template,
            data=data,
            filename=output_path.name,
            api_url=args.api_url,
        )
    except Exception as e:  # noqa: BLE001
        print(f"PDF generation failed: {e}", file=sys.stderr)
        sys.exit(1)

    if not pdf_bytes.startswith(b"%PDF"):
        print("PDF generation failed: response was not a PDF", file=sys.stderr)
        sys.exit(1)

    output_path.write_bytes(pdf_bytes)
    print(f"✓ PDF saved ({len(pdf_bytes)} bytes): {output_path}", file=sys.stderr)
    print(str(output_path.resolve()))  # stdout = absolute path, for the agent to attach


if __name__ == "__main__":
    main()
