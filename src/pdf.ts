import { readFile, writeFile } from "node:fs/promises";
import { degrees, PDFDocument } from "pdf-lib";
import type { Page } from "./ocr.ts";

/**
 * Write the given pages to a new PDF. The original scans are copied untouched;
 * the recognised text is laid over them invisibly.
 */
export async function writePdf(source: PDFDocument, pages: Page[], path: string, title: string) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const copies = await doc.copyPages(source, pages.map((p) => p.number - 1));

  for (const [i, page] of pages.entries()) {
    const copy = doc.addPage(copies[i]);
    const rotation = (copy.getRotation().angle + page.rotation + 360) % 360;
    copy.setRotation(degrees(rotation));

    const [layer] = await doc.embedPdf(await readFile(page.textLayer));
    const { x, y, width, height } = copy.getMediaBox();
    const sideways = rotation === 90 || rotation === 270;
    // The text layer is upright, the page content is not: counter-rotate it.
    const origin = {
      0: { x, y },
      90: { x: x + width, y },
      180: { x: x + width, y: y + height },
      270: { x, y: y + height },
    }[rotation] ?? { x, y };
    copy.drawPage(layer!, {
      ...origin,
      width: sideways ? height : width,
      height: sideways ? width : height,
      rotate: degrees(rotation),
    });
  }
  await writeFile(path, await doc.save());
}
