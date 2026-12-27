import type { Ollama, Schema } from "./ollama.ts";
import type { Page } from "./ocr.ts";

const MONTHS = [
  ["januar", "january", "jan"], ["februar", "february", "feb"], ["märz", "march", "mär", "mar"],
  ["april", "apr"], ["mai", "may"], ["juni", "june", "jun"], ["juli", "july", "jul"],
  ["august", "aug"], ["september", "sep", "sept"], ["oktober", "october", "okt", "oct"],
  ["november", "nov"], ["dezember", "december", "dez", "dec"],
];

/** Every full date in the text as YYYY-MM-DD, in order of appearance. */
export function findDates(text: string): string[] {
  const found: string[] = [];
  const add = (y: number, m: number, d: number) => {
    const date = new Date(Date.UTC(y, m - 1, d));
    if (y < 1950 || y > new Date().getFullYear() + 5) return;
    if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return;
    const iso = date.toISOString().slice(0, 10);
    if (!found.includes(iso)) found.push(iso);
  };
  // Birth dates and periods ("01.01.2022 bis 31.12.2022") are never the issue date.
  const date = String.raw`\d{1,2}\s?\.\s?\d{1,2}\s?\.\s?\d{2,4}`;
  text = text
    .replace(new RegExp(String.raw`(?:Geburts(?:datum|tag)|geb(?:oren|\.)?(?: am)?|born|date of birth)\W{0,5}${date}`, "gi"), " ")
    .replace(new RegExp(String.raw`${date}\s*(?:bis|-|–|to)(?: zum)?\s*${date}`, "gi"), " ");
  const pattern =
    /\b(\d{1,2})\s?\.\s?(\d{1,2})\s?\.\s?(\d{4}|\d{2})\b|\b(\d{4})-(\d{2})-(\d{2})\b|\b(\d{1,2})\.?\s+(\p{L}{3,9})\.?\s+(\d{4})\b/gu;
  for (const m of text.matchAll(pattern)) {
    if (m[1]) add(m[3]!.length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[2]), Number(m[1]));
    else if (m[4]) add(Number(m[4]), Number(m[5]), Number(m[6]));
    else {
      const month = MONTHS.findIndex((names) => names.includes(m[8]!.toLowerCase()));
      if (month >= 0) add(Number(m[9]), month + 1, Number(m[7]));
    }
  }
  return found;
}

/** What the user already said about the scan by naming it, if anything. */
export function contextFromFileName(stem: string): string | undefined {
  const words = stem
    .split(/[\s_\-.]+/)
    .filter((w) => w && !/^(scan(s|ned|ner)?|img|image|batch|doc(ument)?s?|dokumente?|file|datei|page|seite|\d+)\d*$/i.test(w));
  return words.length > 0 ? stem.replace(/[_-]+/g, " ") : undefined;
}

/** Make a string safe as a file name on Linux, Windows and OneDrive. */
export function safeName(name: string): string {
  return name
    .replace(/["*:<>?/\\|#%\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .slice(0, 120)
    .replace(/^[\s.~]+|[\s.]+$/g, "");
}

/** The start says what a document is, the end often holds the signature date. */
function excerpt(text: string): string {
  return text.length <= 1600 ? text : `${text.slice(0, 1300)}\n[...]\n${text.slice(-300)}`;
}

export interface Name {
  name: string;
  unsure?: boolean;
}

interface Answer {
  date: string;
  sender: string;
  title: string;
}

/** The model may only name a sender that is really on the page. */
export function appearsIn(sender: string, text: string): boolean {
  const normalise = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const words = normalise(sender).split(" ").filter((w) => w.length > 2);
  const haystack = normalise(text);
  return words.length > 0 && words.filter((w) => haystack.includes(w)).length / words.length >= 0.5;
}

export async function nameDocument(
  llm: Ollama,
  pages: Page[],
  context: string | undefined,
  fallback: string,
): Promise<Name> {
  const text = pages.map((p) => p.text).join("\n\n");
  if (text.length < 20) return { name: safeName(fallback), unsure: true };

  // Offering only dates that were read from the page rules out invented ones.
  const dates = findDates(text).slice(0, 12);
  const schema: Schema = {
    type: "object",
    properties: {
      sender: { type: "string", maxLength: 50 },
      title: { type: "string", maxLength: 80 },
      date: { type: "string", enum: [...dates, "none"] },
    },
    required: ["sender", "title", "date"],
  };
  const prompt = `Benenne dieses gescannte Dokument so, dass der Besitzer es im Archiv wiederfindet. Der Text stammt aus einer OCR und kann Fehler enthalten.
${context ? `\nDer Besitzer hat den Scan "${context}" genannt. Nutze das als Hinweis.\n` : ""}
- sender: Firma, Behörde oder Person, die das Dokument ausgestellt hat, als kurzer Name ohne Adresse. Niemals der Empfänger. Leer, wenn unklar.
- title: Art des Dokuments und was es von ähnlichen unterscheidet (Jahr oder Zeitraum, Thema, Rechnungsnummer), 2 bis 7 Wörter, in der Sprache des Dokuments, ohne Absender. Beispiele: "Gehaltsabrechnung März 2020", "Rechnung 4711 Waschmaschine", "Kündigung Handyvertrag".
- date: Datum, an dem das Dokument ausgestellt oder unterschrieben wurde. "none", wenn unklar.

=== DOKUMENT ===
${excerpt(text)}`;

  try {
    const answer = await llm.ask<Answer>(prompt, schema);
    const title = safeName(answer.title);
    if (!title) return { name: safeName(fallback), unsure: true };
    const sender = appearsIn(answer.sender, text) ? safeName(answer.sender) : "";
    const date = answer.date === "none" ? "" : answer.date;
    const subject = sender && !title.toLowerCase().includes(sender.toLowerCase()) ? `${sender} - ${title}` : title;
    return { name: safeName([date, subject].filter(Boolean).join(" ")), unsure: !date };
  } catch {
    return { name: safeName(fallback), unsure: true };
  }
}
