/** Cross-library breakdown: pure-TS prototype vs pdfium, mupdf, and pdf-lib on identical tasks.
 *
 * Fairness notes, because these engines are not interchangeable:
 *  - Every column does the same *task*, not the same internal work. Where an engine cannot do a
 *    task at all the cell reads `n/a` rather than being silently skipped.
 *  - pdf-lib and mupdf re-serialise the whole document on save; the prototype appends. That is a
 *    real difference in what the API can express, not a measurement artefact, so output size is
 *    reported alongside time.
 *  - pdf-lib cannot decrypt, so encrypted fixtures are excluded from its columns.
 *  - pdfium has no public authoring API for widgets, which is why canopy uses mupdf to write at
 *    all (canopy-ts/src/fill/synthesize.ts:6). Its write cells are `n/a` for that reason.
 *  - Timings are medians and exclude process startup; cold start is measured separately by
 *    bench/cold/run.sh, which spawns a real process per engine.
 */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { PDFDocument as PdfLibDoc } from "pdf-lib";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { widgets } from "../src/form/acroform.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { Form } from "../src/form/form.ts";
import { ROOT } from "../test/corpus.ts";

const FIXTURES = [
  ["f1040.pdf", `${ROOT}/data/gold/native/irs/f1040.pdf`],
  ["f990.pdf (1075 fields)", `${ROOT}/data/gold/native/irs/f990.pdf`],
  ["cms1500_cigna.pdf", `${ROOT}/data/gold/corporate/cms1500_cigna.pdf`],
  ["i-765.pdf (encrypted)", `${ROOT}/data/gold/native/uscis/i-765.pdf`],
] as const;

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** pdf-lib narrates every malformed object it meets straight to the console, which on an encrypted
 * file is thousands of lines. Silence it around its own calls only. */
async function quiet<T>(fn: () => Promise<T> | T): Promise<T> {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
    console.error = error;
  }
}

async function time(n: number, fn: () => unknown): Promise<number> {
  try {
    for (let i = 0; i < 2; i++) await fn();
  } catch {
    return NaN;
  }
  const ts: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    try {
      await fn();
    } catch {
      return NaN;
    }
    ts.push(performance.now() - a);
  }
  return med(ts);
}

const cell = (v: number): string =>
  Number.isNaN(v) ? "     n/a" : `${v.toFixed(2).padStart(7)}ms`;

interface Task {
  name: string;
  proto: number;
  pdfium: number;
  mupdf: number;
  pdflib: number;
  note?: string;
}

