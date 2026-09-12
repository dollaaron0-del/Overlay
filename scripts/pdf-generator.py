#!/usr/bin/env python3
"""
PDF Generator - turn structured data into a nicely formatted PDF.

Backwards compatible CLI:
    python3 pdf-generator.py --template <name> --data <json|path> --output <path>

Templates 'aktien-bot' and 'document' share one renderer. The text of `intro`,
each `sections[].content` and `features[]` is treated as lightweight Markdown:

    # / ## / ###        headings
    - or * or -         bullet list
    1. 2. 3.            numbered list
    > text             block quote
    ```                 fenced monospace block
    **bold**  *italic*  `code`   inline
    blank line          new paragraph
    single newline      hard line break

Everything renders through a full-Unicode font (DejaVu Sans), so umlauts and
typographic characters are always safe.
"""

import sys
import json
import argparse
import re
import html
from datetime import datetime

# Control chars that break reportlab / add nothing (keep \t \n).
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _clean(text):
    return _CTRL_RE.sub("", str(text))

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import cm
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, ListFlowable, ListItem,
    Preformatted, HRFlowable,
)
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

GREEN = colors.HexColor("#1c7550")
GREY = colors.HexColor("#4a4a4a")
CODE_BG = colors.HexColor("#f2f4f3")
RULE = colors.HexColor("#c9d8d2")

_LATO = "/usr/share/fonts/truetype/lato"
_DEJAVU = "/usr/share/fonts/truetype/dejavu"

# Font names resolved by _register_fonts().
_INLINE_MONO = "Courier"
_BASE_FONT = "Helvetica"

# Preferred text families, in order. Each: (family, regular, bold, italic, bolditalic)
_TEXT_FONT_SETS = [
    ("Doc", f"{_LATO}/Lato-Regular.ttf", f"{_LATO}/Lato-Bold.ttf",
     f"{_LATO}/Lato-Italic.ttf", f"{_LATO}/Lato-BoldItalic.ttf"),
    # DejaVu Sans ships only Regular + Bold here -> reuse them for italic slots
    ("Doc", f"{_DEJAVU}/DejaVuSans.ttf", f"{_DEJAVU}/DejaVuSans-Bold.ttf",
     f"{_DEJAVU}/DejaVuSans.ttf", f"{_DEJAVU}/DejaVuSans-Bold.ttf"),
]


def _register_fonts():
    """Register a Unicode-safe text family + mono. Fall back to base-14 fonts."""
    global _INLINE_MONO, _BASE_FONT

    for mono_name, mono_path in [("DocMono", f"{_DEJAVU}/DejaVuSansMono.ttf")]:
        try:
            pdfmetrics.registerFont(TTFont(mono_name, mono_path))
            _INLINE_MONO = mono_name
        except Exception:  # noqa: BLE001
            _INLINE_MONO = "Courier"

    for _fam, reg, bold, ital, bi in _TEXT_FONT_SETS:
        try:
            pdfmetrics.registerFont(TTFont("Doc", reg))
            pdfmetrics.registerFont(TTFont("Doc-Bold", bold))
            pdfmetrics.registerFont(TTFont("Doc-Italic", ital))
            pdfmetrics.registerFont(TTFont("Doc-BoldItalic", bi))
            pdfmetrics.registerFontFamily(
                "Doc", normal="Doc", bold="Doc-Bold",
                italic="Doc-Italic", boldItalic="Doc-BoldItalic",
            )
            _BASE_FONT = "Doc"
            mono = _INLINE_MONO if _INLINE_MONO != "Courier" else "Courier"
            return "Doc", "Doc-Bold", "Doc-Italic", mono
        except Exception as exc:  # noqa: BLE001
            print(f"warn: font set unavailable ({exc})", file=sys.stderr)
            continue

    print("warn: no TTF text font available; using Helvetica", file=sys.stderr)
    _BASE_FONT = "Helvetica"
    return "Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Courier"


