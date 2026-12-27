import assert from "node:assert/strict";
import { test } from "node:test";
import { difference, inkRatio, isBlank } from "../src/blank.ts";
import { appearsIn, contextFromFileName, findDates, safeName } from "../src/name.ts";
import type { Page } from "../src/ocr.ts";
import { assertPrivate, parseAnswer } from "../src/ollama.ts";
import { decideByRules, findPageNumber, isDuplex, similarity } from "../src/split.ts";

const page = (number: number, text: string): Page => ({
  number, text, words: 50, ink: 0.05, rotation: 0, textLayer: "",
});

test("finds printed page numbers", () => {
  assert.deepEqual(findPageNumber("Rechnung\nSeite 2 von 3"), { n: 2, total: 3 });
  assert.deepEqual(findPageNumber("Page 1/4\nHello"), { n: 1, total: 4 });
  assert.deepEqual(findPageNumber("text\n- 5 -"), { n: 5 });
  assert.equal(findPageNumber("siehe Seite 4 im Anhang"), undefined);
  assert.equal(findPageNumber("Seite 5 von 3"), undefined);
});

test("splits on page numbering", () => {
  const same = (a: string, b: string) => decideByRules([page(1, a)], page(3, b), false)?.same;
  assert.equal(same("Seite 1 von 2", "Seite 2 von 2"), true);
  assert.equal(same("Seite 2 von 2", "Seite 1 von 2"), false);
  assert.equal(same("Seite 1 von 2", "Seite 2 von 5"), false);
  assert.equal(same("Seite 2 von 2", "Hallo"), false);
  assert.equal(same("Deckblatt", "Seite 2"), true);
  assert.equal(same("Hallo", "Welt"), undefined);
});

test("keeps both sides of a sheet together only for duplex scans", () => {
  assert.equal(decideByRules([page(1, "a")], page(2, "b"), true)?.same, true);
  assert.equal(decideByRules([page(2, "a")], page(3, "b"), true), undefined);
  assert.equal(decideByRules([page(1, "a")], page(2, "b"), false), undefined);
  assert.equal(isDuplex(6, [2, 6]), true);
  assert.equal(isDuplex(6, []), false);
  assert.equal(isDuplex(6, [1, 2]), false);
});

test("extracts valid dates", () => {
  assert.deepEqual(
    findDates("München, 03.02.2021, 31.02.2020, 5. März 2019, 2020-01-02, 1.1.22"),
    ["2021-02-03", "2019-03-05", "2020-01-02", "2022-01-01"],
  );
});

test("uses file names as context unless they are generic", () => {
  assert.equal(contextFromFileName("scan-batch"), undefined);
  assert.equal(contextFromFileName("Scan_20240101"), undefined);
  assert.equal(contextFromFileName("IMG001"), undefined);
  assert.equal(contextFromFileName("acme-arbeitsvertrag"), "acme arbeitsvertrag");
});

test("produces file names OneDrive accepts", () => {
  assert.equal(safeName(' A/B: "Test" 50%? . '), "A B Test 50");
});

test("rejects senders that are not on the page", () => {
  assert.equal(appearsIn("Muster GmbH", "MUSTER GmbH\nStraße 1"), true);
  assert.equal(appearsIn("Deutsche Bank", "Muster GmbH"), false);
});

test("only talks to the local network", () => {
  for (const url of ["http://localhost:11434", "http://192.168.1.5:11434", "http://macbook.local:11434"]) {
    assert.doesNotThrow(() => assertPrivate(url, "gemma3"));
  }
  assert.throws(() => assertPrivate("https://ollama.com", "gemma3"));
  assert.throws(() => assertPrivate("http://8.8.8.8", "gemma3"));
  assert.throws(() => assertPrivate("http://localhost:11434", "gpt-oss:120b-cloud"));
});

test("ignores faint show-through and margins when measuring ink", () => {
  const image = (value: (x: number, y: number) => number) =>
    Buffer.concat([
      Buffer.from("P5\n100 100\n255\n"),
      Buffer.from(Array.from({ length: 10_000 }, (_, i) => value(i % 100, Math.floor(i / 100)))),
    ]);
  assert.equal(inkRatio(image((x) => (x < 3 ? 0 : x % 2 ? 240 : 215))), 0);
  assert.ok(inkRatio(image((_, y) => (y % 10 === 0 ? 20 : 240))) > 0.05);
  assert.equal(isBlank({ ink: 0.01, words: 0 }), false);
  assert.equal(isBlank({ ink: 0, words: 0 }), true);
});

test("does not offer birth dates or periods as document dates", () => {
  assert.deepEqual(
    findDates("Geburtsdatum: 01.01.1990\nvom 01.01.2020 bis 31.12.2020\nErstellt am: 15.01.2021"),
    ["2021-01-15"],
  );
});

test("splits repeated forms and letters, joins numbered sections", () => {
  const form = (year: number) =>
    `Muster Software Hamburg Meldebescheinigung Sozialversicherung Versicherungsnummer Geburtsdatum Jahresmeldung Beschäftigungszeit Bruttoarbeitsentgelt Krankenkasse Techniker Hinweise ${year}`;
  assert.ok(similarity(form(2020), form(2021)) > 0.9);
  assert.equal(decideByRules([page(1, form(2020))], page(3, form(2021)), false)?.same, false);
  assert.equal(decideByRules([page(1, "Vertrag")], page(3, "Sehr geehrter Herr X"), false)?.same, false);
  assert.equal(decideByRules([page(1, "§ 3 Miete\n8 4 Kaution")], page(3, "fällig.\n8 5 Reparaturen"), false)?.same, true);
});

test("compares page thumbnails", () => {
  assert.equal(difference(Buffer.from([10, 20]), Buffer.from([20, 20])), 5);
  assert.equal(difference(Buffer.from([1]), Buffer.from([1, 2])), 255);
});

test("reads wrapped JSON answers and rejects invalid ones", () => {
  const schema = {
    type: "object" as const,
    properties: { date: { type: "string" as const, enum: ["2021-01-15", "none"] } },
    required: ["date"],
  };
  assert.deepEqual(parseAnswer('```json\n{"date": "none"}\n```', schema), { date: "none" });
  assert.throws(() => parseAnswer('{"date": "1999-01-01"}', schema));
  assert.throws(() => parseAnswer("{}", schema));
  assert.throws(() => parseAnswer("", schema));
});