for (const [label, path] of FIXTURES) {
  const bytes = new Uint8Array(readFileSync(path));
  const encrypted = PdfDocument.open(bytes).encrypted;
  console.log(
    `\n${label}   ${(bytes.length / 1024).toFixed(0)} KB${encrypted ? "  [encrypted]" : ""}`,
  );
  console.log(
    `  ${"task".padEnd(30)} ${"proto".padStart(9)} ${"pdfium".padStart(9)} ${"mupdf".padStart(9)} ${"pdf-lib".padStart(9)}   note`,
  );

  const tasks: Task[] = [];

  // ---- A. open + read every field's name and type ------------------------------------------
  tasks.push({
    name: "open + read all fields",
    proto: await time(8, () => {
      const d = PdfDocument.open(bytes);
      for (let p = 0; p < d.pageCount; p++) widgets(d, p);
    }),
    pdfium: await time(8, async () => {
      const d = await RawDoc.open(bytes);
      for (let p = 0; p < d.nPages; p++) d.page(p).widgets();
      d.destroy();
    }),
    mupdf: await time(8, () => {
      const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
        typeof mupdf.PDFDocument
      >;
      for (let p = 0; p < d.countPages(); p++)
        d.loadPage(p)
          .getWidgets()
          .map((w) => w.getName());
      d.destroy();
    }),
    pdflib: encrypted
      ? NaN
      : await time(5, async () =>
          quiet(async () => {
            const d = await PdfLibDoc.load(bytes, { updateMetadata: false });
            d.getForm()
              .getFields()
              .map((f) => f.getName());
          }),
        ),
    note: "mupdf/pdf-lib names only; pdf-lib cannot decrypt",
  });

  // ---- B. fill 20 text fields and save ------------------------------------------------------
  const protoNames = (() => {
    const f = Form.open(bytes);
    return f
      .fieldNames()
      .filter((n) => f.kindOf(n) === "text")
      .slice(0, 20);
  })();
  const values: Record<string, string> = {};
  protoNames.forEach((n, i) => {
    values[n] = `V${i}`;
  });

  let sizeProto = 0,
    sizeMupdf = 0,
    sizePdflib = 0;
  tasks.push({
    name: `fill ${protoNames.length} fields + save`,
    proto: await time(8, () => {
      const f = Form.open(bytes);
      for (const n of protoNames)
        f.set(n, values[n]!, { truncate: true, force: true, allowRestricted: true });
      sizeProto = f.save().bytes.length;
    }),
    pdfium: NaN, // no public widget-authoring/value API
    mupdf: await time(5, () => {
      const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
        typeof mupdf.PDFDocument
      >;
      for (let p = 0; p < d.countPages(); p++) {
        for (const w of d.loadPage(p).getWidgets()) {
          const v = values[w.getName()];
          if (v !== undefined && w.isText()) w.setTextValue(v);
        }
      }
      sizeMupdf = d.saveToBuffer("").asUint8Array().length;
      d.destroy();
    }),
    pdflib: encrypted
      ? NaN
      : await time(5, async () =>
          quiet(async () => {
            const d = await PdfLibDoc.load(bytes, { updateMetadata: false });
            const form = d.getForm();
            for (const n of protoNames) {
              try {
                form.getTextField(n).setText(values[n]!);
              } catch {
                /* type mismatch */
              }
            }
            sizePdflib = (await d.save()).length;
          }),
        ),
    note: "proto appends; others rewrite",
  });

  // ---- C. flatten ---------------------------------------------------------------------------
  tasks.push({
    name: "flatten + save",
    proto: await time(5, () => {
      const f = Form.open(bytes);
      f.flatten({ allowRestricted: true });
      f.save();
    }),
    pdfium: NaN,
    mupdf: NaN, // bakeAndDrain is canopy glue, not a mupdf.js API call
    pdflib: encrypted
      ? NaN
      : await time(3, async () =>
          quiet(async () => {
            const d = await PdfLibDoc.load(bytes, { updateMetadata: false });
            d.getForm().flatten();
            await d.save();
          }),
        ),
  });

  // ---- D. text extraction, page 0 ------------------------------------------------------------
  tasks.push({
    name: "extract text (page 0)",
    proto: await time(8, () => {
      extractGlyphs(PdfDocument.open(bytes), 0);
    }),
    pdfium: await time(8, async () => {
      const d = await RawDoc.open(bytes);
      d.page(0).chars();
      d.destroy();
    }),
    mupdf: NaN, // mupdf.js exposes structured text only via StructuredText, not comparable here
    pdflib: NaN, // pdf-lib cannot extract text at all
  });

  for (const t of tasks) {
    console.log(
      `  ${t.name.padEnd(30)} ${cell(t.proto)} ${cell(t.pdfium)} ${cell(t.mupdf)} ${cell(t.pdflib)}` +
        `${t.note ? "   " + t.note : ""}`,
    );
  }
  if (sizeProto) {
    const kb = (n: number): string => (n ? `${(n / 1024).toFixed(0)}KB` : "n/a");
    console.log(
      `  ${"output size after fill".padEnd(30)} ${kb(sizeProto).padStart(9)} ` +
        `${"n/a".padStart(9)} ${kb(sizeMupdf).padStart(9)} ${kb(sizePdflib).padStart(9)}` +
        `   original ${(bytes.length / 1024).toFixed(0)}KB`,
    );
  }
}

console.log(`\nfootprint`);
console.log(`  proto     pure TS, no WASM                          ~5.2k LOC`);
console.log(`  pdfium    node_modules/@hyzyla/pdfium/dist/pdfium.wasm    3.8 MB`);
console.log(`  mupdf     node_modules/mupdf/dist/mupdf-wasm.wasm         9.9 MB`);
console.log(`  pdf-lib   pure JS, no WASM                           ~1.4 MB dist`);