def _build_styles():
    base, bold, italic, mono = _register_fonts()
    s = {}
    s["Title"] = ParagraphStyle(
        "DocTitle", fontName=bold, fontSize=22, leading=27,
        textColor=GREEN, alignment=TA_CENTER, spaceAfter=4,
    )
    s["Meta"] = ParagraphStyle(
        "DocMeta", fontName=base, fontSize=9, leading=12,
        textColor=GREY, alignment=TA_CENTER,
    )
    s["H1"] = ParagraphStyle(
        "DocH1", fontName=bold, fontSize=15, leading=19,
        textColor=GREEN, spaceBefore=16, spaceAfter=6, keepWithNext=True,
    )
    s["H2"] = ParagraphStyle(
        "DocH2", fontName=bold, fontSize=12.5, leading=16,
        textColor=GREEN, spaceBefore=11, spaceAfter=4, keepWithNext=True,
    )
    s["H3"] = ParagraphStyle(
        "DocH3", fontName=bold, fontSize=11, leading=14,
        textColor=GREY, spaceBefore=8, spaceAfter=3, keepWithNext=True,
    )
    s["Body"] = ParagraphStyle(
        "DocBody", fontName=base, fontSize=10.5, leading=15.5,
        textColor=colors.black, alignment=TA_LEFT, spaceAfter=7,
    )
    s["Bullet"] = ParagraphStyle(
        "DocBullet", parent=s["Body"], spaceAfter=3,
    )
    s["Quote"] = ParagraphStyle(
        "DocQuote", parent=s["Body"], fontName=italic, textColor=GREY,
        leftIndent=14, borderColor=GREEN, spaceBefore=2,
    )
    s["Code"] = ParagraphStyle(
        "DocCode", fontName=mono, fontSize=8.5, leading=11.5,
        backColor=CODE_BG, borderPadding=6, textColor=colors.black, spaceAfter=8,
    )
    s["_mono"] = mono
    return s


# --- inline markdown -------------------------------------------------------

def _inline(text):
    """One logical line of Markdown -> reportlab mini-HTML. Escapes literals."""
    text = _clean(text)
    holds = []

    def _hold(m):
        holds.append(m.group(1))
        return f"\x00{len(holds) - 1}\x00"

    # protect inline code spans from further substitution
    text = re.sub(r"`([^`]+)`", _hold, text)
    text = html.escape(text, quote=False)
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<i>\1</i>", text)
    text = re.sub(r"(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])", r"<i>\1</i>", text)

    def _restore(m):
        code = html.escape(holds[int(m.group(1))], quote=False)
        return f'<font face="{_INLINE_MONO}" size="9">{code}</font>'

    text = re.sub(r"\x00(\d+)\x00", _restore, text)
    return text


def _safe_para(markup, style, plain=None):
    """Paragraph that never raises.

    `markup` is already-processed reportlab mini-HTML. If reportlab rejects it,
    fall back to the escaped `plain` text (or a stripped version of the markup),
    so one malformed field can't abort the whole document.
    """
    try:
        return Paragraph(markup, style)
    except Exception:  # noqa: BLE001
        fallback = plain if plain is not None else re.sub(r"<[^>]+>", "", str(markup))
        try:
            return Paragraph(html.escape(_clean(fallback), quote=False), style)
        except Exception:  # noqa: BLE001
            return Spacer(1, 0)


def _md_flowables(raw, st):
    """Block-level Markdown -> list of flowables."""
    if raw is None:
        raw = ""
    raw = str(raw).replace("<br/>", "\n").replace("<br>", "\n").replace("\r\n", "\n")
    lines = raw.split("\n")
    out = []
    para = []

    def flush():
        if para:
            out.append(_safe_para(
                "<br/>".join(_inline(x) for x in para), st["Body"],
                plain=" ".join(para),
            ))
            para.clear()

    i = 0
    n = len(lines)
    while i < n:
        line = lines[i].strip()

        if not line:
            flush()
            i += 1
            continue

        if line.startswith("```"):
            flush()
            i += 1
            buf = []
            while i < n and not lines[i].strip().startswith("```"):
                buf.append(lines[i])
                i += 1
            i += 1  # closing fence
            out.append(Preformatted("\n".join(buf) if buf else " ", st["Code"]))
            continue

        m = re.match(r"(#{1,6})\s+(.*)", line)
        if m:
            flush()
            lvl = len(m.group(1))
            key = "H1" if lvl == 1 else ("H2" if lvl == 2 else "H3")
            out.append(_safe_para(_inline(m.group(2)), st[key], plain=m.group(2)))
            i += 1
            continue

        if re.match(r"[-*•]\s+", line):
            flush()
            items = []
            while i < n and re.match(r"\s*[-*•]\s+", lines[i]):
                items.append(re.sub(r"^\s*[-*•]\s+", "", lines[i].strip()))
                i += 1
            out.append(ListFlowable(
                [ListItem(_safe_para(_inline(t), st["Bullet"], plain=t)) for t in items],
                bulletType="bullet", start="•", bulletColor=GREEN,
                leftIndent=18, bulletFontSize=7, bulletOffsetY=-1,
            ))
            out.append(Spacer(1, 5))
            continue

        if re.match(r"\d+[.)]\s+", line):
            flush()
            items = []
            while i < n and re.match(r"\s*\d+[.)]\s+", lines[i]):
                items.append(re.sub(r"^\s*\d+[.)]\s+", "", lines[i].strip()))
                i += 1
            out.append(ListFlowable(
                [ListItem(_safe_para(_inline(t), st["Bullet"], plain=t)) for t in items],
                bulletType="1", bulletFormat="%s.", bulletColor=GREEN,
                leftIndent=20,
            ))
            out.append(Spacer(1, 5))
            continue

        if line.startswith(">"):
            flush()
            buf = []
            while i < n and lines[i].strip().startswith(">"):
                buf.append(re.sub(r"^\s*>\s?", "", lines[i].strip()))
                i += 1
            out.append(_safe_para(
                "<br/>".join(_inline(x) for x in buf), st["Quote"],
                plain=" ".join(buf),
            ))
            continue

        para.append(line)
        i += 1

    flush()
    return out


