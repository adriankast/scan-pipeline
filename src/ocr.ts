import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism, homedir } from "node:os";
import { join } from "node:path";
import { degrees, PDFDocument } from "pdf-lib";
import { inkRatio } from "./blank.ts";
import { mapLimit, run } from "./run.ts";

export interface Page {
  /** 1-based page number in the scanned file. */
  number: number;
  text: string;
  /** Number of words recognised with reasonable confidence. */
  words: number;
  ink: number;
  /** Clockwise rotation needed to show the page upright. */
  rotation: number;
  /** PDF containing only the invisible, selectable text of this page. */
  textLayer: string;
}

const CACHE_VERSION = 2;
const cacheRoot = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "scan-pipeline");

export async function ocrFile(
  file: string,
  lang: string,
  onProgress: (done: number, total: number) => void,
): Promise<Page[]> {
  const bytes = await readFile(file);
  const key = createHash("sha256").update(`${CACHE_VERSION}:${lang}:`).update(bytes).digest("hex");
  const dir = join(cacheRoot, key.slice(0, 24));
  // The cache holds document text, so only the owner may read it.
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const source = await PDFDocument.load(bytes);
  const numbers = Array.from({ length: source.getPageCount() }, (_, i) => i + 1);
  let done = 0;
  return mapLimit(numbers, availableParallelism(), async (number) => {
    const page = await ocrPage(file, source, number, lang, dir);
    onProgress(++done, numbers.length);
    return page;
  });
}

async function ocrPage(
  file: string,
  source: PDFDocument,
  number: number,
  lang: string,
  dir: string,
): Promise<Page> {
  const cached = join(dir, `${number}.json`);
  try {
    return JSON.parse(await readFile(cached, "utf8")) as Page;
  } catch {
    // Not processed yet.
  }

  const base = join(dir, String(number));
  const image = await render(file, number, `${base}-0`);
  const ink = inkRatio(
    await run("pdftoppm", ["-r", "75", "-gray", "-f", `${number}`, "-l", `${number}`, file]),
  );

  let rotation = 0;
  let best = await recognise(image, `${base}-0`, lang);
  const { rotate: suggested, confidence } = await detectRotation(image);
  if (suggested !== 0) {
    // Orientation detection is unreliable on sparse pages, so check that the
    // rotated page is easier to read. Tesseract also reads some sideways text
    // as it is, so with a confident detection "equally readable" is enough.
    const rotatedPdf = `${base}-rotated.pdf`;
    await writeRotated(source, number, suggested, rotatedPdf);
    const rotatedImage = await render(rotatedPdf, 1, `${base}-${suggested}`);
    const rotated = await recognise(rotatedImage, `${base}-${suggested}`, lang);
    if (rotated.words > best.words || (confidence >= 5 && rotated.words >= best.words * 0.9)) {
      best = rotated;
      rotation = suggested;
    }
    await rm(rotatedPdf);
    await rm(rotatedImage);
  }
  await rm(image);

  const page: Page = { number, ink, rotation, ...best };
  await writeFile(`${cached}.tmp`, JSON.stringify(page));
  await rename(`${cached}.tmp`, cached);
  return page;
}

async function render(pdf: string, number: number, base: string): Promise<string> {
  await run("pdftoppm", [
    "-r", "300", "-gray", "-png", "-singlefile",
    "-f", `${number}`, "-l", `${number}`, pdf, base,
  ]);
  return `${base}.png`;
}

async function recognise(image: string, base: string, lang: string) {
  await run("tesseract", [
    image, base, "-l", lang, "--dpi", "300", "-c", "textonly_pdf=1", "pdf", "txt", "tsv",
  ]);
  const text = (await readFile(`${base}.txt`, "utf8")).replaceAll("\f", "").trim();
  const words = countWords(await readFile(`${base}.tsv`, "utf8"));
  await rm(`${base}.txt`);
  await rm(`${base}.tsv`);
  return { text, words, textLayer: `${base}.pdf` };
}

export function countWords(tsv: string): number {
  return tsv.split("\n").filter((line) => {
    const columns = line.split("\t");
    return Number(columns[10]) >= 60 && /[\p{L}\p{N}]{2,}/u.test(columns[11] ?? "");
  }).length;
}

async function detectRotation(image: string): Promise<{ rotate: number; confidence: number }> {
  try {
    const osd = (await run("tesseract", [image, "-", "--psm", "0", "--dpi", "300"])).toString();
    return {
      rotate: Number(/^Rotate: (\d+)/m.exec(osd)?.[1] ?? 0),
      confidence: Number(/^Orientation confidence: ([\d.]+)/m.exec(osd)?.[1] ?? 0),
    };
  } catch {
    return { rotate: 0, confidence: 0 }; // Too little text on the page to tell.
  }
}

async function writeRotated(source: PDFDocument, number: number, rotation: number, path: string) {
  const doc = await PDFDocument.create();
  const [page] = await doc.copyPages(source, [number - 1]);
  page!.setRotation(degrees((page!.getRotation().angle + rotation) % 360));
  doc.addPage(page);
  await writeFile(path, await doc.save());
}
