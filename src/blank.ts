import type { Page } from "./ocr.ts";
import { mapLimit, run } from "./run.ts";

/**
 * Share of clearly dark pixels in a binary PGM (P5) image. Margins are ignored
 * because scanners leave shadows there, and the threshold is relative to the
 * paper colour so that print showing through from the other side doesn't count.
 */
export function inkRatio(pgm: Buffer): number {
  const header = /^P5\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(pgm.subarray(0, 64).toString("latin1"));
  if (!header) throw new Error("Not a binary PGM image");
  const width = Number(header[1]);
  const height = Number(header[2]);
  const pixels = pgm.subarray(header[0].length);
  const mx = Math.round(width * 0.05);
  const my = Math.round(height * 0.05);

  const histogram = new Uint32Array(256);
  let total = 0;
  for (let y = my; y < height - my; y++) {
    for (let x = mx; x < width - mx; x++) {
      const value = pixels[y * width + x]!;
      histogram[value]!++;
      total++;
    }
  }

  let paper = 0;
  for (let seen = 0; paper < 255; paper++) {
    seen += histogram[paper]!;
    if (seen >= total / 2) break;
  }

  let dark = 0;
  for (let v = 0; v < paper - 60; v++) dark += histogram[v]!;
  return dark / total;
}

/**
 * Deliberately conservative: a page with little text but visible ink (a
 * signature, a stamp, a photo) is kept.
 */
export function isBlank(page: Pick<Page, "ink" | "words">): boolean {
  return page.words <= 3 && page.ink < 0.0005;
}

/** Mean brightness difference per pixel (0-255) between two small images. */
export function difference(a: Buffer, b: Buffer): number {
  if (a.length !== b.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

/**
 * All pages without content. Besides blank ones these are back sides with a
 * printed pattern, as on payslip mailers: no readable text, and the same
 * picture on at least three pages. A single photo or drawing is kept.
 */
export async function findEmptyPages(file: string, pages: Page[]): Promise<Page[]> {
  const textless = pages.filter((p) => !isBlank(p) && p.words <= 8);
  const thumbnails = await mapLimit(textless, 4, (p) =>
    run("pdftoppm", ["-scale-to", "40", "-gray", "-f", `${p.number}`, "-l", `${p.number}`, file]),
  );
  const patterned = textless.filter(
    (_, i) => thumbnails.filter((t) => difference(t, thumbnails[i]!) < 12).length >= 3,
  );
  return pages.filter((p) => isBlank(p) || patterned.includes(p));
}