# --- document ------------------------------------------------------------

def _page_deco(canvas, doc):
    canvas.saveState()
    canvas.setFont(_BASE_FONT, 8)
    canvas.setFillColor(GREY)
    canvas.drawRightString(A4[0] - 2 * cm, 1.2 * cm, f"Seite {doc.page}")
    title = getattr(doc, "_doc_title", "")
    if title:
        canvas.drawString(2 * cm, 1.2 * cm, title)
    canvas.setStrokeColor(RULE)
    canvas.line(2 * cm, 1.5 * cm, A4[0] - 2 * cm, 1.5 * cm)
    canvas.restoreState()


def _coerce_sections(raw):
    """Accept a list of {title, content} dicts; tolerate junk gracefully."""
    if isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    out = []
    for item in raw:
        if isinstance(item, dict):
            out.append({
                "title": item.get("title") or item.get("heading") or "",
                "content": item.get("content", item.get("text", "")),
            })
        elif item is not None:
            out.append({"title": "", "content": str(item)})
    return out


def _coerce_features(raw):
    if isinstance(raw, str):
        return [raw] if raw.strip() else []
    if not isinstance(raw, (list, tuple)):
        return []
    return [str(f) for f in raw if f is not None and str(f).strip()]


def build_document(data, filepath):
    if not isinstance(data, dict):
        data = {}
    st = _build_styles()
    title = _clean(data.get("title") or "Dokument").strip() or "Dokument"
    doc = SimpleDocTemplate(
        filepath, pagesize=A4,
        topMargin=2 * cm, bottomMargin=2 * cm,
        leftMargin=2 * cm, rightMargin=2 * cm,
        title=title, author="Overlay",
    )
    doc._doc_title = title

    story = [_safe_para(html.escape(title, quote=False), st["Title"], plain=title)]
    meta = f"Erstellt: {datetime.now().strftime('%d.%m.%Y %H:%M')}"
    if data.get("version"):
        meta += f"  ·  Version {_clean(data['version'])}"
    story.append(Paragraph(html.escape(meta, quote=False), st["Meta"]))
    story.append(HRFlowable(width="100%", thickness=1, color=GREEN,
                            spaceBefore=8, spaceAfter=12))

    if data.get("intro"):
        story.append(Paragraph("Übersicht", st["H1"]))
        story.extend(_md_flowables(data["intro"], st))

    for sec in _coerce_sections(data.get("sections")):
        if sec["title"]:
            story.append(_safe_para(_inline(sec["title"]), st["H1"], plain=str(sec["title"])))
        story.extend(_md_flowables(sec["content"], st))

    feats = _coerce_features(data.get("features"))
    if feats:
        story.append(Paragraph("Kernpunkte", st["H1"]))
        story.append(ListFlowable(
            [ListItem(_safe_para(_inline(f), st["Bullet"], plain=f)) for f in feats],
            bulletType="bullet", start="•", bulletColor=GREEN,
            leftIndent=18, bulletFontSize=9, bulletOffsetY=1,
        ))

    doc.build(story, onFirstPage=_page_deco, onLaterPages=_page_deco)
    print(f"✓ PDF created: {filepath}")


TEMPLATES = {
    "aktien-bot": build_document,
    "document": build_document,
}


def main():
    parser = argparse.ArgumentParser(description="Generate PDF from structured data")
    parser.add_argument("--template", required=True, choices=TEMPLATES.keys())
    parser.add_argument("--data", required=True, help="JSON string or file path")
    parser.add_argument("--output", required=True, help="Output PDF path")
    args = parser.parse_args()

    try:
        if args.data.lstrip().startswith("{"):
            data = json.loads(args.data)
        else:
            with open(args.data, encoding="utf-8") as fh:
                data = json.load(fh)
    except (OSError, ValueError) as exc:
        print(f"error: cannot read --data ({exc})", file=sys.stderr)
        sys.exit(1)

    if not isinstance(data, dict):
        print("error: --data must be a JSON object", file=sys.stderr)
        sys.exit(1)

    try:
        TEMPLATES[args.template](data, args.output)
    except Exception as exc:  # noqa: BLE001
        print(f"error: PDF build failed ({exc})", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
