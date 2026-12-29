# scan-pipeline

Turns raw batch scans into searchable, separated and sensibly named PDFs. Everything runs on this laptop or on your local network.

![Four separated documents with their new file names, and the empty pages set aside for review](docs/pipeline.png)

```
~/Documents/Scans/scan-batch.pdf
  -> ~/Documents/Scans/processed/scan-batch/
       2022-05-04 Finanzamt Hamburg - Einkommensteuerbescheid 2021.pdf
       2023-03-12 Stadtwerke Musterstadt - Stromabrechnung 2022.pdf
       _empty pages.pdf     removed pages, to check nothing was lost
       _report.md           which pages went where and why, and what to double-check
```

## Setup

Needs Node 24+, Poppler, Tesseract with the languages you scan, and [Ollama](https://ollama.com) with a model.

```bash
sudo apt install poppler-utils tesseract-ocr tesseract-ocr-deu
```

```bash
npm install && npm link
```

## Usage

```bash
scan-pipeline
```

This processes every new PDF in `~/Documents/Scans`. Scans that already have a result are skipped; `--force` redoes them and **replaces** the earlier result folder. You can also pass files or directories. See `scan-pipeline --help` for all options.

If you already know what a scan contains, say so in its file name (`acme-gehaltsabrechnungen.pdf`): it is passed to the model as a hint. Generic names such as `scan-batch.pdf` are ignored.

## Using a model on another computer

Reading pages is fast enough on a laptop, but the language model is slow without a GPU. To use a MacBook on the same network, make Ollama there listen on the network:

```bash
OLLAMA_HOST=0.0.0.0 ollama serve
```

Then point the pipeline to it, with a model installed there:

```bash
scan-pipeline --url http://macbook.local:11434 --model gemma4:26b-a4b-it-qat
```

Set `SCAN_OLLAMA_URL` and `SCAN_MODEL` to make this permanent. The connection is unencrypted and Ollama has no login, so only do this on a network you trust.

## How it works

1. **Read** (`src/ocr.ts`): Tesseract reads each page. Upside-down and sideways pages are turned upright. The original scan image is kept as it is, with an invisible text layer on top.
2. **Remove empty pages** (`src/blank.ts`): a page is empty if it has almost no words and almost no ink. Back sides that repeat the same textless print, as on payslip mailers, count as empty too. Pages with only a signature or stamp stay.
3. **Split** (`src/split.ts`): clear evidence decides first: page numbers, salutations, repeated forms, section numbers, two sides of one sheet. The model is asked only about the rest.
4. **Name** (`src/name.ts`): the model picks sender, title and date. It can only choose dates found on the page, and a sender that isn't on the page is dropped.

The original scans are never changed.

## Privacy

The pipeline refuses Ollama addresses outside the local network, and Ollama's `-cloud` models. Recognised text is cached in `~/.cache/scan-pipeline`, readable only by you, so that a repeated run doesn't need to read the pages again. Delete it at any time with `npm run clean`.

## Development

```bash
npm test
```

```bash
npm run typecheck
```

The picture above is a frame of `docs/pipeline.html`, a small three.js animation with invented documents. `docs/pipeline.webp` is the same animation as an image.

## License

[MIT](LICENSE)
