import express, { Request, Response } from "express";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs";
import { v4 as uuidv4 } from "uuid";

const execFileAsync = promisify(execFile);

export const pdfRouter = express.Router();

const VENV_PYTHON = "/opt/overlay/venv-pdf/bin/python3";
const PDF_GENERATOR_SCRIPT = "/opt/overlay/scripts/pdf-generator.py";
const TEMP_DIR = "/tmp";
const GENERATE_TIMEOUT_MS = 30_000;

// Whitelisted template names. The Python generator maps both to one renderer.
const TEMPLATES: Record<string, string> = {
  "aktien-bot": "Strukturierte Dokumentation mit Titel, Übersicht, Abschnitten und Kernpunkten",
  document: "Generisches Dokument (Markdown in intro / sections[].content / features[])",
};

/** Make a user-supplied filename safe for a Content-Disposition header. */
function safeFilename(name: unknown): string {
  const base = typeof name === "string" && name.trim() ? name : `document-${Date.now()}.pdf`;
  const cleaned = path
    .basename(base)
    .replace(/[^\w.\- ]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 120);
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

/**
 * POST /api/pdf/generate
 * Body: { template: "aktien-bot" | "document", data: {...}, filename?: string }
 * Response: application/pdf
 */
pdfRouter.post("/generate", async (req: Request, res: Response) => {
  const { template, data, filename } = req.body ?? {};

  if (typeof template !== "string" || !(template in TEMPLATES)) {
    res.status(400).json({
      error: `Unknown template. Allowed: ${Object.keys(TEMPLATES).join(", ")}`,
    });
    return;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    res.status(400).json({ error: "`data` must be a JSON object" });
    return;
  }

  const tmpPath = path.join(TEMP_DIR, `pdf-${uuidv4()}.pdf`);
  const dataFile = path.join(TEMP_DIR, `data-${uuidv4()}.json`);
  const outputFilename = safeFilename(filename);

  const cleanup = () => {
    for (const f of [tmpPath, dataFile]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  };

  try {
    fs.writeFileSync(dataFile, JSON.stringify(data));

    // execFile: no shell, arguments passed as an array -> no command injection.
    await execFileAsync(
      VENV_PYTHON,
      [PDF_GENERATOR_SCRIPT, "--template", template, "--data", dataFile, "--output", tmpPath],
      { timeout: GENERATE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    );

    if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size === 0) {
      cleanup();
      res.status(500).json({ error: "PDF generation produced no output" });
      return;
    }

    const pdfBuffer = fs.readFileSync(tmpPath);
    if (!pdfBuffer.subarray(0, 5).toString("latin1").startsWith("%PDF-")) {
      cleanup();
      res.status(500).json({ error: "Generator did not return a PDF" });
      return;
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${outputFilename}"`);
    res.setHeader("Content-Length", pdfBuffer.length);
    res.send(pdfBuffer);
    cleanup();
  } catch (error) {
    cleanup();
    const errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[PDF] Generation failed:", errorMsg);
    res.status(500).json({ error: `PDF generation failed: ${errorMsg}` });
  }
});

/**
 * GET /api/pdf/templates
 */
pdfRouter.get("/templates", (_req: Request, res: Response) => {
  res.json({
    templates: Object.keys(TEMPLATES),
    descriptions: TEMPLATES,
  });
});
