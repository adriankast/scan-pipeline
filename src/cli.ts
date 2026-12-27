#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { PDFDocument } from "pdf-lib";
import { findEmptyPages } from "./blank.ts";
import { contextFromFileName, nameDocument } from "./name.ts";
import { ocrFile } from "./ocr.ts";
import { Ollama } from "./ollama.ts";
import { writePdf } from "./pdf.ts";
import { isDuplex, splitPages } from "./split.ts";

const HELP = `Usage: scan-pipeline [options] [file.pdf | directory ...]

Makes scans searchable, removes empty pages, splits batches into single
documents and names them by content. The original scans are never changed.

Without arguments, processes every new PDF in ~/Documents/Scans.

  -o, --out <dir>      output directory (default: "processed" next to the scan)
  -m, --model <name>   Ollama model (default: $SCAN_MODEL or gemma3)
  -u, --url <url>      Ollama address (default: $SCAN_OLLAMA_URL or http://localhost:11434)
  -l, --lang <langs>   OCR languages (default: deu+eng)
  -f, --force          process again, replacing earlier results
  -h, --help           show this help`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", short: "o" },
    model: { type: "string", short: "m", default: process.env.SCAN_MODEL ?? "gemma3" },
    url: { type: "string", short: "u", default: process.env.SCAN_OLLAMA_URL ?? "http://localhost:11434" },
    lang: { type: "string", short: "l", default: "deu+eng" },
    force: { type: "boolean", short: "f", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

async function findScans(paths: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of paths.map((p) => resolve(p))) {
    if ((await stat(path)).isDirectory()) {
      const names = (await readdir(path)).filter((n) => /\.pdf$/i.test(n)).sort();
      files.push(...names.map((n) => join(path, n)));
    } else {
      files.push(path);
    }
  }
  return files;
}

function progress(label: string) {
  const started = Date.now();
  return (done: number, total: number) => {
    const seconds = Math.round((Date.now() - started) / 1000);
    if (process.stdout.isTTY) process.stdout.write(`\r\x1b[K  ${label} ${done}/${total} (${seconds}s)`);
    if (done === total) process.stdout.write(process.stdout.isTTY ? "\n" : `  ${label} ${total} (${seconds}s)\n`);
  };
}

async function processScan(file: string, outDir: string, llm: Ollama, lang: string) {
  const stem = basename(file).replace(/\.pdf$/i, "");
  const pages = await ocrFile(file, lang, progress("Reading pages"));

  const blank = await findEmptyPages(file, pages);
  const content = pages.filter((p) => !blank.includes(p));
  const duplex = isDuplex(pages.length, blank.map((p) => p.number));
  const docs = await splitPages(content, duplex, llm, progress("Splitting pages"));

  // Build everything aside first, so an interrupted run leaves no half result.
  const partial = `${outDir}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });

  const source = await PDFDocument.load(await readFile(file));
  const context = contextFromFileName(stem);
  const used = new Set<string>();
  const report = [`# ${basename(file)}`, "", `${pages.length} pages, ${blank.length} empty, ${docs.length} documents`, ""];
  const onNamed = progress("Naming documents");

  for (const [i, doc] of docs.entries()) {
    const numbers = doc.pages.map((p) => p.number).join(", ");
    const { name, unsure } = await nameDocument(llm, doc.pages, context, `${stem} page ${numbers}`);
    let unique = name;
    for (let n = 2; used.has(unique.toLowerCase()); n++) unique = `${name} (${n})`;
    used.add(unique.toLowerCase());

    await writePdf(source, doc.pages, join(partial, `${unique}.pdf`), unique);
    const check = [doc.start.unsure && "split", unsure && "name"].filter(Boolean).join(" and ");
    report.push(`- **${unique}**${check ? ` (please check the ${check})` : ""}`);
    report.push(`  - pages ${numbers}; starts here because: ${doc.start.reason}`);
    onNamed(i + 1, docs.length);
  }

  if (blank.length > 0) {
    // Kept for review: throwing away a page that wasn't empty can't be undone.
    await writePdf(source, blank, join(partial, "_empty pages.pdf"), "Empty pages");
    report.push("", `Empty pages: ${blank.map((p) => p.number).join(", ")}`);
  }
  await writeFile(join(partial, "_report.md"), `${report.join("\n")}\n`);
  await rm(outDir, { recursive: true, force: true });
  await rename(partial, outDir);
  console.log(`  ${docs.length} documents, ${blank.length} empty pages -> ${outDir}`);
}

async function main() {
  if (values.help) return console.log(HELP);

  const llm = new Ollama(values.url, values.model);
  await llm.check();

  const files = await findScans(positionals.length > 0 ? positionals : [join(homedir(), "Documents", "Scans")]);
  if (files.length === 0) return console.log("No PDF files found.");

  for (const file of files) {
    const root = values.out ? resolve(values.out) : join(dirname(file), "processed");
    const outDir = join(root, basename(file).replace(/\.pdf$/i, ""));
    if (existsSync(outDir) && !values.force) {
      console.log(`${basename(file)}: already processed, skipping (use --force to redo)`);
      continue;
    }
    console.log(basename(file));
    try {
      await processScan(file, outDir, llm, values.lang);
    } catch (error) {
      console.error(`  failed: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
