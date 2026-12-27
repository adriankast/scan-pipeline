import type { Ollama, Schema } from "./ollama.ts";
import type { Page } from "./ocr.ts";

export interface Decision {
  same: boolean;
  reason: string;
  /** True when the decision is a guess that deserves a look. */
  unsure?: boolean;
}

export interface Doc {
  pages: Page[];
  /** Why this document starts where it does. */
  start: Decision;
}

export interface PageNumber {
  n: number;
  total?: number;
}

/** Find a printed page number such as "Seite 2 von 3", "Page 2/3" or "- 2 -". */
export function findPageNumber(text: string): PageNumber | undefined {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const edges = lines.length > 16 ? [...lines.slice(0, 8), ...lines.slice(-8)] : lines;

  for (const line of edges) {
    const m = /\b(?:Seite|Page|Blatt)\s*:?\s*(\d{1,3})\s*(?:von|of|aus|\/)\s*(\d{1,3})\b/i.exec(line);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= Number(m[2])) {
      return { n: Number(m[1]), total: Number(m[2]) };
    }
  }
  for (const line of edges) {
    const m = /^(?:.*\s)?(?:Seite|Page)\s*:?\s*(\d{1,3})$/i.exec(line) ?? /^[-–—]\s*(\d{1,3})\s*[-–—]$/.exec(line);
    if (m && Number(m[1]) >= 1) return { n: Number(m[1]) };
  }
  return undefined;
}

/**
 * When both sides of every sheet were scanned, blank pages are back sides, so
 * they sit on even positions.
 */
export function isDuplex(pageCount: number, blankNumbers: number[]): boolean {
  if (pageCount % 2 !== 0 || blankNumbers.length === 0) return false;
  return blankNumbers.filter((n) => n % 2 === 0).length / blankNumbers.length >= 0.8;
}

const SALUTATION = /^\s*(Sehr geehrte|Guten Tag|Liebe[r]? |Hallo |Dear )/im;

/** Numbers of section headings; OCR often reads "§" as 8, 5, S or $. */
function sections(text: string): number[] {
  return [...text.matchAll(/^\s*(?:§|[85S$]\s)\s*(\d{1,2})\b/gm)].map((m) => Number(m[1]));
}

/** Overlap of the words on two pages, from 0 to 1, ignoring numbers and dates. */
export function similarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().match(/\p{L}{4,}/gu) ?? []);
  const [x, y] = [words(a), words(b)];
  if (Math.min(x.size, y.size) < 12) return 0;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared);
}

/** Decide from hard evidence only; undefined means it takes reading the pages. */
export function decideByRules(current: Page[], next: Page, duplex: boolean): Decision | undefined {
  const prev = current.at(-1)!;
  const a = findPageNumber(prev.text);
  const b = findPageNumber(next.text);

  if (b?.n === 1) return { same: false, reason: "page number restarts at 1" };
  if (a && b) {
    if (a.total !== undefined && b.total !== undefined && a.total !== b.total) {
      return { same: false, reason: `page count changes from ${a.total} to ${b.total}` };
    }
    return b.n > a.n
      ? { same: true, reason: `page ${b.n} follows page ${a.n}` }
      : { same: false, reason: `page number goes from ${a.n} to ${b.n}` };
  }
  if (a?.total !== undefined && a.n === a.total) {
    return { same: false, reason: `previous page was the last of ${a.total}` };
  }
  if (b && b.n === current.length + 1) {
    return { same: true, reason: `numbered as page ${b.n}` };
  }
  if (SALUTATION.test(next.text)) return { same: false, reason: "starts with a salutation" };
  if (similarity(current[0]!.text, next.text) >= 0.7) {
    return { same: false, reason: "same form as the previous document, filled in again" };
  }
  const section = sections(prev.text).at(-1);
  if (section !== undefined && sections(next.text)[0] === section + 1) {
    return { same: true, reason: `section ${section + 1} follows section ${section}` };
  }
  if (duplex && next.number % 2 === 0 && prev.number === next.number - 1) {
    return { same: true, reason: "back side of the same sheet" };
  }
  return undefined;
}

const schema: Schema = {
  type: "object",
  properties: {
    same_document: { type: "boolean" },
  },
  required: ["same_document"],
};

async function decideByReading(llm: Ollama, current: Page[], next: Page): Promise<Decision> {
  const first = current[0]!;
  const prev = current.at(-1)!;
  const prompt = `A stack of paper documents (letters, invoices, contracts, certificates, mostly German) was scanned in one go. Decide whether the NEXT PAGE continues the CURRENT DOCUMENT or starts a new one. The text comes from OCR and may contain errors.

A page starts a new document if it has its own letterhead, title, recipient address, date or salutation. The same form issued again for another period, date or person is also a new document, even if it looks identical.
A page continues the document if it picks up an unfinished sentence, table or numbered section, or is an attachment without its own letterhead.

=== CURRENT DOCUMENT, beginning ===
${first.text.slice(0, 600)}

=== CURRENT DOCUMENT, end of its last page ===
${prev.text.slice(-350)}

=== NEXT PAGE, beginning ===
${next.text.slice(0, 700)}`;
  try {
    const answer = await llm.ask<{ same_document: boolean }>(prompt, schema);
    return { same: answer.same_document, reason: "judged by the model" };
  } catch (error) {
    return { same: false, reason: `model failed: ${(error as Error).message}`, unsure: true };
  }
}

/** Group non-blank pages into documents. */
export async function splitPages(
  pages: Page[],
  duplex: boolean,
  llm: Ollama,
  onProgress: (done: number, total: number) => void,
): Promise<Doc[]> {
  const docs: Doc[] = [];
  for (const [i, page] of pages.entries()) {
    const current = docs.at(-1);
    if (!current) {
      docs.push({ pages: [page], start: { same: false, reason: "first page of the scan" } });
    } else {
      const decision =
        decideByRules(current.pages, page, duplex) ??
        (page.words < 5 || current.pages.at(-1)!.words < 5
          ? { same: false, reason: "too little text to tell", unsure: true }
          : await decideByReading(llm, current.pages, page));
      if (decision.same) current.pages.push(page);
      else docs.push({ pages: [page], start: decision });
    }
    onProgress(i + 1, pages.length);
  }
  return docs;
}
