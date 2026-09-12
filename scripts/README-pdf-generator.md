# PDF Generator

Emmy's PDF creation tool. Converts structured data (JSON) → PDF documents using templates.

## Installation & Setup

Already done:
- ✓ venv at `/opt/overlay/venv-pdf`
- ✓ reportlab installed
- ✓ Script at `/opt/overlay/scripts/pdf-generator.py`

## Usage

### Basic
```bash
/opt/overlay/venv-pdf/bin/python3 /opt/overlay/scripts/pdf-generator.py \
  --template aktien-bot \
  --data data.json \
  --output output.pdf
```

### Data Input

**Inline JSON:**
```bash
/opt/overlay/venv-pdf/bin/python3 /opt/overlay/scripts/pdf-generator.py \
  --template aktien-bot \
  --data '{"title": "Title", "intro": "...", "sections": [...], "features": [...]}' \
  --output output.pdf
```

**From file:**
```bash
/opt/overlay/venv-pdf/bin/python3 /opt/overlay/scripts/pdf-generator.py \
  --template aktien-bot \
  --data /path/to/data.json \
  --output output.pdf
```

## Templates

### aktien-bot
Structure:
```json
{
  "title": "Document Title",
  "version": "1.0",           // optional
  "intro": "Introduction text",
  "sections": [
    {
      "title": "Section Name",
      "content": "Section content (HTML-safe)"
    }
  ],
  "features": ["Feature 1", "Feature 2", "..."]
}
```

Colors: Tannengrün (#1c7550) titles & headings

## Adding Templates

Edit `/opt/overlay/scripts/pdf-generator.py`:
1. Create new class inheriting from `PDFTemplate`
2. Implement `build()` method
3. Register in `TEMPLATES` dict
4. Use via `--template <name>`

## For Emmy / Automation

Create a wrapper alias or script if needed:

```bash
alias pdf-gen="/opt/overlay/venv-pdf/bin/python3 /opt/overlay/scripts/pdf-generator.py"
pdf-gen --template aktien-bot --data data.json --output out.pdf
```

## Test

Demo PDF created at: `/tmp/aktien-bot-demo.pdf` (2.6K, valid PDF 1.4)
